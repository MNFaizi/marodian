/**
 * tools/executor.js — Tool dispatch + safety checks + side-effects.
 *
 * executeTool(name, args) is the single entry the agent loop calls. It looks up
 * the implementation, runs pre-flight safety checks on protected (write) tools,
 * executes, fires Telegram notifications on success, and returns a result whose
 * shape the agent understands ({success}|{error}|{blocked}|{dry_run}).
 *
 * Order-execution safety is layered:
 *   1. runSafetyChecks (here) — leverage/notional/count/balance/blacklist guards.
 *   2. trading.js — the actual DRY_RUN gate; no exchange order unless dryRun=false.
 */

import fs from "fs";
import { execSync } from "child_process";
import { REPO_ROOT, repoPath } from "../repo-root.js";
import { config, computePositionNotional, reloadScreeningThresholds } from "../src/core/config.js";
import { log } from "../src/core/logger.js";
import { notifyOpen, notifyClose } from "../src/core/telegram.js";
import { writeJsonAtomic } from "../src/core/atomic-write.js";

import { getTopCandidates, getSymbolDetail } from "./screening.js";
import { getFundingRate, getOpenInterest, getMarkPrice } from "./market.js";
import { openPosition, closePosition, setLeverage, placeTakeProfit, placeStopLoss, cancelOrder } from "./trading.js";
import { getWalletBalances } from "./wallet.js";
import { getMyPositions, getPositionPnl, getOpenOrders } from "./positions.js";
import { getSymbolMemory, addSymbolNote } from "../src/memory/symbol-memory.js";
import { getPerformanceHistory, addLesson, listLessons, pinLesson, unpinLesson, clearAllLessons } from "../src/strategy/lessons.js";
import { listStrategies, getStrategy, addStrategy, removeStrategy, setActiveStrategy } from "../src/strategy/strategy-library.js";
import { addToBlacklist, removeFromBlacklist, listBlacklist } from "../src/memory/symbol-blacklist.js";
import { setPositionInstruction } from "../src/core/state.js";
import { equityFromWalletAndPositions, getDailyGoalView, isBlockStatus, recordOpen } from "../src/core/daily-goal.js";
import { getRecentDecisions } from "../src/memory/decision-log.js";

const USER_CONFIG_PATH = repoPath("user-config.json");

const WRITE_TOOLS = new Set([
  "open_position", "close_position", "set_leverage",
  "place_take_profit", "place_stop_loss", "cancel_order",
]);
const PROTECTED_TOOLS = new Set([...WRITE_TOOLS, "self_update"]);

// ─── Safety pre-checks ──────────────────────────────────────────────────────
async function runSafetyChecks(name, args = {}) {
  const sym = String(args.symbol || "").trim().toUpperCase();

  if (name === "open_position") {
    if (!sym) return { blocked: true, reason: "symbol required" };
    if (args.side !== "LONG" && args.side !== "SHORT") return { blocked: true, reason: "side must be LONG or SHORT" };

    const reqLev = Math.round(Number(args.leverage)) || config.risk.defaultLeverage;
    if (reqLev > config.risk.maxLeverage) return { blocked: true, reason: `leverage ${reqLev}x exceeds max ${config.risk.maxLeverage}x` };

    const [bal, pos] = await Promise.all([
      getWalletBalances().catch(() => null),
      getMyPositions().catch(() => ({ positions: [] })),
    ]);
    const openCount = pos?.positions?.length || 0;
    if (openCount >= config.risk.maxPositions) {
      return { blocked: true, reason: `max positions reached (${openCount}/${config.risk.maxPositions})` };
    }
    if ((pos?.positions || []).some((p) => p.symbol === sym)) {
      return { blocked: true, reason: `position already open on ${sym}` };
    }
    if (bal && bal.available_usdt < config.risk.minBalanceToOpen) {
      return { blocked: true, reason: `available $${bal.available_usdt} below min $${config.risk.minBalanceToOpen}` };
    }

    // Compounding mode: resolve live EQUITY (wallet + unrealized PnL) once from
    // the balance + positions we already fetched, then gate on the daily goal and
    // size off it. Off-path leaves equity null and skips the gate entirely.
    const compoundingOn = !!config.compounding?.enabled;
    const equity = compoundingOn ? equityFromWalletAndPositions(bal, pos?.positions || []) : null;

    // Daily profit-target / max-loss gate. Pass the equity we already hold so the
    // view is computed without an extra exchange fetch. Wrapped fail-open: if the
    // check itself errors, proceed rather than silently blocking all opens.
    if (compoundingOn) {
      try {
        const view = await getDailyGoalView({ equityUsd: equity });
        if (view && isBlockStatus(view.status)) {
          const why = view.status === "target_hit" ? "daily target reached" : "daily max-loss hit";
          return { blocked: true, reason: `${why} — trading paused until next day (compounding)` };
        }
      } catch (e) {
        log("warn", `daily-goal gate check failed: ${e.message} — proceed (fail-open)`);
      }
    }

    // Dynamic sizing. In compounding mode, size off live EQUITY; otherwise the
    // realized margin balance. See computePositionNotional in config.js.
    const sizingBalance = equity ?? (bal?.margin_balance_usd ?? 0);
    const sized = computePositionNotional(sizingBalance, reqLev);
    args.notional_usd = sized.notional;
    args.leverage = sized.leverage;
    log("sizing", `${sym}: notional $${sized.notional} @ ${sized.leverage}x (sizing balance $${sizingBalance}${sized.mode ? ` · ${sized.mode}` : ""})`);

    if (bal) {
      const marginNeeded = sized.notional / sized.leverage;
      if (marginNeeded > bal.available_usdt) {
        return { blocked: true, reason: `margin needed $${marginNeeded.toFixed(2)} > available $${bal.available_usdt}` };
      }
    }
  }

  if (["close_position", "place_take_profit", "place_stop_loss", "cancel_order"].includes(name)) {
    if (!sym) return { blocked: true, reason: "symbol required" };
  }
  if (name === "self_update") {
    if (String(process.env.ALLOW_SELF_UPDATE || "").toLowerCase() !== "true") {
      return { blocked: true, reason: "ALLOW_SELF_UPDATE not enabled" };
    }
  }
  return null;
}

