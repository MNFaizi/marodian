/**
 * lessons.js — Learning engine for the futures agent.
 *
 * Two stores in lessons.json:
 *   - lessons[]     : free-text rules (pinned > recent), injected into prompts
 *   - performance[] : closed-position metrics used for win-rate summary and
 *                     threshold evolution
 *
 * evolveThresholds() is a generic win/loss → nudge loop repointed at futures
 * screening thresholds (24h volume, funding). Bounded to MAX_CHANGE_PER_STEP.
 */

import fs from "fs";
import { log } from "../core/logger.js";
import { writeJsonAtomic } from "../core/atomic-write.js";
import { repoPath } from "../../repo-root.js";
import { config, reloadScreeningThresholds } from "../core/config.js";

const FILE = repoPath("lessons.json");
const MAX_LESSONS = 60;
const MAX_PERF = 500;
const MAX_CHANGE_PER_STEP = 0.20;

function load() {
  if (!fs.existsSync(FILE)) return { lessons: [], performance: [] };
  try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return { lessons: [], performance: [] }; }
}
function save(data) { writeJsonAtomic(FILE, data); }

function uid() { return `l_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`; }

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ─── Lesson CRUD ────────────────────────────────────────────────────────────

/**
 * Build the free-text lesson line recorded on every close.
 *
 * Carries the full entry-time signal_snapshot (funding / OI / volume / RSI /
 * trend / trend_score / momentum / signal_score) plus peak PnL (MFE), so
 * outcome↔entry-indicator analysis can run on the lesson store alone — peak is
 * the sharpest signal of whether an edge existed at entry even when the exit
 * later gave it back. Pure: caller passes the precomputed hold minutes so this
 * has no clock dependency and is trivially unit-testable.
 */
export function formatCloseLesson(rec, { closeReason, realizedPct, realizedUsd, win, holdMinutes } = {}) {
  const snap = rec?.signal_snapshot || {};
  const pct = realizedPct ?? "?";
  const usd = realizedUsd ?? "?";
  // Round floats to kill representation noise (e.g. 1.4 → 1.4000000000000001);
  // integers print cleanly raw, so only the decimal fields go through rnd().
  const rnd = (n, dp) => (n == null || !Number.isFinite(n)) ? "?" : Number(n.toFixed(dp));
  return `${win ? "Win" : "Loss"}: ${rec?.symbol ?? "?"} ${rec?.side ?? "?"} ${rec?.leverage ?? "?"}x → ${closeReason ?? "?"} @ ${pct}% ($${usd}) after ${holdMinutes ?? "?"}m | score ${snap.signal_score ?? "?"} trend ${snap.trend_dir ?? "?"} trendScore ${snap.trend_score ?? "?"} funding ${rnd(snap.funding_rate, 8)} RSI ${rnd(snap.rsi_14, 2)} momentum ${rnd(snap.momentum_24h, 4)} OI ${snap.open_interest_usd ?? "?"} vol ${snap.volume_24h ?? "?"} peak ${rnd(rec?.peak_pnl_pct, 2)}%`;
}

export function addLesson({ text, tags = [], pinned = false } = {}) {
  if (!text || !String(text).trim()) return { success: false, error: "text required" };
  const data = load();
  const lesson = { id: uid(), text: String(text).trim().slice(0, 500), tags: Array.isArray(tags) ? tags : [], pinned: !!pinned, created_at: new Date().toISOString() };
  data.lessons.unshift(lesson);
  data.lessons = data.lessons.slice(0, MAX_LESSONS);
  save(data);
  log("lessons", `Saved lesson: ${lesson.text.slice(0, 60)}`);
  return { success: true, lesson };
}

export function listLessons() {
  const data = load();
  const lessons = [...data.lessons].sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
  return { total: lessons.length, lessons };
}

export function pinLesson({ id }) {
  const data = load();
  const l = data.lessons.find((x) => x.id === id);
  if (!l) return { success: false, error: "lesson not found" };
  l.pinned = true; save(data);
  return { success: true, lesson: l };
}

export function unpinLesson({ id }) {
  const data = load();
  const l = data.lessons.find((x) => x.id === id);
  if (!l) return { success: false, error: "lesson not found" };
  l.pinned = false; save(data);
  return { success: true, lesson: l };
}

export function clearAllLessons() {
  const data = load();
  const before = data.lessons.length;
  data.lessons = data.lessons.filter((l) => l.pinned);
  save(data);
  return { success: true, cleared: before - data.lessons.length };
}

export function removeLessonsByKeyword(keyword) {
  const data = load();
  const before = data.lessons.length;
  data.lessons = data.lessons.filter((l) => !String(l.text).toLowerCase().includes(String(keyword).toLowerCase()));
  save(data);
  return { success: true, cleared: before - data.lessons.length };
}

/** Lessons injected into the system prompt: pinned first, then recent. */
export function getLessonsForPrompt({ agentType } = {}) {
  const data = load();
  const tagged = data.lessons.filter((l) => !agentType || !l.tags?.length || l.tags.includes(agentType));
  const pool = tagged.length ? tagged : data.lessons;
  const pinned = pool.filter((l) => l.pinned);
  const recent = pool.filter((l) => !l.pinned).slice(0, 8);
  return [...pinned, ...recent].map((l) => ({ text: l.text, pinned: !!l.pinned, tags: l.tags }));
}

