# Marodian

**Autonomous USDT-M Futures trading agent, powered by LLMs. Runs on Binance or Bybit.**

Ported from [Meridian](https://github.com/yunus-0x/meridian) (a Solana Meteora DLMM liquidity
agent). The LLM agent harness (ReAct loop, cron orchestration, config/state/learning infra,
Telegram, CLI) is reused; the domain layer is rewritten for USDT-M perpetual futures, with a
pluggable exchange layer — Binance and Bybit adapters behind a single shared interface.

- **Pick your exchange**: Binance USDT-M or Bybit linear — one active at a time, selected via a
  single config key. Both use identical symbol names (e.g. `BTCUSDT`).
- **Screens** USDT-M perpetuals with a combined score: TA (RSI / Supertrend / Bollinger, computed
  locally from klines) **+** futures-native (funding rate, open interest, 24h momentum/volume).
- **Trades** long/short with leverage + server-side stop-loss, gated behind `TRADE_MODE=paper`.
- **Manages** open positions via a fast mark-price poller (stop-loss / take-profit / trailing /
  liquidation-distance / adverse-funding exits).
- **Learns** from closed positions (lessons, performance, threshold evolution, Darwinian weights).

> ⚠️ Autonomous leveraged trading carries real financial risk. **Paper mode is the default** —
> no real orders are placed until you explicitly set `TRADE_MODE=live`. Start paper, verify, then
> go live with conservative caps. Not financial advice.

---

## Exchanges (Binance or Bybit)

One exchange is active at a time. Both adapters implement the same named interface and return
Binance-shaped objects, so the whole pipeline (wallet / positions / trading / market /
screening / paper trading) is exchange-agnostic — the Bybit V5 adapter does the translation.

| | Binance | Bybit |
|---|---|---|
| Market | USDT-M Futures (`/fapi/v1`, `/fapi/v2`) | Linear / USDT perps (V5, `category=linear`) |
| Symbol format | `BTCUSDT` | `BTCUSDT` (identical) |
| Auth | HMAC-SHA256 over query/body | BAPI HMAC-SHA256 headers |
| Select with | `EXCHANGE=binance` (default) | `EXCHANGE=bybit` |

Select the active exchange via `EXCHANGE` in `.env` (or `exchange` in `user-config.json`), then
restart. The boot log confirms which is live:

```
Marodian starting — 🟡 PAPER (virtual ledger, no real orders) | bybit mainnet | screen glm/glm-5.1
```

Notes:
- `TESTNET=true` is a **single universal flag** that applies to whichever exchange is active
  (Binance testnet, or Bybit Demo Trading host `api-demo.bybit.com`). Legacy per-exchange vars
  `BINANCE_TESTNET` / `BYBIT_TESTNET` still work as fallbacks; `BYBIT_BASE_URL` overrides either.
- Bybit only: `BYBIT_ACCOUNT_TYPE=UNIFIED` (default, modern UTA) or `CONTRACT`, used by the
  wallet-balance endpoint.
- Switching exchanges does **not** migrate open positions — flatten on the old exchange first.

---

## Paper trading (default)

Out of the box `TRADE_MODE=paper`: **no real orders** ever touch the exchange, but the agent runs
its full cycle on a **virtual ledger** (`paper-account.json`):
- Opens are recorded at the **real mainnet mark price**, margin deducted from a virtual balance
  (default 1000 USDT, configurable via `paperStartingBalanceUsd`).
- The mark-price exit poller manages paper positions exactly like live ones — stop-loss,
  take-profit, trailing, liquidation-distance, adverse funding.
- Closes realize PnL (minus simulated taker fees + funding) and update the ledger.
- Closed history feeds `lessons`/performance/threshold-evolution like live trades.

So screening, opening, managing, and closing all happen with live market data and zero risk.
Inspect the ledger any time: `node cli.js account`.

Go live only when ready: set `TRADE_MODE=live` (the agent warns on boot and notifies Telegram).

---

## Requirements
- Node.js 18+
- API key + secret for your chosen exchange with **Futures / Linear** permission
  (read-only is fine in paper mode; never enable withdrawals):
  - **Binance** — enable the *Futures* permission on the key.
  - **Bybit** — a key on a Unified Trade Account (UTA); `BYBIT_ACCOUNT_TYPE=UNIFIED` by default.
- An OpenAI-compatible LLM endpoint (`LLM_BASE_URL` + `LLM_API_KEY` + `LLM_MODEL`).

## Setup
```bash
cd marodian
npm install
cp .env.example .env            # then edit .env: pick EXCHANGE + set API keys + LLM
cp user-config.example.json user-config.json   # optional: tune risk/screening
```

