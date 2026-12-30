import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  classifyBaselineRun,
  parseNonTestDiagnostics,
  compareNonTestDiagnostics,
  prepareBaselineAcceptance,
  formatBaselineStopMessage,
  formatAcceptedBaselineReportSection,
  COMPLETED_WITH_ACCEPTED_BASELINE,
} from "./baseline-check.mjs";
import { classifyRedGate } from "./red-gate-classifier.mjs";
import { loadMissionKnownFailures } from "./mission-known-failures.mjs";
import { buildReportModel, renderReport } from "./watch-report.mjs";

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name}`);
    console.error(err?.stack || err);
  }
}

function makeTempDir(prefix = "ap-baseline4-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "app.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

// 1. Parse tsc + eslint (stylish & unix) + unparseable non-test diagnostics
await test("parseNonTestDiagnostics parses tsc, eslint stylish/unix, and returns [] for unparseable output", () => {
  const tscOut = [
    "tests/e2e/expiry.spec.ts(12,5): error TS2339: Property 'foo' does not exist on type 'Window'.",
    "/repo/src/app.ts:44:9 - error TS2322: Type 'string' is not assignable to type 'number'.",
  ].join("\n");
  const tscDiags = parseNonTestDiagnostics("npx tsc --noEmit", tscOut, "/repo");
  assert.equal(tscDiags.length, 2);
  assert.equal(tscDiags[0].file, "tests/e2e/expiry.spec.ts");
  assert.equal(tscDiags[0].code, "TS2339");
  assert.equal(tscDiags[1].file, "src/app.ts");
  assert.equal(tscDiags[1].code, "TS2322");

  const eslintStylish = [
    "/repo/src/util.ts",
    "  18:7  error  Unexpected any. Specify a different type  @typescript-eslint/no-explicit-any",
    "",
  ].join("\n");
  const eslintDiags = parseNonTestDiagnostics("npm run lint", eslintStylish, "/repo");
  assert.equal(eslintDiags.length, 1);
  assert.equal(eslintDiags[0].file, "src/util.ts");
  assert.equal(eslintDiags[0].code, "@typescript-eslint/no-explicit-any");

  const eslintUnix = "src/bar.ts:9:2: 'x' is defined but never used [Error/no-unused-vars]\n";
  const unixDiags = parseNonTestDiagnostics("npm run lint", eslintUnix);
  assert.equal(unixDiags.length, 1);
  assert.equal(unixDiags[0].file, "src/bar.ts");
  assert.equal(unixDiags[0].code, "no-unused-vars");

  const unparseable = "Something went wrong\nexited with code 1\n";
  assert.deepEqual(parseNonTestDiagnostics("npm run build", unparseable), []);
});

// 2. prepareBaselineAcceptance refuses infra failures and unparseable non-test output (naming the command)
await test("prepareBaselineAcceptance refuses infrastructure failures and unparseable non-test output", () => {
  const infraCls = classifyBaselineRun({
    entries: [{ index: 0, kind: "gate", command: "npx tsc --noEmit" }],
    results: [{ command: "npx tsc --noEmit", ok: false, exitCode: 134, tail: "JavaScript heap out of memory" }],
  });
  const infraPrep = prepareBaselineAcceptance(infraCls);
  assert.equal(infraPrep.ok, false);
  assert.equal(infraPrep.reason, "infrastructure_failure");

  const unparseableCls = classifyBaselineRun({
    entries: [{ index: 0, kind: "final", command: "npm run custom-build" }],
    results: [{ command: "npm run custom-build", ok: false, exitCode: 1, tail: "mystery failure without diagnostics" }],
  });
  const unpPrep = prepareBaselineAcceptance(unparseableCls);
  assert.equal(unpPrep.ok, false);
  assert.equal(unpPrep.reason, "unparseable_output");
  assert.ok(unpPrep.message.includes("npm run custom-build"), unpPrep.message);
});

// 3. Later gate classification (classifyRedGate): same tsc diagnostic on a different line -> BASELINE_EXONERATED;
//    new diagnostic in the same file -> BLOCKING; unparseable output -> BLOCKING; missing diagnostic -> resolved
await test("classifyRedGate compares non-test diagnostics: shifted line = known, new error = blocking, unparseable = blocking", () => {
  const baselineTscLog = [
    "src/a.ts(10,5): error TS2339: Property 'foo' does not exist on type 'A'.",
    "src/b.ts(20,3): error TS2322: Type 'string' is not assignable to type 'number'.",
  ].join("\n");
  const accepted = parseNonTestDiagnostics("npx tsc --noEmit", baselineTscLog);
  const acceptedBaseline = { status: "accepted", accepted };

  // 3a. Same error on a DIFFERENT line (10 -> 99) and second error resolved -> BASELINE_EXONERATED + resolved tracked
  const shiftedLog = "src/a.ts(99,12): error TS2339: Property 'foo' does not exist on type 'A'.\n";
  const clsKnown = classifyRedGate({
    gate: { ok: false, commands: ["npx tsc --noEmit"], results: [{ command: "npx tsc --noEmit", ok: false, exitCode: 2, tail: shiftedLog }] },
    acceptedBaseline,
  });
  assert.equal(clsKnown.classification, "BASELINE_EXONERATED");
  assert.equal(clsKnown.reason, "accepted-baseline-only");
  assert.equal(clsKnown.resolvedDiagnostics.length, 1);
  assert.equal(clsKnown.resolvedDiagnostics[0].file, "src/b.ts");

  // 3b. New error in the SAME file -> BLOCKING
  const newErrLog = [
    "src/a.ts(10,5): error TS2339: Property 'foo' does not exist on type 'A'.",
    "src/a.ts(55,1): error TS2339: Property 'brandNew' does not exist on type 'A'.",
  ].join("\n");
  const clsNew = classifyRedGate({
    gate: { ok: false, commands: ["npx tsc --noEmit"], results: [{ command: "npx tsc --noEmit", ok: false, exitCode: 2, tail: newErrLog }] },
    acceptedBaseline,
  });
  assert.equal(clsNew.classification, "BLOCKING");
  assert.equal(clsNew.reason, "type-check");

  // 3c. Unparseable output -> BLOCKING (fail closed)
  const clsUnp = classifyRedGate({
    gate: { ok: false, commands: ["npx tsc --noEmit"], results: [{ command: "npx tsc --noEmit", ok: false, exitCode: 2, tail: "gibberish output" }] },
    acceptedBaseline,
  });
  assert.equal(clsUnp.classification, "BLOCKING");
  assert.equal(clsUnp.reason, "unparseable-output");
});

// 4. Stop message shows both choices when no infra failure, hides option 2 when infra failure
await test("formatBaselineStopMessage shows both choices only without infrastructure failure", () => {
  const codeCls = classifyBaselineRun({
    entries: [{ index: 0, kind: "gate", command: "npx tsc --noEmit" }],
    results: [{ command: "npx tsc --noEmit", ok: false, exitCode: 2, tail: "src/a.ts(1,1): error TS2322: bad" }],
  });
  const msgBoth = formatBaselineStopMessage(codeCls, { acceptAvailable: true });
  assert.ok(msgBoth.includes("Choose one:"));
  assert.ok(msgBoth.includes("1) Fix them, commit the fixes, then run: ap run   (Recommended)"));
  assert.ok(msgBoth.includes("2) Continue with the old failures: ap run --accept-baseline"));

  const infraCls = classifyBaselineRun({
    entries: [{ index: 0, kind: "gate", command: "npx tsc --noEmit" }],
    results: [{ command: "npx tsc --noEmit", ok: false, exitCode: 137, tail: "Killed" }],
  });
  const msgInfra = formatBaselineStopMessage(infraCls, { acceptAvailable: true });
  assert.ok(!msgInfra.includes("Choose one:"));
  assert.ok(!msgInfra.includes("--accept-baseline"));
});

// 5. End-to-end runMissionBaselineCheck with --accept-baseline:
//    - Fresh failed result accepted WITHOUT re-running; seeds missionKnownFailures + baselineCheck.accepted
//    - Stale result (tree changed) re-runs FIRST, then accepts fresh red result
await test("runMissionBaselineCheck accepts fresh failed result (seeding missionKnownFailures + accepted) and re-runs stale result first", () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    const scriptFile = path.join(dir, ".tmp-part4-driver.mjs");
    const autopilotUrl = new URL("./autopilot.mjs", import.meta.url).href;
    const mkfUrl = new URL("./mission-known-failures.mjs", import.meta.url).href;

    fs.writeFileSync(scriptFile, `
      import fs from "node:fs";
      import path from "node:path";
      import assert from "node:assert/strict";
      import { runMissionBaselineCheck } from ${JSON.stringify(autopilotUrl)};
      import { loadMissionKnownFailures } from ${JSON.stringify(mkfUrl)};

      const repo = process.cwd();
      const missionDir = path.join(repo, ".autopilot", "missions", "001-accept");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = {
        gates: {
          network_isolation: false,
          commands: ["npx vitest run", "npx tsc --noEmit"],
        },
      };
      const vitestFail = [
        " ❯ tests/old.test.ts (1 test | 1 failed)",
        " FAIL  tests/old.test.ts > suite > old case",
        "AssertionError: expected 1 to be 2",
        " Test Files  1 failed (1)",
        " Tests  1 failed (1)",
      ].join("\\n");
      const tscFail = "src/old.ts(14,2): error TS2339: Property 'x' does not exist.\\n";

      let runCount = 0;
      const fakeGates = async (_c, _s, opts) => {
        runCount++;
        return {
          ok: false,
          commands: opts.commands,
          results: [
            { command: "npx vitest run", ok: false, exitCode: 1, durationMs: 100, tail: vitestFail },
            { command: "npx tsc --noEmit", ok: false, exitCode: 2, durationMs: 100, tail: tscFail },
          ],
        };
      };

      const s = {
        mission: "001-accept",
        missionDir,
        phase: "planning",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };

      // Step 1: initial run fails (runCount becomes 1)
      let stopMsg = null;
      const r1 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        acceptBaseline: false,
        gatesFn: fakeGates,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { stopMsg = m; },
      });
      assert.equal(r1.ok, false);
      assert.equal(runCount, 1);
      assert.ok(stopMsg.includes("2) Continue with the old failures: ap run --accept-baseline"));

      // Step 2: --accept-baseline on FRESH failed result -> does NOT re-run (runCount stays 1)
      const r2 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        acceptBaseline: true,
        gatesFn: fakeGates,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error("should not fail: " + m); },
      });
      assert.equal(r2.ok, true);
      assert.equal(r2.accepted, true);
      assert.equal(runCount, 1, "fresh failed result must be accepted without re-running");
      assert.equal(s.baselineCheck.status, "accepted");
      assert.equal(s.baselineCheck.accepted.length, 1);
      assert.equal(s.baselineCheck.accepted[0].code, "TS2339");
      assert.equal(s.baselineCheck.acceptedTests.length, 1);
      const known = loadMissionKnownFailures(s, "001-accept");
      assert.ok(known && known.entries.length === 1, "missionKnownFailures must be seeded with failing test");
      assert.equal(known.entries[0].file, "tests/old.test.ts");

      // Step 3: --accept-baseline on STALE result (tree changed) -> MUST re-run first (runCount becomes 2)
      s.baselineCheck.status = "failed";
      delete s.missionKnownFailures;
      fs.writeFileSync(path.join(repo, "app.ts"), "export const x = 2;\\n");
      const r3 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        acceptBaseline: true,
        gatesFn: fakeGates,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error("should not fail: " + m); },
      });
      assert.equal(r3.ok, true);
      assert.equal(r3.accepted, true);
      assert.equal(runCount, 2, "stale failed result must re-run before accepting");
      assert.equal(s.baselineCheck.status, "accepted");
    `);

    try {
      execFileSync(process.execPath, [scriptFile, "--repo", dir], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } finally {
      try { fs.unlinkSync(scriptFile); } catch {}
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 6. Final status COMPLETED WITH ACCEPTED BASELINE FAILURES in WATCH-REPORT and REPORT.md (with resolved list)
await test("WATCH-REPORT and REPORT.md show COMPLETED WITH ACCEPTED BASELINE FAILURES and accepted/resolved list", () => {
  const baselineCheck = {
    status: "accepted",
    passedCount: 1,
    failedCount: 2,
    hasInfraFailure: false,
    checkedAt: "2026-12-11T16:00:00+03:00",
    results: [
      { command: "npm test", kind: "gate", ok: false, durationMs: 5000, note: "1 of 10 tests failed" },
      { command: "npx tsc --noEmit", kind: "gate", ok: false, durationMs: 3000, note: "2 errors" },
    ],
    acceptedTests: [
      { file: "tests/old.test.ts", title: "suite > old case", error: "assertionerror: expected 1 to be 2" },
    ],
    accepted: [
      { command: "npx tsc --noEmit", file: "src/a.ts", code: "TS2339", message: "property 'foo' does not exist." },
      { command: "npx tsc --noEmit", file: "src/b.ts", code: "TS2322", message: "type 'string' is not assignable." },
    ],
    resolved: [
      { command: "npx tsc --noEmit", file: "src/b.ts", code: "TS2322", message: "type 'string' is not assignable." },
    ],
    resolvedTests: [],
  };

  const model = buildReportModel({
    state: {
      mission: "001-done",
      phase: "complete",
      step: "human_commit",
      baselineCheck,
    },
    events: [],
  });
  assert.equal(model.status, COMPLETED_WITH_ACCEPTED_BASELINE);
  const report = renderReport(model);
  assert.ok(report.includes(`Status:  ${COMPLETED_WITH_ACCEPTED_BASELINE}`));
  assert.ok(report.includes("Stage:   done"));
  assert.ok(report.includes("✓ ACCEPTED"));
  assert.ok(report.includes("Accepted baseline failures:"));
  assert.ok(report.includes("src/a.ts TS2339"));
  assert.ok(report.includes("src/b.ts TS2322 type 'string' is not assignable. [resolved]"));

  const mdSection = formatAcceptedBaselineReportSection(baselineCheck);
  assert.ok(mdSection.includes(`## ${COMPLETED_WITH_ACCEPTED_BASELINE}`));
  assert.ok(mdSection.includes("[resolved]"));
  assert.ok(mdSection.includes("tests/old.test.ts > suite > old case"));
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
