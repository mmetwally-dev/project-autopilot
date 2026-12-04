#!/usr/bin/env node
// Backlog #7: Reset after a valid verifier (or code-review) FAIL on an exhausted
// budget must launch the implementer (carrying the saved findings), never re-run
// the reviewer/verifier that just failed. Infrastructure failures on the last
// attempt keep the checkpoint on the same stage.
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  CHECKPOINT_STATE_KEY,
} from "./phase-stage-checkpoint.mjs";
import {
  makeFixtureRepo,
  makeFixtureBin,
  makeSpecKitPhaseFixture,
  setScenario,
  writeConfig,
  runAutopilot,
  readObservedEvents,
  withoutOuterGitGuard,
  cleanup,
} from "./test-fixtures/workflow-order-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const AUTOPILOT = path.join(here, "autopilot.mjs");
const ENV = withoutOuterGitGuard(process.env);

let ok = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) {
    ok += 1;
    console.log(`PASS ${name}`);
    return;
  }
  failed += 1;
  console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
}

const statePath = (repo) => path.join(repo, ".autopilot", "state.json");
const readState = (repo) => JSON.parse(fs.readFileSync(statePath(repo), "utf8"));

function runReset(repo) {
  return spawnSync(process.execPath, [AUTOPILOT, "reset", "--yes", "--repo", repo], {
    cwd: repo,
    encoding: "utf8",
    env: ENV,
    timeout: 60000,
    shell: false,
  });
}

function readImplementerStdouts(repo) {
  const runsDir = path.join(repo, ".autopilot", "missions");
  const stdouts = [];
  if (!fs.existsSync(runsDir)) return stdouts;
  for (const mission of fs.readdirSync(runsDir)) {
    const rDir = path.join(runsDir, mission, "runs");
    if (!fs.existsSync(rDir)) continue;
    for (const runDir of fs.readdirSync(rDir).sort()) {
      const resFile = path.join(rDir, runDir, "result.json");
      const stdoutFile = path.join(rDir, runDir, "stdout.log");
      if (!fs.existsSync(resFile) || !fs.existsSync(stdoutFile)) continue;
      const res = JSON.parse(fs.readFileSync(resFile, "utf8"));
      if (res.role === "implementer") {
        stdouts.push({ runDir, text: fs.readFileSync(stdoutFile, "utf8") });
      }
    }
  }
  return stdouts;
}

// ── 1. End-to-end: Standalone Verifier FAIL on last attempt -> reset -> run ──
{
  const repo = makeFixtureRepo("b7-sa-verifier");
  const binDir = makeFixtureBin("b7-sa-verifier");
  try {
    writeConfig(repo, {
      planningFramework: "standalone",
      failureBudgets: { verificationFailureBudget: 1 },
    });
    setScenario(repo, "task14_verify_always_fail");
    const run1 = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 90000 });
    const events1 = readObservedEvents(repo);
    const state1 = readState(repo);
    const cp1 = state1[CHECKPOINT_STATE_KEY];

    check("standalone verifier FAIL: run1 escalated (non-zero exit, phase=escalated)",
      run1.status !== 0 && state1.phase === "escalated",
      { status: run1.status, phase: state1.phase, step: state1.step });
    check("standalone verifier FAIL: checkpoint persisted at implementer with revision+1 and cleared approvals",
      cp1?.nextStage === "implementer" && cp1?.revision === 2 && cp1?.codeReviewer === null && cp1?.verifier === null,
      cp1);
    check("standalone verifier FAIL: budget counted once (used=1, limit=1)",
      state1.lastFailureBudget?.used === 1 && state1.lastFailureBudget?.limit === 1,
      state1.lastFailureBudget);

    const resetRes = runReset(repo);
    check("standalone verifier FAIL: ap reset exits 0", resetRes.status === 0, resetRes.stderr);

    setScenario(repo, "backlog_7_echo_prompt");
    const run2 = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 90000 });
    const events2 = readObservedEvents(repo);
    const postResetEvents = events2.slice(events1.length);
    const stdouts = readImplementerStdouts(repo);
    const postResetImplStdout = stdouts[stdouts.length - 1]?.text || "";

    check("standalone verifier FAIL: run2 after reset completed (exit 0)", run2.status === 0, run2.stderr);
    check("standalone verifier FAIL: first role after reset is implementer (no second verifier)",
      postResetEvents[0]?.role === "implementer",
      postResetEvents.map((e) => e.role));
    check("standalone verifier FAIL: implementer prompt after reset carries saved verifier finding",
      postResetImplStdout.includes("task14 fixture: verifier always fails"),
      postResetImplStdout.slice(0, 400));
  } finally {
    cleanup(repo, binDir);
  }
}

