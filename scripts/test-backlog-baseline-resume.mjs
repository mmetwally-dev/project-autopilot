#!/usr/bin/env node
// Backlog #4 — An interrupted baseline check must be resumable in both
// standalone and SpecKit loops:
//   (a) state left in baseline_check after a kill -> bare `ap run` resumes the
//       baseline check (re-running an interrupted command with no result) and
//       proceeds to planning;
//   (b) `ap run "<same text>"` resumes the baseline check (reusing finished
//       commands and running unfinished ones) and proceeds to planning;
//   (c) `ap run "<other text>"` follows the existing new-request takeover rule;
//   (d) SpecKit variant matches standalone across bare `ap run`, same text,
//       other text, and pre-implementation `tasks_ready` resume;
//   (e) non-open states with a matching description never falsely say
//       "no feature description provided" — they name the real state and way out.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import {
  makeFixtureRepo,
  makeFixtureBin,
  makeSpecKitPhaseFixture,
  makeClaudeMdBaseline,
  writeConfig,
  setScenario,
  runAutopilotUntilMarker,
  readObservedEvents,
  withoutOuterGitGuard,
  cleanup,
  skillRoot,
} from "./test-fixtures/workflow-order-harness.mjs";
import * as standalone from "../adapters/standalone.mjs";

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

function readState(repo) {
  return JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
}

