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
import { getTopCandidates } from "./tools/screening.js";
import { config } from "./src/core/config.js";
import { log } from "./src/core/logger.js";
import {
    getStateSummary,
    getTrackedPositions,
    getTrackedPosition,
    confirmPeak,
    updatePnlAndCheckExits,
    registerExitSignal,
    syncOpenPositions,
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

        syncOpenPositions(positions.map((p) => p.symbol));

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
                recordPerformance({
                    symbol: pos.symbol,
                    side: pos.side,
                    leverage: pos.leverage,
                    pnl_pct: realizedPct,
                    pnl_usd: realizedUsd,
                    hold_minutes: ageMin,
                    close_reason: exit.action,
                    funding_paid_usd: res?.funding_fee_usd ?? null,
                    signal_snapshot: tracked?.signal_snapshot || null,
                });
                recordSymbolClose({
                    symbol: pos.symbol,
                    pnl_pct: realizedPct,
                    reason: exit.action,
                });
                appendDecision({
                    type: "close",
                    actor: "POLLER",
                    symbol: pos.symbol,
                    summary: `${exit.action} ${pos.symbol}`,
                    reason: exit.reason,
                    metrics: { pnl_pct: realizedPct, pnl_usd: realizedUsd },
                });

                // ── Continuous learning ──
                try {
                    const win = realizedUsd >= 0;
                    const snap = tracked?.signal_snapshot || {};
                    addLesson({
                        text: `${win ? "Win" : "Loss"}: ${pos.symbol} ${pos.side} ${pos.leverage}x → ${exit.action} @ ${realizedPct}% ($${realizedUsd}) after ${ageMin ?? "?"}m | score ${snap.signal_score ?? "?"} trend ${snap.trend_dir ?? "?"} funding ${snap.funding_rate ?? "?"} RSI ${snap.rsi_14 ?? "?"}`,
                        tags: ["MANAGER", win ? "WIN" : "LOSS"],
                    });
                } catch (e) {
                    log("warn", `auto-lesson failed: ${e.message}`);
                }

                // Evolve screening thresholds (+ Darwinian weights) every N closes.
                try {
                    const hist = getPerformanceHistory({
                        limit: 500,
                    }).performance;
                    const everyN = Math.max(1, config.darwin?.recalcEvery ?? 5);
                    if (hist.length >= 5 && hist.length % everyN === 0) {
                        const evo = evolveThresholds();
                        if (config.darwin?.enabled) {
                            const { recomputeWeights } =
                                await import("./src/strategy/signal-weights.js");
                            recomputeWeights(hist);
                        }
                        if (evo?.success)
                            log(
                                "lessons",
                                `Auto-evolved after ${hist.length} closes: ${(evo.changes || []).map((c) => c.key).join(", ") || "no change"}`,
                            );
                    }
                } catch (e) {
                    log("warn", `auto-evolve skipped: ${e.message}`);
                }
            }
        }
    } catch (e) {
        log("error", `pollExits failed: ${e.message}`);
    } finally {
        _pollBusy = false;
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
    stopCronJobs();
    stopPolling();
    setTimeout(() => process.exit(0), 500);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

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
