import { test } from "node:test";
import assert from "node:assert/strict";
import { buildConfig } from "../src/core/config.js";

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
