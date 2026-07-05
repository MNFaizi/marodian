#!/usr/bin/env node
/**
 * tools/backfill-pnl.js — Reconcile historical realized PnL in lessons.json with
 * the exchange's actual closed-position records (Bybit /v5/position/closed-pnl).
 *
 * Background: closePosition used to record the pre-close unrealized PnL snapshot
 * (mark-price, NO fees/funding), so dashboard trade history drifted from what
 * the exchange shows. This script matches each closed performance record to the
 * nearest exchange close (same symbol, closest exec time within a window) and
 * rewrites pnl_usd → NET (closedPnl − trading fee − funding), scaling pnl_pct
 * proportionally so the two stay consistent. The original values are preserved
 * in pnl_usd_pre_backfill / pnl_pct_pre_backfill.
 *
 * Only Bybit is supported (it exposes per-close rows). Binance's income events
 * don't map 1:1 to a close, so the script exits with a note there.
 *
 * Usage:
 *   node tools/backfill-pnl.js               # dry-run: print plan, write nothing
 *   node tools/backfill-pnl.js --apply       # write reconciled values to lessons.json
 *   node tools/backfill-pnl.js --window 90   # match window in minutes (default 60)
 *   node tools/backfill-pnl.js --limit 50    # only the N most-recent records
 */

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import "../envcrypt.js";
import * as exchange from "./exchange.js";
import { config } from "../config.js";
import { repoPath } from "../repo-root.js";
import { log } from "../logger.js";

const FILE = repoPath("lessons.json");
const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const out = { apply: false, window: 60, limit: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--apply") out.apply = true;
    else if (a === "--window") out.window = Number(argv[++i]) || 60;
    else if (a === "--limit") out.limit = Number(argv[++i]) || null;
  }
  return out;
}

async function fetchPool(symbol, startTimeMs) {
  // Paginate Bybit closed-pnl for one symbol, capped at 400 rows.
  const pool = [];
  let cursor = "";
  for (let page = 0; page < 4; page++) {
    const params = { category: "linear", symbol, limit: 100 };
    if (startTimeMs) params.startTime = startTimeMs;
    if (cursor) params.cursor = cursor;
    let result;
    try {
      result = await exchange.getClosedPnl(params);
    } catch (e) {
      log("warn", `closed-pnl fetch for ${symbol} page ${page} failed: ${e.message}`);
      break;
    }
    const rows = (result?.list || []).filter((r) => !r.execType || r.execType === "Trade");
    pool.push(...rows);
    cursor = result?.nextPageCursor || "";
    if (!cursor || !rows.length) break;
    await sleep(250);
  }
  return pool;
}

