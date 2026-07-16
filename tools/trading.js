/**
 * tools/trading.js — Order-execution tools for Binance USDT-M Futures.
 *
 * ALL write actions are DRY_RUN-gated: when config.dryRun is true, no exchange
 * order is placed and a { dry_run, would_execute } payload is returned. Real
 * execution only happens when dryRun === false.
 *
 * One-way position mode assumed (positionSide BOTH, direction via order side).
 * Quantity/price rounded to the symbol's LOT_SIZE / PRICE_FILTER steps.
 */

import * as exchange from "./exchange.js";
import { getMyPositions } from "./positions.js";
import { getWalletBalances } from "./wallet.js";
import { config, computePositionNotional } from "../src/core/config.js";
import { log } from "../src/core/logger.js";
import { trackPosition, recordClose } from "../src/core/state.js";
import { getAndClearStagedSignals } from "../src/strategy/signal-tracker.js";
import { open as paperOpen, close as paperClose, setPositionFields as paperSetFields } from "../src/trading/paper-trading.js";

// ─── Symbol filter cache (lot size / tick size / min notional) ───────────────
let _filtersCache = null;

async function loadFilters() {
  if (_filtersCache) return;
  const info = await exchange.getExchangeInfo();
  _filtersCache = {};
  for (const s of info.symbols || []) {
    const lot = (s.filters || []).find((f) => f.filterType === "LOT_SIZE");
    const tick = (s.filters || []).find((f) => f.filterType === "PRICE_FILTER");
    const minNot = (s.filters || []).find((f) => f.filterType === "MIN_NOTIONAL");
    _filtersCache[s.symbol] = {
      stepSize: lot ? Number(lot.stepSize) : 0.001,
      tickSize: tick ? Number(tick.tickSize) : 0.01,
      minQty: lot ? Number(lot.minQty) : 0,
      minNotional: minNot ? Number(minNot.notional) : 5,
      pricePrecision: s.pricePrecision ?? 2,
      qtyPrecision: s.quantityPrecision ?? 3,
    };
  }
}

async function getFilters(symbol) {
  await loadFilters();
  return _filtersCache[symbol] || { stepSize: 0.001, tickSize: 0.01, minQty: 0, minNotional: 5, pricePrecision: 2, qtyPrecision: 3 };
}

function roundToStep(value, step) {
  if (!step || step <= 0) return value;
  const decimals = Math.max(0, Math.round(-Math.log10(step)));
  return Number(Number(value).toFixed(decimals));
}

function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Pull the ACTUAL realized PnL of the just-closed position from the exchange.
 * Bybit's closed-pnl row can lag the fill by ~1s, so we retry a few times and
 * narrow by orderId (or by sinceMs as a fallback). Prefers a real trade-close
 * (execType "Trade") over accounting rows. Returns { match, diag } — match is the
 * row or null; diag records whether orderId actually matched (attribution probe).
 */
