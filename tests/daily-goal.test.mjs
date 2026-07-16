import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config } from "../src/core/config.js";
import {
  round2, dayKeyFor, newSession, rollOverIfNeeded,
  evaluateStatus, isBlockStatus, progressPct,
  equityFromWalletAndPositions,
  getDailyGoalView, getEquityUsd, shouldBlockNewOpen, recordOpen,
} from "../src/core/daily-goal.js";

const CFG = { dailyTargetPct: 0.1, dailyMaxLossPct: null, startingBaselineUsd: null };

test("round2", () => {
  assert.equal(round2(30.005), 30.01);
  assert.equal(round2(33), 33);
});

test("dayKeyFor UTC when timezone null", () => {
  assert.equal(dayKeyFor(new Date("2026-07-16T23:30:00Z"), null), "2026-07-16");
});

test("dayKeyFor UTC when timezone empty string", () => {
  assert.equal(dayKeyFor(new Date("2026-07-16T23:30:00Z"), ""), "2026-07-16");
});

test("dayKeyFor timezone shifts the day", () => {
  // 2026-07-16 23:30 UTC → 2026-07-17 06:30 Asia/Jakarta (UTC+7)
  assert.equal(dayKeyFor(new Date("2026-07-16T23:30:00Z"), "Asia/Jakarta"), "2026-07-17");
});

test("newSession baseline/target/maxloss", () => {
  const s = newSession("2026-07-16", 30, CFG);
  assert.equal(s.day, "2026-07-16");
  assert.equal(s.baseline_equity_usd, 30);
  assert.equal(s.target_equity_usd, 33);
  assert.equal(s.max_loss_equity_usd, null);
  assert.equal(s.status, "active");
  assert.equal(s.opened_today, 0);
});

test("newSession computes max_loss_equity when dailyMaxLossPct set", () => {
  const s = newSession("2026-07-16", 30, { ...CFG, dailyMaxLossPct: 0.05 });
  assert.equal(s.max_loss_equity_usd, round2(30 * 0.95)); // 28.5
});

test("rollOverIfNeeded: first-ever seeds baseline from equity", () => {
  const { current, rolled } = rollOverIfNeeded(null, "2026-07-16", 31.5, CFG);
  assert.equal(rolled, false);
  assert.equal(current.baseline_equity_usd, 31.5);
});

test("rollOverIfNeeded: first-ever honors startingBaselineUsd", () => {
  const { current } = rollOverIfNeeded(null, "2026-07-16", 31.5, { ...CFG, startingBaselineUsd: 30 });
  assert.equal(current.baseline_equity_usd, 30);
});

test("rollOverIfNeeded: same day → no rollover, returns same current", () => {
  const prev = newSession("2026-07-16", 30, CFG);
  const { current, rolled } = rollOverIfNeeded(prev, "2026-07-16", 32, CFG);
  assert.equal(rolled, false);
  assert.equal(current, prev);
});

test("rollOverIfNeeded: new day → baseline compounds to current equity", () => {
  const prev = newSession("2026-07-16", 30, CFG);
  prev.last_equity_usd = 33;
  const { current, rolled } = rollOverIfNeeded(prev, "2026-07-17", 33, CFG);
  assert.equal(rolled, true);
  assert.equal(current.baseline_equity_usd, 33);
  assert.equal(current.target_equity_usd, round2(33 * 1.1)); // 36.3
});

test("evaluateStatus thresholds", () => {
  assert.equal(evaluateStatus(33, { target_equity_usd: 33, max_loss_equity_usd: null }), "target_hit");
  assert.equal(evaluateStatus(34, { target_equity_usd: 33, max_loss_equity_usd: null }), "target_hit");
  assert.equal(evaluateStatus(28, { target_equity_usd: 33, max_loss_equity_usd: 28.5 }), "max_loss_hit");
  assert.equal(evaluateStatus(31, { target_equity_usd: 33, max_loss_equity_usd: null }), "active");
});

test("isBlockStatus", () => {
  assert.equal(isBlockStatus("target_hit"), true);
  assert.equal(isBlockStatus("max_loss_hit"), true);
  assert.equal(isBlockStatus("active"), false);
});

test("progressPct clamps 0..100", () => {
  assert.equal(progressPct(31.5, 30, 33), 50);
  assert.equal(progressPct(30, 30, 33), 0);
  assert.equal(progressPct(34, 30, 33), 100);
  assert.equal(progressPct(29, 30, 33), 0);
});

