/**
 * tools/chart-indicators.js — TA indicators computed locally from Binance klines.
 *
 * Computes RSI, Bollinger Bands, Supertrend (ATR), and Fibonacci retracement
 * levels, then evaluates named entry/exit presets. The preset evaluation logic
 * is domain-agnostic; we only produce the same signal-summary payload shape so
 * presets work identically to the upstream Meridian version.
 */

import { config } from "../src/core/config.js";
import { log } from "../src/core/logger.js";
import { getKlinesOHLCV } from "./exchange.js";

// ─── Indicator math ──────────────────────────────────────────────────────────

function rsi(closes, length = 14) {
  if (!Array.isArray(closes) || closes.length < length + 1) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gains += d; else losses -= d;
  }
  let avgGain = gains / length;
  let avgLoss = losses / length;
  for (let i = length + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    const gain = d > 0 ? d : 0;
    const loss = d < 0 ? -d : 0;
    avgGain = (avgGain * (length - 1) + gain) / length;
    avgLoss = (avgLoss * (length - 1) + loss) / length;
  }
  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  return Math.round((100 - 100 / (1 + rs)) * 100) / 100;
}

function bollinger(closes, period = 20, mult = 2) {
  if (!Array.isArray(closes) || closes.length < period) return null;
  const slice = closes.slice(-period);
  const mean = slice.reduce((s, v) => s + v, 0) / period;
  const variance = slice.reduce((s, v) => s + (v - mean) ** 2, 0) / period;
  const sd = Math.sqrt(variance);
  return {
    middle: Math.round(mean * 1e8) / 1e8,
    upper: Math.round((mean + mult * sd) * 1e8) / 1e8,
    lower: Math.round((mean - mult * sd) * 1e8) / 1e8,
  };
}

function atrSeries(highs, lows, closes, period = 10) {
  const n = closes.length;
  const tr = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    tr[i] = Math.max(
      highs[i] - lows[i],
      Math.abs(highs[i] - closes[i - 1]),
      Math.abs(lows[i] - closes[i - 1]),
    );
  }
  const out = new Array(n).fill(null);
  if (n <= period) return out;
  let a = 0;
  for (let i = 1; i <= period; i++) a += tr[i];
  a /= period;
  out[period] = a;
  for (let i = period + 1; i < n; i++) {
    a = (a * (period - 1) + tr[i]) / period;
    out[i] = a;
  }
  return out;
}

function supertrend(highs, lows, closes, period = 10, mult = 3) {
  const n = closes.length;
  if (n < period + 2) return null;
  const atr = atrSeries(highs, lows, closes, period);

  let prevUpper = null, prevLower = null, prevST = null, prevDir = null;
  let curST = null, curDir = null;
  const dirSeries = [];

  for (let i = 0; i < n; i++) {
    if (atr[i] == null) { dirSeries.push(null); continue; }
    const mid = (highs[i] + lows[i]) / 2;
    const basicUpper = mid + mult * atr[i];
    const basicLower = mid - mult * atr[i];

    const finalUpper = prevUpper == null
      ? basicUpper
      : (basicUpper < prevUpper || closes[i - 1] > prevUpper ? basicUpper : prevUpper);
    const finalLower = prevLower == null
      ? basicLower
      : (basicLower > prevLower || closes[i - 1] < prevLower ? basicLower : prevLower);

    if (prevST == null) {
      curDir = closes[i] <= finalUpper ? "bearish" : "bullish";
    } else if (prevST === prevUpper) { // previously bearish band
      curDir = closes[i] > finalUpper ? "bullish" : "bearish";
    } else { // previously bullish band
      curDir = closes[i] < finalLower ? "bearish" : "bullish";
    }
    curST = curDir === "bullish" ? finalLower : finalUpper;

    dirSeries.push(curDir);
    prevUpper = finalUpper;
    prevLower = finalLower;
    prevST = curST;
    prevDir = curDir;
  }

  const lastDir = curDir || "unknown";
  const lastValue = curST;
  const prevDirForBreak = dirSeries[dirSeries.length - 2];
  return {
    value: lastValue != null ? Math.round(lastValue * 1e8) / 1e8 : null,
    direction: lastDir,
    breakUp: lastDir === "bullish" && prevDirForBreak === "bearish",
    breakDown: lastDir === "bearish" && prevDirForBreak === "bullish",
  };
}

