/**
 * tools/market.js — Read-only market-data wrappers for Binance Futures.
 * Funding rate, open interest, mark price, 24h tickers.
 */

import * as exchange from "./exchange.js";
import { config } from "../src/core/config.js";

function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }

export async function getMarkPrice({ symbol }) {
  const rows = await exchange.getMarkPrice(symbol);
  const r = Array.isArray(rows) ? rows[0] : rows;
  if (!r) return { success: false, error: `No mark price for ${symbol}` };
  return {
    success: true,
    symbol: r.symbol,
    mark_price: Number(r.markPrice),
    index_price: Number(r.indexPrice),
    last_funding_rate: Number(r.lastFundingRate),
    next_funding_time: r.nextFundingTime,
  };
}

export async function getFundingRate({ symbol }) {
  const mp = await getMarkPrice({ symbol });
  if (!mp.success) return mp;
  return {
    success: true,
    symbol: mp.symbol,
    funding_rate: mp.last_funding_rate,
    funding_rate_pct: round2(mp.last_funding_rate * 100),
    next_funding_time: mp.next_funding_time,
    annualized_pct: round2(mp.last_funding_rate * 100 * 3 * 365),
  };
}

export async function getOpenInterest({ symbol }) {
  const [oi, mp] = await Promise.all([
    exchange.getOpenInterest(symbol),
    exchange.getMarkPrice(symbol),
  ]);
  const markRow = Array.isArray(mp) ? mp[0] : mp;
  const base = Number(oi?.openInterest || 0);
  const price = Number(markRow?.markPrice || 0);
  const oiUsd = base * price;
  return {
    success: true,
    symbol: oi?.symbol || symbol,
    open_interest_base: base,
    mark_price: price,
    open_interest_usd: round2(oiUsd),
  };
}

export async function get24hrTickers() {
  const rows = await exchange.get24hrTickers();
  const quote = config.exchange.quoteAsset;
  const tickers = (Array.isArray(rows) ? rows : [])
    .filter((t) => t.symbol && t.symbol.endsWith(quote))
    .map((t) => ({
      symbol: t.symbol,
      last_price: Number(t.lastPrice),
      price_change_pct: Number(t.priceChangePercent),
      quote_volume_24h: Number(t.quoteVolume),
      volume_24h: Number(t.volume),
      high_24h: Number(t.highPrice),
      low_24h: Number(t.lowPrice),
    }));
  return { total: tickers.length, tickers };
}
