/**
 * index.js — Entry point: cron orchestration + REPL + Telegram polling.
 *
 * Two agent cycles on cron (like Meridian):
 *   • Screening (every screeningIntervalMin): find the best USDT-M trade, OPEN it.
 *   • Management (every managementIntervalMin): review positions, close on exits.
 * A fast mark-price poller handles mechanical exits (SL/TP/trailing/liquidation).
 *
 * Nothing auto-runs on import — cli.js imports runScreeningCycle/runManagementCycle
 * safely. Startup only fires when this file is the main entry.
 */

import "./src/core/envcrypt.js";
import path from "path";
import { fileURLToPath } from "url";
import cron from "node-cron";
import readline from "readline";
import { agentLoop } from "./src/agent/agent.js";
import { executeTool, registerCronRestarter } from "./tools/executor.js";
import { getWalletBalances } from "./tools/wallet.js";
import { getMyPositions } from "./tools/positions.js";
import * as exchange from "./tools/exchange.js";
import { getTopCandidates } from "./tools/screening.js";
import fs from "node:fs";
import { config, reloadConfig, repoPath } from "./src/core/config.js";
import { log } from "./src/core/logger.js";
import {
    getStateSummary,
    getTrackedPositions,
    getTrackedPosition,
    confirmPeak,
    updatePnlAndCheckExits,
    registerExitSignal,
    syncOpenPositions,
    recordClose,
} from "./src/core/state.js";
import {
    getLessonsForPrompt,
    getPerformanceSummary,
    recordPerformance,
    getPerformanceHistory,
    addLesson,
    evolveThresholds,
} from "./src/strategy/lessons.js";
import { recordSymbolClose } from "./src/memory/symbol-memory.js";
import { getDailyGoalView, equityFromWalletAndPositions } from "./src/core/daily-goal.js";
import { getDecisionSummary, appendDecision } from "./src/memory/decision-log.js";
import {
    sendMessage,
    startPolling,
    stopPolling,
    isTelegramEnabled,
    isAuthorizedIncomingMessage,
    rememberChatId,
    notifyCycleReport,
    notifyLiquidationWarn,
} from "./src/core/telegram.js";

// ─── Concurrency guards ─────────────────────────────────────────────────────
let _screeningBusy = false;
let _managementBusy = false;
let _pollBusy = false;
let _oppBusy = false;
let _running = false;

const timers = { managementLastRun: 0, screeningLastRun: 0 };

function ageMinutes(tracked) {
    if (!tracked?.deployed_at) return null;
    return Math.floor(
        (Date.now() - new Date(tracked.deployed_at).getTime()) / 60000,
    );
}

function shouldBlockSync(status) {
    return status === "target_hit" || status === "max_loss_hit";
}

