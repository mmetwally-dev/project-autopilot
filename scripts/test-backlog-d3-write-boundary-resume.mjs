#!/usr/bin/env node
// Backlog #3 — SpecKit resume after a planning write-boundary escalation must
// re-enter the failed stage's command step instead of running the one-shot
// reviewExistingPlanning() (whose FAIL dies without running the stage planner).
//
// Proves end-to-end via real `node scripts/autopilot.mjs run` subprocesses and
// the hermetic fake workflow adapter:
//   1. Plan stage escalates on a non-recoverable write-boundary violation
//      (speckit_wrong_stage_plan: tasks.md written during plan) -> same-request
//      resume re-enters the plan planner (no existing-planning reviewer run),
//      preserves and injects speckitCarriedFindings into the plan planner brief,
//      keeps speckitGateOutcomes intact without re-running review-spec, and
//      clears planningWriteBoundaryViolation once plan passes.
//   2. A mission already stuck in step="existing-planning-review-failed" with
//      a failed planningStateReview and planningWriteBoundaryViolation.step="plan"
//      (the SampleApp 010 state shape) takes the exact same path, clears
//      planningStateReview so it cannot block, injects carried findings into
//      the plan planner brief, does not re-run review-spec, and clears
//      planningWriteBoundaryViolation once plan passes.
import fs from "node:fs";
import path from "node:path";
import {
  makeFixtureRepo, makeFixtureBin, makeSpecKitUnrelatedFeatureFixture, makeClaudeMdBaseline,
  setScenario, writeConfig, runAutopilot, readObservedEvents, cleanup
} from "./test-fixtures/workflow-order-harness.mjs";

const MISSION_TIMEOUT_MS = process.platform === "win32" ? 220000 : 90000;
const RETRY_TIMEOUT_MS = process.platform === "win32" ? 260000 : 120000;

