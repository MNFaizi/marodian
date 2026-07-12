/**
 * config.js — Runtime config for the Marodian Binance Futures agent.
 * Merges .env (via envcrypt) + user-config.json at the repo root.
 *
 * All fields optional — defaults shown. Futures-native: risk caps, screening
 * filters (TA + funding/OI), management (SL/TP/trailing/liquidation).
 *
 * Safety: dryRun defaults to true. No real orders are placed until it is false.
 */

import fs from "fs";
import { REPO_ROOT, repoPath } from "../../repo-root.js";

export { REPO_ROOT, repoPath };

const USER_CONFIG_PATH = repoPath("user-config.json");

function parseBool(value, dflt = false) {
  if (value == null) return dflt;
  if (typeof value === "boolean") return value;
  const s = String(value).trim().toLowerCase();
  if (s === "") return dflt;
  return s === "true" || s === "1" || s === "yes" || s === "on";
}

function numeric(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function nonEmptyString(...values) {
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

const u = fs.existsSync(USER_CONFIG_PATH)
  ? JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"))
  : {};

// user-config → env layering (env wins if already set by .env)
if (u.dryRun !== undefined) process.env.DRY_RUN ||= String(u.dryRun);
if (u.llmModel) process.env.LLM_MODEL ||= u.llmModel;
if (u.llmBaseUrl) process.env.LLM_BASE_URL ||= u.llmBaseUrl;
if (u.llmApiKey) process.env.LLM_API_KEY ||= u.llmApiKey;
if (u.exchange !== undefined) process.env.EXCHANGE ||= String(u.exchange).toLowerCase();
if (u.bybitAccountType) process.env.BYBIT_ACCOUNT_TYPE ||= String(u.bybitAccountType).toUpperCase();
if (u.telegramChatId) process.env.TELEGRAM_CHAT_ID ||= String(u.telegramChatId);

// ─── Exchange selection ────────────────────────────────────────────────────
// One active exchange at a time. "binance" (default) | "bybit".
// Switch by setting `exchange` in user-config.json or EXCHANGE in .env, then restart.
const exchangeId = String(process.env.EXCHANGE || "").toLowerCase() === "bybit" ? "bybit" : "binance";

// Testnet: a single universal flag. TESTNET (env or user-config `testnet`) applies
// to whichever exchange is active. Legacy per-exchange vars (BINANCE_TESTNET /
// BYBIT_TESTNET) still work as fallbacks for existing .env files.
if (u.testnet !== undefined) process.env.TESTNET ||= String(u.testnet);
if (u.binanceTestnet !== undefined) process.env.BINANCE_TESTNET ||= String(u.binanceTestnet);
const testnetEnv =
  process.env.TESTNET ??
  (exchangeId === "bybit" ? process.env.BYBIT_TESTNET : process.env.BINANCE_TESTNET);

// Trade-mode resolution: "paper" (virtual ledger, NO real orders, real market data)
// or "live" (real exchange orders). DRY_RUN=true forces paper; default is paper.
const tradeModeRaw = nonEmptyString(u.tradeMode, process.env.TRADE_MODE, "");
let tradeMode = String(tradeModeRaw || "").toLowerCase();
if (!tradeMode) {
  const dryRunFlag = parseBool(u.dryRun !== undefined ? u.dryRun : process.env.DRY_RUN, true);
  tradeMode = dryRunFlag ? "paper" : "live";
}
if (tradeMode !== "live") tradeMode = "paper";
const dryRun = tradeMode !== "live"; // legacy alias: true unless live
const testnet = parseBool(testnetEnv, false);

const indicatorUserConfig = u.chartIndicators ?? {};

export const config = {
  // ─── Safety / Trade Mode ─────────────────────────────────
  tradeMode,            // "paper" (virtual ledger, no real orders) | "live"
  dryRun,               // true when tradeMode !== "live" (legacy alias)
  paper: {
    startingBalanceUsd: numeric(u.paperStartingBalanceUsd) ?? 1000,
    takerFeePct: numeric(u.paperTakerFeePct) ?? 0.05,    // taker fee per side, %
    applyFunding: parseBool(u.paperApplyFunding, true),   // accrue funding on paper positions
  },
  exchange: {
    id: exchangeId,            // "binance" | "bybit" — the active exchange
    testnet,
    quoteAsset: nonEmptyString(u.quoteAsset, "USDT"),
    // Restrict the screening universe. [] = scan all USDT perps.
    symbolWhitelist: Array.isArray(u.symbolWhitelist) ? u.symbolWhitelist : [],
    // Bybit account type for the wallet-balance endpoint (UNIFIED = modern UTA default).
    bybitAccountType: nonEmptyString(u.bybitAccountType, "UNIFIED"), // UNIFIED | CONTRACT
  },
  // Back-compat alias: older code / dashboards may read config.binance.*.
  // Points at config.exchange so existing references keep working.
  get binance() { return this.exchange; },

  // ─── Risk Limits (hard caps enforced by the executor) ─────
  risk: {
    maxPositions: numeric(u.maxPositions) ?? 3,
    maxNotionalPerPosition: numeric(u.maxNotionalPerPosition) ?? 500, // USD hard ceiling
    maxRiskBalancePct: numeric(u.maxRiskBalancePct) ?? 0.20, // fraction of balance at risk across ALL positions
    maxLeverage: numeric(u.maxLeverage) ?? 5,             // hard cap; LLM cannot exceed
    defaultLeverage: numeric(u.defaultLeverage) ?? 3,
    minBalanceToOpen: numeric(u.minBalanceToOpen) ?? 20,  // USDT wallet floor
    marginType: nonEmptyString(u.marginType, "ISOLATED"),  // ISOLATED | CROSSED
    serverSideStopLoss: parseBool(u.serverSideStopLoss, true), // place real SL order when live
  },

  // ─── Position Management ──────────────────────────────────
  management: {
    deployAmountUsd: numeric(u.deployAmountUsd) ?? 50,   // notional floor per trade (min-open)
    // positionSizePct kept for back-compat; superseded by risk.maxRiskBalancePct (see computePositionNotional).
    positionSizePct: numeric(u.positionSizePct) ?? 0.2,   // [deprecated] fraction of available margin
    stopLossPct: numeric(u.stopLossPct) ?? -8,            // close when unrealized PnL <= this %
    takeProfitPct: numeric(u.takeProfitPct) ?? 15,        // close when unrealized PnL >= this %
    trailingTakeProfit: parseBool(u.trailingTakeProfit, true),
    trailingTriggerPct: numeric(u.trailingTriggerPct) ?? 8,  // arm trailing at this PnL %
    trailingDropPct: numeric(u.trailingDropPct) ?? 3,        // close when PnL drops this % from peak
    pnlSanityMaxDiffPct: numeric(u.pnlSanityMaxDiffPct) ?? 10,
    minLiquidationDistancePct: numeric(u.minLiquidationDistancePct) ?? 15, // force-close if liq closer than this
    maxAdverseFundingPct: numeric(u.maxAdverseFundingPct) ?? 0.10, // per-8h; skip/exit if funding too adverse
    minAgeBeforeFundingCheckMin: numeric(u.minAgeBeforeFundingCheckMin) ?? 60,
  },

  // ─── Screening (TA + futures-native) ──────────────────────
  screening: {
    timeframe: nonEmptyString(u.timeframe, "15m"),
    limit: numeric(u.screeningLimit) ?? 12,
    minQuoteVolume24h: numeric(u.minQuoteVolume24h) ?? 50_000_000, // $50M 24h volume
    // Auto-evolve the 24h volume floor toward winners' volume (see evolveThresholds
    // in lessons.js). Off by default: winner/loser volume distributions overlap, so
    // the ratchet shrinks the candidate pool without improving win rate.
    evolveMinVolume: parseBool(u.evolveMinVolume, false),
    minOpenInterestUsd: numeric(u.minOpenInterestUsd) ?? 5_000_000,
    maxAbsFundingRate: numeric(u.maxAbsFundingRate) ?? 0.0005, // 0.05% per 8h
    minOiChangePct: numeric(u.minOiChangePct) ?? null,         // null = no filter
    // TA filters (chart-indicators presets)
    requireTrend: parseBool(u.requireTrend, true),
    rsiOversold: numeric(u.rsiOversold) ?? 35,
    rsiOverbought: numeric(u.rsiOverbought) ?? 70,
    sortBy: nonEmptyString(u.sortBy, "score"), // score | volume | absFunding
    symbolBlacklist: Array.isArray(u.symbolBlacklist) ? u.symbolBlacklist : [],
  },

  // ─── Symbol Memory / Anti-churn ──────────────────────────
  symbolMemory: {
    cooldownAfterCloseMin: numeric(u.cooldownAfterCloseMin) ?? 60,    // block re-entry after ANY close (anti-churn)
    cooldownAfterLossesH: numeric(u.cooldownAfterLossesH) ?? 12,      // longer block after N consecutive losses
    consecutiveLossesThreshold: numeric(u.consecutiveLossesThreshold) ?? 3,
  },

  // ─── Scheduling ───────────────────────────────────────────
  schedule: {
    managementIntervalMin: numeric(u.managementIntervalMin) ?? 10,
    screeningIntervalMin: numeric(u.screeningIntervalMin) ?? 30,
    healthCheckIntervalMin: numeric(u.healthCheckIntervalMin) ?? 60,
  },

  // ─── LLM Settings ─────────────────────────────────────────
  llm: {
    temperature: numeric(u.temperature) ?? 0.4,
    maxTokens: numeric(u.maxTokens) ?? 4096,
    maxSteps: numeric(u.maxSteps) ?? 20,
    managementModel: nonEmptyString(u.managementModel, process.env.LLM_MODEL, "openrouter/healer-alpha"),
    screeningModel: nonEmptyString(u.screeningModel, process.env.LLM_MODEL, "openrouter/healer-alpha"),
    generalModel: nonEmptyString(u.generalModel, process.env.LLM_MODEL, "openrouter/healer-alpha"),
  },

  // ─── Darwinian Signal Weighting ───────────────────────────
  darwin: {
    enabled: parseBool(u.darwinEnabled, true),
    windowDays: numeric(u.darwinWindowDays) ?? 60,
    recalcEvery: numeric(u.darwinRecalcEvery) ?? 5,
    boostFactor: numeric(u.darwinBoost) ?? 1.05,
    decayFactor: numeric(u.darwinDecay) ?? 0.95,
    weightFloor: numeric(u.darwinFloor) ?? 0.3,
    weightCeiling: numeric(u.darwinCeiling) ?? 2.5,
    minSamples: numeric(u.darwinMinSamples) ?? 10,
  },

  // ─── Chart Indicators ─────────────────────────────────────
  indicators: {
    enabled: parseBool(indicatorUserConfig.enabled, true),
    entryPreset: nonEmptyString(indicatorUserConfig.entryPreset, "supertrend_break"),
    exitPreset: nonEmptyString(indicatorUserConfig.exitPreset, "supertrend_break"),
    rsiLength: numeric(indicatorUserConfig.rsiLength) ?? 14,
    interval: nonEmptyString(indicatorUserConfig.interval, "15m"),
    candles: numeric(indicatorUserConfig.candles) ?? 200,
    rsiOversold: numeric(indicatorUserConfig.rsiOversold) ?? 35,
    rsiOverbought: numeric(indicatorUserConfig.rsiOverbought) ?? 70,
    requireAllIntervals: parseBool(indicatorUserConfig.requireAllIntervals, false),
  },

  // ─── Real-time PnL poller ─────────────────────────────────
  pnl: {
    pollIntervalSec: numeric(u.pnlPollIntervalSec) ?? 5,
    confirmTicks: numeric(u.pnlConfirmTicks) ?? 2,
  },

  // ─── Opportunity poller ───────────────────────────────────
  opportunity: {
    enabled: parseBool(u.opportunityPollEnabled, true),
    pollIntervalSec: numeric(u.opportunityPollIntervalSec) ?? 60,
    limit: numeric(u.opportunityPollLimit) ?? 12,
    minScore: numeric(u.opportunityMinScore) ?? 50,
  },

  // ─── HiveMind (disabled by default — local learning only) ─
  hiveMind: {
    enabled: parseBool(u.hiveMindEnabled, false),
    url: nonEmptyString(u.hiveMindUrl, ""),
    apiKey: nonEmptyString(u.hiveMindApiKey, ""),
    agentId: u.agentId ?? null,
    pullMode: nonEmptyString(u.hiveMindPullMode, "manual"),
  },

  // ─── Monitoring Dashboard (read-only HTTP server) ───────
  dashboard: {
    enabled: parseBool(u.dashboardEnabled, true),
    host: nonEmptyString(u.dashboardHost, process.env.DASHBOARD_HOST, "127.0.0.1"),
    port: numeric(u.dashboardPort) ?? (Number(process.env.DASHBOARD_PORT) || 8080),
    token: nonEmptyString(u.dashboardToken, process.env.DASHBOARD_TOKEN, ""),
  },
};

/**
 * Size a new position from a risk budget, reaching the min-open notional by
 * adjusting LEVERAGE (margin/risk stays fixed), not by inflating notional.
 *
 *   riskMargin = balance × maxRiskBalancePct / maxPositions   (fixed $ at risk per trade)
 *   notional   = riskMargin × leverage
 *
 * If notional < deployAmountUsd (min-open floor), raise leverage to bridge the gap,
 * capped at maxLeverage. Only if maxLeverage still can't reach the floor do we let the
 * floor clamp inflate notional (and thus margin) as a last resort so small accounts still
 * trade. ponytail: revisit that fallback to SKIP instead if you'd rather honor the risk
 * budget strictly when leverage is exhausted.
 *
 * Returns { notional, leverage } — leverage may be higher than the caller's input.
 */
export function computePositionNotional(walletUsd, leverage) {
  const bal = Math.max(0, Number(walletUsd) || 0);
  const maxPos = Math.max(1, config.risk.maxPositions ?? 1);
  const margin = (bal * (config.risk.maxRiskBalancePct ?? 0.2)) / maxPos;
  const maxLev = Math.max(1, config.risk.maxLeverage ?? 1);
  let lev = Math.max(1, Number(leverage) || config.risk.defaultLeverage || 1);
  const floor = config.management.deployAmountUsd ?? 50;
  const ceil = config.risk.maxNotionalPerPosition ?? 500;

  // Reach min-open by raising leverage (risk stays = margin), capped at maxLeverage.
  if (margin * lev < floor && margin > 0) {
    const needed = Math.ceil(floor / margin);
    lev = Math.min(Math.max(lev, needed), maxLev);
  }

  // Last resort: if leverage capped out below floor, bump notional to floor (margin grows).
  const notional = Math.min(ceil, Math.max(floor, margin * lev));
  return { notional: Math.round(notional), leverage: lev };
}

/**
 * Re-read user-config.json and apply updated screening/management thresholds
 * to the in-memory config (after threshold evolution). No restart needed.
 */
export function reloadScreeningThresholds() {
  try {
    if (!fs.existsSync(USER_CONFIG_PATH)) return;
    const fresh = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"));
    const s = config.screening;
    const m = config.management;
    for (const key of ["minQuoteVolume24h", "minOpenInterestUsd", "maxAbsFundingRate", "minOiChangePct", "rsiOversold", "rsiOverbought"]) {
      if (fresh[key] != null) s[key] = numeric(fresh[key]);
    }
    for (const key of ["stopLossPct", "takeProfitPct", "trailingTriggerPct", "trailingDropPct", "minLiquidationDistancePct", "maxAdverseFundingPct"]) {
      if (fresh[key] != null) m[key] = numeric(fresh[key]);
    }
  } catch { /* ignore */ }
}
