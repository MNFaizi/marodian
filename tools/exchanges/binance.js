/**
 * tools/exchanges/binance.js — Binance USDT-M Futures adapter
 * (/fapi/v1, /fapi/v2).
 *
 * HMAC-SHA256 signed REST client + the named interface every consumer file
 * (wallet/positions/trading/market/screening/chart-indicators/paper-trading)
 * already uses. Exposes the exact same named interface as bybit.js so
 * tools/exchange.js can swap adapters transparently.
 *
 * Pure transport: no DRY_RUN knowledge. Order gating happens at the tool /
 * executor layer. Public market-data calls need no keys; account + trading
 * calls require API_KEY / API_SECRET (BINANCE_API_KEY / BINANCE_API_SECRET)
 * and are HMAC-signed.
 *
 * Base URL switches on TESTNET=true (testnet) vs mainnet (default).
 */

import crypto from "crypto";
import { log } from "../../src/core/logger.js";

const BASE_MAINNET = "https://fapi.binance.com";
const BASE_TESTNET = "https://testnet.binancefuture.com";

const TESTNET = String(process.env.TESTNET || process.env.BINANCE_TESTNET || "").toLowerCase() === "true";
const BASE_URL = TESTNET ? BASE_TESTNET : BASE_MAINNET;
const API_KEY = process.env.API_KEY || process.env.BINANCE_API_KEY || "";
const API_SECRET = process.env.API_SECRET || process.env.BINANCE_API_SECRET || "";
const RECV_WINDOW = 5000;
const TIMEOUT_MS = 15000;

export const isTestnet = TESTNET;
export const baseUrl = BASE_URL;

export function isConfigured() {
  return Boolean(API_KEY && API_SECRET);
}

function buildQuery(params = {}) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

// --- Server-time sync: avoid -1021 timestamp errors from clock skew ---
let _timeOffset = 0;
let _timeOffsetFetchedAt = 0;
async function ensureTimeOffset() {
  if (Date.now() - _timeOffsetFetchedAt < 30 * 60 * 1000) return; // cache 30 min
  try {
    const data = await request("GET", "/fapi/v1/time", {}, { signed: false, _skipOffset: true });
    if (data && typeof data.serverTime === "number") {
      _timeOffset = data.serverTime - Date.now();
      _timeOffsetFetchedAt = Date.now();
    }
  } catch (error) {
    log("warn", `Binance server-time sync failed (clock skew may cause -1021): ${error.message}`);
  }
}

/**
 * Low-level request. Signed requests get timestamp + HMAC signature over the
 * query string and the X-MBX-APIKEY header.
 */