`.env` essentials (see `.env.example` for the full commented template):

```env
EXCHANGE=bybit                       # binance (default) | bybit
API_KEY=...                          # generic; works for either exchange
API_SECRET=...
# Or exchange-specific names (generic API_KEY/API_SECRET take precedence if set):
#   BINANCE_API_KEY=...     BINANCE_API_SECRET=...
#   BYBIT_API_KEY=...       BYBIT_API_SECRET=...

TRADE_MODE=paper                     # paper (default, no real orders) | live
TESTNET=false                        # universal; applies to the active exchange
BYBIT_ACCOUNT_TYPE=UNIFIED           # Bybit only: UNIFIED | CONTRACT

# OpenAI-compatible LLM. Simplest path: OPENROUTER_API_KEY alone (baseURL + model
# default to OpenRouter). Or set LLM_BASE_URL + LLM_API_KEY + LLM_MODEL for any endpoint.
OPENROUTER_API_KEY=sk-or-...

# TELEGRAM_BOT_TOKEN=...             # optional
# TELEGRAM_CHAT_ID=...
```

Optionally tune risk/screening in `user-config.json` (copied above; any field can also go
here instead of `.env`; `.env` wins on conflicts):

```json
{ "exchange": "bybit", "tradeMode": "paper", "testnet": false,
  "bybitAccountType": "UNIFIED",
  "maxLeverage": 5, "maxNotionalPerPosition": 500,
  "maxPositions": 3, "marginType": "ISOLATED", "serverSideStopLoss": true }
```

## Run
```bash
npm run dev       # paper mode (forces TRADE_MODE=paper) — autonomous agent + REPL
npm start         # honors .env: paper unless TRADE_MODE=live (warns loudly on boot)
```

REPL commands: `/status` `/positions` `/candidates` `/screen` `/manage` `/stop`, or free-form chat.

## CLI (JSON output, every tool)
```bash
node cli.js balance
node cli.js positions [--symbol BTCUSDT]
node cli.js candidates --limit 5
node cli.js funding --symbol BTCUSDT
node cli.js open --symbol BTCUSDT --side LONG --notional 100 --leverage 3 --sl 8   # paper-gated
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
config.js           .env + user-config.json → config; exchange selection + trade mode; paper default
prompt.js           SCREENER / MANAGER / GENERAL futures prompts
state.js            Per-symbol position registry + exit engine (peak/trailing confirmation)
lessons.js          Lessons + performance + threshold evolution
symbol-memory.js    Per-symbol history + cooldowns
telegram.js         Transport + open/close/liquidation notifications
cli.js              Every tool as a subcommand (JSON)

tools/
  exchanges/
    binance.js       Binance USDT-M Futures adapter (/fapi/v1, /fapi/v2); HMAC-signed REST
    bybit.js         Bybit V5 adapter (linear / USDT perps) — translates to Binance-shaped objects
  exchange.js        Active-exchange dispatcher — re-exports binance | bybit via config.exchange.id
  trading.js         open/close/leverage/TP/SL — paper-gated order execution
  positions.js       positions, PnL, open orders
  wallet.js          account balances
  market.js          funding, open interest, mark price, 24h tickers
  screening.js       combined TA + futures-native candidate scoring
  chart-indicators.js RSI / Supertrend / Bollinger / Fibonacci + presets
  definitions.js     OpenAI tool schemas (35 tools)
  executor.js        Dispatch + safety checks + paper gate + notifications
```

## Safety design
- `TRADE_MODE=paper` default (equivalently `DRY_RUN=true`, kept as a legacy alias); order tools
  return `{ dry_run, would_execute }` and place **no** order.
- Executor pre-flight: leverage ≤ cap, notional ≤ cap, position count < max, balance ≥ min,
  symbol not blacklisted, no duplicate direction.
- Server-side stop-loss placed on every live open (survives agent downtime).
- Once-per-session open guard (ported from Meridian) prevents duplicate opens.
- Tick-confirmed exits — a single noisy mark price can't close a position.
- Going live is deliberate: loud boot warning + Telegram notice naming the active exchange.

## Live-readiness checklist
1. `npm run test:syntax` passes.
2. `node cli.js balance` / `positions` return real data on your chosen exchange (keys working).
3. `node cli.js candidates` shows sensible scored symbols.
4. `node cli.js open ...` returns a `dry_run` payload (gate confirmed).
5. Run `npm run dev` (paper) — watch screening + management cycles.
6. Only then set `TRADE_MODE=live`, keep leverage/notional conservative, and monitor.

## Disclaimer
As-is, no warranty. You can lose funds. This is not financial advice.
