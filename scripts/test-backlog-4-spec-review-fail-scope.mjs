#!/usr/bin/env node
// Backlog #4 — runStandaloneSpecStage must keep reviewResult in loop scope so
// spec reviewer FAIL and deterministic spec-gate FAIL reach the revision step
// instead of throwing ReferenceError: reviewResult is not defined.
import fs from "node:fs";
import path from "node:path";
import {
  makeFixtureRepo,
  makeFixtureBin,
  setScenario,
  writeConfig,
  runAutopilot,
  readObservedEvents,
  cleanup
} from "./test-fixtures/workflow-order-harness.mjs";

let failures = 0;
function check(name, condition, detail) {
  if (condition) console.log(`PASS ${name}`);
  else {
    failures += 1;
    console.error(`FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail));
  }
}

function enableStandaloneSpec(repo) {
  const cfgPath = path.join(repo, ".autopilot", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.workflow.standaloneSpec = true;
  cfg.workflow.standalone_spec = true;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}

function readRunMeta(event) {
  const dir = path.dirname(event.file);
  const statusPath = path.join(dir, "status.json");
  const resultPath = path.join(dir, "result.json");
  const briefPath = path.join(dir, "brief.txt");
  return {
    role: event.role,
    status: fs.existsSync(statusPath) ? JSON.parse(fs.readFileSync(statusPath, "utf8")) : null,
    result: fs.existsSync(resultPath) ? JSON.parse(fs.readFileSync(resultPath, "utf8")) : null,
    brief: fs.existsSync(briefPath) ? fs.readFileSync(briefPath, "utf8") : ""
  };
}

// ---- (a) Spec reviewer FAIL with findings reaches revision step ----
{
  const repo = makeFixtureRepo("backlog4-spec-reviewer-fail");
  const binDir = makeFixtureBin("backlog4-spec-reviewer-fail");
  try {
    writeConfig(repo, {planningFramework: "standalone", maxPlanRevisions: 1});
    enableStandaloneSpec(repo);
    setScenario(repo, "plan_review_fail");

    const run = runAutopilot(repo, binDir, {request: "implement the fixture task", stage: "planning", timeoutMs: 120000});
    const events = readObservedEvents(repo);
    const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
    const metas = events.map(readRunMeta);
    const specMetas = metas.filter(m =>
      m.status?.taskRef === "standalone-spec-planner" || m.status?.taskRef === "standalone-spec-plan_reviewer"
    );

    check("(a) spec reviewer FAIL: state.step is not unexpected_error",
      state.step !== "unexpected_error",
      {phase: state.phase, step: state.step, error: state.phaseCheckpointError});
    check("(a) spec reviewer FAIL: stderr has no ReferenceError ('is not defined')",
      !String(run.stderr).includes("is not defined"),
      {status: run.status, stderr: run.stderr});
    check("(a) spec reviewer FAIL: stderr has no 'unexpected error'",
      !String(run.stderr).includes("unexpected error"),
      {status: run.status, stderr: run.stderr});
    check("(a) spec reviewer FAIL: spec stage ran planner -> plan_reviewer -> planner -> plan_reviewer",
      JSON.stringify(specMetas.slice(0, 4).map(m => m.role)) === JSON.stringify(["planner", "plan_reviewer", "planner", "plan_reviewer"]),
      specMetas.map(m => ({role: m.role, taskRef: m.status?.taskRef})));
    check("(a) spec reviewer FAIL: first spec review returned FAIL with findings",
      specMetas[1]?.result?.review?.decision === "FAIL"
      && Array.isArray(specMetas[1]?.result?.review?.findings)
      && specMetas[1].result.review.findings.some(f => String(f).includes("needs more detail")),
      specMetas[1]?.result?.review);
    check("(a) spec reviewer FAIL: revision planner ran with revision=1 and reviewer feedback",
      specMetas[2]?.status?.taskRef === "standalone-spec-planner"
      && specMetas[2]?.status?.planRevision === 1
      && specMetas[2]?.brief.includes("This is a REVISION round")
      && specMetas[2]?.brief.includes("needs more detail"),
      {status: specMetas[2]?.status, briefHead: specMetas[2]?.brief.slice(0, 400)});
    check("(a) spec reviewer FAIL: second spec review passed and state.standaloneSpecReview.approved === true",
      specMetas[3]?.result?.review?.decision === "PASS" && state.standaloneSpecReview?.approved === true,
      {review: specMetas[3]?.result?.review, standaloneSpecReview: state.standaloneSpecReview});
  } finally {
    cleanup(repo, binDir);
  }
}

// ---- (b) Deterministic spec-gate FAIL reaches revision step ----
{
  const repo = makeFixtureRepo("backlog4-spec-gate-fail");
  const binDir = makeFixtureBin("backlog4-spec-gate-fail");
  try {
    writeConfig(repo, {planningFramework: "standalone", maxPlanRevisions: 1});
    enableStandaloneSpec(repo);

    const request = "implement the fixture task";
    const mission = "001-implement-fixture-task";
    const missionDir = path.join(repo, ".autopilot", "missions", mission);
    fs.mkdirSync(missionDir, {recursive: true});
    fs.writeFileSync(path.join(missionDir, "SPEC.md"),
      "# Spec\n\n## Requirements\n\n- **FR-001**: System MUST do the fixture task [NEEDS CLARIFICATION: exact detail].\n");
    fs.writeFileSync(path.join(missionDir, "CODEMAP.md"), "# Code map\n\nfixture.\n");
    fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify({
      version: 1,
      phase: "planning",
      step: "standalone-plan",
      planningRequest: request,
      mission,
      missionSeq: "001",
      standaloneSpecReview: {revision: 0, position: "reviewer"}
    }, null, 2));

    setScenario(repo, "success");
    const run = runAutopilot(repo, binDir, {request, stage: "planning", timeoutMs: 120000});
    const events = readObservedEvents(repo);
    const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
    const metas = events.map(readRunMeta);
    const specMetas = metas.filter(m =>
      m.status?.taskRef === "standalone-spec-planner" || m.status?.taskRef === "standalone-spec-plan_reviewer"
    );

    check("(b) spec-gate FAIL: planning run exits 0 (no crash)",
      run.status === 0,
      {status: run.status, stderr: run.stderr});
    check("(b) spec-gate FAIL: state did not escalate with unexpected_error",
      state.phase !== "escalated" && state.step !== "unexpected_error",
      {phase: state.phase, step: state.step, error: state.phaseCheckpointError});
    check("(b) spec-gate FAIL: deterministic gate skipped reviewer and launched planner revision (revision=1)",
      specMetas[0]?.status?.taskRef === "standalone-spec-planner"
      && specMetas[0]?.status?.planRevision === 1
      && specMetas[0]?.brief.includes("This is a REVISION round")
      && specMetas[0]?.brief.includes("[NEEDS CLARIFICATION]"),
      {firstSpecEvent: specMetas[0]?.status, briefHead: specMetas[0]?.brief.slice(0, 400)});
    check("(b) spec-gate FAIL: spec review passed after planner revision and state.standaloneSpecReview.approved === true",
      specMetas[1]?.status?.taskRef === "standalone-spec-plan_reviewer"
      && specMetas[1]?.result?.review?.decision === "PASS"
      && state.standaloneSpecReview?.approved === true,
      {secondSpecEvent: specMetas[1]?.result?.review, standaloneSpecReview: state.standaloneSpecReview});
  } finally {
    cleanup(repo, binDir);
  }
}

if (failures) {
  console.error(`${failures} backlog-4 spec-review-fail-scope check(s) failed.`);
  process.exit(1);
}
console.log("backlog-4 spec-review-fail-scope tests passed");
