#!/usr/bin/env node
// Backlog #3 (C9): offline tool-capability rule in offline-gate-brief.mjs +
// verifier repeated not_fixed operator escalation guard.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { offlineGateBriefLine } from "./offline-gate-brief.mjs";
import {
  VERIFIER_REPEAT_STOP_EXTRA_ROUNDS,
  recordVerifierRound,
  clearVerifierHistory,
  verifierRepeatEscalation,
  formatVerifierRepeatEscalationMessage,
} from "./escalation-model.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;

function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

test("offlineGateBriefLine includes offline tool-capability rule for verifier and code_reviewer only", () => {
  const config = {
    gates: {
      network_isolation: true,
      commands: ["npm test"],
      offline_test_tools: "PGlite (@electric-sql/pglite) for PostgreSQL",
    },
  };

  const verifierLine = offlineGateBriefLine({ roleName: "verifier", config });
  const reviewerLine = offlineGateBriefLine({ roleName: "code_reviewer", config });
  const implementerLine = offlineGateBriefLine({ roleName: "implementer", config });
  const plannerLine = offlineGateBriefLine({ roleName: "planner", config });

  for (const [role, line] of [["verifier", verifierLine], ["code_reviewer", reviewerLine]]) {
    assert.equal(typeof line, "string", `${role} gets a brief string`);
    assert.match(line, /capabilities the offline in-process tools cannot provide/i, `${role} mentions tool capability limit`);
    assert.match(line, /is not blocking/i, `${role} states such findings are not blocking`);
    assert.match(line, /closest offline proof/i, `${role} instructs accepting closest offline proof`);
    assert.match(line, /mention the limit in notes at most/i, `${role} restricts to notes at most`);
    assert.ok(!/sampleapp/i.test(line), `${role} stays generic`);
  }

  for (const [role, line] of [["implementer", implementerLine], ["planner", plannerLine]]) {
    assert.equal(typeof line, "string", `${role} gets a brief string`);
    assert.ok(!/capabilities the offline in-process tools cannot provide/i.test(line), `${role} does not get reviewer/verifier rule`);
    assert.ok(!/closest offline proof/i.test(line), `${role} does not get closest offline proof rule`);
  }
});

