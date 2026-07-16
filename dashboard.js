/**
 * dashboard.js — Read-only monitoring HTTP server for the Marodian agent.
 *
 * Serves a single-page dashboard + a small JSON API backed entirely by the
 * files the running agent already writes (paper-account.json, state.json,
 * decision-log.json, logs/*.log) and the live mark-price view. Never writes
 * anything, so it cannot corrupt the bot's state.
 *
 *   npm run dashboard          → http://127.0.0.1:8080
 *
 * Config: config.dashboard.{enabled,host,port,token} or DASHBOARD_HOST /
 * DASHBOARD_PORT / DASHBOARD_TOKEN env. Binds to 127.0.0.1 by default.
 *
 * Mode tracking: on every request the dashboard re-reads .env + user-config.json
 * and derives the bot's CURRENT mode — paper | live·testnet | live·mainnet —
 * mutating the live `config` object so every read (isPaperMode, getMyPositions,
 * …) follows the bot without a dashboard restart. The badge/title always show
 * which mode is really running (virtual vs real money).
 */

import "./src/core/envcrypt.js";
import dotenv from "dotenv";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config, repoPath, reloadConfig } from "./src/core/config.js";
import { envryptEncrypt, getEnvcryptKey, shouldEncryptEnvKey } from "./src/core/envcrypt.js";
import { log } from "./src/core/logger.js";
import { getAccount, getBalanceView, getOpenPositionsMarked, isPaperMode } from "./src/trading/paper-trading.js";
import { getStateSummary, getTrackedPositions } from "./src/core/state.js";
import { writeAtomic } from "./src/core/atomic-write.js";
import { getRecentDecisions } from "./src/memory/decision-log.js";
import { getPerformanceHistory, listLessons } from "./src/strategy/lessons.js";
import { getDailyGoalView } from "./src/core/daily-goal.js";

const HTML_FILE = repoPath("dashboard.html");
const LOG_DIR = repoPath("logs");
const BOT_PID_FILE = repoPath("marodian.pid");
const USER_CONFIG_PATH = repoPath("user-config.json");
const ENV_PATH = repoPath(".env");
const ENV_EXAMPLE_PATH = repoPath(".env.example");
const MASK = "••••••••"; // secret sentinel — value never sent to browser
const ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/;

// Dedicated-toggle env keys (rendered as switches in the UI, not as generic .env
// inputs). `cold: true` means it is captured at boot or dangerous to flip, so the
// toggle writes .env but only takes effect after a restart; `danger` is the value
// that requires a confirm() before applying (live trading / mainnet).
const TOGGLES_SPEC = [
  { key: "EXCHANGE",  label: "Exchange",     kind: "binary", on: "bybit", off: "binance", cold: true },
  { key: "TESTNET",   label: "Testnet",      kind: "bool",   cold: true, danger: "false" },
  { key: "TRADE_MODE",label: "Trade mode",   kind: "binary", on: "live", off: "paper",   cold: true, danger: "live" },
  { key: "ALLOW_SELF_UPDATE", label: "Self-update", kind: "bool", cold: false },
  { key: "BYBIT_ACCOUNT_TYPE", label: "Bybit acct", kind: "binary", on: "CONTRACT", off: "UNIFIED", cold: false },
  { key: "LOG_LEVEL", label: "Log level",    kind: "select", options: ["debug", "info", "warn", "error"], cold: true },
];

/** Normalize a raw .env value into the toggle's `state` (bool for bool/binary, option for select). */
function apiToggleState(spec, raw) {
  const v = String(raw ?? "").trim().toLowerCase();
  if (spec.kind === "bool") return ["true", "1", "yes", "on"].includes(v);
  if (spec.kind === "binary") return v === String(spec.on).toLowerCase();
  return spec.options.includes(v) ? v : (spec.options[1] ?? spec.options[0] ?? "");
}

