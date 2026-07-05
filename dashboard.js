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

import "./envcrypt.js";
import dotenv from "dotenv";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config, repoPath } from "./config.js";
import { log } from "./logger.js";
import { getAccount, getBalanceView, getOpenPositionsMarked, isPaperMode } from "./paper-trading.js";
import { getStateSummary, getTrackedPositions } from "./state.js";
import { getRecentDecisions } from "./decision-log.js";
import { getPerformanceHistory } from "./lessons.js";

const HTML_FILE = repoPath("dashboard.html");
const LOG_DIR = repoPath("logs");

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
    return { ...m, account: getAccount(), state: getStateSummary(), stats };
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
    // Live peak: ratchet the DISPLAYED peak up with the current PnL between
    // management cycles so the column visibly tracks price. Display-only —
    // state.json's tick-confirmed peak_pnl_pct is what the bot trades on and
    // is left untouched here.
    const peakCandidates = [t.peak_pnl_pct, p.pnl_pct]
      .filter((v) => v != null && Number.isFinite(v))
      .map(Number);
    return {
      ...p,
      // SL/TP: prefer the live resting orders on the exchange; fall back to the
      // tracked values (covers paper mode, where marked positions carry none).
      stop_loss_price: p.stop_loss_price ?? t.stop_loss_price ?? null,
      take_profit_price: p.take_profit_price ?? t.take_profit_price ?? null,
      peak_pnl_pct: peakCandidates.length ? round2(Math.max(...peakCandidates)) : null,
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

  if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" });
  if (!authorized(req, q)) return sendJson(res, 401, { error: "unauthorized" });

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
      case "/api/log": return sendJson(res, 200, apiLog(q));
      case "/api/actions": return sendJson(res, 200, apiActions(q));
      case "/api/health": return sendJson(res, 200, { ok: true, ...currentModeInfo() });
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