function fibonacci(highs, lows, lookback = 60) {
  const h = highs.slice(-lookback);
  const l = lows.slice(-lookback);
  if (!h.length || !l.length) return {};
  const high = Math.max(...h);
  const low = Math.min(...l);
  const diff = high - low;
  return {
    "0.500": Math.round((high - 0.5 * diff) * 1e8) / 1e8,
    "0.618": Math.round((high - 0.618 * diff) * 1e8) / 1e8,
    "0.786": Math.round((high - 0.786 * diff) * 1e8) / 1e8,
  };
}

/**
 * Compute the signal-summary payload from an OHLCV array.
 * Shape matches the upstream chart-indicators service so evaluatePreset works.
 */
export function computeIndicators(candles, { rsiLength = 14 } = {}) {
  if (!Array.isArray(candles) || candles.length < 25) return null;
  const closes = candles.map((c) => c.close);
  const highs = candles.map((c) => c.high);
  const lows = candles.map((c) => c.low);
  const last = candles[candles.length - 1];
  const prev = candles[candles.length - 2] || {};
  const st = supertrend(highs, lows, closes, 10, 3);
  const bb = bollinger(closes, 20, 2);
  const fib = fibonacci(highs, lows, 60);

  // ATR (volatility) + structural support/resistance (recent swing low/high)
  const atrArr = atrSeries(highs, lows, closes, 14);
  const atrVal = [...atrArr].reverse().find((v) => v != null) ?? null;
  const look = Math.min(60, highs.length);
  const support = look ? Math.min(...lows.slice(-look)) : null;
  const resistance = look ? Math.max(...highs.slice(-look)) : null;

  return {
    latest: {
      candle: { close: last.close, high: last.high, low: last.low, time: last.time },
      previousCandle: { close: prev.close ?? null },
      rsi: { value: rsi(closes, rsiLength) },
      bollinger: bb || { lower: null, middle: null, upper: null },
      supertrend: st || { value: null, direction: "unknown" },
      fibonacci: { levels: fib },
      atr: atrVal,
      support,
      resistance,
      states: { supertrendBreakUp: !!st?.breakUp, supertrendBreakDown: !!st?.breakDown },
    },
  };
}

/** Fetch klines for a symbol + interval and return the computed indicator payload. */
export async function getIndicators(symbol, { interval, candles, rsiLength } = {}) {
  const iv = interval || config.indicators.interval || config.screening.timeframe || "15m";
  const limit = candles || config.indicators.candles || 200;
  const ohlcv = await getKlinesOHLCV({ symbol, interval: iv, limit });
  return computeIndicators(ohlcv, { rsiLength: rsiLength || config.indicators.rsiLength || 14 });
}

const r8 = (x) => Math.round(Number(x || 0) * 1e8) / 1e8;

/**
 * Suggest technical SL/TP from ATR (volatility), clamped to recent support/resistance.
 * LONG: SL just below support; SHORT: SL just above resistance. Targets ~2:1 reward/risk.
 * Returns absolute prices + percentages, or null if inputs missing.
 */
export function suggestLevels({ side, price, atr, support, resistance }) {
  if (!price || !atr || atr <= 0) return null;
  const slDist = 1.5 * atr;
  const tpDist = 3.0 * atr; // 2:1 RR vs a 1.5×ATR stop
  let sl, tp;
  if (side === "SHORT") {
    sl = price + slDist;
    if (resistance && resistance > price && resistance < sl) sl = resistance + 0.2 * atr; // just above resistance
    tp = price - tpDist;
  } else {
    sl = price - slDist;
    if (support && support < price && support > sl) sl = support - 0.2 * atr; // just below support
    tp = price + tpDist;
  }
  const slPct = Math.abs((sl - price) / price) * 100;
  const tpPct = Math.abs((tp - price) / price) * 100;
  return {
    sl_price: r8(sl),
    tp_price: r8(tp),
    sl_pct: Math.round(slPct * 100) / 100,
    tp_pct: Math.round(tpPct * 100) / 100,
    rr: slPct > 0 ? Math.round((tpPct / slPct) * 100) / 100 : null,
    atr: r8(atr),
  };
}