// ─── Screening cycle ────────────────────────────────────────────────────────
export async function runScreeningCycle({ silent = false } = {}) {
    if (_screeningBusy) {
        log("screen", "Screening already running — skip");
        return { skipped: true };
    }
    _screeningBusy = true;
    timers.screeningLastRun = Date.now();
    try {
        const [portfolio, positions] = await Promise.all([
            getWalletBalances().catch(() => null),
            getMyPositions().catch(() => ({ positions: [] })),
        ]);
        const openCount = positions?.positions?.length || 0;
        if (openCount >= config.risk.maxPositions) {
            log(
                "screen",
                `Max positions reached (${openCount}) — skip screening`,
            );
            return { skipped: true, reason: "max positions" };
        }
        if (
            portfolio &&
            portfolio.available_usdt < config.risk.minBalanceToOpen
        ) {
            log(
                "screen",
                `Available $${portfolio.available_usdt} below min — skip`,
            );
            return { skipped: true, reason: "insufficient balance" };
        }

        // Compounding daily-target gate: skip the whole screening cycle (and the
        // LLM call) once the day's equity reaches the target or the daily max-loss.
        // Open positions are still managed/exited by the poller — not force-closed.
        if (config.compounding?.enabled) {
            try {
                const equity = portfolio ? equityFromWalletAndPositions(portfolio, positions?.positions || []) : undefined;
                const view = await getDailyGoalView(equity != null ? { equityUsd: equity } : {});
                if (view && shouldBlockSync(view.status)) {
                    log("screen", `Daily ${view.status} — skip screening (baseline $${view.baseline} → target $${view.target}, now $${view.now_equity})`);
                    appendDecision({
                        type: "no_deploy",
                        actor: "SCREENER",
                        summary: `Daily ${view.status}`,
                        reason: view.status === "target_hit"
                            ? `Equity $${view.now_equity} ≥ target $${view.target} — trading paused until next day`
                            : `Equity $${view.now_equity} ≤ max-loss floor — trading paused until next day`,
                        metrics: { baseline: view.baseline, target: view.target, now: view.now_equity },
                    });
                    return { skipped: true, reason: view.status };
                }
            } catch (e) {
                log("warn", `daily-goal gate check failed: ${e.message} — proceed (fail-open)`);
            }
        }

        const { candidates } = await getTopCandidates({
            limit: config.screening.limit,
        });
        if (!candidates.length) {
            appendDecision({
                type: "no_deploy",
                actor: "SCREENER",
                summary: "No candidates passed screening",
                reason: "No symbol cleared the combined TA + futures-native filters",
                metrics: {},
            });
            return { skipped: true, reason: "no candidates" };
        }

        const candidateBlock = candidates
            .map((c, i) => {
                const s = c.suggested || {};
                const levels = s.sl_price
                    ? ` | S/R ${c.support ?? "?"}/${c.resistance ?? "?"} | ATR ${c.atr != null ? Math.round(c.atr) : "?"} | SL ${s.sl_price}(${s.sl_pct}%) TP ${s.tp_price}(${s.tp_pct}%) RR${s.rr}`
                    : "";
                return `${i + 1}. ${c.symbol} ${c.side} | score ${c.score} | ${c.supertrend}${c.supertrend_break ? " ⚡break" : ""} | px ${c.last_price} | RSI ${c.rsi ?? "?"} | chg ${c.price_change_pct}% | fund ${c.funding_rate_pct}% | OI $${c.open_interest_usd} | vol $${c.quote_volume_24h}${levels}`;
            })
            .join("\n");

        const goal = `Screening cycle. Pick the single best candidate from the list below and OPEN it (simulated if DRY_RUN), or skip if none is convincing. Honor all risk caps. Set SL/TP from each candidate's technical levels (ATR + support/resistance). Always include a stop loss.\n\nCANDIDATES (ranked):\n${candidateBlock}`;

        const { content } = await agentLoop(
            goal,
            config.llm.maxSteps,
            [],
            "SCREENER",
            config.llm.screeningModel,
            2048,
        );

        appendDecision({
            type: "screen_cycle",
            actor: "SCREENER",
            summary: content?.slice(0, 280) || "screening cycle",
            reason: "Screening cycle complete",
            metrics: {
                candidates: candidates.length,
                open_positions: openCount,
            },
        });

        if (!silent)
            notifyCycleReport(
                "🔎 Screening cycle",
                String(content || "").slice(0, 1500),
            );
        return { content, candidates: candidates.length };
    } catch (e) {
        log("error", `Screening cycle failed: ${e.message}`);
        return { error: e.message };
    } finally {
        _screeningBusy = false;
    }
}

