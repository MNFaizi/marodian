#!/usr/bin/env node
/**
 * cli.js — Direct tool invocation with JSON output.
 *   node cli.js <command> [flags]
 * Every command prints JSON to stdout. Trading commands honor DRY_RUN.
 */

import { parseArgs } from "util";
import { spawn } from "child_process";
import { repoPath } from "./repo-root.js";
import "./envcrypt.js";

import { getWalletBalances } from "./tools/wallet.js";
import { getMyPositions, getPositionPnl, getOpenOrders } from "./tools/positions.js";
import { getTopCandidates, getSymbolDetail } from "./tools/screening.js";
import { getFundingRate, getOpenInterest, getMarkPrice } from "./tools/market.js";
import { openPosition, closePosition, setLeverage } from "./tools/trading.js";
import { listLessons, addLesson, evolveThresholds, getPerformanceHistory } from "./lessons.js";
import { addToBlacklist, removeFromBlacklist, listBlacklist } from "./symbol-blacklist.js";
import { config } from "./config.js";

function out(data) { console.log(JSON.stringify(data, null, 2)); }
function die(msg) { console.error(JSON.stringify({ error: msg })); process.exit(1); }

function opts(argv, string = [], number = [], boolean = []) {
  const options = {};
  for (const k of string) options[k] = { type: "string" };
  for (const k of number) options[k] = { type: "string" }; // converted to number at call site
  for (const k of boolean) options[k] = { type: "boolean" };
  try {
    const { values } = parseArgs({ args: argv, options, strict: false });
    return values;
  } catch (e) { die(e.message); }
}

const sub = process.argv[2];
const rest = process.argv.slice(3);

async function main() {
  switch (sub) {
    case "balance": return out(await getWalletBalances());

    case "account": {
      const { getAccount, isPaperMode } = await import("./paper-trading.js");
      if (!isPaperMode()) return out({ note: "live mode — use 'balance' and 'positions'" });
      return out(getAccount());
    }

    case "positions": { const o = opts(rest, ["symbol"]); return out(await getMyPositions(o.symbol ? { symbol: o.symbol } : {})); }

    case "pnl": { const o = opts(rest, ["symbol"]); if (!o.symbol) die("--symbol required"); return out(await getPositionPnl({ symbol: o.symbol })); }

    case "orders": { const o = opts(rest, ["symbol"]); return out(await getOpenOrders(o.symbol ? { symbol: o.symbol } : {})); }

    case "candidates": { const o = opts(rest, [], ["limit"]); return out(await getTopCandidates({ limit: o.limit ? Number(o.limit) : undefined })); }

    case "detail": { const o = opts(rest, ["symbol", "interval"]); if (!o.symbol) die("--symbol required"); return out(await getSymbolDetail({ symbol: o.symbol, interval: o.interval })); }

    case "funding": { const o = opts(rest, ["symbol"]); if (!o.symbol) die("--symbol required"); return out(await getFundingRate({ symbol: o.symbol })); }

    case "openinterest": { const o = opts(rest, ["symbol"]); if (!o.symbol) die("--symbol required"); return out(await getOpenInterest({ symbol: o.symbol })); }

    case "mark": { const o = opts(rest, ["symbol"]); if (!o.symbol) die("--symbol required"); return out(await getMarkPrice({ symbol: o.symbol })); }

    case "open": {
      const o = opts(rest, ["symbol", "side", "leverage", "notional", "tp", "sl", "strategy"]);
      if (!o.symbol || !o.side) die("--symbol and --side LONG|SHORT required");
      return out(await openPosition({
        symbol: o.symbol, side: o.side.toUpperCase(),
        leverage: o.leverage ? Number(o.leverage) : undefined,
        notional_usd: o.notional ? Number(o.notional) : undefined,
        take_profit_pct: o.tp ? Number(o.tp) : undefined,
        stop_loss_pct: o.sl ? Number(o.sl) : undefined,
        strategy: o.strategy,
      }));
    }

    case "close": {
      const o = opts(rest, ["symbol", "reason"]);
      if (!o.symbol) die("--symbol required");
      return out(await closePosition({ symbol: o.symbol, reason: o.reason }));
    }

    case "leverage": {
      const o = opts(rest, ["symbol", "leverage"]);
      if (!o.symbol || !o.leverage) die("--symbol and --leverage required");
      return out(await setLeverage({ symbol: o.symbol, leverage: Number(o.leverage) }));
    }

    case "screen": { const { runScreeningCycle } = await import("./index.js"); return out(await runScreeningCycle({ silent: rest.includes("--silent") })); }

    case "manage": { const { runManagementCycle } = await import("./index.js"); return out(await runManagementCycle({ silent: rest.includes("--silent") })); }

    case "config":
      if (rest[0] === "get") return out(config);
      if (rest[0] === "set") {
        const fs = await import("fs");
        const key = rest[1], value = rest[2];
        if (!key) die("config set <key> <value>");
        const p = repoPath("user-config.json");
        const u = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : {};
        u[key] = isNaN(Number(value)) ? (value === "true" ? true : value === "false" ? false : value) : Number(value);
        fs.writeFileSync(p, JSON.stringify(u, null, 2));
        return out({ saved: true, key, value: u[key] });
      }
      die("config get | config set <key> <value>");

    case "lessons":
      if (rest[0] === "add") return out(addLesson({ text: rest.slice(1).join(" ") }));
      return out(listLessons());

    case "evolve": return out(evolveThresholds());

    case "performance": { const o = opts(rest, [], ["limit"]); return out(getPerformanceHistory({ limit: o.limit ? Number(o.limit) : undefined })); }

    case "backfill": {
      // Reconcile historical realized PnL in lessons.json with the exchange's
      // actual closed-position records (Bybit). Dry-run unless --apply.
      const { runBackfill } = await import("./tools/backfill-pnl.js");
      const o = opts(rest, [], ["window", "limit"], ["apply"]);
      return out(await runBackfill({
        apply: Boolean(o.apply),
        window: o.window ? Number(o.window) : 60,
        limit: o.limit ? Number(o.limit) : null,
      }));
    }

    case "blacklist":
      if (rest[0] === "add") { const o = opts(rest.slice(1), ["symbol", "reason"]); return out(addToBlacklist({ symbol: o.symbol, reason: o.reason })); }
      if (rest[0] === "remove") { const o = opts(rest.slice(1), ["symbol"]); return out(removeFromBlacklist({ symbol: o.symbol })); }
      return out(listBlacklist());

    case "start": {
      const child = spawn("node", [repoPath("index.js"), ...rest], { stdio: "inherit" });
      child.on("exit", (c) => process.exit(c || 0));
      return;
    }

    default:
      die(`Unknown command: ${sub || "(none)"}\nCommands: balance positions pnl orders candidates detail funding openinterest mark open close leverage screen manage config lessons evolve performance backfill blacklist start`);
  }
}

main().catch((e) => die(e.message));
