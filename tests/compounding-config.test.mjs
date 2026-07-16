import { test } from "node:test";
import assert from "node:assert/strict";
import { buildConfig, config, computePositionNotional } from "../src/core/config.js";

function withCompounding(patch, fn) {
  const saved = config.compounding;
  config.compounding = { ...saved, ...patch };
  try { return fn(); } finally { config.compounding = saved; }
}

test("compounding defaults when section absent", () => {
  const c = buildConfig({});
  assert.equal(c.compounding.enabled, false);
  assert.equal(c.compounding.marginFractionPerTrade, 0.333);
  assert.equal(c.compounding.dailyTargetPct, 0.10);
  assert.equal(c.compounding.dailyMaxLossPct, null);
  assert.equal(c.compounding.leverage, null);
  assert.equal(c.compounding.timezone, null);
  assert.equal(c.compounding.startingBaselineUsd, null);
});

test("compounding honors nested user-config overrides", () => {
  const c = buildConfig({
    compounding: {
      enabled: true, marginFractionPerTrade: 0.5, dailyTargetPct: 0.05,
      dailyMaxLossPct: 0.04, leverage: 8, timezone: "Asia/Jakarta",
      startingBaselineUsd: 100,
    },
  });
  assert.equal(c.compounding.enabled, true);
  assert.equal(c.compounding.marginFractionPerTrade, 0.5);
  assert.equal(c.compounding.dailyTargetPct, 0.05);
  assert.equal(c.compounding.dailyMaxLossPct, 0.04);
  assert.equal(c.compounding.leverage, 8);
  assert.equal(c.compounding.timezone, "Asia/Jakarta");
  assert.equal(c.compounding.startingBaselineUsd, 100);
});

test("compounding sizing: notional = equity × fraction × leverage", () => {
  withCompounding({ enabled: true, marginFractionPerTrade: 0.333, leverage: 10 }, () => {
    const r = computePositionNotional(30, 10); // equity 30
    assert.equal(r.notional, 100);             // round(30 * 0.333 * 10) = round(99.9)
    assert.equal(r.leverage, 10);
    assert.equal(r.mode, "compounding");
  });
});

test("compounding leverage falls back to defaultLeverage when null", () => {
  withCompounding({ enabled: true, marginFractionPerTrade: 0.333, leverage: null }, () => {
    const r = computePositionNotional(30, 99);
    assert.equal(r.leverage, config.risk.defaultLeverage);
    assert.equal(r.mode, "compounding");
  });
});

test("compounding leverage is capped at maxLeverage", () => {
  withCompounding({ enabled: true, marginFractionPerTrade: 0.333, leverage: 999 }, () => {
    const r = computePositionNotional(30, 999);
    assert.equal(r.leverage, config.risk.maxLeverage);
  });
});

test("compounding disabled → legacy path (no mode field, clamped)", () => {
  withCompounding({ enabled: false }, () => {
    const r = computePositionNotional(1000, 3);
    assert.equal(r.mode, undefined);
    assert.ok(r.notional >= 1);
  });
});