test("equityFromWalletAndPositions: paper adds unrealized", () => {
  assert.equal(equityFromWalletAndPositions({ paper: true, margin_balance_usd: 25 }, [{ unrealized_pnl_usd: 5 }]), 30);
});

test("equityFromWalletAndPositions: live adds unrealized too", () => {
  assert.equal(equityFromWalletAndPositions({ paper: false, margin_balance_usd: 30 }, [{ unrealized_pnl_usd: 5 }]), 35);
});

// ─── I/O layer (Task 5) ─────────────────────────────────────────────────────

function tmpFile() {
  return path.join(os.tmpdir(), `dg-${process.pid}-${Date.now()}.json`);
}

async function withEnabled(patch, fn) {
  const savedFile = process.env.DAILY_GOAL_FILE;
  const savedCfg = config.compounding;
  const tmp = tmpFile();
  process.env.DAILY_GOAL_FILE = tmp;
  config.compounding = {
    enabled: true, marginFractionPerTrade: 0.333, dailyTargetPct: 0.1,
    dailyMaxLossPct: null, leverage: null, timezone: null, startingBaselineUsd: 30,
    ...patch,
  };
  try { return await fn(tmp); } finally {
    config.compounding = savedCfg;
    if (savedFile === undefined) delete process.env.DAILY_GOAL_FILE; else process.env.DAILY_GOAL_FILE = savedFile;
    try { fs.unlinkSync(tmp); } catch { /* */ }
  }
}

test("getDailyGoalView returns null when disabled", async () => {
  const saved = config.compounding;
  config.compounding = { ...saved, enabled: false };
  try { assert.equal(await getDailyGoalView({ equityUsd: 30 }), null); }
  finally { config.compounding = saved; }
});

test("getDailyGoalView seeds, evaluates, persists, compounds target", async () => {
  await withEnabled({}, async (tmp) => {
    let v = await getDailyGoalView({ equityUsd: 32 });
    assert.equal(v.enabled, true);
    assert.equal(v.baseline, 30);
    assert.equal(v.target, 33);
    assert.equal(v.now_equity, 32);
    assert.equal(v.status, "active");
    assert.equal(v.progress_pct, 67); // (32-30)/(33-30) = 66.7 → 67
    assert.ok(fs.existsSync(tmp));

    // cross the target → target_hit, persisted
    v = await getDailyGoalView({ equityUsd: 33.5 });
    assert.equal(v.status, "target_hit");
    assert.equal(v.progress_pct, 100);
    const raw = JSON.parse(fs.readFileSync(tmp, "utf8"));
    assert.equal(raw.current.status, "target_hit");
  });
});

test("shouldBlockNewOpen reflects status", async () => {
  await withEnabled({}, async () => {
    assert.equal(await shouldBlockNewOpen({ equityUsd: 31 }), false);
    assert.equal(await shouldBlockNewOpen({ equityUsd: 34 }), true);
  });
});

test("recordOpen increments opened_today", async () => {
  await withEnabled({}, async () => {
    await getDailyGoalView({ equityUsd: 31 });
    await recordOpen();
    await recordOpen();
    const v = await getDailyGoalView({ equityUsd: 31 });
    assert.equal(v.opened_today, 2);
  });
});

test("dailyMaxLossPct trips max_loss_hit", async () => {
  await withEnabled({ dailyMaxLossPct: 0.05 }, async () => {
    const v = await getDailyGoalView({ equityUsd: 28 }); // baseline 30 → floor 28.5; 28 < 28.5
    assert.equal(v.status, "max_loss_hit");
    assert.equal(await shouldBlockNewOpen({ equityUsd: 28 }), true);
  });
});

test("getDailyGoalView readOnly does not persist", async () => {
  await withEnabled({}, async (tmp) => {
    // seed via a writing call
    await getDailyGoalView({ equityUsd: 31 });
    assert.ok(fs.existsSync(tmp));
    const before = JSON.parse(fs.readFileSync(tmp, "utf8"));
    // a read-only call that would normally save (status change) must NOT write
    await getDailyGoalView({ equityUsd: 34, readOnly: true });
    const after = JSON.parse(fs.readFileSync(tmp, "utf8"));
    assert.deepEqual(after, before); // file untouched by readOnly call
  });
});