// ─── Management cycle ───────────────────────────────────────────────────────
export async function runManagementCycle({ silent = false } = {}) {
    if (_managementBusy) {
        log("manage", "Management already running — skip");
        return { skipped: true };
    }
    _managementBusy = true;
    timers.managementLastRun = Date.now();
    try {
        const { positions } = await getMyPositions().catch(() => ({
            positions: [],
        }));
        if (!positions?.length) {
            log("manage", "No open positions — skip");
            return { skipped: true, reason: "no positions" };
        }

        // Instruction positions get LLM judgment; others are handled by the poller.
        const tracked = getTrackedPositions(true);
        const instructionPositions = positions.filter((p) => {
            const t = tracked.find((x) => x.symbol === p.symbol);
            return t?.instruction;
        });

        let content = "";
        if (instructionPositions.length) {
            const goal = `Management cycle. Review positions with operator instructions and act. Open positions:\n${positions.map((p) => `${p.symbol} ${p.side} ${p.leverage}x PnL ${p.pnl_pct}% ($${p.unrealized_pnl_usd}) liq ${p.liquidation_distance_pct}%`).join("\n")}\n\nInstructions:\n${instructionPositions.map((p) => `${p.symbol}: ${getTrackedPosition(p.symbol)?.instruction}`).join("\n")}`;
            ({ content } = await agentLoop(
                goal,
                config.llm.maxSteps,
                [],
                "MANAGER",
                config.llm.managementModel,
                2048,
            ));
        } else {
            content = `Reviewed ${positions.length} position(s). No instruction positions; mechanical exits handled by the poller.`;
        }

        if (!silent)
            notifyCycleReport(
                "🛠️ Management cycle",
                String(content).slice(0, 1500),
            );
        return { content };
    } catch (e) {
        log("error", `Management cycle failed: ${e.message}`);
        return { error: e.message };
    } finally {
        _managementBusy = false;
    }
}

// ─── Mechanical exit poller (mark price) ────────────────────────────────────
async function pollExits() {
    if (_pollBusy) return;
    _pollBusy = true;
    try {
        const { positions } = await getMyPositions().catch(() => ({
            positions: [],
        }));
        if (!positions?.length) return;

        const vanished = syncOpenPositions(positions.map((p) => p.symbol));
        // A locally-tracked position vanished from the exchange → a server-side
        // SL/TP (or liquidation) filled while we weren't watching. Reconcile it
        // with realized PnL + attribution BEFORE the exit loop (vanished symbols
        // aren't in `positions`, so there's no double-processing).
        if (vanished.length) await handleServerSideFills(vanished);

        for (const pos of positions) {
            const tracked = getTrackedPosition(pos.symbol);
            const ageMin = ageMinutes(tracked);

            confirmPeak(pos.symbol, pos.pnl_pct, config.pnl.confirmTicks);

            // Liquidation proximity warning
            if (
                pos.liquidation_distance_pct != null &&
                pos.liquidation_distance_pct <=
                    config.management.minLiquidationDistancePct
            ) {
                notifyLiquidationWarn(
                    pos.symbol,
                    pos.side,
                    pos.liquidation_distance_pct,
                );
            }

            const exit = updatePnlAndCheckExits(
                pos.symbol,
                {
                    pnl_pct: pos.pnl_pct,
                    mark_price: pos.mark_price,
                    liquidation_price: pos.liquidation_price,
                    funding_rate: null,
                    age_minutes: ageMin,
                    pnl_pct_suspicious: false,
                },
                config.management,
            );

            if (!exit) continue;

            const reg = registerExitSignal(
                pos.symbol,
                exit.action,
                config.pnl.confirmTicks,
            );
            if (!reg.fire) continue;

            log(
                "manage",
                `Exit ${exit.action} for ${pos.symbol}: ${exit.reason}`,
            );
            const res = await executeTool("close_position", {
                symbol: pos.symbol,
                reason: exit.reason,
                // DIAGNOSTIC: pass the trigger-side PnL/mark so close_diag can
                // compare what fired the exit vs what the close realized.
                trigger_pnl_pct: pos.pnl_pct,
                trigger_peak_pnl_pct: tracked?.peak_pnl_pct ?? null,
                trigger_mark_price: pos.mark_price ?? null,
            });
            if (res?.success !== false && !res?.error && !res?.blocked) {
                const realizedUsd =
                    res?.pnl_usd != null ? res.pnl_usd : pos.unrealized_pnl_usd;
                const realizedPct =
                    res?.pnl_pct != null ? res.pnl_pct : pos.pnl_pct;
                await finalizeClose(
                    {
                        symbol: pos.symbol,
                        side: pos.side,
                        leverage: pos.leverage,
                        deployed_at: tracked?.deployed_at,
                        signal_snapshot: tracked?.signal_snapshot || null,
                    },
                    {
                        realizedUsd,
                        realizedPct,
                        closeReason: exit.action,
                        reason: exit.reason,
                        actor: "POLLER",
                        lessonTag: "MANAGER",
                        fundingUsd: res?.funding_fee_usd ?? null,
                    },
                );
            }
        }
    } catch (e) {
        log("error", `pollExits failed: ${e.message}`);
    } finally {
        _pollBusy = false;
    }
}

