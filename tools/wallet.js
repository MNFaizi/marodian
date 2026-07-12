/**
 * tools/wallet.js — Futures account balances (USDT-M).
 * Reads /fapi/v2/balance (signed). Read-only.
 */

import * as exchange from "./exchange.js";
import { config } from "../src/core/config.js";
import { isPaperMode, getBalanceView } from "../src/trading/paper-trading.js";

function round2(n) { return Math.round(Number(n || 0) * 100) / 100; }

export async function getWalletBalances() {
  if (isPaperMode()) return getBalanceView();
  const rows = await exchange.getBalance();
  const quote = config.exchange.quoteAsset;
  const assets = (Array.isArray(rows) ? rows : []).map((r) => ({
    asset: r.asset,
    balance: Number(r.balance),
    available: Number(r.availableBalance),
    unrealized_pnl: Number(r.crossUnPnl || 0),
  }));

  const quoteRow = assets.find((a) => a.asset === quote) || { asset: quote, balance: 0, available: 0, unrealized_pnl: 0 };
  const totalUsd = assets.reduce((sum, a) => sum + a.balance, 0);

  return {
    wallet: `${exchange.getActiveExchangeId()}-futures`,
    quote_asset: quote,
    total_usd: round2(totalUsd),
    margin_balance_usd: round2(quoteRow.balance),
    available_usdt: round2(quoteRow.available),
    unrealized_pnl_usd: round2(quoteRow.unrealized_pnl),
    assets: assets.filter((a) => a.balance !== 0),
  };
}
