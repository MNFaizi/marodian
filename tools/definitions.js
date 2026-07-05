/**
 * tools/definitions.js — OpenAI function-calling schemas for the Marodian agent.
 * Exported `tools` is the array sent to the LLM. additionalProperties:false is
 * injected on export to stop the model from inventing parameters.
 */

const toolDefinitions = [
  // ── Trading: order execution (DRY_RUN-gated) ──────────────────────────────
  {
    type: "function",
    function: {
      name: "open_position",
      description: "Open a new USDT-M futures position with a MARKET order. Position size is auto-computed from the risk budget (balance × maxRiskBalancePct / maxPositions × leverage) — do not pass notional_usd; it is ignored. Leverage may be auto-raised up to maxLeverage to reach the min-open size. A server-side stop-loss is placed automatically when live. Call only once per symbol while no position is open.",
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string", description: "Futures symbol, e.g. BTCUSDT" },
          side: { type: "string", enum: ["LONG", "SHORT"], description: "Direction. LONG = buy, SHORT = sell." },
          leverage: { type: "number", description: "Leverage multiplier (clamped to maxLeverage). Omit for default." },
          notional_usd: { type: "number", description: "IGNORED — size is auto-computed from the risk budget. Kept for schema stability." },
          take_profit_pct: { type: "number", description: "Optional take-profit as positive % from entry." },
          stop_loss_pct: { type: "number", description: "Stop-loss as positive % from entry (defaults to config stopLossPct)." },
          strategy: { type: "string", description: "Optional strategy label for record-keeping." },
        },
        required: ["symbol", "side"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "close_position",
      description: "Close an open position with a MARKET reduce-only order (full size). Also cancels lingering TP/SL orders. Provide a clear reason.",
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string", description: "Futures symbol to close, e.g. BTCUSDT" },
          reason: { type: "string", description: "Why the position is being closed." },
        },
        required: ["symbol"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_leverage",
      description: "Set leverage for a symbol. Capped at maxLeverage.",
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string" },
          leverage: { type: "number", description: "Leverage multiplier." },
        },
        required: ["symbol", "leverage"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "place_take_profit",
      description: "Attach a reduce-only TAKE_PROFIT_MARKET order to the open position at an absolute price.",
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string" },
          price: { type: "number", description: "Absolute take-profit price." },
        },
        required: ["symbol", "price"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "place_stop_loss",
      description: "Attach a reduce-only STOP_MARKET order to the open position at an absolute price.",
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string" },
          price: { type: "number", description: "Absolute stop-loss price." },
        },
        required: ["symbol", "price"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_order",
      description: "Cancel an open conditional order by orderId.",
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string" },
          order_id: { type: "number" },
        },
        required: ["symbol", "order_id"],
      },
    },
  },

  // ── Trading: reads ────────────────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "get_balance",
      description: "Get futures account balances: total wallet USD, available USDT, unrealized PnL.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_positions",
      description: "List all open positions with entry, mark, liquidation, leverage, notional, unrealized PnL and PnL %.",
      parameters: {
        type: "object",
        properties: { symbol: { type: "string", description: "Optional: filter to one symbol." } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_position_pnl",
      description: "Detailed PnL for one position: live metrics, current funding rate, recent funding payments.",
      parameters: {
        type: "object",
        properties: { symbol: { type: "string" } },
        required: ["symbol"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_open_orders",
      description: "List open conditional orders (TP/SL) for a symbol or all.",
      parameters: {
        type: "object",
        properties: { symbol: { type: "string" } },
      },
    },
  },

  // ── Screening & market data ───────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "get_top_candidates",
      description: "Screen the USDT-M universe and return the highest-scoring candidates. Combined score blends TA (Supertrend/RSI/Bollinger) with futures-native signals (funding, open interest, 24h momentum/volume). Each candidate includes a suggested side (LONG/SHORT).",
      parameters: {
        type: "object",
        properties: { limit: { type: "number", description: "Max candidates to return." } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_symbol_detail",
      description: "Full market + indicator detail for one symbol: price, 24h change, volume, funding, open interest, RSI, Supertrend, Bollinger, Fibonacci.",
      parameters: {
        type: "object",
        properties: {
          symbol: { type: "string" },
          interval: { type: "string", description: "Kline interval, e.g. 5m, 15m, 1h, 4h." },
        },
        required: ["symbol"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_funding_rate",
      description: "Current funding rate + next funding time for a symbol.",
      parameters: {
        type: "object",
        properties: { symbol: { type: "string" } },
        required: ["symbol"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_open_interest",
      description: "Current open interest (base + USD) for a symbol.",
      parameters: {
        type: "object",
        properties: { symbol: { type: "string" } },
        required: ["symbol"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_mark_price",
      description: "Mark price + index price for a symbol.",
      parameters: {
        type: "object",
        properties: { symbol: { type: "string" } },
        required: ["symbol"],
      },
    },
  },

  // ── Memory ────────────────────────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "get_symbol_memory",
      description: "Recall past deploy history, win rate, and cooldown for a symbol.",
      parameters: {
        type: "object",
        properties: { symbol: { type: "string" } },
        required: ["symbol"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_symbol_note",
      description: "Attach a free-text note to a symbol's memory.",
      parameters: {
        type: "object",
        properties: { symbol: { type: "string" }, note: { type: "string" } },
        required: ["symbol", "note"],
      },
    },
  },

  // ── Learning ──────────────────────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "get_performance_history",
      description: "Closed-position performance history used for win rate and threshold evolution.",
      parameters: {
        type: "object",
        properties: { limit: { type: "number" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_lesson",
      description: "Save a concrete trading lesson (injected into future cycles).",
      parameters: {
        type: "object",
        properties: { text: { type: "string" }, tags: { type: "array", items: { type: "string" } } },
        required: ["text"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_lessons",
      description: "List saved lessons (pinned first).",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "pin_lesson",
      description: "Pin a lesson so it is always injected.",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "unpin_lesson",
      description: "Unpin a lesson.",
      parameters: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "clear_lessons",
      description: "Clear all non-pinned lessons.",
      parameters: { type: "object", properties: {} },
    },
  },

  // ── Strategy library ──────────────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "list_strategies",
      description: "List saved trading strategies.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "get_strategy",
      description: "Get the active or a named strategy.",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "add_strategy",
      description: "Save a new named strategy (entry/exit rules, leverage, sizing).",
      parameters: {
        type: "object",
        properties: { name: { type: "string" }, description: { type: "string" }, rules: { type: "string" } },
        required: ["name", "description"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "remove_strategy",
      description: "Delete a saved strategy by name.",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_active_strategy",
      description: "Set the active strategy by name.",
      parameters: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
    },
  },

  // ── Blacklist ─────────────────────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "add_to_blacklist",
      description: "Permanently blacklist a symbol so it is never traded.",
      parameters: {
        type: "object",
        properties: { symbol: { type: "string" }, reason: { type: "string" } },
        required: ["symbol"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "remove_from_blacklist",
      description: "Remove a symbol from the blacklist.",
      parameters: {
        type: "object",
        properties: { symbol: { type: "string" } },
        required: ["symbol"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_blacklist",
      description: "List blacklisted symbols.",
      parameters: { type: "object", properties: {} },
    },
  },

  // ── Position instruction ──────────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "set_position_instruction",
      description: "Set a free-text instruction on an open position (e.g. 'hold until funding flips'). The management cycle honors it.",
      parameters: {
        type: "object",
        properties: { symbol: { type: "string" }, instruction: { type: "string" } },
        required: ["symbol", "instruction"],
      },
    },
  },

  // ── Decisions / config ────────────────────────────────────────────────────
  {
    type: "function",
    function: {
      name: "get_recent_decisions",
      description: "Recent structured decisions (open/close/skip) with reasons — answer 'why did you...?' questions from this.",
      parameters: {
        type: "object",
        properties: { limit: { type: "number" } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_config",
      description: "Update a user-config.json field. Supports screening/risk/management/schedule fields. Changes apply on next cycle.",
      parameters: {
        type: "object",
        properties: {
          key: { type: "string", description: "Top-level user-config key, e.g. stopLossPct, maxLeverage, screeningIntervalMin." },
          value: { description: "New value (number, string, boolean, or array)." },
        },
        required: ["key", "value"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "self_update",
      description: "Pull the latest code and restart (git pull). Requires ALLOW_SELF_UPDATE=true.",
      parameters: { type: "object", properties: {} },
    },
  },
];

export const tools = toolDefinitions.map((tool) => ({
  ...tool,
  function: {
    ...tool.function,
    parameters: tool.function.parameters?.type === "object"
      ? { additionalProperties: false, ...tool.function.parameters }
      : tool.function.parameters,
  },
}));

export const toolNames = new Set(tools.map((t) => t.function.name));
