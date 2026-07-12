// Self-check for server-side fill attribution. Run: node tests/check-server-side-close.js
import assert from "node:assert/strict";
import { attributeServerSideClose } from "../index.js";

// LONG: SL below entry, fill slips slightly below the trigger → STOP_LOSS.
assert.equal(
    attributeServerSideClose({ stop_loss_price: 100, take_profit_price: 120 }, 99.7),
    "STOP_LOSS",
    "exit near SL → STOP_LOSS",
);

// SHORT: SL above entry, fill slips above → STOP_LOSS.
assert.equal(
    attributeServerSideClose({ stop_loss_price: 100, take_profit_price: 80 }, 100.3),
    "STOP_LOSS",
    "short exit near SL → STOP_LOSS",
);

// Fill near TP → TAKE_PROFIT.
assert.equal(
    attributeServerSideClose({ stop_loss_price: 100, take_profit_price: 120 }, 120.2),
    "TAKE_PROFIT",
    "exit near TP → TAKE_PROFIT",
);

// Exit nowhere near either resting price → indeterminate (manual/liquidation).
assert.equal(
    attributeServerSideClose({ stop_loss_price: 100, take_profit_price: 120 }, 110),
    "SERVER_SIDE",
    "exit far from both → SERVER_SIDE",
);

// No resting prices stored → can't attribute.
assert.equal(
    attributeServerSideClose({ stop_loss_price: null, take_profit_price: null }, 105),
    "SERVER_SIDE",
    "no SL/TP stored → SERVER_SIDE",
);

// Garbage / zero exit price → don't misattribute.
assert.equal(attributeServerSideClose({ stop_loss_price: 100 }, 0), "SERVER_SIDE", "zero exit → SERVER_SIDE");
assert.equal(attributeServerSideClose({ stop_loss_price: 100 }, null), "SERVER_SIDE", "null exit → SERVER_SIDE");

console.log("OK: attributeServerSideClose — 7 assertions passed");