test("verifierRepeatEscalation does not stop at threshold (model escalation round) and stops at threshold + 2", () => {
  assert.equal(VERIFIER_REPEAT_STOP_EXTRA_ROUNDS, 2);
  const state = {};
  const scopeKey = "speckit-phase:1";
  const finding = "rollback-vs-lease concurrency test uses one single-connection backend instead of independent sessions";

  // Round 1: initial finding, no previous
  recordVerifierRound(state, scopeKey, [finding], []);
  const r1 = verifierRepeatEscalation({ previous: [], history: state.verifierHistory[scopeKey] });
  assert.deepEqual(r1, { escalate: false, finding: null, count: 0, threshold: 3 });

  // Round 1 with bogus previous still never escalates
  const r1Bogus = verifierRepeatEscalation({
    previous: [{ finding, status: "not_fixed" }],
    history: state.verifierHistory[scopeKey],
    minConsecutiveNotFixed: 1,
  });
  assert.deepEqual(r1Bogus, { escalate: false, finding: null, count: 0, threshold: 1 });

  // Round 2: 1st consecutive not_fixed
  const prev2 = [{ finding, status: "not_fixed" }];
  recordVerifierRound(state, scopeKey, [finding], prev2);
  const r2 = verifierRepeatEscalation({ previous: prev2, history: state.verifierHistory[scopeKey], minConsecutiveNotFixed: 3 });
  assert.deepEqual(r2, { escalate: false, finding, count: 1, threshold: 3 });

  // Round 3: 2nd consecutive not_fixed
  const prev3 = [{ finding, status: "not_fixed" }];
  recordVerifierRound(state, scopeKey, [finding], prev3);
  const r3 = verifierRepeatEscalation({ previous: prev3, history: state.verifierHistory[scopeKey], minConsecutiveNotFixed: 3 });
  assert.deepEqual(r3, { escalate: false, finding, count: 2, threshold: 3 });

  // Round 4: 3rd consecutive not_fixed (count == threshold) -> NO stop (model escalation round)
  const prev4 = [{ finding, status: "not_fixed" }];
  recordVerifierRound(state, scopeKey, [finding], prev4);
  const r4 = verifierRepeatEscalation({ previous: prev4, history: state.verifierHistory[scopeKey], minConsecutiveNotFixed: 3 });
  assert.deepEqual(r4, { escalate: false, finding, count: 3, threshold: 3 });

  // With threshold 2, count 3 is still < 2 + 2 = 4 -> no stop; with threshold 1, count 3 == 1 + 2 -> stop
  const r4Thresh2 = verifierRepeatEscalation({ previous: prev4, history: state.verifierHistory[scopeKey], minConsecutiveNotFixed: 2 });
  assert.deepEqual(r4Thresh2, { escalate: false, finding, count: 3, threshold: 2 });
  const r4Thresh1 = verifierRepeatEscalation({ previous: prev4, history: state.verifierHistory[scopeKey], minConsecutiveNotFixed: 1 });
  assert.deepEqual(r4Thresh1, { escalate: true, finding, count: 3, threshold: 1 });

  // Round 5: 4th consecutive not_fixed (threshold + 1) -> still no stop
  const prev5 = [{ finding, status: "not_fixed" }];
  recordVerifierRound(state, scopeKey, [finding], prev5);
  const r5 = verifierRepeatEscalation({ previous: prev5, history: state.verifierHistory[scopeKey], minConsecutiveNotFixed: 3 });
  assert.deepEqual(r5, { escalate: false, finding, count: 4, threshold: 3 });

  // Round 6: 5th consecutive not_fixed (threshold + 2) -> stop
  const prev6 = [{ finding, status: "not_fixed" }];
  recordVerifierRound(state, scopeKey, [finding], prev6);
  const r6 = verifierRepeatEscalation({ previous: prev6, history: state.verifierHistory[scopeKey], minConsecutiveNotFixed: 3 });
  assert.deepEqual(r6, { escalate: true, finding, count: 5, threshold: 3 });

  clearVerifierHistory(state, scopeKey);
  assert.equal(state.verifierHistory, undefined);
});

test("verifierRepeatEscalation resets streak when finding is marked fixed", () => {
  const state = {};
  const scopeKey = "standalone-phase:0";
  const findingA = "use independent PostgreSQL sessions to prove lock wait";
  const findingB = "missing error code assertion";

  // Round 1: findingA raised
  recordVerifierRound(state, scopeKey, [findingA], []);
  // Round 2: findingA not_fixed (1)
  recordVerifierRound(state, scopeKey, [findingA], [{ finding: findingA, status: "not_fixed" }]);
  // Round 3: findingA not_fixed (2)
  recordVerifierRound(state, scopeKey, [findingA], [{ finding: findingA, status: "not_fixed" }]);
  // Round 4: findingA not_fixed (3 == threshold, still no stop)
  const prev4 = [{ finding: findingA, status: "not_fixed" }];
  recordVerifierRound(state, scopeKey, [findingA], prev4);
  const r4 = verifierRepeatEscalation({ previous: prev4, history: state.verifierHistory[scopeKey], minConsecutiveNotFixed: 3 });
  assert.deepEqual(r4, { escalate: false, finding: findingA, count: 3, threshold: 3 });
  // Round 5: findingA marked fixed, findingB raised
  const prev5 = [{ finding: findingA, status: "fixed" }];
  recordVerifierRound(state, scopeKey, [findingB], prev5);
  const r5 = verifierRepeatEscalation({ previous: prev5, history: state.verifierHistory[scopeKey], minConsecutiveNotFixed: 3 });
  assert.deepEqual(r5, { escalate: false, finding: null, count: 0, threshold: 3 });

  // Rounds 6-9: findingA returns as not_fixed -> streak must be 1..4, not stopping early
  for (let expectedCount = 1; expectedCount <= 4; expectedCount++) {
    const prev = [{ finding: findingA, status: "not_fixed" }];
    recordVerifierRound(state, scopeKey, [findingA], prev);
    const res = verifierRepeatEscalation({ previous: prev, history: state.verifierHistory[scopeKey], minConsecutiveNotFixed: 3 });
    assert.deepEqual(res, { escalate: false, finding: findingA, count: expectedCount, threshold: 3 });
  }

  // Round 10: findingA not_fixed (5 == threshold + 2) -> now stops
  const prev10 = [{ finding: findingA, status: "not_fixed" }];
  recordVerifierRound(state, scopeKey, [findingA], prev10);
  const r10 = verifierRepeatEscalation({ previous: prev10, history: state.verifierHistory[scopeKey], minConsecutiveNotFixed: 3 });
  assert.deepEqual(r10, { escalate: true, finding: findingA, count: 5, threshold: 3 });
});