// ─── Post-close bookkeeping (shared by client-side exits + server-side fills) ─
async function finalizeClose(
    rec,
    { realizedUsd, realizedPct, closeReason, reason, actor, lessonTag, fundingUsd },
) {
    recordPerformance({
        symbol: rec.symbol,
        side: rec.side,
        leverage: rec.leverage,
        pnl_pct: realizedPct,
        pnl_usd: realizedUsd,
        hold_minutes: ageMinutes(rec),
        close_reason: closeReason,
        funding_paid_usd: fundingUsd ?? null,
        signal_snapshot: rec.signal_snapshot || null,
    });
    recordSymbolClose({ symbol: rec.symbol, pnl_pct: realizedPct, reason: closeReason });
    appendDecision({
        type: "close",
        actor,
        symbol: rec.symbol,
        summary: `${closeReason} ${rec.symbol}`,
        reason: reason || closeReason,
        metrics: { pnl_pct: realizedPct, pnl_usd: realizedUsd },
    });

    const pctTxt = realizedPct ?? "?";
    const usdTxt = realizedUsd ?? "?";
    try {
        const win = (realizedUsd ?? 0) >= 0;
        const snap = rec.signal_snapshot || {};
        addLesson({
            text: `${win ? "Win" : "Loss"}: ${rec.symbol} ${rec.side} ${rec.leverage}x → ${closeReason} @ ${pctTxt}% ($${usdTxt}) after ${ageMinutes(rec) ?? "?"}m | score ${snap.signal_score ?? "?"} trend ${snap.trend_dir ?? "?"} funding ${snap.funding_rate ?? "?"} RSI ${snap.rsi_14 ?? "?"}`,
            tags: [lessonTag, win ? "WIN" : "LOSS"],
        });
    } catch (e) {
        log("warn", `auto-lesson failed: ${e.message}`);
    }

    // Evolve screening thresholds (+ Darwinian weights) every N closes.
    try {
        const hist = getPerformanceHistory({ limit: 500 }).performance;
        const everyN = Math.max(1, config.darwin?.recalcEvery ?? 5);
        if (hist.length >= 5 && hist.length % everyN === 0) {
            const evo = evolveThresholds();
            if (config.darwin?.enabled) {
                const { recomputeWeights } = await import("./src/strategy/signal-weights.js");
                recomputeWeights(hist);
            }
            if (evo?.success)
                log("lessons", `Auto-evolved after ${hist.length} closes: ${(evo.changes || []).map((c) => c.key).join(", ") || "no change"}`);
        }
    } catch (e) {
        log("warn", `auto-evolve skipped: ${e.message}`);
    }
}

/**
 * Attribute a vanished position's fill by comparing the realized exit price
 * against the resting SL/TP we stored at open. Returns STOP_LOSS / TAKE_PROFIT
 * / SERVER_SIDE (manual close or liquidation — indistinguishable from here).
 */
export function attributeServerSideClose(pos, exitPrice) {
    const exit = Number(exitPrice);
    if (!exit || exit <= 0) return "SERVER_SIDE";
    const tol = 0.005; // 0.5% — a market fill slips past the trigger price
    const sl = Number(pos.stop_loss_price);
    const tp = Number(pos.take_profit_price);
    if (sl > 0 && Math.abs(exit - sl) / sl <= tol) return "STOP_LOSS";
    if (tp > 0 && Math.abs(exit - tp) / tp <= tol) return "TAKE_PROFIT";
    return "SERVER_SIDE";
}

