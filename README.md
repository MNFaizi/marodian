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

## Quick start — from zero to a running bot

Three things, in order: an **LLM brain** (9Router), an **exchange** (Binance or Bybit),
then **Marodian** itself.

> **Requirements:** Node.js 18+; an exchange API key with **Futures / Linear** permission
> (read-only is fine in paper mode; never enable withdrawals); any **OpenAI-compatible** LLM
> endpoint.

### 1. Set up 9Router (the LLM brain)

[9Router](https://github.com/decolua/9router) is a local proxy that exposes 40+ providers
(free/cheap Claude, GPT, Gemini) behind a single OpenAI-compatible endpoint. Marodian's
`.env` points at it by default.

Install and run it — the dashboard opens at <http://localhost:20128>:

```bash
# Option A — npm (desktop)
npm install -g 9router
9router                      # or: npx 9router   (flags: --no-browser, --port 8080, --skip-update)

# Option B — Docker (VPS / always-on)
docker run -d --name 9router -p 20128:20128 \
  -v "$HOME/.9router:/app/data" -e DATA_DIR=/app/data \
  decolua/9router:latest
```

In the 9Router dashboard (**Providers → Connect**):

1. Connect a provider — **Kiro AI** (free Claude, unlimited) or **OpenCode Free** (no auth)
   need no signup; or add your own (OpenAI, Anthropic, OpenRouter, …).
2. Copy the **endpoint API key** shown in the dashboard — you'll paste it into Marodian's `.env`.
3. Pick a **model that supports tool/function calling** (Marodian's ReAct loop depends on it),
   e.g. `kr/claude-sonnet-4.5`, `glm/glm-5.1`, `cc/claude-opus-4-7`.

Leave 9Router running. Sanity-check it:
`curl http://localhost:20128/v1/models -H "Authorization: Bearer <your-9router-key>"`.

<details><summary>Don't want 9Router? Alternatives</summary>

Any OpenAI-compatible endpoint works — set `LLM_BASE_URL` + `LLM_API_KEY` + `LLM_MODEL`:

- **OpenRouter** — `OPENROUTER_API_KEY=sk-or-...` alone (baseURL + model default to OpenRouter).
- **Local** — LM Studio (`http://localhost:1234/v1`, key `lm-studio`) or Ollama.

</details>

### 2. Create exchange API keys

Pick **one** exchange (only one is active at a time):

- **Binance** — create a key with the *Futures* permission enabled.
- **Bybit** — create a key on a Unified Trade Account (UTA); `BYBIT_ACCOUNT_TYPE=UNIFIED`.

Read-only is fine while in paper mode. **Never enable withdrawals.**

### 3. Install Marodian

```bash
cd marodian
npm install
cp .env.example .env                          # then edit it (next step)
cp user-config.example.json user-config.json   # optional: tune risk/screening
```

> Prefer no manual `cp`? Launch the dashboard (`npm run dashboard`, step 6) and it will
> auto-seed `.env` from your inputs on first run.

### 4. Configure `.env`

Open `.env` and set (see `.env.example` for the full commented template):

```env
# --- exchange (one active at a time) ---
EXCHANGE=bybit                        # binance (default) | bybit
API_KEY=...                           # generic; works for either exchange
API_SECRET=...
TESTNET=false                         # universal; applies to the active exchange
BYBIT_ACCOUNT_TYPE=UNIFIED            # Bybit only: UNIFIED | CONTRACT

# --- trade mode ---
TRADE_MODE=paper                      # paper (default, no real orders) | live

# --- LLM = 9Router from step 1 ---
LLM_BASE_URL=http://localhost:20128/v1
LLM_API_KEY=<paste 9Router endpoint key>
LLM_MODEL=kr/claude-sonnet-4.5        # any tool-calling model

# TELEGRAM_BOT_TOKEN=...              # optional
# TELEGRAM_CHAT_ID=...
```

Generic `API_KEY`/`API_SECRET` work for either exchange; per-exchange
`BINANCE_API_KEY` / `BYBIT_API_KEY` are legacy fallbacks. Any field can also live in
`user-config.json` — `.env` wins on conflicts.

Optionally tune risk/screening in `user-config.json` (copied in step 3):

```json
{ "exchange": "bybit", "tradeMode": "paper", "testnet": false,
  "bybitAccountType": "UNIFIED",
  "maxLeverage": 5, "maxNotionalPerPosition": 500,
  "maxPositions": 3, "marginType": "ISOLATED",
  "serverSideStopLoss": true, "serverSideTakeProfit": false }
```

### 5. Verify

```bash
node cli.js balance        # real balances → your exchange keys work
node cli.js candidates     # sensible scored symbols → screening + LLM work
```

### 6. Run

```bash
npm run dev       # paper mode (forces TRADE_MODE=paper) — autonomous agent + REPL
npm start         # honors .env: paper unless TRADE_MODE=live (warns loudly on boot)
npm run dashboard # monitoring + control UI at http://127.0.0.1:8080 (DASHBOARD_PORT / DASHBOARD_TOKEN)
```

REPL commands: `/status` `/positions` `/candidates` `/screen` `/manage` `/stop`, or free-form chat.

The boot log confirms your wiring, e.g.:
`Marodian starting — 🟡 PAPER (virtual ledger, no real orders) | bybit mainnet | screen kr/claude-sonnet-4.5`

When you're ready to trade real money, follow the [Live-readiness checklist](#live-readiness-checklist)
and set `TRADE_MODE=live` last.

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