// ─── Performance history ────────────────────────────────────────────────────
// Each closed trade is tagged with the exchange it ran on (recordPerformance),
// so stats/learning can be scoped to the ACTIVE exchange instead of mixing
// Binance + Bybit history. Untagged legacy rows default to "binance".
export function getPerformanceHistory({ limit = 200, exchange } = {}) {
  const data = load();
  const ex = exchange === undefined ? (config.exchange?.id || "binance") : exchange;
  let perf = data.performance || [];
  if (ex && ex !== "all") perf = perf.filter((p) => (p.exchange || "binance") === ex);
  return { total: perf.length, performance: perf.slice(0, limit) };
}

export function recordPerformance(entry = {}) {
  const data = load();
  const rec = {
    ts: new Date().toISOString(),
    exchange: config.exchange?.id || "binance",
    symbol: entry.symbol,
    side: entry.side,
    leverage: entry.leverage,
    pnl_pct: entry.pnl_pct,
    pnl_usd: entry.pnl_usd,
    hold_minutes: entry.hold_minutes,
    funding_paid_usd: entry.funding_paid_usd,
    close_reason: entry.close_reason,
    signal_snapshot: entry.signal_snapshot || null,
    peak_pnl_pct: entry.peak_pnl_pct ?? null,
  };
  data.performance.unshift(rec);
  data.performance = data.performance.slice(0, MAX_PERF);
  save(data);
  return rec;
}

export function clearPerformance() {
  const data = load();
  data.performance = [];
  save(data);
}

export function getPerformanceSummary() {
  const { performance: perf } = getPerformanceHistory({ limit: 100000 });
  if (!perf.length) return "No closed positions yet.";
  const wins = perf.filter((p) => (p.pnl_pct ?? 0) > 0);
  const totalPnl = perf.reduce((s, p) => s + (p.pnl_usd || 0), 0);
  const avgPct = perf.reduce((s, p) => s + (p.pnl_pct || 0), 0) / perf.length;
  const winRate = Math.round((wins.length / perf.length) * 100);
  return `${perf.length} closed | win rate ${winRate}% | avg PnL ${avgPct.toFixed(2)}% | realized $${Math.round(totalPnl)}`;
}

// ─── Threshold evolution ────────────────────────────────────────────────────
function nudge(current, target) {
  if (current == null || target == null || !Number.isFinite(current) || !Number.isFinite(target)) return current;
  const maxDelta = Math.abs(current) * MAX_CHANGE_PER_STEP;
  const delta = clamp(target - current, -maxDelta, maxDelta);
  return Math.round((current + delta) * 100) / 100;
}

/**
 * Analyze closed positions and nudge futures screening thresholds toward the
 * distribution of winners. Only adjusts after enough samples; bounded per step.
 */
export function evolveThresholds() {
  const { performance: perf } = getPerformanceHistory({ limit: 100000 });
  if (perf.length < 5) {
    return { success: false, reason: `Need 5+ closed positions to evolve (have ${perf.length})` };
  }

  const winners = perf.filter((p) => (p.pnl_pct ?? 0) > 0);
  const losers = perf.filter((p) => (p.pnl_pct ?? 0) < -3);
  const changes = [];

  // 24h volume: raise floor if winners entered at higher volume than current floor.
  // Gated by config.screening.evolveMinVolume — off by default because winner/loser
  // volume distributions overlap, so raising the floor only shrinks the pool.
  if (config.screening.evolveMinVolume) {
    const winnerVols = winners.map((p) => p.signal_snapshot?.volume_24h).filter(Number.isFinite);
    if (winnerVols.length >= 3) {
      const minWinnerVol = Math.min(...winnerVols);
      const before = config.screening.minQuoteVolume24h;
      // Nudge the floor up toward the lowest winner volume; the after > before
      // guard below keeps us from ever lowering it, so target minWinnerVol as-is.
      const after = nudge(before, minWinnerVol);
      if (after > before) {
        config.screening.minQuoteVolume24h = after;
        changes.push({ key: "minQuoteVolume24h", before, after });
      }
    }
  }

  // Funding: if losers clustered on extreme |funding|, tighten maxAbsFundingRate
  const loserFunding = losers.map((p) => Math.abs(p.signal_snapshot?.funding_rate ?? 0)).filter(Number.isFinite);
  if (loserFunding.length >= 3) {
    const maxLoserFunding = Math.max(...loserFunding);
    const before = config.screening.maxAbsFundingRate;
    if (maxLoserFunding > 0 && maxLoserFunding < before) {
      config.screening.maxAbsFundingRate = Math.round(maxLoserFunding * 1e6) / 1e6;
      changes.push({ key: "maxAbsFundingRate", before, after: config.screening.maxAbsFundingRate });
    }
  }

  // Persist to user-config.json
  if (changes.length) {
    try {
      const cfgPath = repoPath("user-config.json");
      const u = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};
      for (const c of changes) u[c.key] = c.after;
      writeJsonAtomic(cfgPath, u);
      reloadScreeningThresholds();
    } catch (e) {
      log("warn", `evolveThresholds persist failed: ${e.message}`);
    }
    addLesson({ text: `Evolved thresholds: ${changes.map((c) => `${c.key} ${c.before}→${c.after}`).join(", ")}`, tags: ["SCREENER"] });
  }

  log("lessons", `Evolved thresholds: ${changes.length} change(s)`);
  return { success: true, changes };
}
