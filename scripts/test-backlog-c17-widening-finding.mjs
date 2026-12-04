import assert from "node:assert/strict";
import {recordVerifierRound, verifierRoundLines, verifierWideningEscalation, formatVerifierWideningMessage, VERIFIER_EXHAUSTIVE_LINE} from "./escalation-model.mjs";
import {toRuntimeConfig, toNewLayoutConfig} from "./config-layout.mjs";
import {validateNewConfig} from "./config-validation.mjs";
import fs from "node:fs";

const state = {};
const key = "speckit-phase:0";
const finding = (location, problem, tasks) => ({location, problem, correction: `Cover ${problem}`, ...(tasks ? {tasks} : {})});
const rounds = () => state.verifierHistory[key];
recordVerifierRound(state, key, [finding("tests/unit/store-access.no-numeric-cutoff.test.ts:10-20", "clause negation")]);
recordVerifierRound(state, key, [finding("tests/unit/store-access.no-numeric-cutoff.test.ts:15-25", "coordinated claims")], [{finding: "clause negation", status: "fixed"}]);
assert.equal(verifierWideningEscalation({history: rounds()}).escalate, false);
recordVerifierRound(state, key, [finding("tests/unit/store-access.no-numeric-cutoff.test.ts:22-30", "days and months")], [{finding: "coordinated claims", status: "fixed"}]);
const hit = verifierWideningEscalation({history: JSON.parse(JSON.stringify(rounds()))});
assert.equal(hit.escalate, true);
assert.deepEqual([hit.firstRound, hit.lastRound, hit.count], [1, 3, 3]);
assert.match(formatVerifierWideningMessage(hit), /days and months.*ap note.*ap finding drop/);
assert.equal(verifierWideningEscalation({history: rounds(), threshold: 4}).escalate, false);
recordVerifierRound(state, key, [finding("tests/unit/store-access.no-numeric-cutoff.test.ts:25", "thirteen minutes")]);
assert.equal(verifierWideningEscalation({history: rounds(), threshold: 4}).escalate, true);

const other = {};
for (const file of ["src/a.ts:1", "src/b.ts:1", "src/c.ts:1"]) recordVerifierRound(other, key, [finding(file, "different problem")]);
assert.equal(verifierWideningEscalation({history: other.verifierHistory[key]}).escalate, false);
const separateLines = {};
for (const line of [1, 12, 23]) recordVerifierRound(separateLines, key, [finding(`src/a.ts:${line}`, "different issue")]);
assert.equal(verifierWideningEscalation({history: separateLines.verifierHistory[key]}).escalate, false);
// Live mission: distinct findings in the same task must not form a chain.
const incident = {};
for (const line of [276, 165, 869]) recordVerifierRound(incident, key, [finding(`StoresPageClient.tsx:${line}`, "different issue", ["t5"])]);
assert.equal(verifierWideningEscalation({history: incident.verifierHistory[key]}).escalate, false);
const drift = {};
for (const line of [100, 104, 108]) recordVerifierRound(drift, key, [finding(`src/a.ts:${line}`, "same issue", ["t5"])]);
assert.equal(verifierWideningEscalation({history: drift.verifierHistory[key]}).escalate, true);
const boundary = {};
for (const line of [100, 110, 120]) recordVerifierRound(boundary, key, [finding(`src/a.ts:${line}`, "same issue")]);
assert.equal(verifierWideningEscalation({history: boundary.verifierHistory[key]}).escalate, true);
const task = {};
for (const problem of ["first issue", "wider issue", "widest issue"]) recordVerifierRound(task, key, [finding("", problem, ["T12"])]);
assert.equal(verifierWideningEscalation({history: task.verifierHistory[key]}).escalate, true);
const missingLine = {};
for (const location of ["src/a.ts:1", "src/a.ts", "src/a.ts:1"]) recordVerifierRound(missingLine, key, [finding(location, "issue", ["T12"])]);
assert.equal(verifierWideningEscalation({history: missingLine.verifierHistory[key]}).escalate, false);
recordVerifierRound(task, key, []);
recordVerifierRound(task, key, [finding("src/c.ts", "again", ["T12"])]);
assert.equal(verifierWideningEscalation({history: task.verifierHistory[key]}).escalate, false);
const briefLines = verifierRoundLines(task, key);
assert.equal(briefLines.length, 2);
assert.doesNotMatch(briefLines[1], /Round 4:/);
assert.match(briefLines[1], /Round 5:/);
const empty = {};
recordVerifierRound(empty, key, []);
assert.deepEqual(verifierRoundLines(empty, key), [VERIFIER_EXHAUSTIVE_LINE]);
// A dropped finding is removed from the rendered history; stale identities cannot trigger.
rounds().at(-1).findings = [];
assert.equal(verifierWideningEscalation({history: rounds()}).escalate, false);
const config = JSON.parse(fs.readFileSync(new URL("../config.example.json", import.meta.url)));
assert.equal(validateNewConfig(config).valid, true);
assert.equal(toRuntimeConfig(config).policy.verifier_widening_rounds, 3);
assert.equal(toNewLayoutConfig(toRuntimeConfig(config)).retries.verifier_widening_rounds, 3);
for (const invalid of [1, 2.5, "3"]) {
  const bad = structuredClone(config); bad.retries.verifier_widening_rounds = invalid;
  assert.equal(validateNewConfig(bad).valid, false);
}
console.log("widening verifier finding regression tests passed");
