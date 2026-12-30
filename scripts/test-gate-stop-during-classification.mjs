#!/usr/bin/env node
// Backlog #7: a stop/kill during red-gate classification (after gate commands
// finish, before evaluateRedGateForVerifier completes) persists the finished
// gate result durably via checkpoint.lastGate (classificationPending: true).
// On resume with unchanged delta digest + gate commands:
//   - the gate commands are NOT re-run,
//   - red-gate classification re-runs on the reused gate result,
//   - the verifier proceeds normally.
// On resume with changed gate commands or changed tree (delta digest):
//   - the stale gate result is NOT reused (gate re-runs, or drift fails closed).
// Tested for BOTH standalone and SpecKit loops.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  isCleanLastGateForResume,
  recordLastGateResult,
  getLastGateResult,
} from "./phase-stage-checkpoint.mjs";
import {
  makeFixtureRepo,
  makeFixtureBin,
  makeSpecKitPhaseFixture,
  setScenario,
  writeConfig,
  runAutopilot,
  runAutopilotUntilMarker,
  readObservedEvents,
  cleanup,
} from "./test-fixtures/workflow-order-harness.mjs";

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS ${name}`);
    passed += 1;
    return true;
  }
  console.error(`FAIL ${name}${detail !== undefined ? ` :: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  failed += 1;
  return false;
}

function git(cwd, args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return res.stdout;
}

function readState(repo) {
  const p = path.join(repo, ".autopilot", "state.json");
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
}

function readLinesCount(filePath) {
  if (!fs.existsSync(filePath)) return 0;
  return fs.readFileSync(filePath, "utf8").split("\n").filter((l) => l.trim()).length;
}

function setupStopDuringClassificationRepo(repo, { baselinePrePasses = false } = {}) {
  fs.mkdirSync(path.join(repo, "tests", "unit"), { recursive: true });
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });

  // Failing test on baseline (causes BASELINE_EXONERATED when baselinePrePasses=false,
  // or ISOLATED when baselinePrePasses=true).
  fs.writeFileSync(
    path.join(repo, "tests", "unit", "pre-1.mjs"),
    baselinePrePasses
      ? "process.exit(0);\n"
      : [
          'console.log(" FAIL  tests/unit/pre-1.mjs > suite > check 1");',
          'console.log("AssertionError: pre-existing 1");',
          'console.log(" FAIL  tests/unit/pre-1.mjs > suite > check 2");',
          'console.log("AssertionError: pre-existing 2");',
          "process.exit(1);",
          "",
        ].join("\n"),
  );
  fs.writeFileSync(path.join(repo, "tests", "unit", "control-pass.mjs"), "process.exit(0);\n");

  // Fake full-suite gate runner: records each invocation in .autopilot/gate-calls.txt.
  // When baselinePrePasses=true, fails on gate call #1 and passes on gate call >= 2.
  fs.writeFileSync(
    path.join(repo, "scripts", "test-all.mjs"),
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      'const callsFile = path.join(process.cwd(), ".autopilot", "gate-calls.txt");',
      'fs.mkdirSync(path.dirname(callsFile), { recursive: true });',
      'fs.appendFileSync(callsFile, "gate\\n");',
      'const count = fs.readFileSync(callsFile, "utf8").split("\\n").filter((l) => l.trim()).length;',
      `const failOnFirstOnly = ${JSON.stringify(baselinePrePasses)};`,
      'if (failOnFirstOnly && count > 1) {',
      '  console.log(" ✓ tests/unit/control-pass.mjs (1 test) 4ms");',
      '  console.log(" ✓ tests/unit/pre-1.mjs (2 tests) 5ms");',
      '  console.log(" Test Files  2 passed (2)");',
      '  console.log(" Tests  3 passed (3)");',
      "  process.exit(0);",
      "}",
      'console.log(" ✓ tests/unit/control-pass.mjs (1 test) 4ms");',
      'console.log(" ❯ tests/unit/pre-1.mjs (2 tests | 2 failed) 5ms");',
      'console.log(" FAIL  tests/unit/pre-1.mjs > suite > check 1");',
      'console.log("AssertionError: failure 1");',
      'console.log(" FAIL  tests/unit/pre-1.mjs > suite > check 2");',
      'console.log("AssertionError: failure 2");',
      'console.log(" Test Files  1 failed | 1 passed (2)");',
      'console.log(" Tests  2 failed | 1 passed (3)");',
      "process.exit(1);",
      "",
    ].join("\n"),
  );

  // Fake classification rerunner (used by splitGateFailuresByBaseline / flaky guard).
  // On the first invocation for pre-1.mjs while hang-once.flag exists, it writes
  // the marker file and waits to be killed (simulating `ap stop` during classification).
  fs.writeFileSync(
    path.join(repo, "scripts", "rerun.mjs"),
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      `const repoRoot = ${JSON.stringify(repo)};`,
      'const target = process.argv[2] || "";',
      'if (target.includes("control-pass.mjs")) process.exit(0);',
      'const classifyCalls = path.join(repoRoot, ".autopilot", "classify-calls.txt");',
      'fs.mkdirSync(path.dirname(classifyCalls), { recursive: true });',
      'fs.appendFileSync(classifyCalls, target + "\\n");',
      'const hangFlag = path.join(repoRoot, ".autopilot", "hang-once.flag");',
      'const marker = path.join(repoRoot, ".autopilot", "classification.marker");',
      'if (fs.existsSync(hangFlag)) {',
      "  try { fs.rmSync(hangFlag); } catch {}",
      '  fs.writeFileSync(marker, "in-classification\\n");',
      "  setTimeout(() => process.exit(1), 60000);",
      "} else {",
      '  const body = fs.existsSync(target) ? fs.readFileSync(target, "utf8").trim() : "";',
      '  if (body === "process.exit(0);") process.exit(0);',
      '  console.log(" FAIL  " + target + " > suite > check 1");',
      '  console.log("AssertionError: failure 1");',
      '  console.log(" FAIL  " + target + " > suite > check 2");',
      '  console.log("AssertionError: failure 2");',
      "  process.exit(1);",
      "}",
      "",
    ].join("\n"),
  );

  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "commit fake gate and classification runners"]);
}

function setTimeoutRerunCommand(repo, cmd) {
  const cfgPath = path.join(repo, ".autopilot", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.gates = cfg.gates || {};
  cfg.gates.timeout_rerun_command = cmd;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}

function armHangOnce(repo) {
  const dir = path.join(repo, ".autopilot");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hang-once.flag"), "1\n");
  try { fs.rmSync(path.join(dir, "classification.marker"), { force: true }); } catch {}
}

// 1. Unit contract checks for classificationPending in isCleanLastGateForResume & key matching
{
  const cp = {};
  const pendingGate = {
    ok: false,
    exitCode: 1,
    slowFiles: [],
    timeoutRerunFiles: [],
    classificationPending: true,
  };
  recordLastGateResult(cp, "delta1|cmds1|cfg1", pendingGate);
  assert.equal(isCleanLastGateForResume(cp.lastGate.result), true);
  assert.equal(getLastGateResult(cp, "delta1|cmds1|cfg1")?.classificationPending, true);
  assert.equal(getLastGateResult(cp, "delta2|cmds1|cfg1"), null);
  assert.equal(getLastGateResult(cp, "delta1|cmds2|cfg1"), null);

  // Blocked / timed-out / killed pending gates remain non-reusable
  assert.equal(isCleanLastGateForResume({ ok: false, exitCode: 1, classificationPending: true, shellBlocked: true }), false);
  assert.equal(isCleanLastGateForResume({ ok: false, exitCode: 1, classificationPending: true, timedOut: true }), false);
  assert.equal(isCleanLastGateForResume({ ok: false, exitCode: 124, classificationPending: true }), false);
  assert.equal(isCleanLastGateForResume({ ok: false, exitCode: 137, classificationPending: true }), false);
  assert.equal(isCleanLastGateForResume({ ok: false, exitCode: 143, classificationPending: true }), false);

  // Once classification completes (no classificationPending and not baselineExonerated), ordinary red stays non-reusable
  assert.equal(isCleanLastGateForResume({ ok: false, exitCode: 1, slowFiles: [], timeoutRerunFiles: [] }), false);
  console.log("PASS unit: classificationPending reuse and key-mismatch guards");
  passed += 1;
}

// 2. E2E for BOTH standalone and SpecKit loops
for (const framework of ["standalone", "speckit"]) {
  // 2a. Kill during classification -> resume with SAME tree -> gate NOT re-run, classification runs, verifier proceeds
  {
    const repo = makeFixtureRepo(`stop-cls-same-${framework}`);
    const binDir = makeFixtureBin(`stop-cls-same-${framework}`);
    try {
      setupStopDuringClassificationRepo(repo, { baselinePrePasses: false });
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
        baselineCheck: false,
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node scripts/rerun.mjs {files}");
      setScenario(repo, "success");
      armHangOnce(repo);

      const gateCallsFile = path.join(repo, ".autopilot", "gate-calls.txt");
      const classifyCallsFile = path.join(repo, ".autopilot", "classify-calls.txt");
      const markerFile = path.join(repo, ".autopilot", "classification.marker");

      const run1 = await runAutopilotUntilMarker(repo, binDir, {
        request: "implement the fixture task",
        markerFile,
        settleMs: 150,
        timeoutMs: 90000,
      });
      check(`${framework}/same-tree: run1 killed during red-gate classification`,
        run1.markerObserved && run1.killed,
        { markerObserved: run1.markerObserved, killed: run1.killed, stderr: run1.stderr.slice(-400) });
      check(`${framework}/same-tree: gate ran once before kill`,
        readLinesCount(gateCallsFile) === 1,
        readLinesCount(gateCallsFile));
      check(`${framework}/same-tree: classification started once before kill`,
        readLinesCount(classifyCallsFile) === 1,
        readLinesCount(classifyCallsFile));
      const stateAfterKill = readState(repo);
      check(`${framework}/same-tree: state persists lastGate with classificationPending=true`,
        stateAfterKill?.phaseExecutionCheckpoint?.lastGate?.result?.classificationPending === true &&
        stateAfterKill?.phaseExecutionCheckpoint?.lastGate?.result?.ok === false,
        stateAfterKill?.phaseExecutionCheckpoint?.lastGate);
      check(`${framework}/same-tree: verifier has NOT run before kill`,
        readObservedEvents(repo).filter((e) => e.role === "verifier").length === 0);

      // Resume on the SAME tree
      const run2 = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 90000 });
      check(`${framework}/same-tree: resume completed mission (exit 0)`,
        run2.status === 0,
        { status: run2.status, stdout: run2.stdout.slice(-500), stderr: run2.stderr.slice(-400) });
      check(`${framework}/same-tree: gate commands were NOT re-run on resume (still 1 call)`,
        readLinesCount(gateCallsFile) === 1,
        readLinesCount(gateCallsFile));
      check(`${framework}/same-tree: logged gate result reused on resume`,
        run2.stdout.includes("gate result reused on resume (digest unchanged)"),
        run2.stdout.slice(-600));
      check(`${framework}/same-tree: classification re-ran on resume (>= 2 calls total)`,
        readLinesCount(classifyCallsFile) >= 2,
        readLinesCount(classifyCallsFile));
      const verifiers = readObservedEvents(repo).filter((e) => e.role === "verifier");
      check(`${framework}/same-tree: verifier proceeded and ran once`,
        verifiers.length === 1,
        { count: verifiers.length });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // 2b. Kill during classification (ISOLATED path), resume reuses gate -> verifier fails ->
  //     implementer changes tree -> gate re-runs on the changed tree
  {
    const repo = makeFixtureRepo(`stop-cls-iso-${framework}`);
    const binDir = makeFixtureBin(`stop-cls-iso-${framework}`);
    try {
      setupStopDuringClassificationRepo(repo, { baselinePrePasses: true });
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
        baselineCheck: false,
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node scripts/rerun.mjs {files}");
      setScenario(repo, "red_gate_isolated");
      armHangOnce(repo);

      const gateCallsFile = path.join(repo, ".autopilot", "gate-calls.txt");
      const markerFile = path.join(repo, ".autopilot", "classification.marker");

      const run1 = await runAutopilotUntilMarker(repo, binDir, {
        request: "implement the fixture task",
        markerFile,
        settleMs: 150,
        timeoutMs: 90000,
      });
      check(`${framework}/isolated-delta: run1 killed during classification`,
        run1.markerObserved && run1.killed);
      check(`${framework}/isolated-delta: gate ran once before kill`,
        readLinesCount(gateCallsFile) === 1);

      const run2 = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 120000 });
      check(`${framework}/isolated-delta: resume completed after fix round`,
        run2.status === 0,
        { status: run2.status, stderr: run2.stderr.slice(-400) });
      check(`${framework}/isolated-delta: gate reused on resume, then re-ran after tree changed (2 total calls)`,
        readLinesCount(gateCallsFile) === 2 &&
        run2.stdout.includes("gate result reused on resume (digest unchanged)"),
        { calls: readLinesCount(gateCallsFile), stdout: run2.stdout.slice(-600) });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // 2c. Kill during classification, then gate commands change OR working tree changes directly -> gate NOT reused
  {
    const repo = makeFixtureRepo(`stop-cls-chg-${framework}`);
    const binDir = makeFixtureBin(`stop-cls-chg-${framework}`);
    try {
      setupStopDuringClassificationRepo(repo, { baselinePrePasses: false });
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
        baselineCheck: false,
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node scripts/rerun.mjs {files}");
      setScenario(repo, "success");
      armHangOnce(repo);

      const gateCallsFile = path.join(repo, ".autopilot", "gate-calls.txt");
      const markerFile = path.join(repo, ".autopilot", "classification.marker");

      const run1 = await runAutopilotUntilMarker(repo, binDir, {
        request: "implement the fixture task",
        markerFile,
        settleMs: 150,
        timeoutMs: 90000,
      });
      check(`${framework}/changed-cmd: run1 killed during classification`,
        run1.markerObserved && run1.killed);
      check(`${framework}/changed-cmd: gate ran once before kill`,
        readLinesCount(gateCallsFile) === 1);

      // Change gate command before resume -> key differs -> gate MUST re-run
      const cfgPath = path.join(repo, ".autopilot", "config.json");
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
      if (cfg.tests && Array.isArray(cfg.tests.gate_commands)) {
        cfg.tests.gate_commands = ["node scripts/test-all.mjs --rerun-after-change"];
      } else {
        cfg.gates = cfg.gates || {};
        cfg.gates.commands = ["node scripts/test-all.mjs --rerun-after-change"];
      }
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

      const run2 = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 90000 });
      check(`${framework}/changed-cmd: resume completed mission`,
        run2.status === 0,
        { status: run2.status, stderr: run2.stderr.slice(-400) });
      check(`${framework}/changed-cmd: gate re-ran (2 total calls) and no reuse message`,
        readLinesCount(gateCallsFile) === 2 &&
        !run2.stdout.includes("gate result reused"),
        { calls: readLinesCount(gateCallsFile), stdout: run2.stdout.slice(-600) });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // 2d. Direct tree modification while stopped during classification -> fails closed on checkpoint drift (never reuses stale gate)
  {
    const repo = makeFixtureRepo(`stop-cls-tree-${framework}`);
    const binDir = makeFixtureBin(`stop-cls-tree-${framework}`);
    try {
      setupStopDuringClassificationRepo(repo, { baselinePrePasses: false });
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
        baselineCheck: false,
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node scripts/rerun.mjs {files}");
      setScenario(repo, "success");
      armHangOnce(repo);

      const gateCallsFile = path.join(repo, ".autopilot", "gate-calls.txt");
      const markerFile = path.join(repo, ".autopilot", "classification.marker");

      const run1 = await runAutopilotUntilMarker(repo, binDir, {
        request: "implement the fixture task",
        markerFile,
        settleMs: 150,
        timeoutMs: 90000,
      });
      check(`${framework}/changed-tree: run1 killed during classification`,
        run1.markerObserved && run1.killed);

      // Modify a tracked file while stopped at verifier -> delta digest changed
      fs.writeFileSync(path.join(repo, "README.md"), "modified after stop\n");

      const run2 = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 90000 });
      check(`${framework}/changed-tree: refuses stale approval on changed tree (drift escalation, no reuse)`,
        run2.status !== 0 &&
        !run2.stdout.includes("gate result reused") &&
        readLinesCount(gateCallsFile) === 1,
        { status: run2.status, calls: readLinesCount(gateCallsFile), stdout: run2.stdout.slice(-400), stderr: run2.stderr.slice(-400) });
    } finally {
      cleanup(repo, binDir);
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