async function fetchRealizedPnl(symbol, orderId, sinceMs) {
  // DIAGNOSTIC: track whether the matched row actually corresponds to the close
  // order, so we can tell bad attribution (orderId fell back to the newest row)
  // from a real adverse fill. `diag` rides alongside the match for close_diag.
  const diag = {
    order_id_passed: orderId != null ? String(orderId) : null,
    attempts: 0,
    order_id_matched: false,
    list_count: 0,
    candidates_count: 0,
    exec_types: [],
  };
  // Poll until Bybit indexes THIS close's row. Demo closed-pnl can lag 10-30s; giving
  // up early falls back to the mark-price snapshot, which excludes fill slippage and
  // understates stop-losses. ~25s budget; the snapshot is only a last resort.
  const MAX_ATTEMPTS = 10;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    diag.attempts = attempt + 1;
    try {
      const { list } = await exchange.getClosedPnl({ symbol, limit: 8, sinceMs, orderId });
      const all = list || [];
      diag.list_count = all.length;
      diag.exec_types = [...new Set(all.map((r) => r.execType).filter(Boolean))];
      const candidates = all.filter((r) => !r.execType || r.execType === "Trade");
      diag.candidates_count = candidates.length;
      if (orderId != null) diag.order_id_matched = candidates.some((r) => r.orderId === String(orderId));
      // HARD REQUIREMENT: when we know the close orderId, accept ONLY the row whose
      // orderId matches it. Bybit's /v5/position/closed-pnl lags the fill, so an early
      // attempt can return unrelated recent closes for the symbol — returning those
      // attributes ANOTHER trade's PnL to this close (the recorded-PnL bug). Wait for
      // THIS order's row; if it never appears, return null so the caller falls back to
      // the pre-close unrealized snapshot instead of a random unrelated close.
      const match = orderId != null
        ? candidates.find((r) => r.orderId === String(orderId))
        : (candidates[0] ?? null);
      if (match) return { match, diag };
    } catch (e) {
      diag.error = e.message;
      log("warn", `getClosedPnl attempt ${attempt + 1}/${MAX_ATTEMPTS} for ${symbol} failed: ${e.message}`);
    }
    if (attempt < MAX_ATTEMPTS - 1) await sleep(Math.min(3000, 1000 + attempt * 500));
  }
  log("warn", `fetchRealizedPnl: no closed-pnl row matched orderId ${orderId} for ${symbol} after ${diag.attempts} attempt(s) — using pre-close snapshot`);
  return { match: null, diag };
}

async function currentPrice(symbol) {
  const mp = await exchange.getMarkPrice(symbol);
  const row = Array.isArray(mp) ? mp[0] : mp;
  return Number(row?.markPrice);
}

async function currentPosition(symbol) {
  const { positions } = await getMyPositions({ symbol });
  return positions[0] || null;
}

// ─── Open position ───────────────────────────────────────────────────────────
/**
 * Open a market position. notional_usd is the position size (qty × price);
 * leverage only affects required margin. Server-side SL placed when live and
 * serverSideStopLoss is enabled.
 */
