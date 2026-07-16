/**
 * config.js — Runtime config for the Marodian Binance Futures agent.
 * Merges .env (via envcrypt) + user-config.json at the repo root.
 *
 * All fields optional — defaults shown. Futures-native: risk caps, screening
 * filters (TA + funding/OI), management (SL/TP/trailing/liquidation).
 *
 * Safety: dryRun defaults to true. No real orders are placed until it is false.
 *
 * Hot-reload: reloadConfig() re-reads .env + user-config.json and mutates the
 * HOT_SECTIONS of the live `config` object in place — no restart needed for
 * risk/management/screening/llm/darwin/indicators/pnl/opportunity/symbolMemory.
 * Cold sections (tradeMode/exchange/keys/testnet/paper/dashboard/schedule) are
 * deliberately NOT hot-applied — flipping them mid-run is dangerous or needs
 * re-subscription. Edit + send SIGHUP/SIGUSR1 (or /reload in the REPL).
 */

import fs from "fs";
import { REPO_ROOT, repoPath } from "../../repo-root.js";
import { loadEnv } from "./envcrypt.js";
import { log } from "./logger.js";

export { REPO_ROOT, repoPath };

const USER_CONFIG_PATH = repoPath("user-config.json");

// Hot-reloadable sections. Leaves mutated in place by reloadConfig().
// Cold (NOT here): tradeMode, exchange, paper, dashboard, schedule — these
// capture state at construction (clients, sockets, cron) or are dangerous to
// flip mid-position (paper↔live). They require a restart.
const HOT_SECTIONS = [
  "risk", "management", "screening", "llm",
  "darwin", "indicators", "pnl", "opportunity", "symbolMemory",
  "compounding",
];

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

function readUserConfigRaw() {
  // Boot path: a malformed file throws loudly so the bot fails to start
  // rather than silently running on defaults.
  return fs.existsSync(USER_CONFIG_PATH)
    ? JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"))
    : {};
}

function readUserConfigSafe() {
  // Reload path: never crash a running bot on a bad edit. null = unreadable.
  try {
    if (!fs.existsSync(USER_CONFIG_PATH)) return {};
    return JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"));
  } catch {
    return null;
  }
}

// user-config → env layering (env wins if already set by .env). Boot-only: the
// ||= semantics mean re-running it on reload would be a no-op, and on reload we
// want .env (refreshed via loadEnv override) to win anyway.
function applyUserConfigEnvLayering(u) {
  if (u.dryRun !== undefined) process.env.DRY_RUN ||= String(u.dryRun);
  if (u.llmModel) process.env.LLM_MODEL ||= u.llmModel;
  if (u.llmBaseUrl) process.env.LLM_BASE_URL ||= u.llmBaseUrl;
  if (u.llmApiKey) process.env.LLM_API_KEY ||= u.llmApiKey;
  if (u.exchange !== undefined) process.env.EXCHANGE ||= String(u.exchange).toLowerCase();
  if (u.bybitAccountType) process.env.BYBIT_ACCOUNT_TYPE ||= String(u.bybitAccountType).toUpperCase();
  if (u.telegramChatId) process.env.TELEGRAM_CHAT_ID ||= String(u.telegramChatId);
  if (u.testnet !== undefined) process.env.TESTNET ||= String(u.testnet);
  if (u.binanceTestnet !== undefined) process.env.BINANCE_TESTNET ||= String(u.binanceTestnet);
}

/**
 * Pure resolver: given user-config `u` and the CURRENT process.env, return a
 * fresh config object. Called once at boot and again on each reload.
 */
/**
 * Warn when compounding sizing + maxPositions would over-deploy capital:
 * marginFractionPerTrade × maxPositions > 100% means the Nth open will be
 * margin-blocked by the executor. Advisory only — the margin guard still
 * enforces the real limit. Kept out of buildConfig so the resolver stays pure.
 */
export function warnCompoundingConfig(c = config) {
  const cc = c?.compounding;
  if (!cc?.enabled) return;
  const frac = Number(cc.marginFractionPerTrade) || 0;
  const maxPos = Math.max(1, Number(c?.risk?.maxPositions) || 1);
  if (frac * maxPos > 1) {
    log("warn", `compounding: marginFractionPerTrade ${frac} × maxPositions ${maxPos} = ${(frac * maxPos).toFixed(3)} > 100% — later opens today will be margin-blocked. Set marginFractionPerTrade ≈ 1/maxPositions.`);
  }
}