// ─── Mark-price cache (avoid hammering the exchange on every poll) ──────────
const MARK_TTL_MS = 4000;
let _marksCache = null;
let _marksAt = 0;
async function cachedMarks() {
  const now = Date.now();
  if (_marksCache && now - _marksAt < MARK_TTL_MS) return _marksCache;
  try {
    _marksCache = await getOpenPositionsMarked();
    _marksAt = now;
    return _marksCache;
  } catch (e) {
    log("dashboard_warn", `getOpenPositionsMarked failed: ${e.message}`);
    return _marksCache || { wallet: isPaperMode() ? "paper" : "live", total_positions: 0, positions: [] };
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

function todayDateStr() {
  return new Date().toISOString().split("T")[0];
}

/** Read the last `n` lines of a (small, daily-rotated) log file. */
function tailLines(file, n) {
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, "utf8");
  return text.split("\n").filter(Boolean).slice(-n);
}

/** Parse `[ts] [CATEGORY] message` into structured rows. */
function parseLogLines(lines) {
  const rows = [];
  for (const line of lines) {
    const m = line.match(/^\[([^\]]+)\]\s*\[([^\]]+)\]\s?(.*)$/);
    if (m) rows.push({ ts: m[1], category: m[2].toLowerCase(), message: m[3] });
    else rows.push({ ts: null, category: "other", message: line });
  }
  return rows;
}

/** Parse one JSON object per line (actions audit). */
function parseJsonlLines(lines) {
  const out = [];
  for (const line of lines) {
    try { out.push(JSON.parse(line)); } catch { /* skip malformed */ }
  }
  return out;
}

function computeStats() {
  const { performance = [] } = getPerformanceHistory({ limit: 5000 });
  if (!performance.length) return { trade_count: 0, win_rate: null, realized_pnl_usd: 0, avg_pnl_pct: 0 };
  const wins = performance.filter((p) => (p.pnl_pct ?? 0) > 0);
  const realized = performance.reduce((s, p) => s + (p.pnl_usd || 0), 0);
  const avgPct = performance.reduce((s, p) => s + (p.pnl_pct || 0), 0) / performance.length;
  return {
    trade_count: performance.length,
    win_rate: Math.round((wins.length / performance.length) * 100),
    realized_pnl_usd: round2(realized),
    avg_pnl_pct: round2(avgPct),
  };
}

// ─── Mode resolution (always follows the running bot) ───────────────────────
// Re-reads .env + user-config.json on every request (cheap) and mirrors
// config.js's resolution so the dashboard never disagrees with the bot. The
// resolved values are written onto the live `config` object in place, so every
// downstream read (isPaperMode(), getMyPositions(), …) sees the current mode
// without restarting the dashboard process.
function parseBoolLoose(v) {
  const s = String(v ?? "").trim().toLowerCase();
  return s === "true" || s === "1" || s === "yes" || s === "on";
}

function readModeFromFiles() {
  let u = {};
  try { u = JSON.parse(fs.readFileSync(repoPath("user-config.json"), "utf8")); } catch { /* missing/invalid */ }
  let envVars = {};
  try { envVars = dotenv.parse(fs.readFileSync(repoPath(".env"), "utf8")); } catch { /* missing */ }
  const env = (k) => (envVars[k] != null ? envVars[k] : (process.env[k] ?? ""));

  // tradeMode — mirrors config.js (explicit TRADE_MODE wins; else dryRun flag).
  let tradeMode = "";
  const tmRaw = [u.tradeMode, env("TRADE_MODE")]
    .map((s) => (s == null ? "" : String(s).trim()))
    .find(Boolean);
  if (tmRaw) tradeMode = tmRaw.toLowerCase();
  if (!tradeMode) tradeMode = parseBoolLoose(u.dryRun ?? env("DRY_RUN") ?? "true") ? "paper" : "live";
  if (tradeMode !== "live") tradeMode = "paper";

  // exchange + testnet — .env value wins over user-config (config.js ||= layering).
  // Testnet env is resolved per active exchange (BYBIT_TESTNET vs BINANCE_TESTNET).
  const exchangeId = String(env("EXCHANGE") || (u.exchange != null ? String(u.exchange) : "") || "binance").toLowerCase() === "bybit" ? "bybit" : "binance";
  const testnetRaw = exchangeId === "bybit"
    ? (env("BYBIT_TESTNET") !== "" ? env("BYBIT_TESTNET") : env("TESTNET"))
    : (env("BINANCE_TESTNET") !== "" ? env("BINANCE_TESTNET") : env("TESTNET"));
  const testnet = testnetRaw !== ""
    ? parseBoolLoose(testnetRaw)
    : (u.testnet !== undefined ? !!u.testnet : (u.binanceTestnet !== undefined ? !!u.binanceTestnet : false));

  return { tradeMode, testnet, exchangeId };
}