export async function openPosition({
  symbol,
  side,
  leverage,
  notional_usd,
  take_profit_pct,
  stop_loss_pct,
  strategy,
}) {
  const sym = String(symbol || "").trim().toUpperCase();
  if (!sym) return { success: false, error: "symbol required" };
  if (side !== "LONG" && side !== "SHORT") return { success: false, error: "side must be LONG or SHORT" };

  let lev = Math.min(Math.round(Number(leverage) || config.risk.defaultLeverage), config.risk.maxLeverage);
  let notional = Number(notional_usd);
  // No explicit size (CLI path, or LLM omitted it) → size from the risk budget.
  // Executor path already injects notional_usd + leverage, so this is skipped there.
  if (!Number.isFinite(notional) || notional <= 0) {
    const bal = await getWalletBalances().catch(() => null);
    const sized = computePositionNotional(bal?.margin_balance_usd ?? 0, lev);
    notional = sized.notional;
    lev = sized.leverage;
  }
  const tpPct = take_profit_pct != null ? Number(take_profit_pct) : null;
  const slPct = stop_loss_pct != null ? Number(stop_loss_pct) : Math.abs(config.management.stopLossPct);

  const filters = await getFilters(sym);
  const price = await currentPrice(sym);
  if (!price || !Number.isFinite(price)) return { success: false, error: `Could not fetch mark price for ${sym}` };

  const rawQty = notional / price;
  let qty = roundToStep(rawQty, filters.stepSize);
  // Below the exchange's minimum contract size: rather than dropping the signal,
  // bump qty up to the minimum contract limit and proceed (e.g. the configured
  // notional buys less than 1 contract of the symbol). actualNotional reflects
  // the real opened size so the ledger / tracking stays accurate.
  let actualNotional = notional;
  if (filters.minQty > 0 && qty < filters.minQty) {
    qty = roundToStep(filters.minQty, filters.stepSize);
    actualNotional = qty * price;
    log("warn", `${sym}: qty ${rawQty} below min ${filters.minQty} contract limit — bumped to ${qty} (≈${actualNotional.toFixed(2)} USD, was ${notional.toFixed(2)} USD)`);
  }

  // SL/TP absolute prices from entry (treat pct as positive magnitudes)
  const slPrice = side === "LONG" ? price * (1 - slPct / 100) : price * (1 + slPct / 100);
  const tpPrice = tpPct != null ? (side === "LONG" ? price * (1 + tpPct / 100) : price * (1 - tpPct / 100)) : null;

  if (config.tradeMode === "paper") {
    // Virtual open on the paper ledger; entry = REAL mainnet mark price.
    let fundingRate = null;
    try { const mp = await exchange.getMarkPrice(sym); const row = Array.isArray(mp) ? mp[0] : mp; fundingRate = Number(row?.lastFundingRate); } catch { /* funding optional */ }
    const result = paperOpen({
      symbol: sym, side, leverage: lev,
      notional_usd: Math.round(actualNotional * 100) / 100,
      entry_price: price, quantity: qty,
      stop_loss_price: roundToStep(slPrice, filters.tickSize),
      take_profit_price: tpPrice != null ? roundToStep(tpPrice, filters.tickSize) : null,
      funding_rate: fundingRate,
    });
    if (!result.success) return result;
    trackPosition({
      symbol: sym, side, leverage: lev, margin_type: config.risk.marginType,
      entry_price: price, quantity: qty, notional_usd: Math.round(actualNotional * 100) / 100,
      liquidation_price: result.liquidation_price, funding_rate_at_entry: fundingRate,
      take_profit_price: tpPrice != null ? roundToStep(tpPrice, filters.tickSize) : null,
      stop_loss_price: roundToStep(slPrice, filters.tickSize),
      signal_snapshot: getAndClearStagedSignals(sym),
    });
    return {
      success: true, paper: true, symbol: sym, side, leverage: lev, quantity: qty,
      entry_price: price, notional_usd: Math.round(actualNotional * 100) / 100,
      stop_loss_price: roundToStep(slPrice, filters.tickSize),
      take_profit_price: tpPrice != null ? roundToStep(tpPrice, filters.tickSize) : null,
      liquidation_price: result.liquidation_price,
      virtual_balance_usd: result.balance_usd,
      message: "PAPER — simulated open on virtual ledger at real mark price.",
    };
  }

  // ── Live execution ──
  try {
    await exchange.setLeverage({ symbol: sym, leverage: lev });
    try {
      await exchange.setMarginType({ symbol: sym, marginType: config.risk.marginType, leverage: lev });
    } catch (e) {
      // Only the idempotent "already at target margin type" case is safe to ignore
      // (Binance -4046, or Bybit's equivalent "no need / not modified"). Any other
      // error means the switch failed and the order below opens on the OLD margin
      // type — surface it so the position isn't silently cross instead of isolated.
      const msg = String(e?.message || "");
      const benign = e?.binanceCode === -4046 || /no need to change|already|not modified|unchanged|-4046/i.test(msg);
      if (!benign) log("warn", `setMarginType failed for ${sym} → ${config.risk.marginType}: ${msg} (opening on existing margin type)`);
    }

    const orderSide = side === "SHORT" ? "SELL" : "BUY";
    const order = await exchange.newOrder({
      symbol: sym,
      side: orderSide,
      type: "MARKET",
      quantity: qty,
      positionSide: "BOTH",
    });

    // Server-side stop loss (protects the position if the agent goes down).
    // Testnet doesn't support conditional (STOP_MARKET) orders on /fapi/v1/order
    // (-4120 "Order type not supported"), so skip it there — the client-side exit
    // poller enforces the stop loss every few seconds while the agent runs.
    let slOrder = null;
    if (config.risk.serverSideStopLoss) {
      if (config.exchange.id === "binance" && config.exchange.testnet) {
        log("warn", `Server-side SL skipped for ${sym} (Binance testnet has no conditional orders); exit poller covers stop-loss`);
      } else {
        try {
          slOrder = await exchange.newOrder({
            symbol: sym,
            side: side === "LONG" ? "SELL" : "BUY",
            type: "STOP_MARKET",
            stopPrice: roundToStep(slPrice, filters.tickSize),
            closePosition: true,
            positionSide: "BOTH",
          });
        } catch (e) {
          log("error", `SL order failed for ${sym}: ${e.message}`);
        }
      }
    }

    // Server-side take-profit (opt-in via config.risk.serverSideTakeProfit). Like the
    // SL, it's a mark-triggered safety net — NOT a replacement for the poller/trailing.
    // It sits at the LLM's technical TP level (tpPrice), so if price hits that target
    // while the poller lags or the agent is down, the close fills instantly (Bybit
    // fires it in-engine) instead of ~5-10s late. Reconciliation already attributes
    // the fill as TAKE_PROFIT via attributeServerSideClose (exit ≈ take_profit_price).
    // Skipped when the LLM omitted a TP (tpPrice null) — the poller still covers it.
    // NOTE: this is a HARD CEILING — it caps upside at tpPrice and fires before
    // trailing arms if tpPrice is below the trailing trigger.
    let tpOrder = null;
    if (config.risk.serverSideTakeProfit && tpPrice != null) {
      if (config.exchange.id === "binance" && config.exchange.testnet) {
        log("warn", `Server-side TP skipped for ${sym} (Binance testnet has no conditional orders); exit poller covers take-profit`);
      } else {
        try {
          tpOrder = await exchange.newOrder({
            symbol: sym,
            side: side === "LONG" ? "SELL" : "BUY",
            type: "TAKE_PROFIT_MARKET",
            stopPrice: roundToStep(tpPrice, filters.tickSize),
            closePosition: true,
            positionSide: "BOTH",
          });
        } catch (e) {
          log("error", `TP order failed for ${sym}: ${e.message}`);
        }
      }
    }

    // Record the ACTUAL margin mode from the exchange, not the config value — the
    // switch above can fail (and used to silently fall back to cross), so the ledger
    // must reflect what the position really opened as.
    let actualMarginType = config.risk.marginType;
    try {
      const live = await currentPosition(sym);
      if (live?.margin_type) actualMarginType = String(live.margin_type).toUpperCase();
    } catch { /* fall back to configured type */ }

    trackPosition({
      symbol: sym,
      side,
      leverage: lev,
      margin_type: actualMarginType,
      entry_price: price,
      quantity: qty,
      notional_usd: Math.round(actualNotional * 100) / 100,
      liquidation_price: null, // populated on first management poll from positionRisk
      funding_rate_at_entry: null,
      take_profit_price: tpPrice != null ? roundToStep(tpPrice, filters.tickSize) : null,
      stop_loss_price: roundToStep(slPrice, filters.tickSize),
      signal_snapshot: getAndClearStagedSignals(sym),
    });

    return {
      success: true,
      symbol: sym,
      side,
      leverage: lev,
      quantity: qty,
      entry_price: price,
      notional_usd: Math.round(actualNotional * 100) / 100,
      stop_loss_price: roundToStep(slPrice, filters.tickSize),
      take_profit_price: tpPrice != null ? roundToStep(tpPrice, filters.tickSize) : null,
      order,
      stop_loss_order: slOrder,
      take_profit_order: tpOrder,
    };
  } catch (error) {
    log("error", `openPosition failed for ${sym}: ${error.message}`);
    return { success: false, error: error.message };
  }
}