test("verifierRepeatEscalation inspects all not_fixed entries, not only the first", () => {
  const state = {};
  const scopeKey = "speckit-phase:2";
  const stuck = "cannot prove multi-session lock wait on PGlite";
  const newer = "unrelated formatting issue";

  recordVerifierRound(state, scopeKey, [stuck], []);
  recordVerifierRound(state, scopeKey, [stuck], [{ finding: stuck, status: "not_fixed" }]);
  recordVerifierRound(state, scopeKey, [newer, stuck], [{ finding: stuck, status: "not_fixed" }]);
  recordVerifierRound(state, scopeKey, [newer, stuck], [
    { finding: newer, status: "not_fixed" },
    { finding: stuck, status: "not_fixed" },
  ]);
  recordVerifierRound(state, scopeKey, [newer, stuck], [
    { finding: newer, status: "not_fixed" },
    { finding: stuck, status: "not_fixed" },
  ]);
  const prev6 = [
    { finding: newer, status: "not_fixed" },
    { finding: stuck, status: "not_fixed" },
  ];
  recordVerifierRound(state, scopeKey, [newer, stuck], prev6);

  const decision = verifierRepeatEscalation({ previous: prev6, history: state.verifierHistory[scopeKey], minConsecutiveNotFixed: 3 });
  assert.deepEqual(decision, { escalate: true, finding: stuck, count: 5, threshold: 3 });
});

test("formatVerifierRepeatEscalationMessage includes finding summary, count, threshold, extra rounds and phase", () => {
  const msg = formatVerifierRepeatEscalationMessage({
    finding: "needs independent DB sessions",
    count: 5,
    threshold: 3,
    phaseName: "Phase 2",
  });
  assert.match(msg, /5 consecutive verify rounds/);
  assert.match(msg, /in Phase 2/);
  assert.match(msg, /retries\.escalate_after_not_fixed=3\+2=5/);
  assert.match(msg, /2 rounds after model escalation/);
  assert.match(msg, /needs independent DB sessions/);
  assert.match(msg, /STOP/);
});

test("autopilot.mjs wires checkVerifierRepeatEscalation at both standalone and speckit verifier FAIL sites", () => {
  const src = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
  assert.match(src, /function checkVerifierRepeatEscalation\(/);
  assert.match(src, /verifierRepeatEscalation\(\{previous,history,minConsecutiveNotFixed\}\)/);
  assert.match(src, /checkVerifierRepeatEscalation\(s,c,codeReviewScopeKey\("standalone-phase",s\.phaseIndex\),vv\.review\?\.previous/);
  assert.match(src, /checkVerifierRepeatEscalation\(s,c,codeReviewScopeKey\("speckit-phase",s\.phaseIndex\),vv\.review\?\.previous/);
});

console.log(`\nALL CHECKS PASSED (${passed}/${passed})`);
