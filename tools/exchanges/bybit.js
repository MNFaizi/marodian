/**
 * tools/exchanges/bybit.js — Bybit V5 adapter (linear / USDT perpetuals).
 *
 * Pure transport + shape mapping. Implements the SAME named interface as
 * tools/exchanges/binance.js: every function returns the Binance-shaped object the
 * consumer files (wallet/positions/trading/market/screening/chart-indicators/
 * paper-trading) already consume, so they need no per-exchange logic.
 *
 * Auth: BAPI HMAC-SHA256. Signed payload = timestamp + apiKey + recvWindow +
 *   (raw query string for GET | JSON body for POST), sent in X-BAPI-* headers.
 * Symbols are identical to Binance (BTCUSDT); `category=linear` everywhere.
 * Reference: https://bybit-exchange.github.io/docs/v5/
 *
 * Like the Binance adapter, this is transport-only — no DRY_RUN knowledge. Order
 * gating happens at the tool / executor layer.
 */

import crypto from "crypto";
import { log } from "../../src/core/logger.js";
import { config } from "../../src/core/config.js";

const BASE_MAINNET = "https://api.bybit.com";
const BASE_DEMO = "https://api-demo.bybit.com"; // Bybit "Demo Trading" host (api-demo.bybit.com)

const TESTNET = String(process.env.TESTNET || process.env.BYBIT_TESTNET || "").toLowerCase() === "true";
// TESTNET=true routes to the Demo host (where Demo API keys live). BYBIT_BASE_URL
// overrides either for self-hosted/proxy or the legacy api-testnet.bybit.com.
const BASE_URL = process.env.BYBIT_BASE_URL || (TESTNET ? BASE_DEMO : BASE_MAINNET);
const API_KEY = process.env.API_KEY || process.env.BYBIT_API_KEY || "";
const API_SECRET = process.env.API_SECRET || process.env.BYBIT_API_SECRET || "";
const RECV_WINDOW = 5000;
const TIMEOUT_MS = 15000;

export const isTestnet = TESTNET;
export const baseUrl = BASE_URL;

export function isConfigured() {
  return Boolean(API_KEY && API_SECRET);
}

// ─── helpers ────────────────────────────────────────────────────────────────
function buildQuery(params = {}) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

function sign(payload) {
  return crypto.createHmac("sha256", API_SECRET).update(payload).digest("hex");
}

// Decimals of precision implied by a step size (e.g. 0.001 → 3, 0.5 → 1).
function precisionFromStep(step) {
  const n = Number(step);
  if (!n || n <= 0) return 2;
  return Math.max(0, Math.round(-Math.log10(n)));
}

// Map Binance-style intervals ("15m","1h","1d") to Bybit kline intervals ("15","60","D").
function mapInterval(iv) {
  const m = /^(\d+)([mhdw])$/i.exec(String(iv || "15m"));
  if (!m) return "15";
  const n = Number(m[1]);
  switch (m[2].toLowerCase()) {
    case "m": return String(n);
    case "h": return String(n * 60);
    case "d": return "D";
    case "w": return "W";
    default: return "15";
  }
}

// --- Server-time sync: Bybit rejects timestamps > recvWindow from server time (retCode 10002) ---
let _timeOffset = 0;
let _timeOffsetFetchedAt = 0;
async function ensureTimeOffset() {
  if (Date.now() - _timeOffsetFetchedAt < 30 * 60 * 1000) return; // cache 30 min
  try {
    const data = await request("GET", "/v5/market/time", {}, { signed: false, _skipOffset: true });
    const sec = Number(data?.timeSecond);
    if (Number.isFinite(sec)) {
      _timeOffset = sec * 1000 - Date.now();
      _timeOffsetFetchedAt = Date.now();
    }
  } catch (error) {
    log("warn", `Bybit server-time sync failed (clock skew may cause retCode 10002): ${error.message}`);
  }
}

