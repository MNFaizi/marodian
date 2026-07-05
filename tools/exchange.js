/**
 * tools/exchange.js — Active-exchange dispatcher.
 *
 * Single source of truth for "which exchange". Reads config.exchange.id and
 * re-exports the matching adapter (binance | bybit) under the same named
 * interface, so consumer files just `import * as exchange from "./exchange.js"`
 * and call exchange.<fn>() regardless of the active exchange.
 *
 * Both adapters implement the identical contract defined by binance-client.js,
 * returning Binance-shaped objects; the Bybit adapter does the translation.
 */

import { config } from "../config.js";
import * as binance from "./exchanges/binance.js";
import * as bybit from "./exchanges/bybit.js";

const _active = config.exchange?.id === "bybit" ? bybit : binance;

export const getActiveExchangeId = () => config.exchange?.id || "binance";

// ── Diagnostics (values + no-arg checks) ────────────────────────────────────
export const isConfigured = (...a) => _active.isConfigured(...a);
export const isTestnet = _active.isTestnet;
export const baseUrl = _active.baseUrl;

// ── Market data (public) ────────────────────────────────────────────────────
export const getServerTime = (...a) => _active.getServerTime(...a);
export const getExchangeInfo = (...a) => _active.getExchangeInfo(...a);
export const get24hrTickers = (...a) => _active.get24hrTickers(...a);
export const getMarkPrice = (...a) => _active.getMarkPrice(...a);
export const getFundingRate = (...a) => _active.getFundingRate(...a);
export const getFundingHistory = (...a) => _active.getFundingHistory(...a);
export const getKlines = (...a) => _active.getKlines(...a);
export const klinesToOHLCV = (...a) => _active.klinesToOHLCV(...a);
export const getKlinesOHLCV = (...a) => _active.getKlinesOHLCV(...a);
export const getOpenInterest = (...a) => _active.getOpenInterest(...a);
export const getOpenInterestHist = (...a) => _active.getOpenInterestHist(...a);

// ── Account data (signed) ──────────────────────────────────────────────────
export const getBalance = (...a) => _active.getBalance(...a);
export const getAccount = (...a) => _active.getAccount(...a);
export const getPositionRisk = (...a) => _active.getPositionRisk(...a);
export const getIncome = (...a) => _active.getIncome(...a);
export const getClosedPnl = (...a) => _active.getClosedPnl(...a);
export const getOpenOrders = (...a) => _active.getOpenOrders(...a);
export const getAllOrders = (...a) => _active.getAllOrders(...a);
export const getLeverageBracket = (...a) => _active.getLeverageBracket(...a);

// ── Trading actions (signed) ────────────────────────────────────────────────
export const setLeverage = (...a) => _active.setLeverage(...a);
export const setMarginType = (...a) => _active.setMarginType(...a);
export const newOrder = (...a) => _active.newOrder(...a);
export const cancelOrder = (...a) => _active.cancelOrder(...a);
export const cancelAllOrders = (...a) => _active.cancelAllOrders(...a);
export const setPositionMargin = (...a) => _active.setPositionMargin(...a);
export const raw = (...a) => _active.raw(...a);
