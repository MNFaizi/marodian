/**
 * tools/exchanges/binance.js — Binance adapter.
 *
 * Re-exports the proven transport in tools/binance-client.js UNCHANGED, plus a
 * cancelAllOrders() helper (the one Binance-specific raw call that used to live
 * inline in trading.js). Exposes the exact same named interface as the Bybit
 * adapter so tools/exchange.js can swap them transparently.
 */

export * from "../binance-client.js";
import * as binance from "../binance-client.js";

/**
 * Cancel every open order for a symbol (sweep lingering TP/SL on close).
 * Mirrors the Bybit adapter's cancelAllOrders so trading.js stays exchange-agnostic.
 */
export async function cancelAllOrders({ symbol } = {}) {
  return binance.raw("DELETE", "/fapi/v1/allOpenOrders", symbol ? { symbol } : {}, { signed: true });
}

/**
 * Realized PnL per close. Bybit exposes a clean /v5/position/closed-pnl row;
 * Binance only has income events (REALIZED_PNL/COMMISSION/FUNDING_FEE) that
 * don't map 1:1 to an individual close and can't be narrowed by orderId. Rather
 * than risk double-counting across repeated calls, we return latest:null so the
 * caller (closePosition) falls back to the pre-close snapshot — preserving the
 * existing Binance behavior. Implement a Binance-specific version here only if
 * Binance realized-PnL accuracy becomes a requirement.
 */
export async function getClosedPnl() {
  return { list: [], latest: null, note: "binance: realized via income endpoint, not per-close — caller falls back to snapshot" };
}