/**
 * A position vanished from the exchange → a server-side SL/TP (or liquidation)
 * filled. Fetch the realized close row, attribute it, and run the SAME
 * bookkeeping as a client-side exit so performance / win-rate / cooldown /
 * lessons stay accurate. Always records the close (null PnL if the row can't be
 * found — e.g. Binance, which has no per-close endpoint, or the row still
 * indexing). Bybit's closed-pnl lags the fill, so we retry briefly.
 */
async function handleServerSideFills(vanished) {
    for (const v of vanished) {
        const sym = v.symbol;
        let realizedUsd = null;
        let realizedPct = null;
        let fundingUsd = null;
        let closeReason = "SERVER_SIDE";

        if (config.tradeMode !== "paper") {
            // The position was open since deployed_at; any close row after that
            // belongs to it (one-way, one position per symbol). Newest first.
            const sinceMs = v.deployed_at
                ? new Date(v.deployed_at).getTime() - 1000
                : Date.now() - 7 * 86_400_000;
            let match = null;
            for (let attempt = 0; attempt < 3 && !match; attempt++) {
                try {
                    const { list } = await exchange.getClosedPnl({ symbol: sym, limit: 10, sinceMs });
                    const trades = (list || []).filter((r) => !r.execType || r.execType === "Trade");
                    match = trades[0] || null;
                } catch (e) {
                    log("warn", `server-side fill: getClosedPnl attempt ${attempt + 1}/3 for ${sym} failed: ${e.message}`);
                }
                if (!match && attempt < 2) await new Promise((r) => setTimeout(r, 2500));
            }
            if (match) {
                realizedUsd = match.closed_pnl_net ?? null;
                fundingUsd = match.fund_fee != null ? Math.round(Number(match.fund_fee) * 100) / 100 : null;
                // ponytail: margin approximated as notional/leverage (excludes fees /
                // partial fills) — close enough for % bookkeeping; upgrade by storing
                // actual margin on the tracked record if pnl_pct precision matters.
                const margin = v.leverage > 0 && v.notional_usd ? v.notional_usd / v.leverage : 0;
                realizedPct = margin > 0 && realizedUsd != null ? (realizedUsd / margin) * 100 : null;
                closeReason = attributeServerSideClose(v, match.avg_exit_price);
            }
        }

        const roundedUsd = realizedUsd != null ? Math.round(realizedUsd * 100) / 100 : null;
        const roundedPct = realizedPct != null ? Math.round(realizedPct * 100) / 100 : null;

        recordClose(sym, closeReason, roundedUsd);
        await finalizeClose(
            {
                symbol: sym,
                side: v.side,
                leverage: v.leverage,
                deployed_at: v.deployed_at,
                signal_snapshot: v.signal_snapshot || null,
            },
            {
                realizedUsd: roundedUsd,
                realizedPct: roundedPct,
                closeReason,
                reason: `Server-side fill (${closeReason})`,
                actor: "EXCHANGE",
                lessonTag: "EXCHANGE",
                fundingUsd,
            },
        );
        log("manage", `Server-side fill ${sym}: ${closeReason} pnl=$${roundedUsd} (${roundedPct}%)`);
    }
}

// ─── Opportunity poller ─────────────────────────────────────────────────────
async function pollOpportunity() {
    if (!config.opportunity.enabled || _oppBusy || _screeningBusy) return;
    _oppBusy = true;
    try {
        const { positions } = await getMyPositions().catch(() => ({
            positions: [],
        }));
        if ((positions?.length || 0) >= config.risk.maxPositions) return;
        const { candidates } = await getTopCandidates({
            limit: config.opportunity.limit,
        });
        const best = candidates[0];
        if (best && best.score >= config.opportunity.minScore) {
            log(
                "opportunity",
                `Best candidate ${best.symbol} score ${best.score} ≥ ${config.opportunity.minScore} — trigger screening`,
            );
            runScreeningCycle({ silent: false });
        }
    } catch (e) {
        log("warn", `opportunity poll: ${e.message}`);
    } finally {
        _oppBusy = false;
    }
}