function writeState(repo, state) {
  fs.mkdirSync(path.join(repo, ".autopilot"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify(state, null, 2));
}

function runAp(repo, binDir, args = [], { timeoutMs = 120000 } = {}) {
  const base = withoutOuterGitGuard(process.env);
  const env = { ...base, PATH: `${binDir}${path.delimiter}${base.PATH || ""}` };
  delete env.AUTOPILOT_SPEC;
  const result = spawnSync(
    process.execPath,
    [path.join(skillRoot, "scripts", "autopilot.mjs"), "run", ...args, "--repo", repo],
    { cwd: repo, encoding: "utf8", env, timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"], shell: false }
  );
  return {
    status: result.status,
    timedOut: !!result.error && result.error.code === "ETIMEDOUT",
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    out: `${result.stdout || ""}\n${result.stderr || ""}`,
  };
}

function commitFiles(repo, files, message) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repo, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", message], { cwd: repo });
}

function installHangThenPassCheck(repo, { logTag = "cmd1", markerRel = ".autopilot/baseline-hang-marker", onceRel = ".autopilot/baseline-killed-once", scriptName = "check-baseline.mjs" } = {}) {
  const script = [
    "import fs from 'node:fs';",
    `const once = ${JSON.stringify(onceRel)};`,
    `const marker = ${JSON.stringify(markerRel)};`,
    "if (!fs.existsSync(once)) {",
    "  fs.mkdirSync('.autopilot', { recursive: true });",
    "  fs.writeFileSync(once, '1');",
    "  fs.writeFileSync(marker, 'hanging\\n');",
    "  setTimeout(() => process.exit(0), 60000);",
    "} else {",
    "  fs.mkdirSync('.autopilot', { recursive: true });",
    `  fs.appendFileSync('.autopilot/baseline-runs.log', ${JSON.stringify(`${logTag}\n`)});`,
    "  process.exit(0);",
    "}",
  ].join("\n");
  commitFiles(repo, { [scriptName]: script }, `add ${scriptName}`);
}

function installFastCheck(repo, { logTag = "fast", scriptName = "check-fast.mjs" } = {}) {
  const script = [
    "import fs from 'node:fs';",
    "fs.mkdirSync('.autopilot', { recursive: true });",
    `fs.appendFileSync('.autopilot/baseline-runs.log', ${JSON.stringify(`${logTag}\n`)});`,
    "process.exit(0);",
  ].join("\n");
  commitFiles(repo, { [scriptName]: script }, `add ${scriptName}`);
}

function readBaselineRunsLog(repo) {
  const logPath = path.join(repo, ".autopilot", "baseline-runs.log");
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
}

// (a) Standalone: killed mid-baseline_check (no command result yet) -> bare `ap run` resumes and re-runs check
await test("(a) standalone killed in baseline_check with no result -> bare ap run re-runs check and resumes planning", async () => {
  const repo = makeFixtureRepo("b4-standalone-bare");
  const binDir = makeFixtureBin("b4-standalone-bare");
  const request = "add standalone baseline resume widget";
  try {
    installHangThenPassCheck(repo, { logTag: "cmd0" });
    writeConfig(repo, {
      planningFramework: "standalone",
      gatesCommands: ["node check-baseline.mjs"],
      networkIsolation: false,
      maxPlanRevisions: 0,
    });
    setScenario(repo, "plan_review_fail");

    const markerFile = path.join(repo, ".autopilot", "baseline-hang-marker");
    const killed = await runAutopilotUntilMarker(repo, binDir, { request, markerFile, settleMs: 400, timeoutMs: 30000 });
    assert.equal(killed.markerObserved, true, "baseline command marker must be observed");
    assert.equal(killed.killed, true, "process tree must be killed during baseline check");
    assert.equal(killed.terminationConfirmed, true, "process tree termination must be confirmed");

    const midState = readState(repo);
    assert.equal(midState.phase, "baseline_check");
    assert.equal(midState.step, "baseline_check");
    assert.equal(midState.mission, null);
    assert.equal(midState.missionSeq, "001");
    assert.equal(midState.planningRequest, request);
    assert.equal(midState.baselineCheck?.status, "running");
    assert.deepEqual(readBaselineRunsLog(repo), [], "interrupted command must have left no completed run");

    const resumed = runAp(repo, binDir, []);
    assert.equal(resumed.timedOut, false);
    assert.ok(!resumed.out.includes("No open task to continue"), resumed.out);
    assert.ok(!resumed.out.includes("no feature description provided"), resumed.out);

    const after = readState(repo);
    assert.equal(after.baselineCheck?.status, "passed");
    assert.deepEqual(readBaselineRunsLog(repo), ["cmd0"], "interrupted command with no result must be re-run");
    assert.equal(after.missionSeq, "001");
    assert.equal(after.planningRequest, request);
    assert.ok(after.mission && after.mission.startsWith("001-"), `expected 001-* mission, got ${after.mission}`);

    const events = readObservedEvents(repo);
    assert.ok(events.some((e) => e.role === "planner"), "planner must run after resumed baseline check passes");
    const missionDirs = fs.readdirSync(path.join(repo, ".autopilot", "missions")).filter((d) =>
      fs.statSync(path.join(repo, ".autopilot", "missions", d)).isDirectory()
    );
    assert.deepEqual(missionDirs, [after.mission], "no duplicate mission directory may be created");
  } finally {
    cleanup(repo, binDir);
  }
});

// (b) Standalone: killed mid-baseline_check -> `ap run "<same text>"` resumes check (skips finished cmd0, runs cmd1)
await test("(b) standalone killed in baseline_check -> ap run <same text> resumes unfinished check and planning", async () => {
  const repo = makeFixtureRepo("b4-standalone-same");
  const binDir = makeFixtureBin("b4-standalone-same");
  const request = "add standalone same request resume";
  try {
    installFastCheck(repo, { logTag: "fast" });
    installHangThenPassCheck(repo, { logTag: "second", scriptName: "check-second.mjs" });
    writeConfig(repo, {
      planningFramework: "standalone",
      gatesCommands: ["node check-fast.mjs", "node check-second.mjs"],
      networkIsolation: false,
      maxPlanRevisions: 0,
    });
    setScenario(repo, "plan_review_fail");

    const markerFile = path.join(repo, ".autopilot", "baseline-hang-marker");
    const killed = await runAutopilotUntilMarker(repo, binDir, { request, markerFile, settleMs: 400, timeoutMs: 30000 });
    assert.equal(killed.markerObserved, true);
    assert.equal(killed.killed, true);
    assert.equal(killed.terminationConfirmed, true);

    const midState = readState(repo);
    assert.equal(midState.phase, "baseline_check");
    assert.equal(midState.mission, null);
    assert.equal(midState.missionSeq, "001");
    assert.deepEqual(readBaselineRunsLog(repo), ["fast"], "cmd0 finished before kill during cmd1");

    const resumed = runAp(repo, binDir, [request]);
    assert.equal(resumed.timedOut, false);
    assert.ok(!resumed.out.includes("No open task to continue"), resumed.out);
    assert.ok(!resumed.out.includes("no feature description provided"), resumed.out);

    const after = readState(repo);
    assert.equal(after.baselineCheck?.status, "passed");
    assert.deepEqual(readBaselineRunsLog(repo), ["fast", "second"], "finished cmd0 must be reused and only unfinished cmd1 re-run");
    assert.equal(after.missionSeq, "001");
    assert.equal(after.planningRequest, request);
    assert.ok(readObservedEvents(repo).some((e) => e.role === "planner"));
  } finally {
    cleanup(repo, binDir);
  }
});

// (c) Standalone: killed mid-baseline_check -> `ap run "<other text>"` follows existing new-request rule
await test("(c) standalone killed in baseline_check -> ap run <other text> starts new mission takeover", async () => {
  const repo = makeFixtureRepo("b4-standalone-other");
  const binDir = makeFixtureBin("b4-standalone-other");
  const requestA = "build alpha billing flow";
  const requestB = "build beta notification pipeline";
  try {
    installFastCheck(repo, { logTag: "fast" });
    installHangThenPassCheck(repo, { logTag: "second", scriptName: "check-second.mjs" });
    writeConfig(repo, {
      planningFramework: "standalone",
      gatesCommands: ["node check-fast.mjs", "node check-second.mjs"],
      networkIsolation: false,
      maxPlanRevisions: 0,
    });
    setScenario(repo, "plan_review_fail");

    const markerFile = path.join(repo, ".autopilot", "baseline-hang-marker");
    const killed = await runAutopilotUntilMarker(repo, binDir, { request: requestA, markerFile, settleMs: 400, timeoutMs: 30000 });
    assert.equal(killed.markerObserved, true);
    assert.equal(killed.killed, true);

    const takeover = runAp(repo, binDir, [requestB]);
    assert.equal(takeover.timedOut, false);
    assert.ok(takeover.out.includes("NEW REQUEST DETECTED WHILE A PREVIOUS MISSION IS STILL OPEN"), takeover.out);
    assert.ok(takeover.out.includes("baseline_check/baseline_check"), takeover.out);

    const after = readState(repo);
    assert.equal(after.baselineCheck?.status, "passed");
    assert.equal(after.planningRequest, requestB);
    assert.ok(after.mission && after.mission.includes("beta-notification-pipeline"), `expected new mission name, got ${after.mission}`);
    assert.deepEqual(readBaselineRunsLog(repo), ["fast", "fast", "second"], "new mission must run all baseline commands fresh");
  } finally {
    cleanup(repo, binDir);
  }
});

// (d1) SpecKit: killed mid-baseline_check (even with preexisting unrelated feature dir) -> bare `ap run` resumes check & planning
await test("(d1) SpecKit killed in baseline_check -> bare ap run resumes check and enters SpecKit planning", async () => {
  const repo = makeFixtureRepo("b4-speckit-bare");
  const binDir = makeFixtureBin("b4-speckit-bare");
  const request = "smoke test the health endpoint";
  try {
    makeSpecKitPhaseFixture(repo);
    makeClaudeMdBaseline(repo);
    // Pre-existing completed unrelated feature must not be adopted on baseline_check resume
    commitFiles(repo, {
      "specs/000-unrelated/spec.md": "# Unrelated\n",
      "specs/000-unrelated/plan.md": "# Unrelated Plan\n",
      "specs/000-unrelated/tasks.md": "## Phase 1: Old\n\n- [ ] **T001** Old task\n",
    }, "add unrelated feature");
    installHangThenPassCheck(repo, { logTag: "sk-cmd0" });
    writeConfig(repo, {
      planningFramework: "speckit",
      gatesCommands: ["node check-baseline.mjs"],
      networkIsolation: false,
      maxPlanRevisions: 0,
    });
    setScenario(repo, "speckit_spec_review_fail");

    const markerFile = path.join(repo, ".autopilot", "baseline-hang-marker");
    const killed = await runAutopilotUntilMarker(repo, binDir, { request, markerFile, settleMs: 400, timeoutMs: 30000 });
    assert.equal(killed.markerObserved, true);
    assert.equal(killed.killed, true);
    assert.equal(killed.terminationConfirmed, true);

    const midState = readState(repo);
    assert.equal(midState.phase, "baseline_check");
    assert.equal(midState.step, "baseline_check");
    assert.equal(midState.mission, null);
    assert.equal(midState.missionSeq, "001");
    assert.equal(midState.planningRequest, request);
    assert.equal(midState.baselineCheck?.status, "running");

    const resumed = runAp(repo, binDir, []);
    assert.equal(resumed.timedOut, false);
    assert.ok(!resumed.out.includes("No open task to continue"), resumed.out);
    assert.ok(!resumed.out.includes("no feature description provided"), resumed.out);

    const after = readState(repo);
    assert.equal(after.baselineCheck?.status, "passed");
    assert.deepEqual(readBaselineRunsLog(repo), ["sk-cmd0"]);
    assert.equal(after.planningRequest, request);
    assert.equal(after.missionSeq, "001");
    assert.equal(after.speckitFeatureDir, "999-smoke-test", "must plan the new feature, not adopt 000-unrelated");
    assert.ok(readObservedEvents(repo).some((e) => e.role === "planner"), "SpecKit planner must run after resumed baseline check");
  } finally {
    cleanup(repo, binDir);
  }
});

// (d2) SpecKit: killed mid-baseline_check -> `ap run "<same text>"` resumes check & planning
await test("(d2) SpecKit killed in baseline_check -> ap run <same text> resumes check and enters SpecKit planning", async () => {
  const repo = makeFixtureRepo("b4-speckit-same");
  const binDir = makeFixtureBin("b4-speckit-same");
  const request = "smoke test the health endpoint";
  try {
    makeSpecKitPhaseFixture(repo);
    makeClaudeMdBaseline(repo);
    installFastCheck(repo, { logTag: "sk-fast" });
    installHangThenPassCheck(repo, { logTag: "sk-second", scriptName: "check-second.mjs" });
    writeConfig(repo, {
      planningFramework: "speckit",
      gatesCommands: ["node check-fast.mjs", "node check-second.mjs"],
      networkIsolation: false,
      maxPlanRevisions: 0,
    });
    setScenario(repo, "speckit_spec_review_fail");

    const markerFile = path.join(repo, ".autopilot", "baseline-hang-marker");
    const killed = await runAutopilotUntilMarker(repo, binDir, { request, markerFile, settleMs: 400, timeoutMs: 30000 });
    assert.equal(killed.markerObserved, true);
    assert.equal(killed.killed, true);

    const resumed = runAp(repo, binDir, [request]);
    assert.equal(resumed.timedOut, false);
    assert.ok(!resumed.out.includes("No open task to continue"), resumed.out);
    assert.ok(!resumed.out.includes("no feature description provided"), resumed.out);

    const after = readState(repo);
    assert.equal(after.baselineCheck?.status, "passed");
    assert.deepEqual(readBaselineRunsLog(repo), ["sk-fast", "sk-second"]);
    assert.equal(after.missionSeq, "001");
    assert.equal(after.speckitFeatureDir, "999-smoke-test");
    assert.ok(readObservedEvents(repo).some((e) => e.role === "planner"));
  } finally {
    cleanup(repo, binDir);
  }
});

// (d3) SpecKit: killed mid-baseline_check -> `ap run "<other text>"` follows existing new-request rule
await test("(d3) SpecKit killed in baseline_check -> ap run <other text> starts new mission takeover", async () => {
  const repo = makeFixtureRepo("b4-speckit-other");
  const binDir = makeFixtureBin("b4-speckit-other");
  const requestA = "smoke test alpha endpoint";
  const requestB = "smoke test beta endpoint";
  try {
    makeSpecKitPhaseFixture(repo);
    makeClaudeMdBaseline(repo);
    installFastCheck(repo, { logTag: "sk-fast" });
    installHangThenPassCheck(repo, { logTag: "sk-second", scriptName: "check-second.mjs" });
    writeConfig(repo, {
      planningFramework: "speckit",
      gatesCommands: ["node check-fast.mjs", "node check-second.mjs"],
      networkIsolation: false,
      maxPlanRevisions: 0,
    });
    setScenario(repo, "speckit_spec_review_fail");

    const markerFile = path.join(repo, ".autopilot", "baseline-hang-marker");
    const killed = await runAutopilotUntilMarker(repo, binDir, { request: requestA, markerFile, settleMs: 400, timeoutMs: 30000 });
    assert.equal(killed.markerObserved, true);
    assert.equal(killed.killed, true);

    const takeover = runAp(repo, binDir, [requestB]);
    assert.equal(takeover.timedOut, false);
    assert.ok(takeover.out.includes("NEW REQUEST DETECTED WHILE A PREVIOUS MISSION IS STILL OPEN"), takeover.out);
    assert.ok(takeover.out.includes("baseline_check/baseline_check"), takeover.out);

    const after = readState(repo);
    assert.equal(after.baselineCheck?.status, "passed");
    assert.equal(after.planningRequest, requestB);
    assert.deepEqual(readBaselineRunsLog(repo), ["sk-fast", "sk-fast", "sk-second"]);
    assert.equal(after.speckitFeatureDir, "999-smoke-test");
  } finally {
    cleanup(repo, binDir);
  }
});

// (d4) Pre-implementation baseline_check (`resumePhase: "tasks_ready"`) resumes directly to implementation in both loops
await test("(d4) pre-implementation baseline_check (tasks_ready) resumes check without re-planning in standalone and SpecKit", async () => {
  for (const framework of ["standalone", "speckit"]) {
    const repo = makeFixtureRepo(`b4-preimpl-${framework}`);
    const binDir = makeFixtureBin(`b4-preimpl-${framework}`);
    const mission = "001-preimpl-resume";
    const request = "finish pre-implementation baseline resume";
    try {
      installFastCheck(repo, { logTag: `${framework}-preimpl` });
      if (framework === "standalone") {
        writeConfig(repo, {
          planningFramework: "standalone",
          gatesCommands: ["node check-fast.mjs"],
          networkIsolation: false,
        });
        setScenario(repo, "standalone_impl_interrupted");
        const planFile = standalone.planPath(repo, mission);
        const tasksFile = standalone.tasksPath(repo, mission);
        commitFiles(repo, {
          [path.relative(repo, planFile)]: "# Plan\n\nObjective: test.\n",
          [path.relative(repo, tasksFile)]: "## Phase 1: General\n\n- [ ] **1.1** Task one — accept: done ; verify: true\n",
        }, "seed standalone plan");
        writeState(repo, {
          version: 1,
          phase: "baseline_check",
          step: "baseline_check",
          mission,
          missionSeq: "001",
          planningRequest: request,
          baselineCheck: { status: "running", resumePhase: "tasks_ready" },
        });
      } else {
        makeSpecKitPhaseFixture(repo);
        makeClaudeMdBaseline(repo);
        commitFiles(repo, {
          ".specify/feature.json": JSON.stringify({ feature_directory: "specs/001-preimpl-resume" }, null, 2) + "\n",
          "specs/001-preimpl-resume/spec.md": "# Spec\n\nObjective: test.\n",
          "specs/001-preimpl-resume/plan.md": "# Plan\n\nObjective: test.\n",
          "specs/001-preimpl-resume/tasks.md": "## Phase 1: General\n\n- [ ] **1.1** Task one — accept: done ; verify: true\n",
        }, "seed speckit plan");
        writeConfig(repo, {
          planningFramework: "speckit",
          gatesCommands: ["node check-fast.mjs"],
          networkIsolation: false,
          failureBudgets: { implementationFailureBudget: 1 },
        });
        setScenario(repo, "speckit_impl_interrupted");
        writeState(repo, {
          version: 1,
          phase: "baseline_check",
          step: "baseline_check",
          mission,
          missionSeq: "001",
          speckitFeatureDir: "001-preimpl-resume",
          planningRequest: request,
          baselineCheck: { status: "running", resumePhase: "tasks_ready" },
        });
      }

      const resumed = runAp(repo, binDir, []);
      assert.equal(resumed.timedOut, false);
      assert.ok(!resumed.out.includes("No open task to continue"), resumed.out);

      const after = readState(repo);
      assert.equal(after.baselineCheck?.status, "passed", `${framework}: baselineCheck must pass`);
      const watchEventsPath = path.join(repo, ".autopilot", "missions", mission, "watch-events.jsonl");
      const watchEvents = fs.readFileSync(watchEventsPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      const baselineResults = watchEvents.filter((e) => e.type === "baseline_result");
      assert.equal(baselineResults.length, 1, `${framework}: baseline check must run once on resume`);
      assert.equal(baselineResults[0].ok, true);
      assert.ok(readBaselineRunsLog(repo).includes(`${framework}-preimpl`));
      const events = readObservedEvents(repo);
      assert.equal(events.some((e) => e.role === "planner"), false, `${framework}: must not re-run planner`);
      assert.equal(events.some((e) => e.role === "implementer"), true, `${framework}: must enter implementation`);
    } finally {
      cleanup(repo, binDir);
    }
  }
});

// (e) Non-open state with same-text request must NOT say "no feature description provided"; names real state & way out
await test("(e) same-text request on non-open state names real state and way out instead of 'no feature description provided'", async () => {
  const request = "completed fixture feature";
  for (const phase of ["complete", "idle"]) {
    const repo = makeFixtureRepo(`b4-nonopen-${phase}`);
    const binDir = makeFixtureBin(`b4-nonopen-${phase}`);
    try {
      writeConfig(repo, { planningFramework: "standalone", networkIsolation: false });
      writeState(repo, {
        version: 1,
        phase,
        step: phase === "complete" ? "human_commit" : "idle",
        mission: phase === "complete" ? "001-completed-fixture" : null,
        planningRequest: request,
      });

      const sameRun = runAp(repo, binDir, [request]);
      assert.notEqual(sameRun.status, 0);
      assert.ok(!/no feature description provided/i.test(sameRun.out), `must not claim no description provided: ${sameRun.out}`);
      assert.ok(sameRun.out.includes(phase), `must name real phase (${phase}): ${sameRun.out}`);
      assert.ok(sameRun.out.includes("--mission") || sameRun.out.includes("new description"), `must name way out: ${sameRun.out}`);

      if (phase === "complete") {
        const bareRun = runAp(repo, binDir, []);
        assert.notEqual(bareRun.status, 0);
        assert.ok(/no feature description provided/i.test(bareRun.out), `bare run on complete still asks for description: ${bareRun.out}`);
      }
    } finally {
      cleanup(repo, binDir);
    }
  }
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
