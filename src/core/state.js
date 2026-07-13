/**
 * state.js — Persistent agent state for Binance Futures (state.json).
 *
 * Tracks per-symbol position metadata not directly queryable from the exchange:
 * entry snapshot, open time, peak PnL (with tick-confirmation), and lifecycle.
 * One-way mode: one position per symbol, keyed by uppercase symbol.
 */

import fs from "fs";
import { log } from "./logger.js";
import { writeJsonAtomic } from "./atomic-write.js";
import { repoPath } from "../../repo-root.js";

const STATE_FILE = repoPath("state.json");
const MAX_RECENT_EVENTS = 20;
const MAX_INSTRUCTION_LENGTH = 280;

function normalizeSymbol(symbol) {
  return String(symbol || "").trim().toUpperCase();
}

function sanitizeStoredText(text, maxLen = MAX_INSTRUCTION_LENGTH) {
  if (text == null) return null;
  const cleaned = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[<>`]/g, "")
    .trim()
    .slice(0, maxLen);
  return cleaned || null;
}

function load() {
  if (!fs.existsSync(STATE_FILE)) {
    return { positions: {}, recentEvents: [], lastUpdated: null };
  }
  const raw = fs.readFileSync(STATE_FILE, "utf8");
  // Empty/whitespace = transient (concurrent writer mid-rename, or a fresh file),
  // not corruption — return defaults silently instead of logging a scary error.
  if (!raw || !raw.trim()) {
    return { positions: {}, recentEvents: [], lastUpdated: null };
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    log("state_error", `Failed to read state.json: ${err.message}`);
    return { positions: {}, recentEvents: [], lastUpdated: null };
  }
}

function save(state) {
  try {
    state.lastUpdated = new Date().toISOString();
    writeJsonAtomic(STATE_FILE, state);
  } catch (err) {
    log("state_error", `Failed to write state.json: ${err.message}`);
  }
}

// ─── Position Registry ─────────────────────────────────────────

/**
 * Record a newly opened position. Idempotent: overwrites an existing open
 * record for the same symbol.
 */
export function trackPosition({
  symbol,
  side,
  leverage,
  margin_type,
  entry_price,
  quantity,
  notional_usd,
  liquidation_price,
  funding_rate_at_entry,
  take_profit_price,
  stop_loss_price,
  signal_snapshot = null,
}) {
  const sym = normalizeSymbol(symbol);
  const state = load();
  const existing = state.positions[sym];
  // A closed record is a stale leftover — never inherit its deployed_at/peak/notes
  // into a fresh open, or hold-time and trailing-TP fire off the old position's data.
  const reuse = existing && !existing.closed ? existing : null;
  state.positions[sym] = {
    symbol: sym,
    side,
    leverage,
    margin_type,
    entry_price,
    quantity,
    notional_usd,
    liquidation_price,
    funding_rate_at_entry,
    take_profit_price,
    stop_loss_price,
    signal_snapshot: signal_snapshot || null,
    deployed_at: reuse?.deployed_at || new Date().toISOString(),
    closed: false,
    closed_at: null,
    close_pnl_usd: null,
    close_reason: null,
    notes: reuse?.notes || [],
    // Trailing peak (tick-confirmed)
    peak_pnl_pct: reuse?.peak_pnl_pct ?? 0,
    pending_peak_pnl_pct: null,
    pending_peak_confirm_count: 0,
    pending_peak_started_at: null,
    pending_exit_action: null,
    pending_exit_count: 0,
    pending_exit_started_at: null,
    trailing_active: false,
  };
  pushEvent(state, { action: "open", symbol: sym, side });
  save(state);
  log("state", `Tracked position: ${sym} ${side} ${leverage}x $${notional_usd}`);
}

function pushEvent(state, event) {
  if (!state.recentEvents) state.recentEvents = [];
  state.recentEvents.push({ ts: new Date().toISOString(), ...event });
  if (state.recentEvents.length > MAX_RECENT_EVENTS) {
    state.recentEvents = state.recentEvents.slice(-MAX_RECENT_EVENTS);
  }
}

export function recordClose(symbol, reason, pnlUsd = null) {
  const sym = normalizeSymbol(symbol);
  const state = load();
  const pos = state.positions[sym];
  if (!pos) return;
  pos.closed = true;
  pos.closed_at = new Date().toISOString();
  pos.close_pnl_usd = pnlUsd;
  pos.close_reason = reason;
  pushEvent(state, { action: "close", symbol: sym, side: pos.side, reason, pnl_usd: pnlUsd });
  save(state);
  log("state", `Position ${sym} marked closed: ${reason}`);
}

export function setPositionInstruction(symbol, instruction) {
  const sym = normalizeSymbol(symbol);
  const state = load();
  const pos = state.positions[sym];
  if (!pos) return false;
  pos.instruction = sanitizeStoredText(instruction);
  save(state);
  log("state", `Position ${sym} instruction set: ${pos.instruction}`);
  return true;
}

/**
 * Tick-confirmed peak raise. Requires `confirmTicks` consecutive polls above the
 * current peak before raising it — prevents a single noisy mark price from
 * inflating the peak and arming a false trailing-drop.
 */
export function confirmPeak(symbol, candidatePnlPct, confirmTicks = 2) {
  if (candidatePnlPct == null) return false;
  const sym = normalizeSymbol(symbol);
  const state = load();
  const pos = state.positions[sym];
  if (!pos || pos.closed) return false;

  const currentPeak = pos.peak_pnl_pct ?? 0;
  if (candidatePnlPct <= currentPeak) {
    if (pos.pending_peak_pnl_pct != null) {
      pos.pending_peak_pnl_pct = null;
      pos.pending_peak_confirm_count = 0;
      save(state);
    }
    return false;
  }

  if (pos.pending_peak_pnl_pct != null && candidatePnlPct >= pos.pending_peak_pnl_pct) {
    pos.pending_peak_confirm_count = (pos.pending_peak_confirm_count ?? 1) + 1;
    pos.pending_peak_pnl_pct = candidatePnlPct;
  } else {
    pos.pending_peak_pnl_pct = candidatePnlPct;
    pos.pending_peak_confirm_count = 1;
    pos.pending_peak_started_at = new Date().toISOString();
  }

  if (pos.pending_peak_confirm_count >= confirmTicks) {
    pos.peak_pnl_pct = Math.max(currentPeak, pos.pending_peak_pnl_pct);
    pos.pending_peak_pnl_pct = null;
    pos.pending_peak_confirm_count = 0;
    pos.pending_peak_started_at = null;
    save(state);
    log("state", `Position ${sym} peak PnL confirmed at ${pos.peak_pnl_pct.toFixed(2)}%`);
    return true;
  }
  save(state);
  return false;
}

/**
 * Tick-confirmed exit signal. An exit fires only after `confirmTicks`
 * consecutive polls report the SAME action — a single noisy tick can't close.
 */
export function registerExitSignal(symbol, signal, confirmTicks = 2) {
  const sym = normalizeSymbol(symbol);
  const state = load();
  const pos = state.positions[sym];
  if (!pos || pos.closed) return { fire: false, action: null, count: 0 };

  if (!signal) {
    if (pos.pending_exit_action != null) {
      pos.pending_exit_action = null;
      pos.pending_exit_count = 0;
      save(state);
    }
    return { fire: false, action: null, count: 0 };
  }

  if (pos.pending_exit_action === signal) {
    pos.pending_exit_count = (pos.pending_exit_count ?? 1) + 1;
  } else {
    pos.pending_exit_action = signal;
    pos.pending_exit_count = 1;
    pos.pending_exit_started_at = new Date().toISOString();
  }

  const count = pos.pending_exit_count;
  const fire = count >= confirmTicks;
  if (fire) {
    pos.pending_exit_action = null;
    pos.pending_exit_count = 0;
    pos.pending_exit_started_at = null;
  }
  save(state);
  if (fire) log("state", `Position ${sym} exit signal "${signal}" confirmed`);
  return { fire, action: signal, count };
}

export function getTrackedPositions(openOnly = false) {
  const state = load();
  const all = Object.values(state.positions);
  return openOnly ? all.filter((p) => !p.closed) : all;
}

export function getTrackedPosition(symbol) {
  const sym = normalizeSymbol(symbol);
  const state = load();
  return state.positions[sym] || null;
}

export function getStateSummary() {
  const state = load();
  const open = Object.values(state.positions).filter((p) => !p.closed);
  const closed = Object.values(state.positions).filter((p) => p.closed);
  const realizedPnl = closed.reduce((sum, p) => sum + (p.close_pnl_usd || 0), 0);

  return {
    open_positions: open.length,
    closed_positions: closed.length,
    realized_pnl_usd: Math.round(realizedPnl * 100) / 100,
    positions: open.map((p) => ({
      symbol: p.symbol,
      side: p.side,
      leverage: p.leverage,
      entry_price: p.entry_price,
      notional_usd: p.notional_usd,
      liquidation_price: p.liquidation_price,
      peak_pnl_pct: p.peak_pnl_pct,
      trailing_active: p.trailing_active,
      take_profit_price: p.take_profit_price,
      stop_loss_price: p.stop_loss_price,
      deployed_at: p.deployed_at,
      instruction: p.instruction || null,
    })),
    last_updated: state.lastUpdated,
    recent_events: (state.recentEvents || []).slice(-10),
  };
}

/**
 * Check exit conditions for a position from live mark-price data.
 * Updates peak/trailing state. Returns { action, reason } or null.
 *
 * positionData: { pnl_pct, mark_price, liquidation_price, funding_rate, age_minutes, pnl_pct_suspicious }
 */
export function updatePnlAndCheckExits(symbol, positionData, mgmtConfig) {
  const sym = normalizeSymbol(symbol);
  const { pnl_pct: currentPnlPct, pnl_pct_suspicious, liquidation_price, mark_price, funding_rate, age_minutes } = positionData;
  const state = load();
  const pos = state.positions[sym];
  if (!pos || pos.closed) return null;

  // Arm trailing TP once the confirmed peak clears the trigger.
  if (mgmtConfig.trailingTakeProfit && !pos.trailing_active && (pos.peak_pnl_pct ?? 0) >= mgmtConfig.trailingTriggerPct) {
    pos.trailing_active = true;
    save(state);
    log("state", `Position ${sym} trailing TP armed (peak ${pos.peak_pnl_pct}%)`);
  }

  if (pnl_pct_suspicious) return null;

  // ── Stop loss ──
  if (currentPnlPct != null && mgmtConfig.stopLossPct != null && currentPnlPct <= mgmtConfig.stopLossPct) {
    return { action: "STOP_LOSS", reason: `Stop loss: PnL ${currentPnlPct.toFixed(2)}% <= ${mgmtConfig.stopLossPct}%` };
  }

  // ── Take profit ──
  if (currentPnlPct != null && mgmtConfig.takeProfitPct != null && currentPnlPct >= mgmtConfig.takeProfitPct) {
    return { action: "TAKE_PROFIT", reason: `Take profit: PnL ${currentPnlPct.toFixed(2)}% >= ${mgmtConfig.takeProfitPct}%` };
  }

  // ── Trailing TP ──
  if (pos.trailing_active) {
    const dropFromPeak = pos.peak_pnl_pct - currentPnlPct;
    if (dropFromPeak >= mgmtConfig.trailingDropPct) {
      return {
        action: "TRAILING_TP",
        reason: `Trailing TP: peak ${pos.peak_pnl_pct.toFixed(2)}% → ${currentPnlPct.toFixed(2)}% (drop ${dropFromPeak.toFixed(2)}%)`,
        needs_confirmation: true,
        peak_pnl_pct: pos.peak_pnl_pct,
        current_pnl_pct: currentPnlPct,
        drop_from_peak_pct: dropFromPeak,
      };
    }
  }

  // ── Liquidation risk (force-close if liq price is too close) ──
  if (liquidation_price != null && mark_price != null && Number(liquidation_price) > 0 && Number(mark_price) > 0) {
    const distance = Math.abs(Number(mark_price) - Number(liquidation_price)) / Number(mark_price) * 100;
    if (distance <= (mgmtConfig.minLiquidationDistancePct ?? 15)) {
      return { action: "LIQUIDATION_RISK", reason: `Liquidation within ${distance.toFixed(2)}% (min ${mgmtConfig.minLiquidationDistancePct}%)` };
    }
  }

  // ── Adverse funding (only after the position has aged) ──
  const minAge = mgmtConfig.minAgeBeforeFundingCheckMin ?? 60;
  if (funding_rate != null && mgmtConfig.maxAdverseFundingPct != null && (age_minutes == null || age_minutes >= minAge)) {
    const sideSign = pos.side === "SHORT" ? -1 : 1;
    // Positive funding: longs pay shorts. Adverse for long when funding > 0.
    const adverse = sideSign * Number(funding_rate);
    if (adverse > mgmtConfig.maxAdverseFundingPct) {
      return { action: "FUNDING_ADVERSE", reason: `Adverse funding ${funding_rate} > ${mgmtConfig.maxAdverseFundingPct} (per 8h)` };
    }
  }

  return null;
}

// ─── Briefing Tracking ─────────────────────────────────────────
export function getLastBriefingDate() {
  const state = load();
  return state._lastBriefingDate || null;
}
export function setLastBriefingDate() {
  const state = load();
  state._lastBriefingDate = new Date().toISOString().slice(0, 10);
  save(state);
}

/**
 * Reconcile local state with actual exchange positions. Detects locally-open
 * positions that have VANISHED from the exchange (server-side SL/TP filled,
 * liquidation, or manual close while we weren't watching) and returns them.
 *
 * Does NOT mark them closed — the caller (pollExits) reconciles realized PnL +
 * close reason from the exchange and records the close, so a server-side fill
 * gets the same performance/lesson/cooldown bookkeeping as a client-side exit
 * instead of a null-PnL generic auto-close.
 */
const SYNC_GRACE_MS = 5 * 60_000;

export function syncOpenPositions(activeSymbols) {
  const state = load();
  const activeSet = new Set(activeSymbols.map(normalizeSymbol));
  const vanished = [];

  for (const sym in state.positions) {
    const pos = state.positions[sym];
    if (pos.closed || activeSet.has(sym)) continue;
    const openedAt = pos.deployed_at ? new Date(pos.deployed_at).getTime() : 0;
    if (Date.now() - openedAt < SYNC_GRACE_MS) continue; // not indexed yet
    vanished.push({ ...pos, symbol: sym });
  }
  return vanished;
}