// ─── Cron + intervals ───────────────────────────────────────────────────────
let _cronTasks = [];
let _intervals = [];

export function startCronJobs() {
    stopCronJobs();
    _cronTasks = [
        cron.schedule(
            `*/${Math.max(1, config.schedule.managementIntervalMin)} * * * *`,
            () => runManagementCycle(),
        ),
        cron.schedule(
            `*/${Math.max(1, config.schedule.screeningIntervalMin)} * * * *`,
            () => runScreeningCycle(),
        ),
        cron.schedule(`0 * * * *`, async () => {
            // hourly health
            const { content } = await agentLoop(
                "Hourly portfolio health summary.",
                config.llm.maxSteps,
                [],
                "GENERAL",
                config.llm.generalModel,
                1024,
            );
            notifyCycleReport(
                "⏰ Hourly health",
                String(content || "").slice(0, 1000),
            );
        }),
    ];
    _intervals = [
        setInterval(pollExits, Math.max(2, config.pnl.pollIntervalSec) * 1000),
        setInterval(
            pollOpportunity,
            Math.max(15, config.opportunity.pollIntervalSec) * 1000,
        ),
    ];
    log(
        "cron",
        `Cycles started — management every ${config.schedule.managementIntervalMin}m, screening every ${config.schedule.screeningIntervalMin}m`,
    );
}

export function stopCronJobs() {
    for (const t of _cronTasks)
        try {
            t.stop();
        } catch {
            /* */
        }
    for (const i of _intervals) clearInterval(i);
    _cronTasks = [];
    _intervals = [];
}

// ─── Chat (REPL + Telegram share this) ──────────────────────────────────────
async function handleUserText(text, sessionHistory = []) {
    const { content } = await agentLoop(
        text,
        config.llm.maxSteps,
        sessionHistory,
        "GENERAL",
        config.llm.generalModel,
        null,
        { interactive: true },
    );
    return content;
}

async function telegramHandler({ text, chatId, userId, msg }) {
    if (!isAuthorizedIncomingMessage(msg)) return;
    if (chatId) rememberChatId(chatId);
    log("telegram", `Inbound: ${text}`);
    const reply = await handleUserText(text);
    if (reply) sendMessage(String(reply), chatId);
}

// ─── REPL ───────────────────────────────────────────────────────────────────
async function startRepl() {
    if (!process.stdout.isTTY) return;
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
    });
    const sessionHistory = [];
    const prompt = () =>
        rl.setPrompt(
            `[manage ${Math.max(0, config.schedule.managementIntervalMin)}m | screen ${Math.max(0, config.schedule.screeningIntervalMin)}m] > `,
        );
    prompt();
    rl.prompt();

    rl.on("line", async (line) => {
        const input = line.trim();
        if (!input) return rl.prompt();
        if (input === "/stop" || input === "/exit") {
            await shutdown();
            return;
        }
        try {
            if (input === "/status") {
                const [b, p] = await Promise.all([
                    getWalletBalances(),
                    getMyPositions(),
                ]);
                console.log(
                    `Wallet: $${b.total_usd} | available $${b.available_usdt}\nPositions: ${p.positions.length}`,
                );
            } else if (input === "/positions") {
                console.log(
                    JSON.stringify((await getMyPositions()).positions, null, 2),
                );
            } else if (input === "/candidates") {
                console.log(
                    JSON.stringify(
                        (await getTopCandidates({ limit: 5 })).candidates,
                        null,
                        2,
                    ),
                );
            } else if (input === "/screen") {
                console.log(await runScreeningCycle());
            } else if (input === "/manage") {
                console.log(await runManagementCycle());
            } else if (input === "/reload") {
                const r = reloadConfig();
                console.log(
                    r.ok
                        ? r.changed.length
                            ? `Reloaded: ${r.changed.join(", ")}`
                            : "Reloaded (no hot fields changed)"
                        : `Reload failed: ${r.reason}`,
                );
            } else {
                const reply = await handleUserText(input, sessionHistory);
                sessionHistory.push(
                    { role: "user", content: input },
                    { role: "assistant", content: reply },
                );
                console.log(reply);
            }
        } catch (e) {
            console.error(`Error: ${e.message}`);
        }
        prompt();
        rl.prompt();
    });
    rl.on("close", () => shutdown());
}