// ─── Preset evaluation (domain-agnostic) ─────────────────────────────────────

function buildSignalSummary(payload) {
  const latest = payload?.latest || {};
  const candle = latest?.candle || {};
  const previousCandle = latest?.previousCandle || {};
  const rsiVal = latest?.rsi?.value ?? null;
  const bollinger = latest?.bollinger || {};
  const supertrendVal = latest?.supertrend || {};
  const fibonacciLevels = latest?.fibonacci?.levels || {};
  return {
    close: candle.close ?? null,
    previousClose: previousCandle.close ?? null,
    rsi: rsiVal,
    lowerBand: bollinger.lower ?? null,
    middleBand: bollinger.middle ?? null,
    upperBand: bollinger.upper ?? null,
    supertrendValue: supertrendVal.value ?? null,
    supertrendDirection: String(supertrendVal.direction || "unknown"),
    supertrendBreakUp: !!latest?.states?.supertrendBreakUp,
    supertrendBreakDown: !!latest?.states?.supertrendBreakDown,
    fib50: fibonacciLevels["0.500"] ?? null,
    fib618: fibonacciLevels["0.618"] ?? null,
    fib786: fibonacciLevels["0.786"] ?? null,
  };
}

export function evaluatePreset(side, preset, payload) {
  const summary = buildSignalSummary(payload);
  const oversold = Number(config.indicators.rsiOversold ?? 35);
  const overbought = Number(config.indicators.rsiOverbought ?? 70);
  const close = summary.close;
  const previousClose = summary.previousClose;
  const lowerBand = summary.lowerBand;
  const upperBand = summary.upperBand;
  const rsiVal = summary.rsi;
  const isBullish = summary.supertrendDirection === "bullish";
  const isBearish = summary.supertrendDirection === "bearish";
  const crossedUp = (level) =>
    level != null && close != null && previousClose != null && previousClose < level && close >= level;
  const crossedDown = (level) =>
    level != null && close != null && previousClose != null && previousClose > level && close <= level;

  switch (preset) {
    case "supertrend_break":
      return side === "entry"
        ? { confirmed: summary.supertrendBreakUp || (isBullish && close != null && summary.supertrendValue != null && close >= summary.supertrendValue), reason: summary.supertrendBreakUp ? "Supertrend flipped bullish" : "Price above bullish Supertrend", signal: summary }
        : { confirmed: summary.supertrendBreakDown || (isBearish && close != null && summary.supertrendValue != null && close <= summary.supertrendValue), reason: summary.supertrendBreakDown ? "Supertrend flipped bearish" : "Price below bearish Supertrend", signal: summary };
    case "rsi_reversal":
      return side === "entry"
        ? { confirmed: rsiVal != null && rsiVal <= oversold, reason: `RSI ${rsiVal ?? "n/a"} <= oversold ${oversold}`, signal: summary }
        : { confirmed: rsiVal != null && rsiVal >= overbought, reason: `RSI ${rsiVal ?? "n/a"} >= overbought ${overbought}`, signal: summary };
    case "bollinger_reversion":
      return side === "entry"
        ? { confirmed: close != null && lowerBand != null && close <= lowerBand, reason: `Close ${close ?? "n/a"} <= lower band ${lowerBand ?? "n/a"}`, signal: summary }
        : { confirmed: close != null && upperBand != null && close >= upperBand, reason: `Close ${close ?? "n/a"} >= upper band ${upperBand ?? "n/a"}`, signal: summary };
    case "rsi_plus_supertrend":
      return side === "entry"
        ? { confirmed: rsiVal != null && rsiVal <= oversold && (summary.supertrendBreakUp || isBullish), reason: "RSI oversold with bullish Supertrend context", signal: summary }
        : { confirmed: rsiVal != null && rsiVal >= overbought && (summary.supertrendBreakDown || isBearish), reason: "RSI overbought with bearish Supertrend context", signal: summary };
    case "supertrend_or_rsi":
      return side === "entry"
        ? { confirmed: summary.supertrendBreakUp || (isBullish && close != null && summary.supertrendValue != null && close >= summary.supertrendValue) || (rsiVal != null && rsiVal <= oversold), reason: "Supertrend bullish confirmation or RSI oversold", signal: summary }
        : { confirmed: summary.supertrendBreakDown || (isBearish && close != null && summary.supertrendValue != null && close <= summary.supertrendValue) || (rsiVal != null && rsiVal >= overbought), reason: "Supertrend bearish confirmation or RSI overbought", signal: summary };
    case "bb_plus_rsi":
      return side === "entry"
        ? { confirmed: close != null && lowerBand != null && close <= lowerBand && rsiVal != null && rsiVal <= oversold, reason: "Close at/below lower band with RSI oversold", signal: summary }
        : { confirmed: close != null && upperBand != null && close >= upperBand && rsiVal != null && rsiVal >= overbought, reason: "Close at/above upper band with RSI overbought", signal: summary };
    case "fibo_reclaim":
      return side === "entry"
        ? { confirmed: crossedUp(summary.fib618) || crossedUp(summary.fib50) || crossedUp(summary.fib786), reason: "Price reclaimed a key Fibonacci level", signal: summary }
        : { confirmed: crossedUp(summary.fib618) || crossedUp(summary.fib50), reason: "Price reclaimed a key Fibonacci level upward", signal: summary };
    case "fibo_reject":
      return side === "entry"
        ? { confirmed: crossedDown(summary.fib618) || crossedDown(summary.fib50), reason: "Price rejected from a key Fibonacci level", signal: summary }
        : { confirmed: crossedDown(summary.fib618) || crossedDown(summary.fib50) || crossedDown(summary.fib786), reason: "Price rejected below a key Fibonacci level", signal: summary };
    default:
      return { confirmed: false, reason: `Unknown preset ${preset}`, signal: summary };
  }
}

