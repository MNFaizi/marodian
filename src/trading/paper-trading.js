/**
 * paper-trading.js — Virtual futures account ledger (paper-account.json).
 *
 * Used when config.tradeMode === "paper": no real orders touch the exchange,
 * but every position the agent opens is recorded here, priced by REAL mainnet
 * mark prices, and managed (PnL, exits, liquidation, funding) like a live one.
 *
 * Liquidation is an isolated-margin approximation (entry ∓ 1/leverage), ignoring
 * maintenance margin — close enough for paper P&L, slightly optimistic.
 */

import fs from "fs";
import { log } from "../core/logger.js";
import { writeJsonAtomic } from "../core/atomic-write.js";
import { repoPath } from "../../repo-root.js";
import { config } from "../core/config.js";
import * as exchange from "../../tools/exchange.js";

const FILE = repoPath("paper-account.json");
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;

function emptyAccount() {
  const start = config.paper?.startingBalanceUsd ?? 1000;
  return { starting_balance_usd: start, balance_usd: start, margin_used_usd: 0, positions: {}, closed: [], updated_at: null };
}

function load() {
  if (!fs.existsSync(FILE)) return emptyAccount();
  try {
    const d = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if (typeof d.balance_usd !== "number") return emptyAccount();
    return d;
  } catch { return emptyAccount(); }
}

function save(data) {
  data.updated_at = new Date().toISOString();
  writeJsonAtomic(FILE, data);
}

function liqPrice(side, entry, leverage) {
  const f = 1 / Math.max(1, leverage);
  return side === "LONG" ? entry * (1 - f) : entry * (1 + f);
}

/** Account summary for getWalletBalances (paper view). */
export function getBalanceView() {
  const data = load();
  return {
    wallet: "paper",
    quote_asset: config.exchange.quoteAsset,
    starting_balance_usd: round2(data.starting_balance_usd),
    total_usd: round2(data.balance_usd + data.margin_used_usd),
    margin_balance_usd: round2(data.balance_usd + data.margin_used_usd),
    available_usdt: round2(data.balance_usd),
    margin_used_usd: round2(data.margin_used_usd),
    unrealized_pnl_usd: 0, // filled by getOpenPositionsMarked caller if needed
    paper: true,
  };
}

/** Fetch real mark prices for a set of symbols (one premiumIndex call). */
async function markMap(symbols) {
  if (!symbols.length) return {};
  const rows = await exchange.getMarkPrice();
  const map = {};
  for (const r of rows || []) map[r.symbol] = Number(r.markPrice);
  return map;
}

/**
 * Open a paper position. Deducts margin + opening fee from the virtual balance.
 * Returns {success, ...} or {success:false, error}.
 */
export function open({
  symbol, side, leverage, notional_usd, entry_price, quantity,
  stop_loss_price, take_profit_price, funding_rate,
}) {
  const sym = String(symbol).toUpperCase();
  const data = load();
  if (data.positions[sym]) return { success: false, error: `paper position already open on ${sym}` };

  const feePct = (config.paper?.takerFeePct ?? 0.05) / 100;
  const margin = notional_usd / Math.max(1, leverage);
  const openFee = notional_usd * feePct;

  if (margin + openFee > data.balance_usd) {
    return { success: false, error: `insufficient paper balance: need $${round2(margin + openFee)}, have $${round2(data.balance_usd)}` };
  }

  data.balance_usd -= margin + openFee;
  data.margin_used_usd += margin;

  data.positions[sym] = {
    symbol: sym,
    side,
    leverage: Math.round(leverage),
    margin_type: config.risk.marginType,
    entry_price: round2(entry_price),
    quantity,
    notional_usd: round2(notional_usd),
    margin_usd: round2(margin),
    liquidation_price: round2(liqPrice(side, entry_price, leverage)),
    stop_loss_price: stop_loss_price != null ? round2(stop_loss_price) : null,
    take_profit_price: take_profit_price != null ? round2(take_profit_price) : null,
    funding_rate_at_entry: funding_rate ?? null,
    funding_paid_usd: 0,
    opened_at: new Date().toISOString(),
    open_fee_usd: round2(openFee),
  };
  save(data);
  log("paper", `OPEN ${sym} ${side} ${leverage}x @ ${entry_price} (margin $${round2(margin)}, fee $${round2(openFee)})`);
  return { success: true, paper: true, symbol: sym, margin_usd: round2(margin), liquidation_price: data.positions[sym].liquidation_price, fee_usd: round2(openFee), balance_usd: round2(data.balance_usd) };
}

/**
 * Close a paper position at exit_price. Realizes PnL, credits margin + PnL - fee,
 * moves to closed[]. Returns {success, pnl_usd, pnl_pct, ...}.
 */
