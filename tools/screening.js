/**
 * tools/screening.js — USDT-M perpetual screening.
 * Combined score: TA (Supertrend/RSI/Bollinger) + futures-native (funding,
 * open interest, 24h volume/momentum). Stages signals for the chosen symbols.
 */

import * as exchange from "./exchange.js";
import { getIndicators, suggestLevels } from "./chart-indicators.js";
import { config } from "../config.js";
import { log } from "../logger.js";
import { stageSignals } from "../signal-tracker.js";
import { isBlacklisted } from "../symbol-blacklist.js";
import { isSymbolInCooldown } from "../symbol-memory.js";

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

async function fundingMap() {
  const rows = await exchange.getMarkPrice(); // all symbols
  const map = {};
  for (const r of rows || []) map[r.symbol] = { funding: Number(r.lastFundingRate), mark: Number(r.markPrice) };
  return map;
}

/**
 * RSI score (−12..15), asymmetric plateau. Favors the dip-buy→continuation
 * zone (RSI 25..66 for LONG); penalizes chasing overbought (>66) and applies
 * a falling-knife caution only at extreme oversold (<25). SHORT mirrors via
 * 100 − rsi, i.e. extreme overbought >75 gets the caution.
 */
function rsiScoreFor(side, rsi) {
  if (rsi == null) return 0;
  const r = side === "LONG" ? rsi : 100 - rsi; // orient as if LONG
  let s;
  if (r >= 25 && r <= 66) s = 15;              // dip-buy → continuation: ideal
  else if (r > 66) s = 15 - (r - 66) * 1.2;    // overbought → chase penalty (may go negative)
  else s = 15 - (25 - r) * 0.8;                // extreme oversold (<25) → falling-knife caution
  return clamp(s, -12, 15);
}

/**
 * Score a candidate 0..100. `trend` from Supertrend, `rsi`, `funding`,
 * momentum (24h change), volume. Penalizes extended entries (price stretched
 * past Bollinger band / far from Supertrend line) so the screener stops
 * chasing local extremes. Suggested side derives from Supertrend.
 */
function scoreCandidate({ trend, rsiVal, funding, changePct, quoteVolume, side,
                          close, bbUpper, bbLower, stValue, atr }) {
  // Trend (0..40)
  let trendScore = 0;
  if (trend.breakUp || trend.breakDown) trendScore = 40;
  else if (trend.direction === "bullish" || trend.direction === "bearish") trendScore = 28;

  // RSI (−12..15): asymmetric plateau — see rsiScoreFor
  const rsiScore = rsiScoreFor(side, rsiVal);

  // Momentum aligned (0..10) with blow-off penalty: reward trend, stop
  // rewarding once already pumped hard, then subtract at the extreme.
  const mom = side === "LONG" ? changePct : -changePct;
  let momentumScore = clamp(mom * 1.5, 0, 10);
  if (mom > 12) momentumScore -= (mom - 12) * 0.8;

  // Extension penalty via Bollinger %B (0..−12): stretched past the band
  // (LONG above upper / SHORT below lower) = mean-reversion risk.
  let extPenalty = 0;
  if (close != null && bbUpper != null && bbLower != null && bbUpper > bbLower) {
    const pctB = (close - bbLower) / (bbUpper - bbLower); // 0=lower, 1=upper
    const overshoot = side === "LONG" ? pctB - 0.8 : 0.2 - pctB;
    if (overshoot > 0) extPenalty -= Math.min(overshoot * 40, 12);
  }

  // Distance-to-Supertrend penalty (ATR-normalized): entering far from the
  // trailing stop means a worse fill and a wider adverse move to the flip.
  let distPenalty = 0;
  if (close != null && stValue != null && atr) {
    const distAtr = Math.abs(close - stValue) / atr;
    if (distAtr > 2) distPenalty -= Math.min((distAtr - 2) * 4, 12);
  }

  // Funding favorability (0..10): negative funding favors longs, positive favors shorts
  const fundingPct = (funding || 0) * 100;
  const fundingFavor = side === "LONG" ? -fundingPct : fundingPct;
  const fundingScore = clamp(fundingFavor * 100, 0, 10);

  // Volume (0..10): log scale
  const volumeScore = clamp(Math.log10(Math.max(quoteVolume, 1) / 1e6) * 2, 0, 10);

  const raw = trendScore + rsiScore + momentumScore + fundingScore + volumeScore
            + extPenalty + distPenalty;
  return Math.round((clamp(raw, 0, 90) / 90) * 100);
}

