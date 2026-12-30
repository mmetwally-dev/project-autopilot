#!/usr/bin/env node
// Backlog #13: an interrupted `vitest related` gate resumes by skipping files
// that already passed instead of restarting from zero.
import assert from "node:assert/strict";
import { deriveTestResumeRunner, buildPartialTestResumePlanWithReason } from "./gate-resume.mjs";

let failures = 0;
const check = (name, fn) => {
  try { fn(); console.log(`PASS ${name}`); }
  catch (e) { failures++; console.log(`FAIL ${name} ${e.message}`); }
};

const related = 'npx vitest related --run --exclude "tests/integration/**" --exclude "tests/unit/patient-duplicates.test.ts" "packages/core/src/pricing/quote.test.ts" packages/core/src/pricing/quote.ts';

check("related: runner + list command + template derived", () => {
  const r = deriveTestResumeRunner(related, null);
  assert.equal(r.runner, "vitest");
  assert.match(r.listCommand, /^node ".*vitest-related-list\.mjs" --run --exclude "tests\/integration\/\*\*" --exclude "tests\/unit\/patient-duplicates\.test\.ts" --exclude "\*\*\/\.autopilot\/\*\*" "packages\/core\/src\/pricing\/quote\.test\.ts" packages\/core\/src\/pricing\/quote\.ts$/);
  assert.equal(r.template, `${related} {files}`);
  assert.ok(r.listTimeoutMs > 30000);
});

check("related: partial plan skips passed files, reruns only the rest", () => {
  const { plan, reason } = buildPartialTestResumePlanWithReason({
    command: related,
    priorPassedDetails: { "tests/a.test.ts": { line: "ok", tests: 3 } },
    allTestFiles: ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts"],
  });
  assert.equal(reason, null);
  assert.deepEqual(plan.skippedFiles, ["tests/a.test.ts"]);
  assert.deepEqual(plan.remainingFiles, ["tests/b.test.ts", "tests/c.test.ts"]);
  assert.equal(plan.resumedCommand, `${related} --exclude "tests/a.test.ts"`);
});

check("related: unknown flag, missing sources, pipeline, configured rerun fail closed", () => {
  assert.equal(deriveTestResumeRunner("npx vitest related --run --weird-flag a.ts", null), null);
  assert.equal(deriveTestResumeRunner("npx vitest related --run", null), null);
  assert.equal(deriveTestResumeRunner("npx vitest related --run a.ts | tee x.log", null), null);
  assert.equal(deriveTestResumeRunner(related, "node custom.js {files}"), null);
});

check("plain vitest run unchanged", () => {
  const r = deriveTestResumeRunner("npx vitest run --exclude 'tests/e2e/**'", null);
  assert.equal(r.listCommand, "npx vitest list --filesOnly --exclude 'tests/e2e/**'");
  assert.equal(r.template, "npx vitest run --exclude 'tests/e2e/**' {files}");
  assert.equal(r.listTimeoutMs, undefined);
});

check("jest unchanged", () => {
  const r = deriveTestResumeRunner("npx jest --runInBand", null);
  assert.equal(r.listCommand, "npx jest --runInBand --listTests");
});

if (failures) { console.log(`${failures} check(s) failed`); process.exit(1); }
console.log("All backlog-13 checks passed.");
