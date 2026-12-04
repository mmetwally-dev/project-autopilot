import assert from "node:assert/strict";
import {
  VERIFIER_EXHAUSTIVE_LINE,
  VERIFIER_VERIFY_LINE,
  verifierRoundLines,
  recordVerifierRound,
  clearVerifierHistory,
} from "./escalation-model.mjs";

const key = "speckit-phase:25";

assert.equal(typeof VERIFIER_EXHAUSTIVE_LINE, "string");
assert.ok(VERIFIER_EXHAUSTIVE_LINE.length > 0 && VERIFIER_EXHAUSTIVE_LINE.length < 400);

// Round 1 (no history or only empty-finding rounds) emits the exhaustive rule.
const s = {};
assert.deepEqual(verifierRoundLines(s, key), [VERIFIER_EXHAUSTIVE_LINE]);
recordVerifierRound(s, key, []);
assert.deepEqual(verifierRoundLines(s, key), [VERIFIER_EXHAUSTIVE_LINE]);

// Later rounds emit VERIFIER_VERIFY_LINE + history, without the exhaustive line.
recordVerifierRound(s, key, ["Missing 9 report pages", "Route x role matrix incomplete"]);
const later = verifierRoundLines(s, key);
assert.equal(later.length, 2);
assert.equal(later[0], VERIFIER_VERIFY_LINE);
assert.match(later[1], /Round 2:/);
assert.match(later[1], /Missing 9 report pages/);
assert.ok(!later.includes(VERIFIER_EXHAUSTIVE_LINE));

// Clearing history resets the scope back to round 1.
clearVerifierHistory(s, key);
assert.deepEqual(verifierRoundLines(s, key), [VERIFIER_EXHAUSTIVE_LINE]);

console.log("test-verifier-exhaustive-round1.mjs passed");