/**
 * Screen the USDT-M universe and return the top candidates by combined score.
 */
export async function getTopCandidates({ limit } = {}) {
  const cfg = config.screening;
  const max = Math.max(1, Number(limit) || cfg.limit || 12);
  const whitelist = config.exchange.symbolWhitelist || [];

  // 1. Universe + volume filter
  const tickersAll = await exchange.get24hrTickers();
  const quote = config.exchange.quoteAsset;
  let universe = (tickersAll || [])
    .filter((t) => t.symbol && t.symbol.endsWith(quote))
    .filter((t) => Number(t.quoteVolume) >= (cfg.minQuoteVolume24h || 0))
    .filter((t) => whitelist.length === 0 || whitelist.includes(t.symbol))
    .filter((t) => !isBlacklisted(t.symbol) && !(cfg.symbolBlacklist || []).includes(t.symbol))
    .filter((t) => !isSymbolInCooldown(t.symbol));

  // Pre-rank by volume, take a working set to deep-evaluate
  universe.sort((a, b) => Number(b.quoteVolume) - Number(a.quoteVolume));
  const working = universe.slice(0, Math.min(max * 4, 40));

  // 2. Funding map (one call)
  const funding = await fundingMap();

  // 3. Deep-evaluate each working symbol (OI + indicators), in parallel batches
  const evaluated = [];
  const BATCH = 8;
  for (let i = 0; i < working.length; i += BATCH) {
    const batch = working.slice(i, i + BATCH);
    const results = await Promise.allSettled(batch.map(async (t) => {
      const fund = funding[t.symbol] || { funding: 0, mark: Number(t.lastPrice) };
      const [oiRes, ind] = await Promise.all([
        exchange.getOpenInterest(t.symbol).catch(() => null),
        getIndicators(t.symbol, { interval: cfg.timeframe }).catch(() => null),
      ]);
      return { ticker: t, funding: fund.funding, mark: fund.mark, oiRes, ind };
    }));
    for (const r of results) {
      if (r.status !== "fulfilled" || !r.value) continue;
      const { ticker, funding: fund, oiRes, ind } = r.value;

      const trend = ind?.latest?.supertrend || { direction: "unknown", breakUp: false, breakDown: false };
      const rsiVal = ind?.latest?.rsi?.value ?? null;

      // requireTrend: skip symbols with no Supertrend direction
      if (cfg.requireTrend && trend.direction !== "bullish" && trend.direction !== "bearish") continue;

      const side = trend.direction === "bearish" ? "SHORT" : "LONG";

      // Funding magnitude filter
      if (cfg.maxAbsFundingRate != null && Math.abs(fund) > cfg.maxAbsFundingRate) continue;

      // Open interest filter
      const oiUsdVal = oiRes ? Number(oiRes.openInterest) * Number(ticker.lastPrice) : 0;
      if (cfg.minOpenInterestUsd != null && oiUsdVal && oiUsdVal < cfg.minOpenInterestUsd) continue;

      const lat = ind?.latest || {};
      const score = scoreCandidate({
        trend, rsiVal, funding: fund,
        changePct: Number(ticker.priceChangePercent),
        quoteVolume: Number(ticker.quoteVolume), side,
        close: lat.candle?.close ?? null,
        bbUpper: lat.bollinger?.upper ?? null,
        bbLower: lat.bollinger?.lower ?? null,
        stValue: lat.supertrend?.value ?? null,
        atr: lat.atr ?? null,
      });

      evaluated.push({
        symbol: ticker.symbol,
        side,
        score,
        last_price: Number(ticker.lastPrice),
        price_change_pct: Number(ticker.priceChangePercent),
        quote_volume_24h: Math.round(Number(ticker.quoteVolume)),
        open_interest_usd: Math.round(oiUsdVal),
        funding_rate: fund,
        funding_rate_pct: Math.round(fund * 10000) / 100,
        rsi: rsiVal,
        supertrend: trend.direction,
        supertrend_break: trend.breakUp || trend.breakDown || null,
        bollinger: ind?.latest?.bollinger || null,
        atr: ind?.latest?.atr ?? null,
        support: ind?.latest?.support ?? null,
        resistance: ind?.latest?.resistance ?? null,
        suggested: suggestLevels({
          side,
          price: Number(ticker.lastPrice),
          atr: ind?.latest?.atr,
          support: ind?.latest?.support,
          resistance: ind?.latest?.resistance,
        }),
      });
    }
  }

  // 4. Sort + cap
  evaluated.sort((a, b) => b.score - a.score);
  const top = evaluated.slice(0, max);

  // 5. Stage signals so open_position can attach entry metrics
  for (const c of top) {
    stageSignals(c.symbol, {
      funding_rate: c.funding_rate, open_interest_usd: c.open_interest_usd,
      volume_24h: c.quote_volume_24h, rsi_14: c.rsi, trend_dir: c.supertrend,
      trend_score: c.supertrend === "bullish" ? 1 : c.supertrend === "bearish" ? -1 : 0,
      momentum_24h: c.price_change_pct,
      signal_score: c.score,
    });
  }

  log("screen", `Screened ${universe.length} symbols → ${evaluated.length} qualified → top ${top.length}`);
  return { total_screened: universe.length, total_qualified: evaluated.length, candidates: top };
}