function modeInfo({ tradeMode, testnet } = {}) {
  if (tradeMode === "paper") {
    return { mode: "paper", testnet: false, virtual: true, realMoney: false,
      label: "PAPER", title: "Paper Trading", sub: "virtual ledger · no real orders" };
  }
  if (testnet) {
    return { mode: "live", testnet: true, virtual: true, realMoney: false,
      label: "TESTNET", title: "Testnet", sub: "live orders · testnet · virtual money" };
  }
  return { mode: "live", testnet: false, virtual: false, realMoney: true,
    label: "LIVE", title: "LIVE", sub: "⚠ live orders · REAL MONEY" };
}

function currentModeInfo() {
  return { ...modeInfo({ tradeMode: config.tradeMode, testnet: config.exchange.testnet }), exchange: config.exchange.id };
}

/** Re-read config files and push the resolved mode onto the live config object. */
function syncRuntimeMode() {
  const resolved = readModeFromFiles();
  config.tradeMode = resolved.tradeMode;
  config.dryRun = resolved.tradeMode !== "live";
  config.exchange.testnet = resolved.testnet;
  if (resolved.exchangeId) config.exchange.id = resolved.exchangeId;
  return currentModeInfo();
}

// ─── API handlers ───────────────────────────────────────────────────────────
async function apiOverview() {
  const stats = computeStats();
  const m = currentModeInfo();
  if (isPaperMode()) {
    let daily_goal = null;
    try { daily_goal = await getDailyGoalView({ readOnly: true }); } catch { /* compounding off or unreadable */ }
    return { ...m, account: getAccount(), state: getStateSummary(), stats, daily_goal };
  }
  // Live mode (testnet or mainnet): pull the real exchange wallet/positions and
  // normalize them into the SAME flat `account` shape getAccount() returns in
  // paper mode, so the dashboard header (Equity/Balance/Margin Used/Return)
  // renders instead of showing "—". The dashboard reads these fields directly
  // off `account.*`, not nested under `account.wallet`.
  const { getWalletBalances } = await import("./tools/wallet.js");
  const { getMyPositions } = await import("./tools/positions.js");
  const [wallet, positions] = await Promise.all([
    getWalletBalances().catch(() => null),
    getMyPositions().catch(() => ({ positions: [] })),
  ]);
  const openPositions = positions?.positions || [];
  const walletBal = Number(wallet?.margin_balance_usd) || 0; // USDT wallet (realized) balance
  const available = Number(wallet?.available_usdt) || 0;     // free / available balance
  // Floating PnL aggregated per position: Binance's account-level crossUnPnl
  // (wallet.unrealized_pnl_usd) excludes ISOLATED positions, so summing each
  // position's unrealized PnL is the only way to capture floating PnL for an
  // isolated-margin account.
  const unrealized = openPositions.reduce((s, p) => s + (Number(p.unrealized_pnl_usd) || 0), 0);
  const realized = Number(stats.realized_pnl_usd) || 0;
  // The exchange exposes no persisted "starting balance"; reconstruct it as the
  // wallet before realized PnL so the Return KPI stays meaningful (guards below
  // fall back to "—" when this is 0 or unavailable).
  const starting = Math.max(0, walletBal - realized);
  return {
    ...m,
    account: {
      paper: false,
      note: "live mode — real exchange wallet",
      starting_balance_usd: round2(starting),
      balance_usd: round2(available),                                 // free cash (≈ paper balance)
      margin_used_usd: round2(Math.max(0, walletBal - available)),    // margin locked in positions
      equity_usd: round2(walletBal + unrealized),                     // wallet balance + floating PnL
      unrealized_pnl_usd: round2(unrealized),
      closed_pnl_usd: round2(realized),
      open_positions: openPositions.length,
      updated_at: new Date().toISOString(),
      wallet, // full detail kept for completeness
    },
    state: getStateSummary(),
    stats,
    daily_goal: await getDailyGoalView({ readOnly: true, equityUsd: round2(walletBal + unrealized) }).catch(() => null),
  };
}

