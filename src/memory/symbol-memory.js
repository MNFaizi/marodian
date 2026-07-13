/**
 * symbol-memory.js — Per-symbol deploy history + cooldowns (symbol-memory.json).
 * Used by screening to recall past performance on a symbol and respect cooldowns
 * after consecutive losses.
 *
 * Anti-churn: every close applies a short post-close cooldown so the same symbol
 * isn't immediately re-opened (open → quick exit → re-open burns taker fees).
 * Repeated losers get a longer cooldown. Both are configurable via config.symbolMemory.
 */

import fs from "fs";
import { log } from "../core/logger.js";
import { writeJsonAtomic } from "../core/atomic-write.js";
import { repoPath } from "../../repo-root.js";
import { config } from "../core/config.js";

const FILE = repoPath("symbol-memory.json");
const MAX_NOTES = 12;
const MAX_SNAPSHOTS = 20;

function normalizeSymbol(symbol) {
  return String(symbol || "").trim().toUpperCase();
}

function load() {
  if (!fs.existsSync(FILE)) return { symbols: {} };
  try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return { symbols: {} }; }
}

function save(data) {
  writeJsonAtomic(FILE, data);
}

function empty() {
  return { deploys: [], total_deploys: 0, wins: 0, losses: 0, avg_pnl_pct: 0, cooldown_until: null, notes: [], snapshots: [] };
}

export function recallForSymbol(symbol) {
  const sym = normalizeSymbol(symbol);
  return load().symbols[sym] || empty();
}

export function isSymbolInCooldown(symbol) {
  const sym = normalizeSymbol(symbol);
  const rec = load().symbols[sym];
  if (!rec || !rec.cooldown_until) return false;
  if (new Date(rec.cooldown_until).getTime() > Date.now()) return true;
  return false;
}

export function recordSymbolDeploy({ symbol, ...snapshot }) {
  const sym = normalizeSymbol(symbol);
  const data = load();
  const rec = data.symbols[sym] || empty();
  rec.deploys.push({ at: new Date().toISOString(), ...snapshot });
  if (rec.deploys.length > 50) rec.deploys = rec.deploys.slice(-50);
  rec.total_deploys = (rec.total_deploys || 0) + 1;
  rec.snapshots = (rec.snapshots || []).slice(-MAX_SNAPSHOTS + 1);
  rec.snapshots.push({ at: new Date().toISOString(), ...snapshot });
  data.symbols[sym] = rec;
  save(data);
}

export function recordSymbolClose({ symbol, pnl_pct, reason }) {
  const sym = normalizeSymbol(symbol);
  const data = load();
  const rec = data.symbols[sym] || empty();
  const win = (pnl_pct ?? 0) > 0;
  rec.wins = (rec.wins || 0) + (win ? 1 : 0);
  rec.losses = (rec.losses || 0) + (win ? 0 : 1);
  const total = rec.wins + rec.losses;
  const avgPct = total > 0 ? ((rec.avg_pnl_pct || 0) * (total - 1) + (pnl_pct || 0)) / total : (pnl_pct || 0);
  rec.avg_pnl_pct = Math.round(avgPct * 100) / 100;
  rec.win_rate = total > 0 ? Math.round((rec.wins / total) * 100) : 0;

  // Anti-churn cooldowns. A short block after EVERY close stops the
  // open → quick-exit → re-open loop that burns taker fees on the same symbol;
  // a longer block kicks in after N consecutive losses. Both configurable.
  const sm = config.symbolMemory || {};
  const afterCloseMs = (sm.cooldownAfterCloseMin ?? 60) * 60_000;
  const lossThreshold = sm.consecutiveLossesThreshold ?? 3;
  const lossCooldownMs = (sm.cooldownAfterLossesH ?? 12) * 3600_000;

  if (!win) {
    rec.consecutive_losses = (rec.consecutive_losses || 0) + 1;
    if (rec.consecutive_losses >= lossThreshold) {
      rec.cooldown_until = new Date(Date.now() + lossCooldownMs).toISOString();
      rec.consecutive_losses = 0;
      log("memory", `Symbol ${sym} on ${sm.cooldownAfterLossesH ?? 12}h cooldown after ${lossThreshold} consecutive losses`);
    } else {
      rec.cooldown_until = new Date(Date.now() + afterCloseMs).toISOString();
      log("memory", `Symbol ${sym} on ${sm.cooldownAfterCloseMin ?? 60}min post-close cooldown (loss)`);
    }
  } else {
    rec.consecutive_losses = 0;
    rec.cooldown_until = new Date(Date.now() + afterCloseMs).toISOString();
    log("memory", `Symbol ${sym} on ${sm.cooldownAfterCloseMin ?? 60}min post-close cooldown (win)`);
  }
  data.symbols[sym] = rec;
  save(data);
  return rec;
}

export function addSymbolNote({ symbol, note }) {
  const sym = normalizeSymbol(symbol);
  const data = load();
  const rec = data.symbols[sym] || empty();
  rec.notes = [...(rec.notes || []), String(note).slice(0, 280)].slice(-MAX_NOTES);
  data.symbols[sym] = rec;
  save(data);
  return { success: true, symbol: sym };
}

export function getSymbolMemory({ symbol }) {
  return { success: true, symbol: normalizeSymbol(symbol), memory: recallForSymbol(symbol) };
}
