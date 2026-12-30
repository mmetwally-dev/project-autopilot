// Backlog #4 (Part 4B): provisional verifier approval, full confirmation gate,
// resume with pendingConfirmation, verifier brief line, and WATCH-REPORT labels.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  RELATED_GATE_STATE_KEY,
  FULL_CONFIRMATION_LABEL,
  FULL_CONFIRMATION_PASS_LABEL,
  FULL_CONFIRMATION_FAIL_LABEL,
  formatRelatedGateLabel,
  formatFullConfirmationLabel,
  formatRelatedGateVerifierLine,
  recordPendingConfirmation,
  getPendingConfirmation,
  clearPendingConfirmation,
  recordPhaseGateForRelatedRetry,
  selectRetryGate,
  clearRelatedGateState,
} from "./related-gate.mjs";
import {
  createCheckpoint,
  decideTransition,
  evaluatePlanningGate,
  deltaDigest,
} from "./phase-stage-checkpoint.mjs";
import { formatGateResult, buildStandaloneHandoff } from "./standalone-handoff.mjs";
import { gateRow } from "./watch-report.mjs";
import { runFullConfirmationGate } from "./autopilot.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(err?.stack || err);
  }
}

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-related-confirm-"));
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
    return r.stdout;
  };
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 2;\n");
  fs.writeFileSync(path.join(dir, "tests", "a.test.ts"), "test('a', () => {});\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return { dir, git, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function makeVerifierCheckpoint(framework = "standalone") {
  const cp = createCheckpoint({
    framework,
    mission: "011-test",
    phaseIndex: 0,
    phaseNumber: 1,
    phaseName: "Phase 1",
    tasks: [{ file: "TASKS.md", text: "Task 1" }],
    repoRoot: "/tmp/repo",
    baselineKey: "b1",
    at: "2026-12-11T16:00:00Z",
  });
  cp.nextStage = "verifier";
  cp.deltaDigest = deltaDigest("delta-1");
  cp.implementer = { runId: "impl-1", summary: "done" };
  cp.codeReviewer = { runId: "rev-1", decision: "PASS", findings: [] };
  return cp;
}

// 1. Verifier PASS on related attempt -> provisional (tasks NOT ticked), then confirmation PASS -> tasks ticked, phase closes, NO extra verifier
await test("verifier PASS on related attempt is provisional (tasks unticked); confirmation PASS ticks tasks and closes with no extra verifier", async () => {
  const c = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
  const s = { phaseIndex: 0, attempt: 2 };
  const phaseKey = "011-test:standalone:phase-0";
  let cp = makeVerifierCheckpoint("standalone");
  const tasks = [{ id: "T1", text: "Task 1", done: false }];
  let verifierRuns = 0;
  let fullConfirmRuns = 0;

  // Step A: Verifier runs on related gate and PASSes -> PROVISIONAL
  verifierRuns += 1;
  recordPendingConfirmation(s, {
    phaseKey,
    attempt: s.attempt,
    verifierRunId: "ver-run-1",
    verifierFindings: [],
    relatedGate: { fileCount: 2, files: ["src/a.ts", "tests/a.test.ts"], anchorGateId: "full-1" },
    deltaDigest: cp.deltaDigest,
  });
  cp.verifier = { runId: "ver-run-1", decision: "PASS", findings: [], provisional: true };

  // Assert tasks are NOT ticked and checkpoint has NOT advanced to mark_tasks!
  assert.equal(cp.nextStage, "verifier");
  assert.equal(tasks[0].done, false);
  assert.ok(getPendingConfirmation(s, phaseKey));

  // Step B: Confirmation gate runs and PASSes (no extra verifier!)
  const pending = getPendingConfirmation(s, phaseKey);
  const conf = await runFullConfirmationGate({
    c, s, checkpoint: cp, pending,
    phase: { name: "Phase 1" }, phaseTasks: tasks, phaseBaselineKey: "b1",
    mission: "011-test", missionDir: null, relatedGatePhaseKey: phaseKey,
    runFullGate: async () => {
      fullConfirmRuns += 1;
      return { ok: true, commands: ["npx vitest run"], results: [{ command: "npx vitest run", ok: true }], fullConfirmation: true };
    },
  });
  assert.equal(conf.ok, true);
  assert.equal(conf.ranConfirmation, true);
  assert.equal(fullConfirmRuns, 1);
  assert.equal(verifierRuns, 1, "must NOT run a second verifier after confirmation PASS");
  assert.equal(getPendingConfirmation(s, phaseKey), null, "pendingConfirmation must be cleared");

  // Transition to mark_tasks and close phase
  const tr = decideTransition(cp, {
    stage: "verifier", status: "completed", decision: "PASS",
    runId: pending.verifierRunId, findings: pending.verifierFindings,
  });
  assert.equal(tr.ok, true);
  assert.equal(tr.nextStage, "mark_tasks");
  cp = { ...cp, nextStage: tr.nextStage };
  assert.equal(cp.nextStage, "mark_tasks");
  tasks[0].done = true;
  clearRelatedGateState(s);
  assert.equal(tasks[0].done, true);
  assert.equal(s[RELATED_GATE_STATE_KEY], undefined);
});