// ── 3. End-to-end: SpecKit Verifier FAIL on last attempt -> reset -> run ─────
{
  const repo = makeFixtureRepo("b7-sk-verifier");
  const binDir = makeFixtureBin("b7-sk-verifier");
  try {
    makeSpecKitPhaseFixture(repo);
    writeConfig(repo, {
      planningFramework: "speckit",
      failureBudgets: { verificationFailureBudget: 1 },
    });
    setScenario(repo, "task14_verify_always_fail");
    const run1 = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 90000 });
    const events1 = readObservedEvents(repo);
    const state1 = readState(repo);
    const cp1 = state1[CHECKPOINT_STATE_KEY];

    check("speckit verifier FAIL: run1 escalated (non-zero exit, phase=escalated)",
      run1.status !== 0 && state1.phase === "escalated",
      { status: run1.status, phase: state1.phase, step: state1.step });
    check("speckit verifier FAIL: checkpoint persisted at implementer with revision+1 and cleared approvals",
      cp1?.nextStage === "implementer" && cp1?.revision === 2 && cp1?.codeReviewer === null && cp1?.verifier === null,
      cp1);

    const resetRes = runReset(repo);
    check("speckit verifier FAIL: ap reset exits 0", resetRes.status === 0, resetRes.stderr);

    setScenario(repo, "backlog_7_echo_prompt");
    const run2 = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 90000 });
    const events2 = readObservedEvents(repo);
    const postResetEvents = events2.slice(events1.length);
    const stdouts = readImplementerStdouts(repo);
    const postResetImplStdout = stdouts[stdouts.length - 1]?.text || "";

    check("speckit verifier FAIL: run2 after reset completed (exit 0)", run2.status === 0, run2.stderr);
    check("speckit verifier FAIL: first role after reset is implementer (no second verifier)",
      postResetEvents[0]?.role === "implementer",
      postResetEvents.map((e) => e.role));
    check("speckit verifier FAIL: implementer prompt after reset carries saved verifier finding",
      postResetImplStdout.includes("task14 fixture: verifier always fails"),
      postResetImplStdout.slice(0, 400));
  } finally {
    cleanup(repo, binDir);
  }
}

// ── 4. End-to-end: Standalone Code-Review FAIL on exhausted budget -> reset ──
{
  const repo = makeFixtureRepo("b7-sa-review");
  const binDir = makeFixtureBin("b7-sa-review");
  try {
    writeConfig(repo, {
      planningFramework: "standalone",
      failureBudgets: { implementationFailureBudget: 1 },
    });
    setScenario(repo, "task14_review_always_fail");
    const run1 = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 90000 });
    const events1 = readObservedEvents(repo);
    const state1 = readState(repo);
    const cp1 = state1[CHECKPOINT_STATE_KEY];

    check("standalone code-review FAIL: run1 escalated",
      run1.status !== 0 && state1.phase === "escalated",
      { status: run1.status, phase: state1.phase, step: state1.step });
    check("standalone code-review FAIL: checkpoint persisted at implementer with revision+1",
      cp1?.nextStage === "implementer" && cp1?.revision === 2 && cp1?.codeReviewer === null,
      cp1);

    const resetRes = runReset(repo);
    check("standalone code-review FAIL: ap reset exits 0", resetRes.status === 0, resetRes.stderr);

    setScenario(repo, "backlog_7_echo_prompt");
    const run2 = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 90000 });
    const events2 = readObservedEvents(repo);
    const postResetEvents = events2.slice(events1.length);
    const stdouts = readImplementerStdouts(repo);
    const postResetImplStdout = stdouts[stdouts.length - 1]?.text || "";

    check("standalone code-review FAIL: run2 after reset completed (exit 0)", run2.status === 0, run2.stderr);
    check("standalone code-review FAIL: first role after reset is implementer (no second code_reviewer)",
      postResetEvents[0]?.role === "implementer",
      postResetEvents.map((e) => e.role));
    check("standalone code-review FAIL: implementer prompt after reset carries saved review finding",
      postResetImplStdout.includes("task14 fixture: code review always fails"),
      postResetImplStdout.slice(0, 400));
  } finally {
    cleanup(repo, binDir);
  }
}