let failures = 0;
function check(name, condition, detail) {
  if (condition) console.log(`PASS ${name}`);
  else {
    failures += 1;
    console.error(`FAIL ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
  }
}

const UNRELATED = "002-dashboard-design-prototype";
const NEW_FEATURE = "999-smoke-test";
const REQUEST = "smoke test the health endpoint";
const CARRIED_FINDING = "[CONTRACT] FR-022 legacy PATCH /api/v1/stores must return 409 STORE_DELETED";

function setUp(prefix) {
  const repo = makeFixtureRepo(prefix);
  const binDir = makeFixtureBin(prefix);
  makeSpecKitUnrelatedFeatureFixture(repo, UNRELATED);
  makeClaudeMdBaseline(repo);
  writeConfig(repo, {planningFramework: "speckit"});
  return {repo, binDir};
}

function statePath(repo) {
  return path.join(repo, ".autopilot", "state.json");
}

function readState(repo) {
  return JSON.parse(fs.readFileSync(statePath(repo), "utf8"));
}

function writeState(repo, state) {
  fs.mkdirSync(path.dirname(statePath(repo)), {recursive: true});
  fs.writeFileSync(statePath(repo), JSON.stringify(state, null, 2));
}

function briefFor(event) {
  return fs.readFileSync(path.join(path.dirname(event.file), "brief.txt"), "utf8");
}

// ---------------------------------------------------------------------------
// Case 1: Real end-to-end plan write-boundary escalation -> same-request resume
// ---------------------------------------------------------------------------
{
  const {repo, binDir} = setUp("backlog-d3-wb-plan-resume");
  try {
    setScenario(repo, "speckit_wrong_stage_plan");
    const run1 = runAutopilot(repo, binDir, {request: REQUEST, timeoutMs: MISSION_TIMEOUT_MS});

    check("case1: first run exited nonzero on plan write-boundary violation", run1.status !== 0, run1.status);
    check("case1: stderr names planning-stage write boundary in phase 'plan'",
      /planning-stage write boundary in phase 'plan'/i.test(run1.stderr), run1.stderr.slice(-800));

    const state1 = readState(repo);
    check("case1: phase escalated", state1.phase === "escalated", state1.phase);
    check("case1: step is planning-write-boundary-violation",
      state1.step === "planning-write-boundary-violation", state1.step);
    check("case1: planningWriteBoundaryViolation records step=plan",
      state1.planningWriteBoundaryViolation?.step === "plan", state1.planningWriteBoundaryViolation);
    check("case1: speckitFeatureDir is locked to the session feature",
      state1.speckitFeatureDir === NEW_FEATURE, state1.speckitFeatureDir);
    check("case1: non-recoverable boundary violation creates NO speckitPlanningCheckpoint",
      !state1.speckitPlanningCheckpoint, state1.speckitPlanningCheckpoint);

    const events1 = readObservedEvents(repo);
    const events1Count = events1.length;
    check("case1: run1 ran specify, review-spec, and plan before escalating",
      events1Count === 3 && events1[0].role === "planner" && events1[1].role === "plan_reviewer" && events1[2].role === "planner",
      events1.map(e => e.role));

    // Seed carried findings from specify + passed review-spec outcome (as in
    // SampleApp 010) to prove they stay intact across the write-boundary resume.
    state1.speckitCarriedFindings = {specify: [CARRIED_FINDING]};
    state1.speckitGateOutcomes = {
      "review-spec": {status: "passed_with_carried_findings", count: 1, at: "2026-11-28T03:45:58.186Z"}
    };
    writeState(repo, state1);

    // Switch to clean scenario and resume with the same request.
    setScenario(repo, "speckit_full_contract");
    const run2 = runAutopilot(repo, binDir, {request: REQUEST, timeoutMs: RETRY_TIMEOUT_MS});

    check("case1: same-request resume exited 0", run2.status === 0, `stderr=${run2.stderr.slice(-1200)}`);
    check("case1: existing-planning review failure message never emitted",
      !run2.stderr.includes("Existing speckit planning is not ready for execution"), run2.stderr.slice(-800));

    const events2 = readObservedEvents(repo);
    const resumedEvents = events2.slice(events1Count);
    const resumedBriefs = resumedEvents.map(e => ({role: e.role, brief: briefFor(e)}));

    check("case1: first resumed role is planner (NOT existing-planning plan_reviewer)",
      resumedEvents.length > 0 && resumedEvents[0].role === "planner",
      resumedEvents.slice(0, 4).map(e => e.role));
    check("case1: resumed planner starts at Planning phase: plan.",
      resumedBriefs[0]?.brief.includes("Planning phase: plan."),
      resumedBriefs[0]?.brief.slice(0, 400));
    check("case1: resumed plan planner brief carries speckitCarriedFindings.specify",
      resumedBriefs[0]?.brief.includes(CARRIED_FINDING),
      resumedBriefs[0]?.brief.slice(0, 1200));
    check("case1: reviewExistingPlanning never ran on resume",
      !resumedBriefs.some(x => x.brief.includes("Validate the existing")),
      resumedBriefs.map(x => `${x.role}:${x.brief.slice(0, 80)}`));
    check("case1: review-spec gate was NOT re-run on resume",
      !resumedBriefs.some(x => x.role === "plan_reviewer" && x.brief.includes("review-spec")),
      resumedBriefs.filter(x => x.role === "plan_reviewer").map(x => x.brief.slice(0, 120)));

    const state2 = readState(repo);
    check("case1: planningWriteBoundaryViolation cleared after plan passed",
      !state2.planningWriteBoundaryViolation, state2.planningWriteBoundaryViolation);
  } finally {
    cleanup(repo, binDir);
  }
}

// ---------------------------------------------------------------------------
// Case 2: SampleApp 010 state — step="existing-planning-review-failed" +
// failed planningStateReview + planningWriteBoundaryViolation.step="plan" +
// speckitCarriedFindings + speckitGateOutcomes
// ---------------------------------------------------------------------------
{
  const {repo, binDir} = setUp("backlog-d3-010-existing-review-failed");
  try {
    // First run escalates cleanly at plan, giving us a realistic mission dir,
    // feature dir, spec.md, plan.md, tasks.md, and state.json.
    setScenario(repo, "speckit_wrong_stage_plan");
    const run1 = runAutopilot(repo, binDir, {request: REQUEST, timeoutMs: MISSION_TIMEOUT_MS});
    check("case2: setup run escalated on plan write-boundary violation", run1.status !== 0, run1.status);

    const events1Count = readObservedEvents(repo).length;
    const state010 = readState(repo);
    // Transform into the exact SampleApp 010 state after two failed resumes.
    state010.phase = "escalated";
    state010.step = "existing-planning-review-failed";
    state010.planningStepIndex = 2;
    state010.planningStateReview = {
      decision: "FAIL",
      findings: ["plan.md: stale finding from one-shot existing-planning review"]
    };
    state010.speckitCarriedFindings = {specify: [CARRIED_FINDING]};
    state010.speckitGateOutcomes = {
      "review-spec": {status: "passed_with_carried_findings", count: 1, at: "2026-11-28T03:45:58.186Z"}
    };
    state010.planningWriteBoundaryViolation = {
      step: "plan",
      violations: [
        {path: `specs/${NEW_FEATURE}/checklists/d2-sidebar-checklist.md`, reason: "wrong_stage_artifact"}
      ],
      at: "2026-11-28T03:48:38.093Z"
    };
    delete state010.speckitPlanningCheckpoint;
    delete state010.speckitGateReviewCheckpoint;
    writeState(repo, state010);

    // Resume with plain `ap run` (same request stored in state.json) under a
    // clean plan scenario.
    setScenario(repo, "speckit_full_contract");
    const run2 = runAutopilot(repo, binDir, {request: REQUEST, timeoutMs: RETRY_TIMEOUT_MS});

    check("case2: 010-shape resume exited 0", run2.status === 0, `stderr=${run2.stderr.slice(-1200)}`);
    check("case2: did NOT fail in reviewExistingPlanning",
      !run2.stderr.includes("Existing speckit planning is not ready for execution"), run2.stderr.slice(-800));

    const events2 = readObservedEvents(repo);
    const resumedEvents = events2.slice(events1Count);
    const resumedBriefs = resumedEvents.map(e => ({role: e.role, brief: briefFor(e)}));

    check("case2: first resumed role is planner (NOT plan_reviewer)",
      resumedEvents.length > 0 && resumedEvents[0].role === "planner",
      resumedEvents.slice(0, 4).map(e => e.role));
    check("case2: resumed planner starts at Planning phase: plan.",
      resumedBriefs[0]?.brief.includes("Planning phase: plan."),
      resumedBriefs[0]?.brief.slice(0, 400));
    check("case2: carried findings appear in resumed plan planner brief",
      resumedBriefs[0]?.brief.includes(CARRIED_FINDING),
      resumedBriefs[0]?.brief.slice(0, 1200));
    check("case2: reviewExistingPlanning never ran",
      !resumedBriefs.some(x => x.brief.includes("Validate the existing")),
      resumedBriefs.map(x => `${x.role}:${x.brief.slice(0, 80)}`));
    check("case2: review-spec gate was NOT re-run",
      !resumedBriefs.some(x => x.role === "plan_reviewer" && x.brief.includes("review-spec")),
      resumedBriefs.filter(x => x.role === "plan_reviewer").map(x => x.brief.slice(0, 120)));

    const stateAfter = readState(repo);
    check("case2: stale failed planningStateReview was cleared",
      stateAfter.planningStateReview?.decision !== "FAIL", stateAfter.planningStateReview);
    check("case2: planningWriteBoundaryViolation cleared after plan passed",
      !stateAfter.planningWriteBoundaryViolation, stateAfter.planningWriteBoundaryViolation);
  } finally {
    cleanup(repo, binDir);
  }
}

if (failures) {
  console.error(`${failures} backlog-d3 write-boundary resume check(s) failed.`);
  process.exit(1);
}
console.log("test-backlog-d3-write-boundary-resume: ALL CHECKS PASSED");