export async function runBackfill(opts = {}) {
  const args = { apply: false, window: 60, limit: null, ...opts };
  args.window = Number(args.window) || 60;
  args.limit = args.limit ? Number(args.limit) : null;
  const exId = config.exchange?.id || "binance";
  if (exId !== "bybit") {
    return { skipped: true, reason: `backfill needs bybit (active: ${exId}); binance has no per-close rows` };
  }

  if (!fs.existsSync(FILE)) return { error: "lessons.json not found" };
  const data = JSON.parse(fs.readFileSync(FILE, "utf8"));
  const perf = Array.isArray(data.performance) ? data.performance : [];

  // Scope to the active exchange; skip rows already reconciled.
  let records = perf.filter((p) => (p.exchange || "binance") === exId && !p.pnl_usd_pre_backfill && p.pnl_usd_pre_backfill !== 0);
  if (args.limit) records = records.slice(0, args.limit);
  if (!records.length) {
    return { success: true, matched: 0, reason: "no eligible records to backfill" };
  }

  const windowMs = args.window * 60 * 1000;
  const symbols = [...new Set(records.map((r) => r.symbol).filter(Boolean))];
  console.error(`Backfill: ${records.length} records across ${symbols.length} symbol(s), window ${args.window}m, ${args.apply ? "APPLY" : "DRY-RUN"}`);

  // Build a per-symbol pool of exchange closes, fetched once.
  const poolBySym = {};
  for (const sym of symbols) {
    const earliest = Math.min(...records.filter((r) => r.symbol === sym).map((r) => new Date(r.ts).getTime() || Date.now())) - windowMs;
    poolBySym[sym] = (await fetchPool(sym, earliest)).sort((a, b) => (b.exec_time || 0) - (a.exec_time || 0));
    console.error(`  ${sym}: ${poolBySym[sym].length} exchange close(s) fetched`);
  }

  const usedIds = new Set();
  const plan = [];
  const skipped = [];

  for (const rec of records) {
    const ts = new Date(rec.ts).getTime();
    if (!Number.isFinite(ts)) { skipped.push({ ts: rec.ts, symbol: rec.symbol, reason: "bad ts" }); continue; }
    const pool = poolBySym[rec.symbol] || [];
    let best = null, bestDiff = Infinity;
    for (const c of pool) {
      if (usedIds.has(c.orderId)) continue;
      const diff = Math.abs((c.exec_time || 0) - ts);
      if (diff < bestDiff) { bestDiff = diff; best = c; }
    }
    if (!best || bestDiff > windowMs) { skipped.push({ ts: rec.ts, symbol: rec.symbol, reason: best ? `nearest ${Math.round(bestDiff / 60000)}m > window` : "no candidate" }); continue; }

    const oldUsd = Number(rec.pnl_usd) || 0;
    const oldPct = Number(rec.pnl_pct) || 0;
    const netUsd = best.closed_pnl_net;
    const newPct = Math.abs(oldUsd) >= 0.01 ? oldPct * (netUsd / oldUsd) : oldPct;
    usedIds.add(best.orderId);
    plan.push({
      ts: rec.ts, symbol: rec.symbol,
      before: { pnl_usd: round2(oldUsd), pnl_pct: round2(oldPct) },
      after: { pnl_usd: round2(netUsd), pnl_pct: round2(newPct) },
      detail: { gross: round2(best.closed_pnl), fill_fee: round2(best.fill_fee), funding_fee: round2(best.fund_fee), matched_within_min: Math.round(bestDiff / 60000) },
      ref: rec, match: best,
    });
  }

  if (args.apply && plan.length) {
    const nowIso = new Date().toISOString();
    for (const p of plan) {
      const rec = data.performance.find((x) => x === p.ref);
      if (!rec) continue;
      rec.pnl_usd_pre_backfill = rec.pnl_usd;
      rec.pnl_pct_pre_backfill = rec.pnl_pct;
      rec.pnl_usd = p.after.pnl_usd;
      rec.pnl_pct = p.after.pnl_pct;
      rec.closed_pnl_gross = p.detail.gross;
      rec.fill_fee_usd = p.detail.fill_fee;
      rec.funding_fee_usd = p.detail.funding_fee;
      rec.realized_source = "backfill:exchange_closed_pnl";
      rec.backfilled_at = nowIso;
    }
    fs.writeFileSync(FILE, JSON.stringify(data, null, 2));
  }

  return {
    mode: args.apply ? "apply" : "dry-run",
    exchange: exId,
    eligible: records.length,
    matched: plan.length,
    skipped: skipped.length,
    total_pnl_before: round2(plan.reduce((s, p) => s + p.before.pnl_usd, 0)),
    total_pnl_after: round2(plan.reduce((s, p) => s + p.after.pnl_usd, 0)),
    total_fill_fees: round2(plan.reduce((s, p) => s + Math.abs(p.detail.fill_fee), 0)),
    total_funding: round2(plan.reduce((s, p) => s + Math.abs(p.detail.funding_fee), 0)),
    plan: plan.map(({ ref, match, ...rest }) => rest),
    skipped_sample: skipped.slice(0, 10),
  };
}

const isMain = process.argv[1] ? path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) : false;
if (isMain) {
  runBackfill(parseArgs(process.argv.slice(2)))
    .then((summary) => console.log(JSON.stringify(summary, null, 2)))
    .catch((e) => { console.error("Backfill failed:", e.message); process.exit(1); });
}