export function buildConfig(u) {
  // ─── Exchange selection ────────────────────────────────────────────────────
  const exchangeId = String(process.env.EXCHANGE || "").toLowerCase() === "bybit" ? "bybit" : "binance";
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

  return {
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
      serverSideTakeProfit: parseBool(u.serverSideTakeProfit, false), // place a real TP order at the LLM's technical TP level (mark-triggered hard ceiling). Off by default: unlike SL (pure protection), a fixed TP caps upside and fires before trailing arms.
    },

    // ─── Position Management ──────────────────────────────────
    management: {
      deployAmountUsd: numeric(u.deployAmountUsd) ?? 50,   // notional floor per trade (min-open)
      // positionSizePct kept for backcompat; superseded by risk.maxRiskBalancePct (see computePositionNotional).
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

    // ─── Compounding + Daily Target (opt-in money management) ─────────────
    // Sizes each trade's margin as equity × marginFractionPerTrade and pauses
    // new opens once the day's equity reaches baseline × (1 + dailyTargetPct).
    // Baseline compounds each UTC day (or the configured timezone). Off by
    // default → sizing/gates behave exactly as before. See daily-goal.js.
    compounding: {
      enabled: parseBool(u.compounding?.enabled, false),
      marginFractionPerTrade: numeric(u.compounding?.marginFractionPerTrade) ?? 0.333,
      dailyTargetPct: numeric(u.compounding?.dailyTargetPct) ?? 0.10,
      dailyMaxLossPct: numeric(u.compounding?.dailyMaxLossPct) ?? null, // null = off
      leverage: numeric(u.compounding?.leverage) ?? null,               // null → risk.defaultLeverage
      timezone: nonEmptyString(u.compounding?.timezone, null),          // null → UTC
      startingBaselineUsd: numeric(u.compounding?.startingBaselineUsd) ?? null,
    },
  };
}

// ─── Boot: build once. envcrypt's loadEnv() already ran on import; apply the
// user-config → env layering, then resolve.
const _bootU = readUserConfigRaw();
applyUserConfigEnvLayering(_bootU);
export const config = buildConfig(_bootU);
warnCompoundingConfig(config);

/**
 * Mutate the HOT_SECTIONS leaves of the live `config` from a freshly-built one.
 * Returns the dotted names of keys that changed. Cold sections are skipped by
 * construction (they're not iterated). Never reassigns top-level keys — imports
 * hold the `config` reference, so we mutate in place.
 */
function applyHot(target, next) {
  const changed = [];
  for (const section of HOT_SECTIONS) {
    const t = target[section];
    const s = next[section];
    if (!t || !s) continue;
    for (const k of Object.keys(s)) {
      const has = Object.prototype.hasOwnProperty.call(t, k);
      if (!has || JSON.stringify(t[k]) !== JSON.stringify(s[k])) {
        t[k] = s[k];
        changed.push(`${section}.${k}`);
      }
    }
  }
  return changed;
}

/**
 * Hot-reload .env + user-config.json into the live config (Tier 1). Safe to call
 * on every SIGHUP/SIGUSR1 or via the REPL /reload command. Returns:
 *   { ok: true, changed: ["risk.maxPositions", ...] }   on success
 *   { ok: false, changed: [], reason: "..." }            on bad env/json (bot keeps running)
 *
 * What reloads immediately: risk, management, screening, llm (temps/models),
 * darwin, indicators, pnl, opportunity, symbolMemory — all read live each cycle.
 * Also refreshes process.env from .env (override), so LLM_API_KEY edits land on
 * the next LLM call.
 *
 * What does NOT reload (restart required): tradeMode/paper↔live, exchange.id,
 * testnet↔mainnet, exchange API keys (captured in the ccxt client at boot),
 * dashboard host/port (bound socket), schedule intervals (captured in cron).
 */
export function reloadConfig() {
  try {
    loadEnv({ override: true }); // re-decrypt + let .env edits win
  } catch (e) {
    return { ok: false, changed: [], reason: `env: ${e.message}` };
  }
  const u = readUserConfigSafe();
  if (u == null) return { ok: false, changed: [], reason: "bad user-config.json" };
  const changed = applyHot(config, buildConfig(u));
  warnCompoundingConfig(config);
  return { ok: true, changed };
}

/**
 * Legacy alias — existing callers (executor.updateConfig, lessons.evolveThresholds)
 * write user-config.json then call this to sync. Now delegates to the full
 * hot-reload so every HOT section stays consistent, not just screening.
 */
export function reloadScreeningThresholds() {
  reloadConfig();
}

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
  // Compounding mode: margin = equity × fraction, notional = margin × leverage.
  // Derived purely from the fraction — deliberately NOT clamped by the legacy
  // deployAmountUsd floor or maxNotionalPerPosition ceiling (those are the
  // fixed-$ controls and would silently truncate a compounding notional). The
  // fraction itself is the risk control; maxLeverage + available-margin still
  // guard the result (executor runSafetyChecks).
  if (config.compounding?.enabled) {
    const frac = Math.min(1, Math.max(0, Number(config.compounding.marginFractionPerTrade) || 0));
    const maxLev = Math.max(1, config.risk.maxLeverage ?? 1);
    const lev = Math.max(1, Math.min(maxLev, config.compounding.leverage ?? config.risk.defaultLeverage ?? 1));
    const margin = Math.max(0, Number(walletUsd) || 0) * frac;
    const notional = Math.round(margin * lev);
    return { notional, leverage: lev, mode: "compounding" };
  }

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