// ─── PID file (lets the dashboard signal this process to hot-reload config) ─
const PID_FILE = repoPath("marodian.pid");
function writePidFile() {
  try { fs.writeFileSync(PID_FILE, String(process.pid)); } catch { /* best-effort */ }
}
function removePidFile() {
  try { fs.unlinkSync(PID_FILE); } catch { /* already gone */ }
}

// ─── Boot / shutdown ────────────────────────────────────────────────────────
async function boot() {
    if (_running) return;
    _running = true;

    const mode =
        config.tradeMode === "paper"
            ? "🟡 PAPER (virtual ledger, no real orders)"
            : "🔴 LIVE (real orders)";
    log(
        "boot",
        `Marodian starting — ${mode} | ${config.exchange.id} ${config.exchange.testnet ? "testnet" : "mainnet"} | screen ${config.llm.screeningModel}`,
    );
    if (!config.dryRun) {
        log(
            "warn",
            `⚠️ LIVE TRADING ACTIVE — real orders will be placed on ${config.exchange.id} Futures. Ensure risk caps are correct.`,
        );
        sendMessage("⚠️ Marodian is LIVE — real orders are now active.");
    }

    registerCronRestarter(startCronJobs);

    const [portfolio, positions] = await Promise.all([
        getWalletBalances().catch(() => null),
        getMyPositions().catch(() => ({ positions: [] })),
    ]);
    log(
        "boot",
        `Wallet $${portfolio?.total_usd ?? "?"} | available $${portfolio?.available_usdt ?? "?"} | positions ${positions?.positions?.length || 0}`,
    );

    startCronJobs();
    writePidFile();
    if (isTelegramEnabled()) startPolling(telegramHandler);
    else log("boot", "Telegram disabled (no token/chat id)");

    startRepl();
    log(
        "boot",
        "Ready. Commands: /status /positions /candidates /screen /manage /stop",
    );
}

async function shutdown() {
    log("boot", "Shutting down...");
    removePidFile();
    stopCronJobs();
    stopPolling();
    setTimeout(() => process.exit(0), 500);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Hot-reload .env + user-config.json without restart (Tier 1). Debounced so a
// burst of signals (or an editor's atomic save) applies once. Cold sections
// (tradeMode/exchange/keys/schedule) still require a restart — see config.js.
let _reloadTimer = null;
for (const sig of ["SIGHUP", "SIGUSR1"]) {
    process.on(sig, () => {
        clearTimeout(_reloadTimer);
        _reloadTimer = setTimeout(() => {
            const r = reloadConfig();
            if (r.ok) log("config", `Hot-reload: ${r.changed.length ? r.changed.join(", ") : "no hot fields changed"}`);
            else log("warn", `Hot-reload failed: ${r.reason}`);
        }, 300);
    });
}

// Run only when executed directly (not when imported by cli.js). Resolve argv to
// an absolute path so it matches under PM2 / npm / direct node invocation.
const __filename = fileURLToPath(import.meta.url);
const isMain = process.argv[1]
    ? path.resolve(process.argv[1]) === __filename
    : false;
if (isMain || process.env.FORCE_BOOT === "1") {
    boot().catch((e) => {
        log("error", `Boot failed: ${e.message}`);
        process.exit(1);
    });
}