async function apiPositions() {
  let marked;
  if (isPaperMode()) {
    marked = await cachedMarks(); // paper ledger, priced by real mark prices
  } else {
    // Live (testnet/mainnet): real exchange positions, NOT the paper ledger.
    const { getMyPositions } = await import("./tools/positions.js");
    marked = await getMyPositions().catch(() => ({ wallet: `${config.exchange.id}-futures`, total_positions: 0, positions: [] }));
  }
  const tracked = getTrackedPositions(true);
  const bySym = new Map(tracked.map((t) => [t.symbol, t]));
  const positions = (marked.positions || []).map((p) => {
    const t = bySym.get(p.symbol) || {};
    return {
      ...p,
      // SL/TP: prefer the live resting orders on the exchange; fall back to the
      // tracked values (covers paper mode, where marked positions carry none).
      stop_loss_price: p.stop_loss_price ?? t.stop_loss_price ?? null,
      take_profit_price: p.take_profit_price ?? t.take_profit_price ?? null,
      // Peak = tick-confirmed high-water mark from state.json only. Do NOT fold
      // in the live pnl_pct: that recomputes every render as max(peak, pnl) and,
      // since peak_pnl_pct only persists after confirmTicks, the column would
      // track price back DOWN between confirmations instead of holding the peak.
      peak_pnl_pct: t.peak_pnl_pct != null ? round2(t.peak_pnl_pct) : null,
      trailing_active: t.trailing_active ?? false,
      instruction: t.instruction || null,
      deployed_at: t.deployed_at || null,
      age_minutes: t.deployed_at ? Math.floor((Date.now() - new Date(t.deployed_at).getTime()) / 60000) : null,
    };
  });
  return { ...currentModeInfo(), total_positions: marked.total_positions, positions };
}

function apiTrades() {
  // Closed trades ALWAYS come from the canonical performance history
  // (lessons.json) — the same append-only, exchange-scoped store the KPI stats
  // (Win Rate / Realized / trade_count), equity-curve totals, learning engine,
  // and backfill read. Do NOT read paper-account.json's `closed[]` here: that
  // ledger is reset to [] on every regeneration (emptyAccount), so it silently
  // drops trades — one 113-close session shrank to 44 — and the table drifted
  // out of sync with the KPIs and the real history. Reading one source in both
  // paper and live modes keeps the table, equity curve, and KPIs in agreement.
  const { performance } = getPerformanceHistory({ limit: 500 });
  const trades = performance.map((p) => {
    const closedAt = p.ts;
    const openedAt = closedAt && p.hold_minutes != null
      ? new Date(new Date(closedAt).getTime() - p.hold_minutes * 60000).toISOString()
      : null;
    return {
      symbol: p.symbol, side: p.side, leverage: p.leverage,
      pnl_pct: p.pnl_pct, pnl_usd: p.pnl_usd,
      close_reason: p.close_reason || "closed",
      opened_at: openedAt, closed_at: closedAt,
    };
  });
  return { ...currentModeInfo(), trades };
}

function apiLog(q) {
  const date = q.date || todayDateStr();
  const n = Math.min(Number(q.lines) || 300, 2000);
  const rows = parseLogLines(tailLines(path.join(LOG_DIR, `agent-${date}.log`), n));
  const since = q.since ? new Date(q.since).getTime() : null;
  const filtered = since ? rows.filter((r) => r.ts && new Date(r.ts).getTime() > since) : rows;
  return { date, latest_ts: rows.length ? rows[rows.length - 1].ts : null, lines: filtered };
}

function apiActions(q) {
  const date = q.date || todayDateStr();
  const n = Math.min(Number(q.lines) || 100, 1000);
  const rows = parseJsonlLines(tailLines(path.join(LOG_DIR, `actions-${date}.jsonl`), n));
  return { date, actions: rows };
}

function apiDecisions() {
  return { decisions: getRecentDecisions(100) };
}

/**
 * The learning loop, surfaced. lessons.json holds the textual WIN/LOSS lesson
 * logged for every closed position (the "self-improving edge" per PRODUCT.md)
 * plus the canonical performance history. Read-only; mirrors apiTrades' source.
 */
