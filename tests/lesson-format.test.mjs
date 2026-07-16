import { test } from "node:test";
import assert from "node:assert/strict";
import { formatCloseLesson } from "../src/strategy/lessons.js";

// Mirrors the real position record handed to finalizeClose(): a state position
// carrying the entry-time signal_snapshot plus the peak PnL (MFE) it reached.
const REC = {
  symbol: "ONDOUSDT",
  side: "LONG",
  leverage: 10,
  peak_pnl_pct: 5.15,
  signal_snapshot: {
    signal_score: 69,
    trend_dir: "bullish",
    trend_score: 1,
    funding_rate: 0.00005,
    rsi_14: 65.37,
    momentum_24h: 16.18,
    open_interest_usd: 106317665,
    volume_24h: 160285088,
  },
};

test("close lesson carries the full signal_snapshot + peak (MFE)", () => {
  const text = formatCloseLesson(REC, {
    closeReason: "TAKE_PROFIT",
    realizedPct: 1.07,
    realizedUsd: 0.01,
    win: true,
    holdMinutes: 9,
  });
  // Outcome header unchanged.
  assert.match(text, /^Win: ONDOUSDT LONG 10x → TAKE_PROFIT @ 1.07% \(\$0.01\) after 9m \| /);
  // Pre-existing fields preserved.
  assert.match(text, /score 69 /);
  assert.match(text, /trend bullish /);
  assert.match(text, /funding 0\.00005 /);
  assert.match(text, /RSI 65\.37 /);
  // Newly added entry indicators.
  assert.match(text, /trendScore 1 /);
  assert.match(text, /momentum 16\.18 /);
  assert.match(text, /OI 106317665 /);
  assert.match(text, /vol 160285088 /);
  // Peak (MFE) from the position record, not the snapshot.
  assert.match(text, / peak 5\.15%$/);
});

test("loss lesson prefixed 'Loss' and carries negative momentum/funding", () => {
  const text = formatCloseLesson(
    { ...REC, peak_pnl_pct: 0.6, signal_snapshot: { ...REC.signal_snapshot, signal_score: 70, trend_dir: "bearish", trend_score: -1, funding_rate: -0.00008219, momentum_24h: -12.73 } },
    { closeReason: "STOP_LOSS", realizedPct: -8, realizedUsd: -0.08, win: false, holdMinutes: 21 },
  );
  assert.match(text, /^Loss: /);
  assert.match(text, /score 70 trend bearish trendScore -1 funding -0\.00008219/);
  assert.match(text, /momentum -12\.73 /);
  assert.match(text, / peak 0\.6%$/);
});

test("missing snapshot/peak degrade to '?' without throwing", () => {
  const text = formatCloseLesson({ symbol: "FOOUSDT", side: "LONG", leverage: 10 }, {
    closeReason: "SERVER_SIDE", realizedPct: null, realizedUsd: null, win: true, holdMinutes: null,
  });
  assert.match(text, /after \?m \| score \? trend \? trendScore \? funding \? RSI \? momentum \? OI \? vol \? peak \?%$/);
});
