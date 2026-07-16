/**
 * daily-goal.js — Compounding + daily profit-target money management.
 *
 * Two layers:
 *   • Pure core (this file's first half): session math + status evaluation,
 *     fully unit-tested with no I/O. Inputs are explicit (no module state).
 *   • I/O layer (added in the next task): getDailyGoalView / getEquityUsd /
 *     shouldBlockNewOpen / recordOpen — reads config + daily-goals.json.
 *
 * Design (see docs/superpowers/specs/2026-07-16-compounding-daily-target-design.md):
 * equity = wallet balance + unrealized PnL (live equity). Each UTC day the
 * baseline re-anchors to the current equity (compounding). New opens pause once
 * equity ≥ baseline × (1 + dailyTargetPct), optionally also at a daily max-loss.
 */

export function round2(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

/** YYYY-MM-DD for `date` in the given IANA timezone (null/empty = UTC). */
export function dayKeyFor(date, timezone) {
  const opts = { year: "numeric", month: "2-digit", day: "2-digit" };
  const fmt = new Intl.DateTimeFormat("en-CA", { ...opts, timeZone: timezone || "UTC" });
  return fmt.format(date); // en-CA → YYYY-MM-DD
}

/**
 * Build a fresh session for `today` from a baseline. Pure.
 * cfg = { dailyTargetPct, dailyMaxLossPct }
 */
export function newSession(today, baseline, cfg = {}) {
  const base = round2(baseline);
  const targetPct = Number(cfg.dailyTargetPct ?? 0.1);
  const maxLossPct = cfg.dailyMaxLossPct != null ? Number(cfg.dailyMaxLossPct) : null;
  return {
    day: today,
    baseline_equity_usd: base,
    target_equity_usd: round2(base * (1 + targetPct)),
    max_loss_equity_usd: maxLossPct != null ? round2(base * (1 - maxLossPct)) : null,
    last_equity_usd: base,
    status: "active",
    opened_today: 0,
    baseline_set_at: new Date().toISOString(),
  };
}

/**
 * Return today's session, rolling over (baseline = current equity) if the stored
 * session is for a different day, or seeding the first-ever session.
 *   prevCurrent === null/undefined → first ever (baseline = startingBaselineUsd ?? equity)
 *   prevCurrent.day !== today      → rollover  (baseline = equity, compounds)
 *   prevCurrent.day === today      → reuse (no change)
 * Pure. Returns { current, rolled, prev }.
 */
export function rollOverIfNeeded(prevCurrent, today, equity, cfg = {}) {
  if (prevCurrent && prevCurrent.day === today) {
    return { current: prevCurrent, rolled: false, prev: null };
  }
  const baseline = prevCurrent
    ? round2(equity) // rollover: anchor to now
    : (cfg.startingBaselineUsd != null ? round2(cfg.startingBaselineUsd) : round2(equity)); // first ever
  return { current: newSession(today, baseline, cfg), rolled: !!prevCurrent, prev: prevCurrent || null };
}

/** Pure status from equity vs the session's thresholds. Target wins. */
export function evaluateStatus(equity, session) {
  const eq = Number(equity);
  if (eq >= session.target_equity_usd) return "target_hit";
  if (session.max_loss_equity_usd != null && eq <= session.max_loss_equity_usd) return "max_loss_hit";
  return "active";
}

export function isBlockStatus(status) {
  return status === "target_hit" || status === "max_loss_hit";
}

/** Progress 0..100 toward target, clamped. */
export function progressPct(equity, baseline, target) {
  if (target <= baseline) return 0;
  const raw = (Number(equity) - baseline) / (target - baseline) * 100;
  return Math.round(Math.min(100, Math.max(0, raw)));
}

/**
 * Equity = wallet balance + unrealized PnL of open positions, consistent across
 * paper & live. In BOTH modes `margin_balance_usd` is the realized wallet balance
 * that EXCLUDES floating PnL (paper's is balance+margin_used with no floating;
 * live's /fapi/v2/balance `balance` is wallet balance excluding unrealized — and
 * crossUnPnl excludes ISOLATED positions), so summing each open position's
 * unrealized PnL is the only way to capture floating PnL. Matches dashboard.js's
 * equity KPI. Pure.
 */
export function equityFromWalletAndPositions(wallet, positions = []) {
  const walletBal = Number(wallet?.margin_balance_usd) || 0;
  const unreal = positions.reduce((s, p) => s + (Number(p.unrealized_pnl_usd) || 0), 0);
  return round2(walletBal + unreal);
}

// ─── I/O layer ──────────────────────────────────────────────────────────────
// NOTE: these imports appear mid-file (after the import-free pure core above).
// ESM hoists `import` declarations to module scope, so they are available in
// every function below regardless of textual position. Kept here so the pure
// core in Task 4 stays import-free and unit-testable in isolation.

import fs from "fs";
import path from "path";
import { config } from "./config.js";
import { log } from "./logger.js";
import { writeJsonAtomic } from "./atomic-write.js";
import { repoPath } from "../../repo-root.js";
import { getWalletBalances } from "../../tools/wallet.js";
import { getMyPositions } from "../../tools/positions.js";

// Evaluated per call so tests (and any future override) can redirect it.
function filePath() {
  return process.env.DAILY_GOAL_FILE
    ? path.resolve(process.env.DAILY_GOAL_FILE)
    : repoPath("daily-goals.json");
}

const EMPTY = () => ({ current: null, history: [] });

function loadFile() {
  try {
    if (!fs.existsSync(filePath())) return EMPTY();
    const d = JSON.parse(fs.readFileSync(filePath(), "utf8"));
    if (!d || typeof d !== "object") return EMPTY();
    return { current: d.current ?? null, history: Array.isArray(d.history) ? d.history : [] };
  } catch (e) {
    log("warn", `daily-goal: failed to read ${filePath()}: ${e.message}`);
    return EMPTY();
  }
}

function saveFile(state) {
  try { writeJsonAtomic(filePath(), state); } catch (e) {
    log("warn", `daily-goal: failed to write ${filePath()}: ${e.message}`);
  }
}

/** Live equity (wallet + unrealized PnL). Calls the exchange. */
export async function getEquityUsd() {
  const wallet = await getWalletBalances();
  const { positions } = await getMyPositions().catch(() => ({ positions: [] }));
  return equityFromWalletAndPositions(wallet, positions || []);
}

function cfgValues() {
  const c = config.compounding || {};
  return {
    dailyTargetPct: c.dailyTargetPct ?? 0.1,
    dailyMaxLossPct: c.dailyMaxLossPct ?? null,
    startingBaselineUsd: c.startingBaselineUsd ?? null,
    timezone: c.timezone ?? null,
  };
}

/**
 * Resolve today's session, evaluate it against `equityUsd` (or live equity),
 * persist, and return a read-only view. Returns null when compounding is off.
 * On equity-read failure, logs and returns the last-known view without re-evaluating.
 * If the failure spans a day boundary, returns null so the next successful read can
 * roll over; otherwise a prior terminal status (target_hit / max_loss_hit) continues
 * to hold until equity is readable again.
 *
 * `readOnly` (default false): when true, evaluate in-memory against the latest file
 * contents WITHOUT persisting — for callers in a separate process (the dashboard)
 * that must never clobber the bot's writes. Only the bot (writer) performs
 * rollover-archival + evaluation + save.
 */
export async function getDailyGoalView({ equityUsd, readOnly = false } = {}) {
  if (!config.compounding?.enabled) return null;
  const cv = cfgValues();

  let equity = equityUsd;
  if (equity == null) {
    try { equity = await getEquityUsd(); }
    catch (e) {
      log("warn", `daily-goal: equity read failed (${e.message}) — returning last-known view`);
      const st = loadFile();
      if (!st.current) return null;
      const today = dayKeyFor(new Date(), cv.timezone);
      if (st.current.day !== today) return null; // new day, can't roll over yet — fail open until next read
      return toView(true, st.current);
    }
  }

  const state = loadFile();
  const today = dayKeyFor(new Date(), cv.timezone);
  const { current } = rollOverIfNeeded(state.current, today, equity, cv);
  current.last_equity_usd = round2(equity);
  current.status = evaluateStatus(equity, current);
  // Only the bot (writer) persists evaluations + rollovers. Read-only callers
  // (the dashboard, a separate process) evaluate in-memory against the latest
  // file contents so they never clobber the bot's writes.
  if (!readOnly) {
    const rolled = state.current && state.current.day !== current.day;
    if (rolled && state.current) {
      state.history.unshift({
        day: state.current.day,
        baseline_equity_usd: state.current.baseline_equity_usd,
        target_equity_usd: state.current.target_equity_usd,
        ending_equity_usd: state.current.last_equity_usd,
        status: state.current.status,
      });
      state.history = state.history.slice(0, 365);
    }
    state.current = current;
    saveFile(state);
  }
  return toView(true, current);
}

function toView(enabled, s) {
  return {
    enabled,
    day: s.day,
    baseline: s.baseline_equity_usd,
    target: s.target_equity_usd,
    max_loss_equity: s.max_loss_equity_usd,
    now_equity: s.last_equity_usd,
    status: s.status,
    opened_today: s.opened_today ?? 0,
    progress_pct: progressPct(s.last_equity_usd, s.baseline_equity_usd, s.target_equity_usd),
  };
}

/** True when new opens should be paused (target reached or daily max-loss hit). */
export async function shouldBlockNewOpen({ equityUsd } = {}) {
  const v = await getDailyGoalView({ equityUsd });
  if (!v) return false;
  return isBlockStatus(v.status);
}

/** Increment today's open counter (call after a successful open). No-op when off. */
export async function recordOpen() {
  if (!config.compounding?.enabled) return;
  const state = loadFile();
  if (!state.current) return;
  state.current.opened_today = (state.current.opened_today ?? 0) + 1;
  saveFile(state);
}