// 2. Confirmation FAIL -> back to implementer, new anchor = that gate, unresolved set from it, then code review + verifier run again
await test("confirmation FAIL clears pendingConfirmation, becomes new anchor with unresolved tests, and routes back to implementer", async () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const c = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const s = { phaseIndex: 0, attempt: 2 };
    const phaseKey = "011-test:standalone:phase-0";
    let cp = makeVerifierCheckpoint("standalone");

    // Seed original anchor from attempt 1
    recordPhaseGateForRelatedRetry({
      config: c, state: s, phaseKey,
      gate: { ok: false, commands: ["npx vitest run"], results: [{ command: "npx vitest run", ok: false }] },
      redGate: { classification: "ISOLATED", failures: [{ file: "tests/a.test.ts", title: "old" }] },
      repo: dir, gateId: "full-anchor-1",
    });
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 2;\n");

    // Provisional verifier PASS on related attempt
    recordPendingConfirmation(s, {
      phaseKey, attempt: 2, verifierRunId: "ver-2", verifierFindings: [],
      relatedGate: { fileCount: 2, files: ["src/a.ts", "tests/a.test.ts"], anchorGateId: "full-anchor-1" },
      deltaDigest: cp.deltaDigest,
    });

    // Full confirmation FAILS on a different test file (tests/b.test.ts)
    const pending = getPendingConfirmation(s, phaseKey);
    const failedFullGate = {
      ok: false,
      command: "npx vitest run",
      commands: ["npx vitest run"],
      results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: "FAIL tests/b.test.ts > suite > broken\nAssertionError: boom" }],
      fullConfirmation: true,
    };
    const conf = await runFullConfirmationGate({
      c, s, checkpoint: cp, pending,
      phase: { name: "Phase 1" }, phaseTasks: [], phaseBaselineKey: "b1",
      mission: "011-test", missionDir: null, relatedGatePhaseKey: phaseKey,
      runFullGate: async () => failedFullGate,
    });
    assert.equal(conf.ok, false);
    assert.equal(conf.infrastructure, false);
    assert.equal(getPendingConfirmation(s, phaseKey), null, "pendingConfirmation cleared on confirmation FAIL");

    // Simulate recording the failed full confirmation in the temp repo so we verify the NEW anchor & unresolved set
    recordPhaseGateForRelatedRetry({
      config: c, state: s, phaseKey,
      gate: failedFullGate,
      redGate: { classification: "ISOLATED", failures: [{ file: "tests/b.test.ts", title: "broken" }] },
      repo: dir,
      gateId: "full-confirm-fail-2",
    });
    assert.equal(s[RELATED_GATE_STATE_KEY].anchor.gateId, "full-confirm-fail-2");
    assert.deepEqual(s[RELATED_GATE_STATE_KEY].unresolvedTests, ["tests/b.test.ts"]);

    // Functional failure transitions back to implementer (so code_reviewer + verifier will run again!)
    const restart = decideTransition(cp, {
      failure: { domain: "verification", sourceRole: "verifier" },
      budget: { allowed: true },
      scope: "standalone:phase-0",
    });
    assert.equal(restart.ok, true);
    assert.equal(restart.nextStage, "implementer");
    cp = { ...cp, nextStage: restart.nextStage };
    assert.equal(cp.nextStage, "implementer");

    // Next attempt touches src/b.ts -> related gate anchored on full-confirm-fail-2 includes src/b.ts + tests/b.test.ts (NOT old src/a.ts!)
    fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 20;\n");
    const nextSel = selectRetryGate({ config: c, state: s, phaseKey, repo: dir });
    assert.equal(nextSel.mode, "related");
    assert.equal(nextSel.anchorGateId, "full-confirm-fail-2");
    assert.deepEqual(nextSel.files, ["src/b.ts", "tests/b.test.ts"]);
  } finally {
    cleanup();
  }
});