// ─── Close position ──────────────────────────────────────────────────────────
export async function closePosition({ symbol, reason, trigger_pnl_pct, trigger_peak_pnl_pct, trigger_mark_price } = {}) {
  const sym = String(symbol || "").trim().toUpperCase();
  const pos = await currentPosition(sym);
  if (!pos) return { success: false, error: `No open position for ${sym}` };

  if (config.tradeMode === "paper") {
    const res = paperClose({ symbol: sym, exit_price: pos.mark_price, reason });
    if (res.success) recordClose(sym, reason || "closed", res.pnl_usd);
    return res;
  }

  try {
    const closeSide = pos.side === "LONG" ? "SELL" : "BUY";
    // Close by exact quantity with reduceOnly. `closePosition: true` is rejected by
    // some environments (Binance Futures testnet → -4136 "Target strategy invalid
    // for orderType MARKET,closePosition true"), so close by the raw position size
    // instead — works on both testnet and mainnet.
    const filters = await getFilters(sym);
    const rows = await exchange.getPositionRisk(sym);
    const row = (Array.isArray(rows) ? rows : []).find((r) => Number(r.positionAmt) !== 0);
    const rawQty = row ? Math.abs(Number(row.positionAmt)) : Math.abs(pos.quantity);
    const qty = roundToStep(rawQty, filters.stepSize);
    if (!qty || qty <= 0) return { success: false, error: `No quantity to close for ${sym}` };
    const submitMs = Date.now();
    const order = await exchange.newOrder({
      symbol: sym,
      side: closeSide,
      type: "MARKET",
      quantity: qty,
      reduceOnly: true,
      positionSide: "BOTH",
    });
    // Sweep lingering TP/SL conditional orders
    try { await exchange.cancelAllOrders({ symbol: sym }); } catch { /* none */ }

    // Realized PnL: the pre-close `unrealized_pnl_usd` snapshot is mark-price and
    // EXCLUDES fees + funding. Pull the exchange's actual closed-pnl row so the
    // recorded number matches Bybit (net = closedPnl − trading fee − funding).
    const { match: realized, diag: rpnlDiag } = await fetchRealizedPnl(sym, order?.orderId, submitMs - 1500).catch((e) => {
      log("warn", `fetchRealizedPnl for ${sym} failed: ${e.message}`);
      return { match: null, diag: { error: e.message } };
    });
    const grossUsd = realized?.closed_pnl ?? pos.unrealized_pnl_usd;
    const netUsd = realized?.closed_pnl_net ?? pos.unrealized_pnl_usd;
    const margin = Number(pos.margin) || 0;
    const netPct = margin > 0 ? (netUsd / margin) * 100 : pos.pnl_pct;

    // ── DIAGNOSTIC: trailing-TP realized-vs-trigger divergence ──────────────
    // Temporary. Captures what the position was worth pre-close (snapshot + the
    // poll trigger) vs what the exchange attributed (matched closed-pnl row) so
    // we can distinguish bad attribution (matched the wrong row / orderId fell
    // back to newest) from a genuine adverse fill. Remove once root-caused.
    log("close_diag", JSON.stringify({
      symbol: sym,
      side: pos.side,
      leverage: pos.leverage,
      margin_type: pos.margin_type,
      entry_price: pos.entry_price,
      trigger_pnl_pct: trigger_pnl_pct ?? null,
      trigger_peak_pnl_pct: trigger_peak_pnl_pct ?? null,
      trigger_mark_price: trigger_mark_price ?? null,
      pre_close_pnl_pct: pos.pnl_pct,
      pre_close_unrealized_usd: pos.unrealized_pnl_usd,
      pre_close_mark_price: pos.mark_price,
      close_order_id: order?.orderId != null ? String(order.orderId) : null,
      matched: realized ? {
        order_id: realized.orderId,
        order_id_matches_close: realized.orderId != null && order?.orderId != null && String(realized.orderId) === String(order.orderId),
        exec_type: realized.execType,
        avg_exit_price: realized.avg_exit_price,
        exec_qty: realized.exec_qty,
        closed_pnl: realized.closed_pnl,
        closed_pnl_net: realized.closed_pnl_net,
        fill_fee: realized.fill_fee,
        fund_fee: realized.fund_fee,
        exec_time: realized.exec_time,
      } : null,
      realized_source: realized ? "exchange_closed_pnl" : "pre_close_snapshot",
      fetch_diag: rpnlDiag,
      recorded_pnl_usd: round2(netUsd),
      recorded_pnl_pct: round2(netPct),
    }));

    recordClose(sym, reason || "closed", netUsd);
    return {
      success: true,
      symbol: sym,
      side: pos.side,
      pnl_usd: round2(netUsd),                 // NET realized (matches Bybit "Realised PnL")
      pnl_pct: round2(netPct),
      pnl_gross_usd: round2(grossUsd),         // price-only (matches Bybit "Closed PnL")
      fill_fee_usd: realized?.fill_fee != null ? round2(realized.fill_fee) : null,
      funding_fee_usd: realized?.fund_fee != null ? round2(realized.fund_fee) : null,
      realized_source: realized ? "exchange_closed_pnl" : "pre_close_snapshot",
      reason: reason || "closed",
      order,
    };
  } catch (error) {
    log("error", `closePosition failed for ${sym}: ${error.message}`);
    return { success: false, error: error.message };
  }
}

