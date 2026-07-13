/**
 * strategy-library.js — Named trading strategies (strategy-library.json).
 * JSON CRUD with an active strategy. Seeded with futures defaults.
 */

import fs from "fs";
import { log } from "../core/logger.js";
import { writeJsonAtomic } from "../core/atomic-write.js";
import { repoPath } from "../../repo-root.js";

const FILE = repoPath("strategy-library.json");

const DEFAULTS = {
  trend_follow_supertrend: {
    description: "Follow Supertrend direction; enter on break, exit on flip.",
    rules: "Side from Supertrend. SL 8%, TP via trailing (arm 8%, drop 3%). Leverage 3x.",
    leverage: 3,
  },
  mean_reversion_rsi: {
    description: "Fade RSI extremes with Bollinger confirmation.",
    rules: "LONG when RSI oversold + close <= lower band; SHORT mirror. SL 6%, TP at middle band.",
    leverage: 2,
  },
  funding_fade: {
    description: "Fade extreme funding rates (crowded positioning).",
    rules: "LONG when funding very negative; SHORT when very positive. Tight SL, scale out.",
    leverage: 2,
  },
  breakout_momentum: {
    description: "Trade 24h movers with aligned trend.",
    rules: "Enter on strong 24h move + Supertrend aligned. Trailing TP, wide SL.",
    leverage: 3,
  },
};

function load() {
  if (!fs.existsSync(FILE)) return { strategies: { ...DEFAULTS }, active: "trend_follow_supertrend" };
  try {
    const d = JSON.parse(fs.readFileSync(FILE, "utf8"));
    if (!d.strategies) d.strategies = { ...DEFAULTS };
    return d;
  } catch { return { strategies: { ...DEFAULTS }, active: "trend_follow_supertrend" }; }
}
function save(data) { writeJsonAtomic(FILE, data); }

export function listStrategies() {
  const data = load();
  return {
    active: data.active || null,
    strategies: Object.entries(data.strategies).map(([name, s]) => ({ name, active: name === data.active, ...s })),
  };
}

export function getStrategy({ name } = {}) {
  const data = load();
  const key = name || data.active;
  if (!key || !data.strategies[key]) return { success: false, error: "strategy not found" };
  return { success: true, name: key, active: key === data.active, ...data.strategies[key] };
}

export function addStrategy({ name, description, rules, leverage } = {}) {
  if (!name || !description) return { success: false, error: "name and description required" };
  const data = load();
  data.strategies[name] = { description: String(description), rules: rules ? String(rules) : "", leverage: Number(leverage) || null };
  save(data);
  log("strategy", `Added strategy: ${name}`);
  return { success: true, name };
}

export function removeStrategy({ name } = {}) {
  const data = load();
  if (!data.strategies[name]) return { success: false, error: "strategy not found" };
  delete data.strategies[name];
  if (data.active === name) data.active = Object.keys(data.strategies)[0] || null;
  save(data);
  return { success: true, name };
}

export function setActiveStrategy({ name } = {}) {
  const data = load();
  if (!data.strategies[name]) return { success: false, error: "strategy not found" };
  data.active = name;
  save(data);
  log("strategy", `Active strategy: ${name}`);
  return { success: true, active: name };
}