function apiLearning() {
  const { total, lessons } = listLessons();
  const recent = lessons.slice(0, 30).map((l) => ({
    id: l.id, text: l.text, tags: l.tags || [], pinned: !!l.pinned, created_at: l.created_at,
  }));
  const { performance } = getPerformanceHistory({ limit: 100000 });
  const wins = performance.filter((p) => (p.pnl_pct ?? 0) > 0).length;
  return {
    ...currentModeInfo(), total, lessons: recent,
    stats: { closed: performance.length, wins, losses: performance.length - wins,
             realized: performance.reduce((s, p) => s + (p.pnl_usd || 0), 0) },
  };
}

/**
 * Hot-reload the BOT's config from the dashboard. The bot runs as a separate
 * process (PM2: `marodian`), so reloading this dashboard's own config copy
 * wouldn't reach it — we signal the bot's PID (written to marodian.pid at boot)
 * with SIGHUP, which triggers reloadConfig() inside the bot process. We also
 * reload locally so the dashboard's own copy stays in sync.
 */
function apiReload() {
  let signaled = false, pid = null, error = null;
  try {
    pid = Number(fs.readFileSync(BOT_PID_FILE, "utf8").trim());
    if (pid) { process.kill(pid, "SIGHUP"); signaled = true; }
  } catch (e) {
    error = e.code === "ENOENT" ? "bot pidfile missing — is the bot running?" : e.message;
  }
  return { ok: signaled, bot: { signaled, pid, error }, dashboard: reloadConfig() };
}

/** Timestamped backup of a file (only if it exists). Returns the backup path or null. */
function backupFile(p) {
  if (!fs.existsSync(p)) return null;
  const bak = `${p}.bak.${Date.now()}`;
  fs.copyFileSync(p, bak);
  return bak;
}

/**
 * Seed .env from .env.example on first run so the config editor has real fields
 * to render (and the bot reads the same defaults the UI shows). No-op once .env
 * exists. Called when the config editor opens — the dashboard-driven setup path
 * needs no manual `cp .env.example .env`.
 */
function ensureEnvFile() {
  if (fs.existsSync(ENV_PATH)) return;
  try {
    const example = fs.readFileSync(ENV_EXAMPLE_PATH, "utf8");
    writeAtomic(ENV_PATH, example);
    log("dashboard", "seeded .env from .env.example (first run)");
  } catch { /* .env.example missing — editor renders an empty env tab */ }
}

/**
 * GET /api/config/edit — editable model. Non-empty secret .env values
 * (shouldEncryptEnvKey) are replaced with a fixed MASK sentinel so live secrets
 * never reach the browser; empty secrets render as empty fields. Non-secret
 * values are returned as-is. user-config.json is returned as raw text.
 */
function apiConfigEdit() {
  ensureEnvFile();
  let userConfigRaw = "";
  try { userConfigRaw = fs.readFileSync(USER_CONFIG_PATH, "utf8"); } catch { /* missing */ }
  // Full documented default set (keys + _comment_* hints) so the Fields view can
  // show every available knob, not just the keys the user has already set.
  let userConfigExample = {};
  try { userConfigExample = JSON.parse(fs.readFileSync(repoPath("user-config.example.json"), "utf8")); } catch { /* example missing */ }
  const managed = new Set(TOGGLES_SPEC.map((s) => s.key));
  const env = readEnvMap();
  const envKeys = [];
  for (const [key, entry] of env) {
    if (managed.has(key)) continue; // rendered as a dedicated toggle instead
    const secret = shouldEncryptEnvKey(key);
    envKeys.push({ key, value: secret && entry.value ? MASK : entry.value, secret });
  }
  const toggles = TOGGLES_SPEC.map((spec) => ({
    ...spec,
    state: apiToggleState(spec, env.get(spec.key)?.value),
  }));
  return { userConfigRaw, userConfigExample, envKeys, mask: MASK, toggles };
}

/**
 * Map .env KEY -> { value, encrypted }. `value` is the RAW text from the file
 * (base64 ciphertext for keys under a `# encrypted` marker; plaintext otherwise).
 */
