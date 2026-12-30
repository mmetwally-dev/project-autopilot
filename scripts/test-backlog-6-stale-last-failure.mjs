#!/usr/bin/env node
// Backlog #6 — a planning-budget escalation must not show a stale
// state.lastFailure (an earlier, recovered adapter retry) as its reason in
// WATCH-REPORT.md. Fixed at the escalation sites (lastFailure is cleared when
// plan / spec / gate revisions run out), pinned here for both loops:
//   - standalone plan-revision exhaustion (budget 0 escalation),
//   - standalone spec-revision exhaustion (hand-off rule refused),
//   - SpecKit gate revision exhaustion (budget 0),
// plus a watch-report unit check that a genuine infrastructure failure on a
// non-planning step still shows its class.
import fs from "node:fs";
import path from "node:path";
import {classifyStatus} from "./watch-report.mjs";
import {makeFixtureRepo, makeFixtureBin, makeSpecKitPhaseFixture, setScenario, writeConfig, runAutopilot, cleanup} from "./test-fixtures/workflow-order-harness.mjs";

let failures = 0;
function check(name, condition, detail) {
  if (condition) console.log(`PASS ${name}`);
  else { failures += 1; console.error(`FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail)); }
}

const STALE = {domain: "adapter", class: "PROCESS_EXIT_NONZERO", retryable: true, message: "adapter exited 1", location: null, at: "2026-12-30T10:03:00.000Z"};
const request = "implement the fixture task";

function readState(repo) {
  return JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
}
function seedStaleFailure(repo, extra = {}) {
  const file = path.join(repo, ".autopilot", "state.json");
  const state = fs.existsSync(file) ? readState(repo) : {version: 1};
  fs.mkdirSync(path.dirname(file), {recursive: true});
  // Same-request planning resume state, so the run keeps the seeded failure.
  fs.writeFileSync(file, JSON.stringify({
    version: 1, phase: "planning", step: "standalone-plan", planningRequest: request,
    mission: "001-implement-fixture-task", missionSeq: "001", ...state, lastFailure: STALE, ...extra
  }, null, 2));
}
function banner(state) {
  return classifyStatus(state, {});
}

// ---- unit: classifyStatus still shows a real infrastructure failure ----
{
  const info = banner({phase: "escalated", step: "non_retryable_failure", lastFailure: STALE});
  check("unit: non-planning step keeps the failure class", info.failureClass === "PROCESS_EXIT_NONZERO", info);
  const planInfo = banner({phase: "escalated", step: "standalone-plan-review-failed"});
  check("unit: plan-review step without lastFailure names the step", planInfo.failureClass === "standalone-plan-review-failed", planInfo);
}

// ---- standalone plan exhaustion ----
{
  const repo = makeFixtureRepo("backlog6-standalone-plan");
  const binDir = makeFixtureBin("backlog6-standalone-plan");
  try {
    writeConfig(repo, {planningFramework: "standalone", maxPlanRevisions: 0});
    setScenario(repo, "plan_review_fail");
    seedStaleFailure(repo);
    const run = runAutopilot(repo, binDir, {request, timeoutMs: 120000});
    const state = readState(repo);
    check("standalone plan: escalates on the plan-review step", run.status !== 0 && state.phase === "escalated" && state.step === "standalone-plan-review-failed", {status: run.status, phase: state.phase, step: state.step});
    check("standalone plan: stale lastFailure is gone from state", state.lastFailure === undefined, state.lastFailure);
    check("standalone plan: banner names the planning step, not the stale class", banner(state).failureClass === "standalone-plan-review-failed", banner(state));
  } finally { cleanup(repo, binDir); }
}

// ---- standalone spec exhaustion (hand-off rule refuses: count not decreasing) ----
{
  const repo = makeFixtureRepo("backlog6-standalone-spec");
  const binDir = makeFixtureBin("backlog6-standalone-spec");
  try {
    writeConfig(repo, {planningFramework: "standalone", maxPlanRevisions: 1});
    const cfgPath = path.join(repo, ".autopilot", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.workflow.standaloneSpec = true; cfg.workflow.standalone_spec = true;
    cfg.policy.max_spec_revisions = 0;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
    setScenario(repo, "spec_counts_3");
    seedStaleFailure(repo);
    const run = runAutopilot(repo, binDir, {request, stage: "planning", timeoutMs: 120000});
    const state = readState(repo);
    check("standalone spec: escalates on the spec-review step", run.status !== 0 && state.phase === "escalated" && state.step === "standalone-spec-review-failed", {status: run.status, phase: state.phase, step: state.step, stderr: String(run.stderr).slice(-400)});
    check("standalone spec: stale lastFailure is gone from state", state.lastFailure === undefined, state.lastFailure);
    check("standalone spec: banner names the spec step", banner(state).failureClass === "standalone-spec-review-failed", banner(state));
  } finally { cleanup(repo, binDir); }
}

// ---- SpecKit gate exhaustion (budget 0) ----
if (process.platform !== "win32") {
  const repo = makeFixtureRepo("backlog6-speckit-gate");
  const binDir = makeFixtureBin("backlog6-speckit-gate");
  try {
    makeSpecKitPhaseFixture(repo);
    writeConfig(repo, {planningFramework: "speckit", maxPlanRevisions: 0});
    setScenario(repo, "speckit_spec_review_fail");
    seedStaleFailure(repo);
    const run = runAutopilot(repo, binDir, {request, timeoutMs: 120000});
    const state = readState(repo);
    check("speckit gate: mission stops (nonzero exit)", run.status !== 0, {status: run.status});
    check("speckit gate: stale lastFailure is gone from state", state.lastFailure === undefined, {lastFailure: state.lastFailure, phase: state.phase, step: state.step});
  } finally { cleanup(repo, binDir); }
}

if (failures) { console.error(`${failures} stale-lastFailure check(s) failed.`); process.exit(1); }
