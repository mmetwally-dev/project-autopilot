import assert from "node:assert/strict";
import fs from "node:fs";
import {
  VERIFIER_EXHAUSTIVE_LINE,
  VERIFIER_VERIFY_LINE,
  VERIFIER_DOC_FR_LINE,
  VERIFIER_DOC_LATER_LINE,
  verifierRoundLines,
  recordVerifierRound,
  docFrsOfTasks,
} from "./escalation-model.mjs";

const key = "standalone-phase:30";
const tasks = [
  {text: "**31.1** Update docs/API-SPECIFICATION.md for FR-022 and FR-021 — accept: spec matches; verify: none"},
  {text: "**31.2** Add a CHANGELOG entry for FR-002 and FR-021 — accept: listed; verify: none"},
  {text: "**31.3** Implement FR-099 in src/store.ts — accept: works; verify: none"},
];

// Helper: FRs of doc tasks only, deduped and sorted.
assert.deepEqual(docFrsOfTasks(tasks), ["FR-002", "FR-021", "FR-022"]);
assert.deepEqual(docFrsOfTasks([tasks[2]]), []);
assert.deepEqual(docFrsOfTasks([]), []);

// Both lines stay short.
assert.ok(VERIFIER_DOC_FR_LINE(["FR-021"]).length < 400);
assert.ok(VERIFIER_DOC_LATER_LINE.length < 400);

// Round 1 with doc FRs: exhaustive line, then the checklist naming every FR.
const docFrs = docFrsOfTasks(tasks);
const round1 = verifierRoundLines({}, key, {docFrs});
assert.equal(round1.length, 2);
assert.equal(round1[0], VERIFIER_EXHAUSTIVE_LINE);
assert.equal(round1[1], VERIFIER_DOC_FR_LINE(docFrs));
for (const fr of docFrs) assert.ok(round1[1].includes(fr), fr);
assert.ok(!round1[1].includes("FR-099"));

// Round 1 without doc tasks is unchanged.
assert.deepEqual(verifierRoundLines({}, key, {docFrs: docFrsOfTasks([tasks[2]])}), [VERIFIER_EXHAUSTIVE_LINE]);
assert.deepEqual(verifierRoundLines({}, key), [VERIFIER_EXHAUSTIVE_LINE]);

// Later round for a docs phase: new findings only on changed text; history last.
const s = {};
recordVerifierRound(s, key, ["Replay semantics missing in API spec"]);
const later = verifierRoundLines(s, key, {docFrs});
assert.equal(later.length, 3);
assert.equal(later[0], VERIFIER_VERIFY_LINE);
assert.equal(later[1], VERIFIER_DOC_LATER_LINE);
assert.match(later[1], /did not change since the previous round go in notes, not findings/);
assert.match(later[2], /Round 1:/);
// A later round without doc tasks is unchanged.
assert.equal(verifierRoundLines(s, key).length, 2);

// Both loops pass the helper's result.
const src = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
for (const loop of ["standalone-phase", "speckit-phase"]) {
  assert.ok(src.includes(`verifierRoundLines(s,codeReviewScopeKey("${loop}",s.phaseIndex),{docFrs:docFrsOfTasks(phaseTasks)})`), loop);
}
console.log("PASS verifier doc FR round lines");