// ─── Config + self-update (inline) ──────────────────────────────────────────
function updateConfig({ key, value } = {}) {
  if (!key) return { success: false, error: "key required" };
  try {
    const data = fs.existsSync(USER_CONFIG_PATH) ? JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8")) : {};
    data[key] = value;
    writeJsonAtomic(USER_CONFIG_PATH, data);
    reloadScreeningThresholds();
    log("config", `Updated ${key} = ${JSON.stringify(value)}`);
    return { success: true, saved: true, key, value };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

function selfUpdate() {
  if (String(process.env.ALLOW_SELF_UPDATE || "").toLowerCase() !== "true") {
    return { blocked: true, reason: "ALLOW_SELF_UPDATE not enabled" };
  }
  try {
    const out = execSync("git pull --ff-only", { cwd: REPO_ROOT, encoding: "utf8", timeout: 60000 });
    return { success: true, output: out };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

// ─── Dispatch table ─────────────────────────────────────────────────────────
const toolMap = {
  // trading
  open_position: openPosition,
  close_position: closePosition,
  set_leverage: setLeverage,
  place_take_profit: placeTakeProfit,
  place_stop_loss: placeStopLoss,
  cancel_order: cancelOrder,
  // reads
  get_balance: () => getWalletBalances(),
  get_positions: (a) => getMyPositions(a),
  get_position_pnl: getPositionPnl,
  get_open_orders: (a) => getOpenOrders(a),
  // screening / market
  get_top_candidates: getTopCandidates,
  get_symbol_detail: getSymbolDetail,
  get_funding_rate: getFundingRate,
  get_open_interest: getOpenInterest,
  get_mark_price: getMarkPrice,
  // memory
  get_symbol_memory: getSymbolMemory,
  add_symbol_note: addSymbolNote,
  // learning
  get_performance_history: (a) => getPerformanceHistory(a),
  add_lesson: addLesson,
  list_lessons: () => listLessons(),
  pin_lesson: pinLesson,
  unpin_lesson: unpinLesson,
  clear_lessons: () => clearAllLessons(),
  // strategy
  list_strategies: () => listStrategies(),
  get_strategy: getStrategy,
  add_strategy: addStrategy,
  remove_strategy: removeStrategy,
  set_active_strategy: setActiveStrategy,
  // blacklist
  add_to_blacklist: addToBlacklist,
  remove_from_blacklist: removeFromBlacklist,
  list_blacklist: () => listBlacklist(),
  // misc
  set_position_instruction: (a) => setPositionInstruction(a?.symbol, a?.instruction),
  get_recent_decisions: (a) => getRecentDecisions(a?.limit || 10),
  update_config: updateConfig,
  self_update: selfUpdate,
};

// Cron restarter registration (index.js registers its scheduler so config
// changes can re-seed cron without a full restart).
let _cronRestarter = null;
export function registerCronRestarter(fn) { _cronRestarter = fn; }
export function restartCron() { if (typeof _cronRestarter === "function") _cronRestarter(); }

// ─── Main entry ─────────────────────────────────────────────────────────────
export async function executeTool(name, args = {}) {
  const cleanName = String(name || "").replace(/<.*$/, "").trim();
  const fn = toolMap[cleanName];
  if (!fn) return { error: `Unknown tool: ${cleanName}` };

  if (PROTECTED_TOOLS.has(cleanName)) {
    const blocked = await runSafetyChecks(cleanName, args || {});
    if (blocked) {
      log("safety", `Blocked ${cleanName}: ${blocked.reason}`);
      return blocked;
    }
  }

  try {
    const result = await fn(args || {});
    const success = result?.success !== false && !result?.error && !result?.blocked;

    if (cleanName === "open_position" && success) {
      try { await notifyOpen(result); } catch (e) { log("warn", `notifyOpen failed: ${e.message}`); }
      try { await recordOpen(); } catch (e) { log("warn", `recordOpen failed: ${e.message}`); }
    } else if (cleanName === "close_position" && success) {
      try { await notifyClose(result); } catch (e) { log("warn", `notifyClose failed: ${e.message}`); }
    }
    return result;
  } catch (error) {
    log("error", `Tool ${cleanName} threw: ${error.message}`);
    return { error: error.message, tool: cleanName };
  }
}
