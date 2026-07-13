/**
 * symbol-blacklist.js — Permanent symbol blacklist (symbol-blacklist.json).
 * Symbols here are never traded, regardless of screening results.
 */

import fs from "fs";
import { log } from "../core/logger.js";
import { writeJsonAtomic } from "../core/atomic-write.js";
import { repoPath } from "../../repo-root.js";

const FILE = repoPath("symbol-blacklist.json");

function normalizeSymbol(symbol) {
  return String(symbol || "").trim().toUpperCase();
}

function load() {
  if (!fs.existsSync(FILE)) return { symbols: {} };
  try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return { symbols: {} }; }
}

function save(data) {
  writeJsonAtomic(FILE, data);
}

export function addToBlacklist({ symbol, reason }) {
  const sym = normalizeSymbol(symbol);
  if (!sym) return { success: false, error: "symbol required" };
  const data = load();
  data.symbols[sym] = { reason: String(reason || "blacklisted").slice(0, 200), added_at: new Date().toISOString() };
  save(data);
  log("blacklist", `Blacklisted ${sym}: ${reason || ""}`);
  return { success: true, symbol: sym, reason: data.symbols[sym].reason };
}

export function removeFromBlacklist({ symbol }) {
  const sym = normalizeSymbol(symbol);
  const data = load();
  if (!data.symbols[sym]) return { success: false, error: `${sym} not in blacklist` };
  delete data.symbols[sym];
  save(data);
  log("blacklist", `Removed ${sym} from blacklist`);
  return { success: true, symbol: sym };
}

export function listBlacklist() {
  const data = load();
  const entries = Object.entries(data.symbols).map(([symbol, v]) => ({ symbol, reason: v.reason, added_at: v.added_at }));
  return { total: entries.length, symbols: entries };
}

export function isBlacklisted(symbol) {
  const sym = normalizeSymbol(symbol);
  return Boolean(load().symbols[sym]);
}