function readEnvMap() {
  const raw = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, "utf8") : "";
  const values = dotenv.parse(raw);
  const encrypted = new Set();
  let encNext = false;
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) { encNext = false; continue; }
    if (t.toLowerCase() === "# encrypted") { encNext = true; continue; }
    const m = t.match(/^(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/);
    if (m && encNext) encrypted.add(m[1]);
    encNext = false;
  }
  const out = new Map();
  for (const [k, v] of Object.entries(values)) out.set(k, { value: v, encrypted: encrypted.has(k) });
  return out;
}

/**
 * GET /api/config/secret?key=KEY — reveal one .env value on demand. Decrypts if
 * the key is stored encrypted (requires the envcrypt key). Token-gated like every
 * route. Use sparingly: the plaintext secret reaches the browser.
 */
function apiConfigSecret(key) {
  if (!ENV_KEY_RE.test(key || "")) return { ok: false, error: "invalid key name" };
  const entry = readEnvMap().get(key);
  if (!entry) return { ok: false, error: `key not found: ${key}` };
  let value = entry.value;
  if (entry.encrypted) {
    const k = getEnvcryptKey();
    if (!k) return { ok: false, error: "value is encrypted but no envcrypt key is available" };
    value = envryptDecrypt(value, k);
  }
  return { ok: true, key, value };
}

/**
 * Apply changed KEY=value edits to .env in place, preserving order/comments and
 * each key's existing format: a key already under a `# encrypted` marker is
 * re-encrypted (requires the envcrypt key); otherwise stored as plaintext. New
 * keys are appended as plaintext. Backs up .env before writing. Returns the keys
 * written. Throws on re-encrypt-without-key or write failure.
 */
