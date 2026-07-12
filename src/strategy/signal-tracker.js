/**
 * signal-tracker.js — Stages screening signals for later attribution.
 *
 * Short-lived in-memory context bridging the screening cycle and the
 * position-open tool. Staged signals are retrieved (and cleared) when a
 * position is opened, so entry metrics can be persisted for learning.
 */

import { log } from "../core/logger.js";

// In-memory staging area — cleared after retrieval or after 10 minutes
const _staged = new Map();
const STAGE_TTL_MS = 10 * 60 * 1000; // 10 minutes

function normalizeKey(value) {
  return value ? String(value).trim().toUpperCase() : null;
}

function cleanupStale() {
  const now = Date.now();
  for (const [symbol, data] of _staged) {
    if (now - data.staged_at > STAGE_TTL_MS) _staged.delete(symbol);
  }
}

/**
 * Stage signals for a symbol during screening.
 * Called after candidate data is loaded, before the LLM decides.
 * @param {string} symbol — futures symbol, e.g. "BTCUSDT"
 * @param {object} signals — { funding_rate, open_interest, volume_24h, rsi_14, atr, signal_score, ... }
 */
export function stageSignals(symbol, signals) {
  cleanupStale();
  const key = normalizeKey(symbol);
  if (!key) return;
  _staged.set(key, { ...signals, staged_at: Date.now() });
}

/**
 * Retrieve and clear staged signals for a symbol.
 * Called from open_position after the position is created.
 * @param {string} symbol
 * @returns {object|null} Signal snapshot or null if not staged
 */
export function getAndClearStagedSignals(symbol) {
  cleanupStale();
  const key = normalizeKey(symbol);
  const data = key ? _staged.get(key) : null;
  if (!data) return null;
  _staged.delete(key);
  const { staged_at, ...signals } = data;
  log("signals", `Retrieved staged signals for ${key}: ${Object.keys(signals).filter(k => signals[k] != null).length} signals`);
  return signals;
}

/**
 * Get all currently staged symbols (for debugging).
 */
export function getStagedSymbols() {
  cleanupStale();
  return [..._staged.keys()];
}