// ── 5. End-to-end: SpecKit Code-Review FAIL on exhausted budget -> reset ─────
{
  const repo = makeFixtureRepo("b7-sk-review");
  const binDir = makeFixtureBin("b7-sk-review");
  try {
    makeSpecKitPhaseFixture(repo);
    writeConfig(repo, {
      planningFramework: "speckit",
      failureBudgets: { implementationFailureBudget: 1 },
    });
    setScenario(repo, "task14_review_always_fail");
    const run1 = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 90000 });
    const events1 = readObservedEvents(repo);
    const state1 = readState(repo);
    const cp1 = state1[CHECKPOINT_STATE_KEY];

    check("speckit code-review FAIL: run1 escalated",
      run1.status !== 0 && state1.phase === "escalated",
      { status: run1.status, phase: state1.phase, step: state1.step });
    check("speckit code-review FAIL: checkpoint persisted at implementer with revision+1",
      cp1?.nextStage === "implementer" && cp1?.revision === 2 && cp1?.codeReviewer === null,
      cp1);

    const resetRes = runReset(repo);
    check("speckit code-review FAIL: ap reset exits 0", resetRes.status === 0, resetRes.stderr);

    setScenario(repo, "backlog_7_echo_prompt");
    const run2 = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 90000 });
    const events2 = readObservedEvents(repo);
    const postResetEvents = events2.slice(events1.length);
    const stdouts = readImplementerStdouts(repo);
    const postResetImplStdout = stdouts[stdouts.length - 1]?.text || "";

    check("speckit code-review FAIL: run2 after reset completed (exit 0)", run2.status === 0, run2.stderr);
    check("speckit code-review FAIL: first role after reset is implementer (no second code_reviewer)",
      postResetEvents[0]?.role === "implementer",
      postResetEvents.map((e) => e.role));
    check("speckit code-review FAIL: implementer prompt after reset carries saved review finding",
      postResetImplStdout.includes("task14 fixture: code review always fails"),
      postResetImplStdout.slice(0, 400));
  } finally {
    cleanup(repo, binDir);
  }
}

// ── 6. Negative: infrastructure failure on last attempt keeps same stage ─────
{
  const repo = makeFixtureRepo("b7-infra-neg");
  const binDir = makeFixtureBin("b7-infra-neg");
  try {
    writeConfig(repo, {
      planningFramework: "standalone",
      failureBudgets: { infrastructureRetryBudget: 1 },
    });
    setScenario(repo, "standalone_verifier_infra_once");
    const run1 = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 90000 });
    const state1 = readState(repo);
    const cp1 = state1[CHECKPOINT_STATE_KEY];

    check("negative infra failure: run1 escalated",
      run1.status !== 0 && state1.phase === "escalated",
      { status: run1.status, phase: state1.phase, step: state1.step });
    check("negative infra failure: checkpoint stays on verifier (same stage, not implementer)",
      cp1?.nextStage === "verifier" && cp1?.revision === 1,
      cp1);
  } finally {
    cleanup(repo, binDir);
  }
}

console.log(`\ntest-backlog-7-exhausted-checkpoint: ${ok} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