async function request(method, path, params = {}, { signed = false, _skipOffset = false } = {}) {
  const qs = buildQuery(params);
  let finalQs = qs;

  if (signed) {
    if (!isConfigured()) throw new Error("Binance API key/secret not configured (set BINANCE_API_KEY / BINANCE_API_SECRET).");
    if (!_skipOffset) await ensureTimeOffset();
    const ts = Date.now() + _timeOffset;
    const payload = qs ? `${qs}&timestamp=${ts}&recvWindow=${RECV_WINDOW}` : `timestamp=${ts}&recvWindow=${RECV_WINDOW}`;
    const signature = crypto.createHmac("sha256", API_SECRET).update(payload).digest("hex");
    finalQs = `${payload}&signature=${signature}`;
  }

  const url = `${BASE_URL}${path}${finalQs ? `?${finalQs}` : ""}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method,
      headers: signed ? { "X-MBX-APIKEY": API_KEY } : {},
      signal: controller.signal,
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }

    if (!res.ok) {
      const code = data && typeof data === "object" && !Array.isArray(data) ? data.code : res.status;
      const msg = data && typeof data === "object" && !Array.isArray(data) && data.msg ? data.msg : String(data).slice(0, 200);
      const err = new Error(`Binance ${method} ${path} ${res.status}: ${msg} (code ${code})`);
      err.status = res.status;
      err.binanceCode = code;
      err.binanceMsg = msg;
      throw err;
    }
    // Some endpoints return { code, msg } with HTTP 200 on logical errors.
    if (data && typeof data === "object" && !Array.isArray(data) && typeof data.code === "number" && data.code < 0 && data.msg) {
      const err = new Error(`Binance error ${data.code}: ${data.msg}`);
      err.binanceCode = data.code;
      throw err;
    }
    return data;
  } catch (error) {
    if (error.name === "AbortError") {
      throw new Error(`Binance ${method} ${path} timed out after ${TIMEOUT_MS}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export const raw = request;
export const getServerTime = () => request("GET", "/fapi/v1/time");

// ── Market data (public) ───────────────────────────────────────────────────
export const getExchangeInfo = () => request("GET", "/fapi/v1/exchangeInfo");
export const get24hrTickers = (symbol) => request("GET", "/fapi/v1/ticker/24hr", symbol ? { symbol } : {});
export const getMarkPrice = (symbol) => request("GET", "/fapi/v1/premiumIndex", symbol ? { symbol } : {});
export const getFundingRate = getMarkPrice; // premiumIndex returns lastFundingRate + nextFundingTime
export const getFundingHistory = ({ symbol, limit = 100 }) => request("GET", "/fapi/v1/fundingRate", { symbol, limit });
export const getKlines = ({ symbol, interval = "15m", limit = 200 }) => request("GET", "/fapi/v1/klines", { symbol, interval, limit });
export const getOpenInterest = (symbol) => request("GET", "/fapi/v1/openInterest", { symbol });
export const getOpenInterestHist = ({ symbol, period = "15m", limit = 30 }) => request("GET", "/futures/data/openInterestHist", { symbol, period, limit });

/** Convert raw kline arrays to OHLCV objects: { time, open, high, low, close, volume }. */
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

export async function getKlinesOHLCV({ symbol, interval = "15m", limit = 200 }) {
  const rawKlines = await getKlines({ symbol, interval, limit });
  return klinesToOHLCV(rawKlines);
}

// ── Account data (signed) ──────────────────────────────────────────────────
export const getBalance = () => request("GET", "/fapi/v2/balance", {}, { signed: true });
export const getAccount = () => request("GET", "/fapi/v2/account", {}, { signed: true });
export const getPositionRisk = (symbol) => request("GET", "/fapi/v2/positionRisk", symbol ? { symbol } : {}, { signed: true });
export const getIncome = ({ symbol, incomeType, limit = 100 }) => request("GET", "/fapi/v1/income", { symbol, incomeType, limit }, { signed: true });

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

export const getOpenOrders = (symbol) => request("GET", "/fapi/v1/openOrders", symbol ? { symbol } : {}, { signed: true });
export const getAllOrders = ({ symbol, limit = 50 }) => request("GET", "/fapi/v1/allOrders", { symbol, limit }, { signed: true });
export const getLeverageBracket = (symbol) => request("GET", "/fapi/v1/leverageBracket", symbol ? { symbol } : {}, { signed: true });

// ── Trading actions (signed) ───────────────────────────────────────────────
export const setLeverage = ({ symbol, leverage }) => request("POST", "/fapi/v1/leverage", { symbol, leverage }, { signed: true });
export const setMarginType = ({ symbol, marginType }) => request("POST", "/fapi/v1/marginType", { symbol, marginType }, { signed: true });
export const newOrder = (params) => request("POST", "/fapi/v1/order", params, { signed: true });
export const cancelOrder = ({ symbol, orderId }) => request("DELETE", "/fapi/v1/order", { symbol, orderId }, { signed: true });

/**
 * Cancel every open order for a symbol (sweep lingering TP/SL on close).
 * Mirrors the Bybit adapter's cancelAllOrders so trading.js stays exchange-agnostic.
 */
export async function cancelAllOrders({ symbol } = {}) {
  return raw("DELETE", "/fapi/v1/allOpenOrders", symbol ? { symbol } : {}, { signed: true });
}

export const setPositionMargin = ({ symbol, amount, type }) => request("POST", "/fapi/v1/positionMargin", { symbol, amount, type }, { signed: true });
