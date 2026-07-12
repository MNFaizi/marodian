import fs from "fs";
import path from "path";
import { repoPath } from "../../repo-root.js";

const LOG_DIR = repoPath("logs");
const LOG_LEVEL = process.env.LOG_LEVEL || "info";

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const currentLevel = LEVELS[LOG_LEVEL] || 1;

// Ensure log directory exists
if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

/**
 * General log function.
 */
export function log(category, message) {
  const level = category.includes("error") ? "error"
    : category.includes("warn") ? "warn"
    : "info";

  if (LEVELS[level] < currentLevel) return;

  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] [${category.toUpperCase()}] ${message}`;

  // Console output
  console.log(line);

  // File output (daily rotation)
  const dateStr = timestamp.split("T")[0];
  const logFile = path.join(LOG_DIR, `agent-${dateStr}.log`);
  fs.appendFileSync(logFile, line + "\n");
}

/**
 * Log a tool action with full details (for audit trail).
 */
function actionHint(action) {
  const a = action.args || {};
  const r = action.result || {};
  switch (action.tool) {
    case "open_position":      return ` ${a.symbol} ${a.side} ${a.leverage}x $${a.notional_usd}`;
    case "close_position":     return ` ${a.symbol ?? ""}${r.pnl_usd != null ? ` | PnL $${r.pnl_usd >= 0 ? "+" : ""}${r.pnl_usd}` : ""}`;
    case "set_leverage":       return ` ${a.symbol} ${a.leverage}x`;
    case "place_take_profit":  return ` ${a.symbol} @${a.price}`;
    case "place_stop_loss":    return ` ${a.symbol} @${a.price}`;
    case "cancel_order":       return ` ${a.symbol} #${a.order_id}`;
    case "get_symbol_detail":  return ` ${a.symbol}`;
    case "get_positions":      return ` ${r.total_positions ?? ""} positions`;
    case "get_balance":        return ` $${r.total_usd ?? r.margin_balance_usd ?? ""}`;
    case "get_top_candidates": return ` ${r?.candidates?.length ?? ""} symbols`;
    case "update_config":      return ` ${Object.keys(r.applied || {}).join(", ")}`;
    case "add_lesson":         return ` saved`;
    case "clear_lessons":      return ` cleared ${r.cleared ?? ""}`;
    default:                   return "";
  }
}

export function logAction(action) {
  const timestamp = new Date().toISOString();

  const entry = { timestamp, ...action };

  // Console: single clean line, no raw JSON
  const status = action.success ? "✓" : "✗";
  const dur = action.duration_ms != null ? ` (${action.duration_ms}ms)` : "";
  const hint = actionHint(action);
  console.log(`[${action.tool}] ${status}${hint}${dur}`);

  // File: full JSON for audit trail
  const dateStr = timestamp.split("T")[0];
  const actionsFile = path.join(LOG_DIR, `actions-${dateStr}.jsonl`);
  fs.appendFileSync(actionsFile, JSON.stringify(entry) + "\n");
}