/**
 * Confirm a preset for a symbol across one or more intervals (computed locally).
 * side: "entry" (long bias) | "exit".
 */
export async function confirmIndicatorPreset({
  symbol,
  side,
  preset = side === "entry" ? config.indicators.entryPreset : config.indicators.exitPreset,
  intervals = [config.indicators.interval || "15m"],
} = {}) {
  if (!config.indicators.enabled || !symbol || !preset) {
    return { enabled: false, confirmed: true, reason: "Indicators disabled or not configured", intervals: [] };
  }
  const targets = (Array.isArray(intervals) ? intervals : [intervals]).filter(Boolean);
  if (targets.length === 0) {
    return { enabled: false, confirmed: true, reason: "No indicator intervals configured", intervals: [] };
  }

  const results = [];
  for (const interval of targets) {
    try {
      const payload = await getIndicators(symbol, { interval });
      if (!payload) {
        results.push({ interval, ok: false, confirmed: null, reason: "Insufficient klines", signal: null, latest: null });
        continue;
      }
      const evaluation = evaluatePreset(side, preset, payload);
      results.push({ interval, ok: true, confirmed: !!evaluation.confirmed, reason: evaluation.reason, signal: evaluation.signal, latest: payload.latest });
    } catch (error) {
      log("indicators_warn", `Indicator compute failed for ${symbol} ${interval}: ${error.message}`);
      results.push({ interval, ok: false, confirmed: null, reason: error.message, signal: null, latest: null });
    }
  }

  const successful = results.filter((e) => e.ok);
  if (successful.length === 0) {
    return { enabled: true, confirmed: true, skipped: true, preset, side, reason: "Indicator computation failed; falling back to existing logic", intervals: results };
  }
  const requireAll = !!config.indicators.requireAllIntervals;
  const confirmed = requireAll ? successful.every((e) => e.confirmed) : successful.some((e) => e.confirmed);
  return {
    enabled: true, confirmed, skipped: false, preset, side, requireAllIntervals: requireAll,
    reason: confirmed
      ? `${preset} confirmed on ${successful.filter((e) => e.confirmed).map((e) => e.interval).join(", ")}`
      : `${preset} not confirmed on ${successful.map((e) => e.interval).join(", ")}`,
    intervals: results,
  };
}
