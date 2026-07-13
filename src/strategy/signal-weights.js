/**
 * signal-weights.js — Darwinian signal weighting (signal-weights.json).
 *
 * Boosts signals that correlate with winning trades and decays those that
 * correlate with losses, over a rolling window. Disabled by default
 * (config.darwin.enabled). Signal names are futures-native.
 */

import fs from "fs";
import { writeJsonAtomic } from "../core/atomic-write.js";
import { repoPath } from "../../repo-root.js";
import { config } from "../core/config.js";

const FILE = repoPath("signal-weights.json");

// Must match the keys staged in screening.js → signal_snapshot on each open.
const SIGNAL_NAMES = [
  "funding_rate", "open_interest_usd", "volume_24h", "rsi_14",
  "momentum_24h", "trend_score",
];

function load() {
  if (!fs.existsSync(FILE)) return { weights: {}, updated_at: null, samples: 0 };
  try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return { weights: {}, updated_at: null, samples: 0 }; }
}
function save(data) { writeJsonAtomic(FILE, data); }

export function getWeights() {
  return load().weights || {};
}

/** Short human-readable summary for prompt injection. */
export function getWeightsSummary() {
  if (!config.darwin.enabled) return null;
  const w = getWeights();
  const entries = Object.entries(w);
  if (!entries.length) return null;
  const sorted = entries.sort((a, b) => b[1] - a[1]);
  return "Signal weights: " + sorted.map(([k, v]) => `${k}=${Number(v).toFixed(2)}`).join(", ");
}

/**
 * Recompute weights from closed-position performance. Each performance record
 * carries a signal_snapshot; we measure how each signal differs between
 * winners and losers ("predictive lift") and boost/decay accordingly.
 */
export function recomputeWeights(performance = []) {
  if (!config.darwin.enabled) return { skipped: true, reason: "darwin disabled" };
  const minSamples = config.darwin.minSamples ?? 10;
  if (performance.length < minSamples) return { skipped: true, reason: `need ${minSamples}+ samples` };

  const winners = performance.filter((p) => (p.pnl_pct ?? 0) > 0);
  const losers = performance.filter((p) => (p.pnl_pct ?? 0) < 0);
  if (!winners.length || !losers.length) return { skipped: true, reason: "need both winners and losers" };

  const lift = {};
  for (const sig of SIGNAL_NAMES) {
    const wVals = winners.map((p) => num(p.signal_snapshot?.[sig]));
    const lVals = losers.map((p) => num(p.signal_snapshot?.[sig]));
    const all = [...wVals, ...lVals];
    const mean = avg(all);
    const sd = Math.sqrt(avg(all.map((v) => (v - mean) ** 2))) || 1;
    lift[sig] = (avg(wVals) - avg(lVals)) / sd; // standardized (scale-invariant) lift
  }

  // Rank by absolute lift; boost top quartile, decay bottom quartile.
  const ranked = SIGNAL_NAMES.slice().sort((a, b) => Math.abs(lift[b]) - Math.abs(lift[a]));
  const q = Math.ceil(ranked.length / 4);
  const top = new Set(ranked.slice(0, q));
  const bottom = new Set(ranked.slice(-q));

  const prev = getWeights();
  const boost = config.darwin.boostFactor ?? 1.05;
  const decay = config.darwin.decayFactor ?? 0.95;
  const floor = config.darwin.weightFloor ?? 0.3;
  const ceil = config.darwin.weightCeiling ?? 2.5;

  const weights = {};
  for (const sig of SIGNAL_NAMES) {
    const cur = prev[sig] ?? 1;
    const factor = top.has(sig) ? boost : bottom.has(sig) ? decay : 1;
    weights[sig] = Math.round(clamp(cur * factor, floor, ceil) * 100) / 100;
  }
  save({ weights, updated_at: new Date().toISOString(), samples: performance.length });
  return { weights };
}

function avg(arr) { return arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0; }
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