// 3. Resume with pendingConfirmation -> confirmation runs directly (no new implementer, no new verifier)
await test("resume with persisted pendingConfirmation resumes at verifier stage and runs confirmation only", async () => {
  const c = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
  const s = { phaseIndex: 0, attempt: 2 };
  const phaseKey = "011-test:speckit:phase-0";
  const cp = makeVerifierCheckpoint("speckit");

  recordPendingConfirmation(s, {
    phaseKey,
    attempt: 2,
    verifierRunId: "ver-before-crash",
    verifierFindings: [],
    relatedGate: { fileCount: 1, files: ["src/a.ts"], anchorGateId: "full-1" },
    deltaDigest: cp.deltaDigest,
  });

  // Persist to JSON and reload (simulating process crash + resume)
  const resumedState = JSON.parse(JSON.stringify(s));
  const resumedCp = JSON.parse(JSON.stringify(cp));

  // evaluatePlanningGate resumes directly at "verifier" (NOT "implementer")
  const gateEval = evaluatePlanningGate(
    resumedCp,
    "speckit",
    { mission: "011-test", phaseIndex: 0, phaseName: "Phase 1" },
    { phaseTaskDigest: resumedCp.phaseTaskDigest, deltaDigest: resumedCp.deltaDigest }
  );
  assert.equal(gateEval.action, "resume");
  assert.equal(gateEval.evidence.stage, "verifier");

  // Pending confirmation is found immediately at top of stage === "verifier"
  const pending = getPendingConfirmation(resumedState, phaseKey);
  assert.ok(pending);
  assert.equal(pending.verifierRunId, "ver-before-crash");

  let confirmCalls = 0;
  const conf = await runFullConfirmationGate({
    c, s: resumedState, checkpoint: resumedCp, pending,
    phase: { name: "Phase 1" }, phaseTasks: [], phaseBaselineKey: "b1",
    mission: "011-test", missionDir: null, relatedGatePhaseKey: phaseKey,
    runFullGate: async () => {
      confirmCalls += 1;
      return { ok: true, commands: ["npx vitest run"], results: [{ command: "npx vitest run", ok: true }], fullConfirmation: true };
    },
  });
  assert.equal(confirmCalls, 1);
  assert.equal(conf.ok, true);
  assert.equal(getPendingConfirmation(resumedState, phaseKey), null);
});

// 4. Infrastructure failure during confirmation preserves pendingConfirmation so retry only re-runs confirmation
await test("infrastructure failure during confirmation keeps pendingConfirmation intact", async () => {
  const c = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
  const s = { phaseIndex: 0, attempt: 2 };
  const phaseKey = "011-test:standalone:phase-0";
  const cp = makeVerifierCheckpoint("standalone");

  recordPendingConfirmation(s, { phaseKey, attempt: 2, verifierRunId: "ver-3", verifierFindings: [] });
  const pending = getPendingConfirmation(s, phaseKey);
  const conf = await runFullConfirmationGate({
    c, s, checkpoint: cp, pending,
    phase: { name: "Phase 1" }, phaseTasks: [], phaseBaselineKey: "b1",
    mission: "011-test", missionDir: null, relatedGatePhaseKey: phaseKey,
    runFullGate: async () => ({
      ok: false,
      command: "app_server.start_command",
      reason: "app-server-start-failed",
      commands: ["app_server.start_command", "npx vitest run"],
      results: [{ command: "app_server.start_command", ok: false, reason: "app-server-start-failed" }],
    }),
  });
  assert.equal(conf.ok, false);
  assert.equal(conf.infrastructure, true);
  assert.ok(getPendingConfirmation(s, phaseKey), "pendingConfirmation must remain for infra retry");
  clearPendingConfirmation(s);
  assert.equal(getPendingConfirmation(s, phaseKey), null);
});

// 5. Verifier brief includes the provisional related-gate line (both formatGateResult and buildStandaloneHandoff)
await test("verifier brief includes related-gate provisional approval line for related gate and omits it for full gate", () => {
  const relatedGateResult = {
    ok: true,
    commands: ["npx tsc --noEmit", 'npx vitest related --run "src/a.ts" "src/b.ts"'],
    results: [
      { command: "npx tsc --noEmit", ok: true, exitCode: 0, durationMs: 500, tail: "" },
      { command: 'npx vitest related --run "src/a.ts" "src/b.ts"', ok: true, exitCode: 0, durationMs: 800, tail: "2 passed" },
    ],
    relatedGate: { fileCount: 2, files: ["src/a.ts", "src/b.ts"], anchorGateId: "full-1" },
  };
  const expectedLine = "This attempt's gate was a RELATED gate (2 files); your approval is provisional until a full confirmation gate passes.";
  assert.equal(formatRelatedGateVerifierLine(relatedGateResult), expectedLine);

  const gateText = formatGateResult(relatedGateResult);
  assert.ok(gateText.includes(expectedLine), gateText);

  const handoff = buildStandaloneHandoff({
    kind: "PHASE_VERIFY",
    phaseName: "Phase 1",
    phaseIndex: 0,
    phaseTotal: 1,
    phaseTasks: [{ id: "T1", text: "Do thing" }],
    attempt: 2,
    baselineKey: "b1",
    deltaChunks: [{ path: "src/a.ts", text: "+export const a = 2;" }],
    gateResult: relatedGateResult,
  });
  assert.ok(handoff.text.includes(expectedLine), handoff.text);

  // Full gate (retry_gate "full" or attempt 1): line is ABSENT
  const fullGateResult = {
    ok: true,
    commands: ["npx vitest run"],
    results: [{ command: "npx vitest run", ok: true, exitCode: 0, durationMs: 5000, tail: "100 passed" }],
  };
  assert.equal(formatRelatedGateVerifierLine(fullGateResult), "");
  assert.ok(!formatGateResult(fullGateResult).includes("provisional until a full confirmation gate passes"));
});

