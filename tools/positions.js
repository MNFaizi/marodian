/**
 * tools/positions.js — Open positions, per-position PnL, open orders.
 * All reads against Binance Futures (signed). Position direction derived from
 * the signed positionAmt (one-way mode). Notional in the quote asset (USDT).
 */

import * as exchange from "./exchange.js";
import { config } from "../src/core/config.js";
import { isPaperMode, getOpenPositionsMarked } from "../src/trading/paper-trading.js";

function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }

function mapPosition(r) {
  const amt = Number(r.positionAmt);
  const entry = Number(r.entryPrice);
  const mark = Number(r.markPrice);
  const liq = Number(r.liquidationPrice);
  const sl = Number(r.stopLoss); // 0 when no resting SL on the position
  const tp = Number(r.takeProfit); // 0 when no resting TP on the position
  const unPnl = Number(r.unRealizedProfit);
  const leverage = Number(r.leverage);
  const margin = Number(r.isolatedMargin) || Number(r.positionInitialMargin) || 0;
  const side = amt > 0 ? "LONG" : "SHORT";
  const notional = Math.abs(amt) * mark;
  const pnlPct = margin > 0 ? (unPnl / margin) * 100 : 0;
  const liqDistancePct = mark > 0 && liq > 0 ? (Math.abs(mark - liq) / mark) * 100 : null;
  return {
    symbol: r.symbol,
    positionSide: r.positionSide,
    side,
    quantity: round2(amt),
    entry_price: entry,
    mark_price: mark,
    liquidation_price: liq,
    stop_loss_price: sl > 0 ? round2(sl) : null,
    take_profit_price: tp > 0 ? round2(tp) : null,
    liquidation_distance_pct: liqDistancePct != null ? round2(liqDistancePct) : null,
    leverage,
    margin_type: r.marginType, // isolated | cross
    margin: round2(margin),
    notional_usd: round2(notional),
    unrealized_pnl_usd: round2(unPnl),
    pnl_pct: round2(pnlPct),
  };
}

/** List all open positions (positionAmt != 0). Optionally filter to a symbol. */
export async function getMyPositions({ symbol } = {}) {
  if (isPaperMode()) {
    const all = await getOpenPositionsMarked();
    const positions = symbol ? all.positions.filter((p) => p.symbol === symbol.toUpperCase()) : all.positions;
    return { wallet: "paper", total_positions: positions.length, positions };
  }
  const rows = await exchange.getPositionRisk(symbol);
  const open = (Array.isArray(rows) ? rows : []).filter((r) => Number(r.positionAmt) !== 0);
  const positions = open.map(mapPosition);
  return { wallet: `${exchange.getActiveExchangeId()}-futures`, total_positions: positions.length, positions };
}

/** Detailed PnL for a single position: live metrics + recent funding income. */
export async function getPositionPnl({ symbol }) {
  if (isPaperMode()) {
    const { positions } = await getOpenPositionsMarked();
    const pos = positions.find((p) => p.symbol === String(symbol).toUpperCase());
    if (!pos) return { success: false, error: `No open position for ${symbol}` };
    return { success: true, ...pos, funding_rate: null, next_funding_time: null, recent_funding_usd: 0, funding_events: [] };
  }
  const [posRows, markRows, income] = await Promise.all([
    exchange.getPositionRisk(symbol),
    exchange.getMarkPrice(symbol),
    exchange.getIncome({ symbol, incomeType: "FUNDING_FEE", limit: 10 }).catch(() => []),
  ]);
  const row = (Array.isArray(posRows) ? posRows : []).find((r) => Number(r.positionAmt) !== 0);
  if (!row) return { success: false, error: `No open position for ${symbol}` };

  const mp = Array.isArray(markRows) ? markRows[0] : markRows;
  const pos = mapPosition(row);
  const recentFunding = (Array.isArray(income) ? income : []).map((i) => ({
    time: i.time,
    income: Number(i.income),
    asset: i.asset,
  }));
  const fundingPaid = recentFunding.reduce((s, f) => s + f.income, 0);

  return {
    success: true,
    ...pos,
    funding_rate: mp ? Number(mp.lastFundingRate) : null,
    next_funding_time: mp ? mp.nextFundingTime : null,
    recent_funding_usd: round2(fundingPaid),
    funding_events: recentFunding,
  };
}

/** List open conditional orders (TP/SL) for a symbol or all. */
export async function getOpenOrders({ symbol } = {}) {
  const rows = await exchange.getOpenOrders(symbol);
  const orders = (Array.isArray(rows) ? rows : []).map((o) => ({
    orderId: o.orderId,
    symbol: o.symbol,
    side: o.side,
    type: o.type,
    stopPrice: o.stopPrice ? Number(o.stopPrice) : null,
    price: o.price ? Number(o.price) : null,
    quantity: Number(o.origQty),
    reduceOnly: o.reduceOnly,
    status: o.status,
    time: o.time,
  }));
  return { total: orders.length, orders };
}