export function close({ symbol, exit_price, reason }) {
  const sym = String(symbol).toUpperCase();
  const data = load();
  const pos = data.positions[sym];
  if (!pos) return { success: false, error: `no paper position for ${sym}` };

  const sideSign = pos.side === "LONG" ? 1 : -1;
  const grossPnl = (exit_price - pos.entry_price) * pos.quantity * sideSign;
  const feePct = (config.paper?.takerFeePct ?? 0.05) / 100;
  const closeFee = pos.quantity * exit_price * feePct;

  // Funding estimate (entry funding × hold periods × side)
  let fundingPaid = 0;
  if (config.paper?.applyFunding && pos.funding_rate_at_entry != null) {
    const holdHours = (Date.now() - new Date(pos.opened_at).getTime()) / 3600000;
    const periods = holdHours / 8;
    // positive funding: longs pay shorts
    fundingPaid = pos.notional_usd * pos.funding_rate_at_entry * periods * sideSign;
  }

  const realizedPnl = grossPnl - closeFee - fundingPaid;
  data.balance_usd += pos.margin_usd + realizedPnl;
  data.margin_used_usd -= pos.margin_usd;

  const closed = {
    ...pos,
    exit_price: round2(exit_price),
    pnl_usd: round2(realizedPnl),
    pnl_pct: round2((realizedPnl / pos.margin_usd) * 100),
    gross_pnl_usd: round2(grossPnl),
    fee_usd: round2(pos.open_fee_usd + closeFee),
    funding_paid_usd: round2(fundingPaid),
    close_reason: reason || "closed",
    closed_at: new Date().toISOString(),
  };
  data.closed.unshift(closed);
  data.closed = data.closed.slice(0, 500);
  delete data.positions[sym];
  save(data);
  log("paper", `CLOSE ${sym} ${pos.side} @ ${exit_price} | PnL $${round2(realizedPnl)} (${closed.pnl_pct}%) | balance $${round2(data.balance_usd)}`);
  return { success: true, paper: true, symbol: sym, side: pos.side, pnl_usd: closed.pnl_usd, pnl_pct: closed.pnl_pct, reason: reason || "closed", balance_usd: round2(data.balance_usd) };
}

/**
 * Return open paper positions marked with REAL mark prices, shaped like exchange
 * positions (so the exit poller, management cycle, and prompt see them as-is).
 */
export async function getOpenPositionsMarked() {
  const data = load();
  const symbols = Object.keys(data.positions);
  if (!symbols.length) return { wallet: "paper", total_positions: 0, positions: [] };
  const marks = await markMap(symbols);
  const positions = symbols.map((sym) => {
    const p = data.positions[sym];
    const mark = marks[sym] ?? p.entry_price;
    const sideSign = p.side === "LONG" ? 1 : -1;
    const unrealized = (mark - p.entry_price) * p.quantity * sideSign;
    const liqDist = mark > 0 ? Math.abs(mark - p.liquidation_price) / mark * 100 : null;
    return {
      symbol: sym,
      positionSide: "BOTH",
      side: p.side,
      quantity: round2(p.quantity),
      entry_price: p.entry_price,
      mark_price: mark,
      liquidation_price: p.liquidation_price,
      liquidation_distance_pct: liqDist != null ? round2(liqDist) : null,
      leverage: p.leverage,
      margin_type: p.margin_type,
      margin: p.margin_usd,
      notional_usd: round2(p.quantity * mark),
      unrealized_pnl_usd: round2(unrealized),
      pnl_pct: round2((unrealized / p.margin_usd) * 100),
    };
  });
  return { wallet: "paper", total_positions: positions.length, positions };
}

/** Account overview (balance, open, recent closed) for status/CLI. */
export function getAccount() {
  const data = load();
  return {
    paper: true,
    starting_balance_usd: round2(data.starting_balance_usd),
    balance_usd: round2(data.balance_usd),
    margin_used_usd: round2(data.margin_used_usd),
    equity_usd: round2(data.balance_usd + data.margin_used_usd),
    open_positions: Object.keys(data.positions).length,
    closed_count: data.closed.length,
    closed_pnl_usd: round2(data.closed.reduce((s, c) => s + (c.pnl_usd || 0), 0)),
    recent_closed: data.closed.slice(0, 10),
    updated_at: data.updated_at,
  };
}

/** Record tp/sl/leverage changes on a paper position (no exchange order). */
export function setPositionFields({ symbol, take_profit_price, stop_loss_price, leverage }) {
  const sym = String(symbol).toUpperCase();
  const data = load();
  const pos = data.positions[sym];
  if (!pos) return { success: false, error: `no paper position for ${sym}` };
  if (take_profit_price != null) pos.take_profit_price = round2(take_profit_price);
  if (stop_loss_price != null) pos.stop_loss_price = round2(stop_loss_price);
  if (leverage != null) pos.leverage = Math.round(leverage);
  save(data);
  return { success: true, paper: true, symbol: sym, take_profit_price: pos.take_profit_price, stop_loss_price: pos.stop_loss_price, leverage: pos.leverage };
}

export function isPaperMode() { return config.tradeMode === "paper"; }