// ─── Set leverage ────────────────────────────────────────────────────────────
export async function setLeverage({ symbol, leverage }) {
  const sym = String(symbol || "").trim().toUpperCase();
  const lev = Math.min(Math.round(Number(leverage) || config.risk.defaultLeverage), config.risk.maxLeverage);
  if (lev > config.risk.maxLeverage) {
    return { success: false, error: `Leverage ${leverage} exceeds max ${config.risk.maxLeverage}` };
  }
  if (config.tradeMode === "paper") {
    const r = paperSetFields({ symbol: sym, leverage: lev });
    return { success: true, paper: true, symbol: sym, leverage: lev, note: r.success ? "updated open position" : "no open position; applies on next open" };
  }
  try {
    const res = await exchange.setLeverage({ symbol: sym, leverage: lev });
    return { success: true, symbol: sym, leverage: lev, maxNotionalValue: res?.maxNotionalValue ?? null };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

// ─── Place take-profit / stop-loss (reduce-only conditional orders) ──────────
async function placeConditional({ symbol, price, type }) {
  const sym = String(symbol || "").trim().toUpperCase();
  const pos = await currentPosition(sym);
  if (!pos) return { success: false, error: `No open position for ${sym}` };
  const filters = await getFilters(sym);
  const stopPrice = roundToStep(Number(price), filters.tickSize);
  const closeSide = pos.side === "LONG" ? "SELL" : "BUY";

  if (config.tradeMode === "paper") {
    const field = type === "TAKE_PROFIT_MARKET" ? { take_profit_price: stopPrice } : { stop_loss_price: stopPrice };
    return paperSetFields({ symbol: sym, ...field });
  }
  try {
    const order = await exchange.newOrder({
      symbol: sym,
      side: closeSide,
      type, // STOP_MARKET or TAKE_PROFIT_MARKET
      stopPrice,
      closePosition: true,
      positionSide: "BOTH",
    });
    return { success: true, symbol: sym, type, side: closeSide, stopPrice, order };
  } catch (error) {
    return { success: false, error: error.message };
  }
}

export const placeTakeProfit = ({ symbol, price }) => placeConditional({ symbol, price, type: "TAKE_PROFIT_MARKET" });
export const placeStopLoss = ({ symbol, price }) => placeConditional({ symbol, price, type: "STOP_MARKET" });

// ─── Cancel order ────────────────────────────────────────────────────────────
export async function cancelOrder({ symbol, orderId }) {
  const sym = String(symbol || "").trim().toUpperCase();
  if (config.tradeMode === "paper") {
    return { success: true, paper: true, symbol: sym, orderId, message: "no exchange orders in paper mode" };
  }
  try {
    const res = await exchange.cancelOrder({ symbol: sym, orderId });
    return { success: true, symbol: sym, orderId, status: res?.status };
  } catch (error) {
    return { success: false, error: error.message };
  }
}