/**
 * Low-level request. Bybit returns { retCode, retMsg, result, time } with HTTP
 * 200 even on logical errors — retCode !== 0 is treated as an error. Signed
 * requests send the BAPI headers + HMAC signature.
 */
async function request(method, path, params = {}, { signed = false, _skipOffset = false } = {}) {
  if (signed && !isConfigured()) {
    throw new Error("Bybit API key/secret not configured (set BYBIT_API_KEY / BYBIT_API_SECRET).");
  }
  if (signed && !_skipOffset) await ensureTimeOffset();

  const ts = String(Date.now() + _timeOffset);
  const headers = { "Content-Type": "application/json" };
  let url, body;
  if (method === "GET") {
    const qs = buildQuery(params);
    url = `${BASE_URL}${path}${qs ? `?${qs}` : ""}`;
    if (signed) {
      headers["X-BAPI-TIMESTAMP"] = ts;
      headers["X-BAPI-API-KEY"] = API_KEY;
      headers["X-BAPI-RECV-WINDOW"] = String(RECV_WINDOW);
      headers["X-BAPI-SIGN"] = sign(ts + API_KEY + RECV_WINDOW + qs);
    }
  } else {
    body = JSON.stringify(params);
    url = `${BASE_URL}${path}`;
    if (signed) {
      headers["X-BAPI-TIMESTAMP"] = ts;
      headers["X-BAPI-API-KEY"] = API_KEY;
      headers["X-BAPI-RECV-WINDOW"] = String(RECV_WINDOW);
      headers["X-BAPI-SIGN"] = sign(ts + API_KEY + RECV_WINDOW + body);
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { method, headers, body: method === "GET" ? undefined : body, signal: controller.signal });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }

    if (!res.ok) {
      const code = data && typeof data === "object" && !Array.isArray(data) ? data.retCode : res.status;
      const msg = data && typeof data === "object" && !Array.isArray(data) && data.retMsg ? data.retMsg : String(data).slice(0, 200);
      const err = new Error(`Bybit ${method} ${path} ${res.status}: ${msg} (retCode ${code})`);
      err.status = res.status;
      err.bybitCode = code;
      err.bybitMsg = msg;
      throw err;
    }
    if (data && typeof data === "object" && !Array.isArray(data) && typeof data.retCode === "number" && data.retCode !== 0) {
      const err = new Error(`Bybit ${method} ${path}: ${data.retMsg} (retCode ${data.retCode})`);
      err.bybitCode = data.retCode;
      err.bybitMsg = data.retMsg;
      throw err;
    }
    return data?.result ?? data;
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(`Bybit ${method} ${path} timed out after ${TIMEOUT_MS}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export const raw = request;
export const getServerTime = () => request("GET", "/v5/market/time");

// ── Market data (public) ───────────────────────────────────────────────────
/** instruments-info → Binance exchangeInfo shape (symbols[] with filters[]). */
export async function getExchangeInfo() {
  // Paginate: Bybit caps instruments-info at 500/page (default), so a single call
  // omits later symbols (e.g. SOXLUSDT) and getFilters would fall back to defaults
  // → invalid order qty. Loop the cursor until exhausted.
  const list = [];
  let cursor = "";
  do {
    const result = await request("GET", "/v5/market/instruments-info", { category: "linear", limit: 1000, ...(cursor ? { cursor } : {}) });
    const page = Array.isArray(result?.list) ? result.list : [];
    list.push(...page);
    cursor = result?.nextPageCursor || "";
  } while (cursor);
  return {
    symbols: list.map((s) => {
      const lot = (s.lotSizeFilter) || {};
      const tick = (s.priceFilter) || {};
      return {
        symbol: s.symbol,
        status: s.status,
        baseAsset: s.baseCoin,
        quoteAsset: s.quoteCoin,
        contractType: "PERPETUAL",
        pricePrecision: precisionFromStep(tick.tickSize),
        quantityPrecision: precisionFromStep(lot.qtyStep),
        filters: [
          { filterType: "LOT_SIZE", stepSize: Number(lot.qtyStep) || 0.001, minQty: Number(lot.minOrderQty ?? lot.minQty) || 0, maxQty: Number(lot.maxOrderQty ?? lot.maxQty) || 0 },
          { filterType: "PRICE_FILTER", tickSize: Number(tick.tickSize) || 0.01, minPrice: Number(tick.minPrice) || 0, maxPrice: Number(tick.maxPrice) || 0 },
          { filterType: "MIN_NOTIONAL", notional: Number(lot.minNotionalValue || s.minNotionalValue) || 5 },
        ],
      };
    }),
  };
}

/**
 * 24h tickers. Bybit's `/v5/market/tickers` (linear) returns mark + funding in
 * the same call; we project onto the Binance 24hr-ticker shape used by market/screening.
 */
export async function get24hrTickers(symbol) {
  const result = await request("GET", "/v5/market/tickers", { category: "linear", ...(symbol ? { symbol } : {}) });
  const list = Array.isArray(result?.list) ? result.list : [];
  return list.map((t) => ({
    symbol: t.symbol,
    lastPrice: t.lastPrice,
    priceChangePercent: String((Number(t.price24hPcnt) || 0) * 100),
    quoteVolume: t.turnover24h,
    volume: t.volume24h,
    highPrice: t.highPrice24h,
    lowPrice: t.lowPrice24h,
  }));
}

/**
 * Mark price / premium index. Always returns an array (Binance does too); callers
 * pick [0] for a single symbol. Bybit `fundingRate` → Binance `lastFundingRate`.
 */
export async function getMarkPrice(symbol) {
  const result = await request("GET", "/v5/market/tickers", { category: "linear", ...(symbol ? { symbol } : {}) });
  const list = Array.isArray(result?.list) ? result.list : [];
  return list.map((t) => ({
    symbol: t.symbol,
    markPrice: t.markPrice,
    indexPrice: t.indexPrice,
    lastFundingRate: t.fundingRate,
    nextFundingTime: Number(t.nextFundingTime) || 0,
  }));
}

export const getFundingRate = getMarkPrice; // premiumIndex equivalent (fundingRate in same payload)

export async function getFundingHistory({ symbol, limit = 100 } = {}) {
  const result = await request("GET", "/v5/market/funding/history", { category: "linear", symbol, limit });
  const list = Array.isArray(result?.list) ? result.list : [];
  return list.map((f) => ({ symbol, fundingRate: f.fundingRate, time: Number(f.fundingRateTimestamp) }));
}

/** kline → Binance kline array shape (chronological). Bybit returns newest-first; we reverse. */
export async function getKlines({ symbol, interval = "15m", limit = 200 } = {}) {
  const result = await request("GET", "/v5/market/kline", { category: "linear", symbol, interval: mapInterval(interval), limit });
  const list = Array.isArray(result?.list) ? result.list.slice().reverse() : []; // newest-first → oldest-first
  // Bybit element: [startTime, open, high, low, close, volume, turnover]
  return list.map((k) => [Number(k[0]), k[1], k[2], k[3], k[4], k[5], Number(k[0]), k[6]]);
}

/** Convert raw kline arrays to OHLCV objects (identical to the Binance helper). */
export function klinesToOHLCV(rawKlines) {
  if (!Array.isArray(rawKlines)) return [];
  return rawKlines.map((k) => ({
    time: k[0],
    open: Number(k[1]),
    high: Number(k[2]),
    low: Number(k[3]),
    close: Number(k[4]),
    volume: Number(k[5]),
    closeTime: k[6],
    quoteVolume: Number(k[7]),
  }));
}

export async function getKlinesOHLCV({ symbol, interval = "15m", limit = 200 } = {}) {
  const rawKlines = await getKlines({ symbol, interval, limit });
  return klinesToOHLCV(rawKlines);
}

/** Open interest (base-coin qty). Bybit returns a series; latest = list[0]. */
export async function getOpenInterest(symbol) {
  const result = await request("GET", "/v5/market/open-interest", { category: "linear", symbol, intervalTime: "15min" });
  const list = Array.isArray(result?.list) ? result.list : [];
  const oi = result?.openInterest || list[0]?.openInterest || "0";
  return { symbol: result?.symbol || symbol, openInterest: oi, time: Number(list[0]?.timestamp) || 0 };
}

export async function getOpenInterestHist({ symbol, period = "15min", limit = 30 } = {}) {
  const result = await request("GET", "/v5/market/open-interest", { category: "linear", symbol, intervalTime: period, limit });
  return result;
}

// ── Account data (signed) ──────────────────────────────────────────────────
/**
 * Wallet balance (Unified/UTA by default). Projects per-coin rows onto the
 * Binance /fapi/v2/balance shape consumed by wallet.js.
 */
export async function getBalance() {
  const accountType = (process.env.BYBIT_ACCOUNT_TYPE || "UNIFIED").toUpperCase();
  const result = await request("GET", "/v5/account/wallet-balance", { accountType }, { signed: true });
  const accounts = Array.isArray(result?.list) ? result.list : [];
  const rows = [];
  for (const acc of accounts) {
    for (const c of acc.coin || []) {
      // Bybit exposes no per-coin "availableBalance"; free margin = walletBalance
      // minus locked funds and pending order initial margin.
      const free = (Number(c.walletBalance) || 0) - (Number(c.locked) || 0) - (Number(c.totalOrderIM) || 0);
      rows.push({
        asset: c.coin,
        balance: c.walletBalance,
        availableBalance: free,
        crossUnPnl: c.unrealisedPnl || "0",
      });
    }
  }
  return rows;
}

export const getAccount = () => request("GET", "/v5/account/wallet-balance", {}, { signed: true });

/**
 * Position risk. Bybit `size` is always positive + `side` (Buy/Sell); we synthesize
 * a signed positionAmt (Binance one-way convention) and map the rest.
 */
export async function getPositionRisk(symbol) {
  // Bybit /v5/position/list requires symbol OR settleCoin; with neither it 10001s.
  // No symbol ⇒ fetch every position settled in the quote asset (e.g. USDT).
  const params = { category: "linear", ...(symbol ? { symbol } : { settleCoin: config.exchange?.quoteAsset || "USDT" }) };
  const result = await request("GET", "/v5/position/list", params, { signed: true });
  const list = Array.isArray(result?.list) ? result.list : [];
  return list.map((p) => {
    const size = Number(p.size) || 0;
    const isLong = p.side === "Buy";
    return {
      symbol: p.symbol,
      positionAmt: String(isLong ? size : -size),
      entryPrice: p.avgPrice,
      markPrice: p.markPrice,
      liquidationPrice: p.liqPrice,
      stopLoss: p.stopLoss, // resting SL on the position ("0" if none)
      takeProfit: p.takeProfit, // resting TP on the position ("0" if none)
      unRealizedProfit: p.unrealisedPnl,
      leverage: p.leverage,
      positionSide: "BOTH", // one-way mode
      marginType: Number(p.tradeMode) === 1 ? "isolated" : "cross",
      isolatedMargin: p.positionIM || "0",
      positionInitialMargin: p.positionIM || "0",
      notionalValue: p.positionValue || "0",
    };
  });
}

/**
 * Funding "income". Bybit has no simple signed funding-income list; we expose
 * the public funding-rate history (display-only — positions.js sums `income`,
 * so this stays informational and never affects order/PnL logic).
 */
export async function getIncome({ symbol, incomeType = "FUNDING_FEE", limit = 100 } = {}) {
  try {
    const result = await request("GET", "/v5/market/funding/history", { category: "linear", symbol, limit });
    const list = Array.isArray(result?.list) ? result.list : [];
    return list.map((f) => ({ time: Number(f.fundingRateTimestamp), income: 0, asset: "USDT", fundingRate: f.fundingRate }));
  } catch { return []; }
}

/**
 * Realized PnL for recent closes, from /v5/position/closed-pnl. Bybit's
 * `closedPnl` is the price-based realized PnL (EXCLUDES fees & funding);
 * `fillFee` (trading fee) and `fundFee` (cumulative funding) come separately.
 * We expose both gross (≈ UI "Closed PnL") and net (≈ UI "Realised PnL").
 *
 * Optional `sinceMs` (exec time floor) / `orderId` narrow to a specific fill —
 * used right after a market close to attribute the exact order. Newest first.
 * Returns raw Numbers (transport-only); the caller rounds for display.
 */
export async function getClosedPnl({ symbol, limit = 10, sinceMs, orderId, startTime, endTime, cursor } = {}) {
  const params = {
    category: "linear",
    ...(symbol ? { symbol } : { settleCoin: config.exchange?.quoteAsset || "USDT" }),
    limit: Math.min(Math.max(limit, 1), 100),
  };
  if (startTime != null) params.startTime = startTime;
  if (endTime != null) params.endTime = endTime;
  if (cursor) params.cursor = cursor;
  const result = await request("GET", "/v5/position/closed-pnl", params, { signed: true });
  let rows = (Array.isArray(result?.list) ? result.list : []).map((r) => {
    const closedPnl = Number(r.closedPnl) || 0;
    const fillFee = Number(r.fillFee ?? r.execFee) || 0;   // trading fee (a cost)
    const fundFee = Number(r.fundFee) || 0;                 // cumulative funding paid
    const net = closedPnl - Math.abs(fillFee) - Math.abs(fundFee);
    const execTime = Number(r.execTime) || Number(r.updatedTime) || null;
    return {
      symbol: r.symbol,
      orderId: r.orderId != null ? String(r.orderId) : null,
      execType: r.execType || null,        // "Trade" = a real close; "Funding"/"Fee" = accounting
      side: r.side,
      closed_pnl: closedPnl,
      fill_fee: fillFee,
      fund_fee: fundFee,
      closed_pnl_net: net,
      exec_qty: Number(r.execQty) || Number(r.closedSize) || 0,
      avg_entry_price: Number(r.avgEntryPrice) || 0,
      avg_exit_price: Number(r.avgExitPrice) || Number(r.execPrice) || 0,
      exec_time: execTime,
    };
  });
  if (orderId != null && rows.length) {
    const filtered = rows.filter((r) => r.orderId === String(orderId));
    if (filtered.length) rows = filtered;
  }
  if (sinceMs != null && rows.length) {
    const filtered = rows.filter((r) => r.exec_time != null && r.exec_time >= sinceMs - 1000);
    if (filtered.length) rows = filtered;
  }
  return { list: rows, latest: rows[0] || null, nextPageCursor: result?.nextPageCursor || "" };
}

/** Open/realtime orders → Binance order shape. */
export async function getOpenOrders(symbol) {
  // Linear realtime orders require symbol/baseCoin/settleCoin too.
  const params = { category: "linear", ...(symbol ? { symbol } : { settleCoin: config.exchange?.quoteAsset || "USDT" }) };
  const result = await request("GET", "/v5/order/realtime", params, { signed: true });
  const list = Array.isArray(result?.list) ? result.list : [];
  return list.map((o) => ({
    orderId: o.orderId,
    symbol: o.symbol,
    side: o.side === "Buy" ? "BUY" : "SELL",
    type: String(o.orderType || "").toUpperCase(),
    stopPrice: o.triggerPrice,
    price: o.price,
    origQty: o.qty,
    reduceOnly: o.reduceOnly,
    status: o.orderStatus,
    time: Number(o.createdTime) || 0,
  }));
}

export async function getAllOrders({ symbol, limit = 50 } = {}) {
  const result = await request("GET", "/v5/order/history", { category: "linear", ...(symbol ? { symbol } : {}), limit }, { signed: true });
  return Array.isArray(result?.list) ? result.list : [];
}

export async function getLeverageBracket(symbol) {
  const result = await request("GET", "/v5/market/instruments-info", { category: "linear", ...(symbol ? { symbol } : {}) });
  return result;
}

// ── Trading actions (signed) ───────────────────────────────────────────────
export async function setLeverage({ symbol, leverage }) {
  const lev = String(leverage);
  try {
    const res = await request("POST", "/v5/position/set-leverage", { category: "linear", symbol, buyLeverage: lev, sellLeverage: lev }, { signed: true });
    return { maxNotionalValue: null, raw: res };
  } catch (e) {
    // retCode 110043 = leverage unchanged (already at target). Idempotent → success.
    if (e.bybitCode === 110043) return { maxNotionalValue: null, note: "leverage already set" };
    throw e;
  }
}

/** Switch cross ↔ isolated margin (Bybit tradeMode: 0=cross, 1=isolated).
 *  Switching TO isolated requires buyLeverage + sellLeverage for the new mode,
 *  so the caller passes the position leverage through. */
export async function setMarginType({ symbol, marginType, leverage }) {
  const isolated = String(marginType).toUpperCase() === "ISOLATED";
  const tradeMode = isolated ? 1 : 0;
  const body = { category: "linear", symbol, tradeMode };
  if (isolated) {
    // Bybit rejects switch-isolated without the long/short leverage for the new mode.
    const lev = String(Math.max(1, Math.round(Number(leverage) || 1)));
    body.buyLeverage = lev;
    body.sellLeverage = lev;
  }
  return request("POST", "/v5/position/switch-isolated", body, { signed: true });
}

/**
 * Place / amend an order. Accepts the Binance newOrder param shape and routes:
 *   • MARKET                                   → /v5/order/create
 *   • STOP_MARKET / TAKE_PROFIT_MARKET w/       → /v5/position/trading-stop
 *     closePosition (position-level TP/SL)       (keeps trading.js unchanged)
 */
export async function newOrder(params = {}) {
  const { symbol, side, type, quantity, stopPrice, closePosition, reduceOnly } = params;
  const upperType = String(type || "").toUpperCase();
  const bySide = String(side).toUpperCase() === "BUY" || String(side) === "Buy" ? "Buy" : "Sell";

  // Position-level stop-loss / take-profit (reduce-only, closes whole position).
  if (closePosition && (upperType === "STOP_MARKET" || upperType === "TAKE_PROFIT_MARKET")) {
    const body = { category: "linear", symbol, positionIdx: 0, tpslMode: "Full" };
    if (upperType === "STOP_MARKET") {
      body.stopLoss = String(stopPrice);
      body.slOrderType = "Market";
      body.slTriggerBy = "MarkPrice";
    } else {
      body.takeProfit = String(stopPrice);
      body.tpOrderType = "Market";
      body.tpTriggerBy = "MarkPrice";
    }
    const res = await request("POST", "/v5/position/trading-stop", body, { signed: true });
    return { orderId: res?.orderId || null, raw: res };
  }

  // Market order (open / close by quantity).
  const body = {
    category: "linear",
    symbol,
    side: bySide,
    orderType: "Market",
    qty: String(quantity),
    reduceOnly: Boolean(reduceOnly),
  };
  const res = await request("POST", "/v5/order/create", body, { signed: true });
  return { orderId: res?.orderId || null, raw: res };
}

export async function cancelOrder({ symbol, orderId }) {
  return request("POST", "/v5/order/cancel", { category: "linear", symbol, orderId }, { signed: true });
}

export async function cancelAllOrders({ symbol } = {}) {
  return request("POST", "/v5/order/cancel-all", { category: "linear", ...(symbol ? { symbol } : {}) }, { signed: true });
}

/** Not supported via a simple Bybit call; unused by the agent today. */
export async function setPositionMargin() {
  return { success: false, error: "setPositionMargin not supported on Bybit adapter" };
}
