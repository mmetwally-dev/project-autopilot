#!/usr/bin/env node
// Backlog #6: operator resume reuses a recorded lastGate result when the key
// matches (delta digest + gate commands/config via lastGateKeyOf) AND the
// recorded result is clean: green (ok:true), OR red where every failure is a
// known mission failure (baselineExonerated:true), AND slowFiles/timeoutRerunFiles
// are empty. Non-clean results are deleted on resume and re-run as today.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  isCleanLastGateForResume,
  recordLastGateResult,
  getLastGateResult,
} from "./phase-stage-checkpoint.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name}: ${err?.message || err}`);
    failed += 1;
  }
}

// 1. Unit tests of isCleanLastGateForResume
check("clean green gate (ok:true, empty slowFiles/timeoutRerunFiles) is reusable on resume", () => {
  assert.equal(isCleanLastGateForResume({ ok: true, exitCode: 0, slowFiles: [], timeoutRerunFiles: [] }), true);
  assert.equal(isCleanLastGateForResume({ ok: true, exitCode: 0 }), true);
});

check("clean baseline-exonerated red gate (empty slowFiles/timeoutRerunFiles) is reusable on resume", () => {
  assert.equal(
    isCleanLastGateForResume({
      ok: false,
      exitCode: 1,
      baselineExonerated: true,
      preExistingFailures: ["tests/old.test.ts"],
      slowFiles: [],
      timeoutRerunFiles: [],
    }),
    true,
  );
});

check("ordinary red gate (not baselineExonerated) is NOT reusable on resume", () => {
  assert.equal(isCleanLastGateForResume({ ok: false, exitCode: 1, slowFiles: [], timeoutRerunFiles: [] }), false);
  assert.equal(isCleanLastGateForResume({ ok: false, exitCode: 1, baselineExonerated: false }), false);
});

check("green or baseline-exonerated gate with non-empty slowFiles or timeoutRerunFiles is NOT reusable on resume", () => {
  assert.equal(isCleanLastGateForResume({ ok: true, exitCode: 0, slowFiles: ["a.test.ts"], timeoutRerunFiles: [] }), false);
  assert.equal(isCleanLastGateForResume({ ok: true, exitCode: 0, slowFiles: [], timeoutRerunFiles: ["a.test.ts"] }), false);
  assert.equal(
    isCleanLastGateForResume({
      ok: false,
      exitCode: 1,
      baselineExonerated: true,
      slowFiles: ["a.test.ts"],
      timeoutRerunFiles: [],
    }),
    false,
  );
  assert.equal(
    isCleanLastGateForResume({
      ok: false,
      exitCode: 1,
      baselineExonerated: true,
      slowFiles: [],
      timeoutRerunFiles: ["b.test.ts"],
    }),
    false,
  );
  // Nested in results[]
  assert.equal(
    isCleanLastGateForResume({
      ok: true,
      exitCode: 0,
      results: [{ command: "vitest", ok: true, slowFiles: ["c.test.ts"], timeoutRerunFiles: [] }],
    }),
    false,
  );
  assert.equal(
    isCleanLastGateForResume({
      ok: true,
      exitCode: 0,
      results: [{ command: "vitest", ok: true, slowFiles: [], timeoutRerunFiles: ["c.test.ts"] }],
    }),
    false,
  );
});

check("invalid / blocked / timed-out gate results are NOT reusable on resume", () => {
  assert.equal(isCleanLastGateForResume(null), false);
  assert.equal(isCleanLastGateForResume({}), false);
  assert.equal(isCleanLastGateForResume({ ok: false, exitCode: 1, baselineExonerated: true, shellBlocked: true }), false);
  assert.equal(isCleanLastGateForResume({ ok: false, exitCode: 124, baselineExonerated: true }), false);
  assert.equal(isCleanLastGateForResume({ ok: false, exitCode: 1, baselineExonerated: true, timedOut: true }), false);
});

check("key mismatch prevents reuse even when lastGate is clean", () => {
  const cp = {};
  recordLastGateResult(cp, "digestA|cfg1", { ok: true, exitCode: 0, slowFiles: [], timeoutRerunFiles: [] });
  assert.equal(isCleanLastGateForResume(cp.lastGate.result), true);
  assert.equal(getLastGateResult(cp, "digestA|cfg1")?.ok, true);
  assert.equal(getLastGateResult(cp, "digestB|cfg1"), null);
  assert.equal(getLastGateResult(cp, "digestA|cfg2"), null);
});

// 2. Wiring check in BOTH Standalone and SpecKit loops in scripts/autopilot.mjs
check("wiring: both Standalone and SpecKit resume sites keep clean lastGate, delete dirty lastGate, log resume reuse, and persist baselineExonerated", () => {
  const src = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");

  // Both resume sites consult isCleanLastGateForResume
  const resumeChecks = src.match(/if\(isCleanLastGateForResume\(checkpoint\.lastGate\.result\)\)\{/g) || [];
  assert.equal(resumeChecks.length, 2, "expected 2 resume checks (Standalone + SpecKit)");

  // Both resume sites tag fromResume:true when kept
  const fromResumeTags = src.match(/checkpoint\.lastGate=\{\.\.\.checkpoint\.lastGate,fromResume:true\};/g) || [];
  assert.equal(fromResumeTags.length, 2, "expected 2 fromResume tags (Standalone + SpecKit)");

  // Both verify reuse sites log the exact resume message
  const resumeLogs = src.match(/"gate result reused on resume \(digest unchanged\)"/g) || [];
  assert.equal(resumeLogs.length, 2, "expected 2 resume reuse log strings (Standalone + SpecKit)");

  // Both loops persist baselineExonerated onto checkpoint.lastGate.result
  const exoneratePersists = src.match(/if\(checkpoint\.lastGate\?\.result\)\{\s*checkpoint\.lastGate=\{\.\.\.checkpoint\.lastGate,result:g\};/g) || [];
  assert.equal(exoneratePersists.length, 2, "expected 2 BASELINE_EXONERATED lastGate persistence sites (Standalone + SpecKit)");

  // In-process retry rule in applyCheckpointTransition untouched in both loops
  const retryRules = src.match(/if\(!\(transition\.action==="retry"&&transition\.nextStage==="verifier"\)\) delete checkpoint\.lastGate;/g) || [];
  assert.equal(retryRules.length, 2, "in-process retry rule must remain untouched in both loops");
});

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