// 6. WATCH-REPORT labels: RELATED GATE (N files) — full confirmation pending, FULL CONFIRMATION PASS, FULL CONFIRMATION FAIL, and full unchanged
await test("WATCH-REPORT gateRow renders pending related label and FULL CONFIRMATION PASS / FAIL", () => {
  assert.equal(formatRelatedGateLabel(4), "RELATED GATE (4 files) — full confirmation pending");
  assert.equal(formatFullConfirmationLabel({ status: "running" }), FULL_CONFIRMATION_LABEL);
  assert.equal(formatFullConfirmationLabel({ status: "completed", ok: true }), FULL_CONFIRMATION_PASS_LABEL);
  assert.equal(formatFullConfirmationLabel({ status: "completed", ok: false, redGate: { classification: "BASELINE_EXONERATED" } }), FULL_CONFIRMATION_PASS_LABEL);
  assert.equal(formatFullConfirmationLabel({ status: "completed", ok: false }), FULL_CONFIRMATION_FAIL_LABEL);

  const relRow = gateRow({
    status: "completed",
    ok: true,
    label: formatRelatedGateLabel(4),
    relatedGate: { fileCount: 4, files: ["a.ts", "b.ts", "c.ts", "d.ts"] },
    commands: ['npx vitest related --run "a.ts"'],
    results: [{ command: 'npx vitest related --run "a.ts"', ok: true, exitCode: 0, durationMs: 1200 }],
    durationMs: 1200,
  }, {}, "Phase 1");
  assert.ok(relRow.note.includes("RELATED GATE (4 files) — full confirmation pending"), relRow.note);

  const confirmPassRow = gateRow({
    status: "completed",
    ok: true,
    fullConfirmation: true,
    label: FULL_CONFIRMATION_PASS_LABEL,
    commands: ["npx vitest run"],
    results: [{ command: "npx vitest run", ok: true, exitCode: 0, durationMs: 9000 }],
    durationMs: 9000,
  }, {}, "Phase 1");
  assert.ok(confirmPassRow.note.includes("FULL CONFIRMATION PASS"), confirmPassRow.note);

  const confirmFailRow = gateRow({
    status: "completed",
    ok: false,
    fullConfirmation: true,
    label: FULL_CONFIRMATION_FAIL_LABEL,
    commands: ["npx vitest run"],
    results: [{ command: "npx vitest run", ok: false, exitCode: 1, durationMs: 9000 }],
    durationMs: 9000,
  }, {}, "Phase 1");
  assert.ok(confirmFailRow.note.includes("FULL CONFIRMATION FAIL"), confirmFailRow.note);

  // Normal full gate (retry_gate "full") -> unchanged, no related or confirmation labels
  const normalRow = gateRow({
    status: "completed",
    ok: true,
    label: null,
    commands: ["npx vitest run"],
    results: [{ command: "npx vitest run", ok: true, exitCode: 0, durationMs: 9000 }],
    durationMs: 9000,
  }, {}, "Phase 1");
  assert.ok(!normalRow.note.includes("RELATED GATE") && !normalRow.note.includes("FULL CONFIRMATION"), normalRow.note);
});

// 7. Twin-site structural check: both standalone and SpecKit have identical provisional + pendingConfirmation + confirmation wiring
await test("both standalone and SpecKit loops wire provisional verifier approval and pendingConfirmation resume identically", () => {
  const src = fs.readFileSync(path.join(repoRoot, "scripts", "autopilot.mjs"), "utf8");
  const count = (needle) => src.split(needle).length - 1;
  assert.equal(count("const pendingConfirm=getPendingConfirmation(s,relatedGatePhaseKey);"), 2);
  assert.equal(count("const conf=await runFullConfirmationGate("), 2);
  assert.ok(count("recordPendingConfirmation(s,{") >= 1);
  assert.ok(count("provisional:true") >= 1);
  assert.equal(count("recordProvisionalVerifierPass({"), 4);
  assert.equal(count("maybeSkipVerifierOnTestOnlyConfirmationFix({"), 3);
  assert.ok(!src.includes("runPreCloseFullGateIfRelated"), "4A guard must be replaced by 4B runFullConfirmationGate");
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