/**
 * Top 24h movers (gainers + losers) across USDT perps.
 */
export async function scanMovers({ limit } = {}) {
  const max = Math.max(1, Number(limit) || 10);
  const tickersAll = await exchange.get24hrTickers();
  const quote = config.exchange.quoteAsset;
  const list = (tickersAll || [])
    .filter((t) => t.symbol && t.symbol.endsWith(quote))
    .map((t) => ({
      symbol: t.symbol,
      last_price: Number(t.lastPrice),
      price_change_pct: Number(t.priceChangePercent),
      quote_volume_24h: Math.round(Number(t.quoteVolume)),
    }))
    .filter((t) => !isBlacklisted(t.symbol));
  const gainers = [...list].sort((a, b) => b.price_change_pct - a.price_change_pct).slice(0, max);
  const losers = [...list].sort((a, b) => a.price_change_pct - b.price_change_pct).slice(0, max);
  return { gainers, losers };
}

/**
 * Full detail for one symbol: kline indicators + funding + OI + ticker.
 */
export async function getSymbolDetail({ symbol, interval }) {
  const sym = String(symbol || "").trim().toUpperCase();
  const iv = interval || config.screening.timeframe || "15m";
  const [tickerAll, ind, oiRes, mp] = await Promise.all([
    exchange.get24hrTickers(sym).catch(() => null),
    getIndicators(sym, { interval: iv }).catch(() => null),
    exchange.getOpenInterest(sym).catch(() => null),
    exchange.getMarkPrice(sym).catch(() => null),
  ]);
  const ticker = Array.isArray(tickerAll) ? tickerAll[0] : tickerAll;
  const markRow = Array.isArray(mp) ? mp[0] : mp;
  const funding = markRow ? Number(markRow.lastFundingRate) : null;
  const oiUsd = oiRes ? Number(oiRes.openInterest) * Number(ticker?.lastPrice || 0) : 0;

  return {
    success: true,
    symbol: sym,
    interval: iv,
    last_price: ticker ? Number(ticker.lastPrice) : null,
    price_change_pct: ticker ? Number(ticker.priceChangePercent) : null,
    quote_volume_24h: ticker ? Math.round(Number(ticker.quoteVolume)) : null,
    funding_rate: funding,
    funding_rate_pct: funding != null ? Math.round(funding * 10000) / 100 : null,
    open_interest_usd: Math.round(oiUsd),
    rsi: ind?.latest?.rsi?.value ?? null,
    supertrend: ind?.latest?.supertrend?.direction ?? null,
    bollinger: ind?.latest?.bollinger ?? null,
    fibonacci: ind?.latest?.fibonacci?.levels ?? null,
    atr: ind?.latest?.atr ?? null,
    support: ind?.latest?.support ?? null,
    resistance: ind?.latest?.resistance ?? null,
    suggested_levels: {
      LONG: suggestLevels({ side: "LONG", price: Number(ticker?.lastPrice), atr: ind?.latest?.atr, support: ind?.latest?.support, resistance: ind?.latest?.resistance }),
      SHORT: suggestLevels({ side: "SHORT", price: Number(ticker?.lastPrice), atr: ind?.latest?.atr, support: ind?.latest?.support, resistance: ind?.latest?.resistance }),
    },
    next_funding_time: markRow?.nextFundingTime ?? null,
  };
}
