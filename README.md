# Marodian

**Autonomous Binance USDT-M Futures trading agent, powered by LLMs.**

Ported from [Meridian](https://github.com/yunus-0x/meridian) (a Solana Meteora DLMM liquidity
agent). The LLM agent harness (ReAct loop, cron orchestration, config/state/learning infra,
Telegram, CLI) is reused; the domain layer is rewritten for Binance Futures.

- **Screens** USDT-M perpetuals with a combined score: TA (RSI / Supertrend / Bollinger, computed
  locally from klines) **+** futures-native (funding rate, open interest, 24h momentum/volume).
- **Trades** long/short with leverage + server-side stop-loss, gated behind `DRY_RUN`.
- **Manages** open positions via a fast mark-price poller (stop-loss / take-profit / trailing /
  liquidation-distance / adverse-funding exits).
- **Learns** from closed positions (lessons, performance, threshold evolution, Darwinian weights).

> ⚠️ Autonomous leveraged trading carries real financial risk. **`DRY_RUN=true` is the default** —
> no real orders are placed until you explicitly disable it. Start dry, verify, then go live with
> conservative caps. Not financial advice.

---

## Paper trading (default)
Out of the box `TRADE_MODE=paper`: **no real orders** ever touch Binance, but the
agent runs its full cycle on a **virtual ledger** (`paper-account.json`):
- Opens are recorded at the **real mainnet mark price**, margin deducted from a
  virtual balance (default 1000 USDT, configurable via `paperStartingBalanceUsd`).
- The mark-price exit poller manages paper positions exactly like live ones —
  stop-loss, take-profit, trailing, liquidation-distance, adverse funding.
- Closes realize PnL (minus simulated taker fees + funding) and update the ledger.
- Closed history feeds `lessons`/performance/threshold-evolution like live trades.

So screening, opening, managing, and closing all happen with live market data and
zero risk. Inspect the ledger any time: `node cli.js account`.

Go live only when ready: set `TRADE_MODE=live` (the agent warns on boot).

---

## Requirements
- Node.js 18+
- Binance API key + secret with **Futures** permission (read-only is fine while `DRY_RUN=true`;
  never enable withdrawals)
- An OpenAI-compatible LLM key (OpenRouter by default)

## Setup
```bash
cd marodian
npm install
cp .env.example .env            # fill in BINANCE_API_KEY/SECRET + OPENROUTER_API_KEY
cp user-config.example.json user-config.json   # optional: tune risk/screening
```

`.env` essentials:
```env
BINANCE_API_KEY=...
BINANCE_API_SECRET=...
DRY_RUN=true                    # no real orders until false
OPENROUTER_API_KEY=sk-or-...
# TELEGRAM_BOT_TOKEN=...        # optional
# TELEGRAM_CHAT_ID=...
```

`user-config.json` risk caps (defaults shown):
```json
{ "dryRun": true, "maxLeverage": 5, "maxNotionalPerPosition": 500,
  "maxPositions": 3, "marginType": "ISOLATED", "serverSideStopLoss": true }
```

## Run
```bash
npm run dev       # DRY_RUN autonomous agent + REPL
npm start         # live if DRY_RUN=false in .env (warns loudly on boot)
```

REPL commands: `/status` `/positions` `/candidates` `/screen` `/manage` `/stop`, or free-form chat.

## CLI (JSON output, every tool)
```bash
node cli.js balance
node cli.js positions [--symbol BTCUSDT]
node cli.js candidates --limit 5
node cli.js funding --symbol BTCUSDT
node cli.js open --symbol BTCUSDT --side LONG --notional 100 --leverage 3 --sl 8   # DRY_RUN-gated
node cli.js close --symbol BTCUSDT
node cli.js screen           # one AI screening cycle
node cli.js manage           # one AI management cycle
node cli.js config get
node cli.js config set stopLossPct -6
node cli.js lessons [add "text"]
node cli.js evolve           # nudge screening thresholds from closed-position history
```

## PM2 (VPS / always-on)
```bash
npm run pm2:start
npm run pm2:restart   # after .env / code changes
```

## Architecture
```
index.js            Entry: REPL + cron (screen/manage) + mark-price exit poller + Telegram
agent.js            ReAct loop (LLM → tool call → repeat)  [reused verbatim]
config.js           .env + user-config.json → config; dryRun default true
prompt.js           SCREENER / MANAGER / GENERAL futures prompts
state.js            Per-symbol position registry + exit engine (peak/trailing confirmation)
lessons.js          Lessons + performance + threshold evolution
symbol-memory.js    Per-symbol history + cooldowns
telegram.js         Transport + open/close/liquidation notifications
cli.js              Every tool as a subcommand (JSON)

tools/
  exchanges/
    binance.js       Binance HMAC-signed REST client (/fapi/v1, /fapi/v2)
    bybit.js         Bybit V5 adapter — translates to Binance-shaped objects
  exchange.js        Active-exchange dispatcher (binance | bybit via config.exchange.id)
  trading.js         open/close/leverage/TP/SL — DRY_RUN-gated order execution
  positions.js       positions, PnL, open orders
  wallet.js          account balances
  market.js          funding, open interest, mark price, 24h tickers
  screening.js       combined TA + futures-native candidate scoring
  chart-indicators.js RSI / Supertrend / Bollinger / Fibonacci + presets
  definitions.js     OpenAI tool schemas (35 tools)
  executor.js        Dispatch + safety checks + DRY_RUN gate + notifications
```

## Safety design
- `DRY_RUN=true` default; order tools return `{ dry_run, would_execute }` and place **no** order.
- Executor pre-flight: leverage ≤ cap, notional ≤ cap, position count < max, balance ≥ min,
  symbol not blacklisted, no duplicate direction.
- Server-side stop-loss placed on every live open (survives agent downtime).
- Once-per-session open guard (ported from Meridian) prevents duplicate opens.
- Tick-confirmed exits — a single noisy mark price can't close a position.
- Disabling DRY_RUN is deliberate: loud boot warning + Telegram notice.

## Live-readiness checklist
1. `npm run test:syntax` passes.
2. `node cli.js balance` / `positions` return real data (keys working).
3. `node cli.js candidates` shows sensible scored symbols.
4. `node cli.js open ...` returns `dry_run` payload (gate confirmed).
5. Run `npm run dev` (DRY_RUN) — watch screening + management cycles.
6. Only then set `DRY_RUN=false`, keep leverage/notional conservative, and monitor.

## Disclaimer
As-is, no warranty. You can lose funds. This is not financial advice.