function applyEnvEdits(changed) {
  const raw = fs.existsSync(ENV_PATH) ? fs.readFileSync(ENV_PATH, "utf8") : "";
  const lines = raw.split(/\r?\n/);
  const seen = new Map(); // KEY -> { idx, encrypted }
  let encNext = false;
  lines.forEach((line, i) => {
    const trimmed = line.trim();
    if (!trimmed) { encNext = false; return; }
    if (trimmed.toLowerCase() === "# encrypted") { encNext = true; return; }
    const m = trimmed.match(/^(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=/);
    if (m) seen.set(m[1], { idx: i, encrypted: encNext });
    encNext = false;
  });

  const key = getEnvcryptKey();
  for (const [k, v] of Object.entries(changed)) {
    const meta = seen.get(k);
    let stored = String(v);
    if (meta?.encrypted) {
      if (!key) throw new Error(`cannot re-encrypt ${k}: no envcrypt key available`);
      stored = envryptEncrypt(v, key);
    }
    if (meta) lines[meta.idx] = `${k}=${stored}`;
    else { if (lines.length && lines[lines.length - 1] !== "") lines.push(""); lines.push(`${k}=${v}`); }
  }

  const backups = [backupFile(ENV_PATH)].filter(Boolean);
  fs.writeFileSync(ENV_PATH, lines.join("\n").replace(/\n+$/, "") + "\n");
  return { written: Object.keys(changed), backups };
}

/**
 * POST /api/config/save — validate + back up + write user-config.json and/or .env,
 * then hot-reload the bot (SIGHUP via pidfile) + the dashboard's own config.
 * Body: { userConfigRaw?: string, envEdits?: { [KEY]: string } }. On any
 * validation error, writes nothing and returns { ok:false, error }.
 */
function apiConfigSave({ userConfigRaw, envEdits } = {}) {
  const backups = [];
  const out = { userConfig: null, env: { written: [] } };

  if (userConfigRaw != null) {
    let parsed;
    try { parsed = JSON.parse(userConfigRaw); }
    catch (e) { return { ok: false, error: `user-config.json is invalid JSON: ${e.message}` }; }
    backups.push(backupFile(USER_CONFIG_PATH));
    writeAtomic(USER_CONFIG_PATH, `${JSON.stringify(parsed, null, 2)}\n`);
    out.userConfig = { valid: true };
  }

  if (envEdits && typeof envEdits === "object") {
    const changed = {};
    for (const [k, v] of Object.entries(envEdits)) {
      if (!ENV_KEY_RE.test(k)) return { ok: false, error: `invalid env key name: "${k}"` };
      if (v === MASK) continue; // unchanged secret
      changed[k] = String(v);
    }
    if (Object.keys(changed).length) {
      const r = applyEnvEdits(changed);
      out.env.written = r.written;
      backups.push(...r.backups);
    }
  }

  const reload = apiReload(); // SIGHUP bot + local reloadConfig()
  return { ok: true, ...out, reload, backups };
}

// ─── HTTP plumbing ──────────────────────────────────────────────────────────
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

function parseQuery(url) {
  const i = url.indexOf("?");
  if (i < 0) return {};
  const q = {};
  for (const part of url.slice(i + 1).split("&")) {
    const [k, v] = part.split("=");
    if (k) q[decodeURIComponent(k)] = v == null ? "" : decodeURIComponent(v);
  }
  return q;
}

function authorized(req, q) {
  const token = config.dashboard?.token;
  if (!token) return true;
  const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  return q.token === token || bearer === token;
}

async function route(req, res) {
  const url = req.url.split("?")[0];
  const q = parseQuery(req.url);

  if (!authorized(req, q)) return sendJson(res, 401, { error: "unauthorized" });

  // Config editor write path. Everything else stays GET-only.
  if (req.method === "POST" && url === "/api/config/save") {
    let body = "";
    for await (const chunk of req) body += chunk;
    let parsed;
    try { parsed = body ? JSON.parse(body) : {}; }
    catch (e) { return sendJson(res, 400, { error: `bad JSON body: ${e.message}` }); }
    try { return sendJson(res, 200, apiConfigSave(parsed)); }
    catch (e) { log("dashboard_error", `config save failed: ${e.message}`); return sendJson(res, 500, { error: e.message }); }
  }

  if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" });

  try {
    // Always follow the bot's current mode (paper | live·testnet | live·mainnet).
    syncRuntimeMode();

    if (url === "/" || url === "/index.html") {
      if (!fs.existsSync(HTML_FILE)) return sendJson(res, 404, { error: "dashboard.html missing" });
      const html = fs.readFileSync(HTML_FILE, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }
    switch (url) {
      case "/api/overview": return sendJson(res, 200, await apiOverview());
      case "/api/positions": return sendJson(res, 200, await apiPositions());
      case "/api/trades": return sendJson(res, 200, apiTrades());
      case "/api/decisions": return sendJson(res, 200, apiDecisions());
      case "/api/learning": return sendJson(res, 200, apiLearning());
      case "/api/log": return sendJson(res, 200, apiLog(q));
      case "/api/actions": return sendJson(res, 200, apiActions(q));
      case "/api/health": return sendJson(res, 200, { ok: true, ...currentModeInfo() });
      case "/api/reload": return sendJson(res, 200, apiReload());
      case "/api/config/edit": return sendJson(res, 200, apiConfigEdit());
      case "/api/config/secret": return sendJson(res, 200, apiConfigSecret(q.key));
      default: return sendJson(res, 404, { error: "not found" });
    }
  } catch (e) {
    log("dashboard_error", `${req.url} failed: ${e.message}`);
    return sendJson(res, 200, { error: e.message });
  }
}

export function start() {
  const cfg = config.dashboard || {};
  if (cfg.enabled === false) {
    log("dashboard", "Disabled by config — not starting");
    return null;
  }
  const host = cfg.host || "127.0.0.1";
  const port = cfg.port || 8080;
  const server = http.createServer((req, res) => {
    route(req, res).catch((e) => sendJson(res, 500, { error: e.message }));
  });
  server.listen(port, host, () => {
    const m = currentModeInfo();
    log("dashboard", `Monitoring dashboard on http://${host}:${port} — ${m.label} (${m.sub})${cfg.token ? " · token required" : ""}`);
    console.log(`\n  ▶ Marodian dashboard → http://${host}:${port}  [${m.label}]\n`);
  });
  server.on("error", (e) => log("dashboard_error", `Server error: ${e.message}`));
  return server;
}

// Boot when run directly OR under pm2. pm2 fork mode wraps the script in a
// container and rewrites process.argv (the visible cmdline is just process.title),
// so the usual main-module check via argv[1] fails — detect pm2 via its env.
const isMain = (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  || process.env.pm_id != null;
if (isMain) start();
