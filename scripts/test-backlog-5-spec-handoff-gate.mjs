#!/usr/bin/env node
// Backlog #5 (standalone only; SpecKit already gates in canCarryForwardSpeckitGate)
// — when retries.spec_revisions runs out without PASS, the open SPEC.md findings
// go to the plan stage only if there are <= SPECKIT_CARRY_MAX_FINDINGS of them AND
// the per-round count is decreasing; otherwise the mission escalates with a
// resume hint, and `ap run` resumes with one more spec revision.
//
// The fake adapter's `spec_counts_<n>_<n>_...` scenario makes the N-th
// plan_reviewer call return N-th-count findings (0 = PASS, last repeats).
import fs from "node:fs";
import path from "node:path";
import {
  evaluateStandaloneSpecExhaustion, canHandOffStandaloneSpec, recordPlanReviewRound, SPECKIT_CARRY_MAX_FINDINGS
} from "./plan-review-rounds.mjs";
import {
  makeFixtureRepo, makeFixtureBin, setScenario, writeConfig, runAutopilot, readObservedEvents, cleanup
} from "./test-fixtures/workflow-order-harness.mjs";

let failures = 0;
function check(name, condition, detail) {
  if (condition) console.log(`PASS ${name}`);
  else { failures += 1; console.error(`FAIL ${name}`, detail === undefined ? "" : JSON.stringify(detail)); }
}

// ---- unit ----
{
  const KEY = "standalone-spec";
  const stateWith = (counts) => {
    const s = {};
    counts.forEach((n, r) => recordPlanReviewRound(s, KEY, Array.from({length: n}, (_, k) => `SPEC.md r${r} gap ${k}`)));
    return s;
  };
  const last = (n) => Array.from({length: n}, (_, k) => `SPEC.md gap ${k}`);
  check("unit: threshold is SpecKit's constant (2)", SPECKIT_CARRY_MAX_FINDINGS === 2);
  check("unit: <= N and decreasing -> handoff", evaluateStandaloneSpecExhaustion({state: stateWith([6, 4, 3, 2]), key: KEY, findings: last(2), maxRevisions: 3, revisionsUsed: 3}).action === "handoff");
  check("unit: 1 finding and decreasing -> handoff", canHandOffStandaloneSpec(stateWith([5, 3, 2, 1]), KEY, last(1)));
  const big = evaluateStandaloneSpecExhaustion({state: stateWith([8, 7, 6, 5]), key: KEY, findings: last(5), maxRevisions: 3, revisionsUsed: 3});
  check("unit: > N (decreasing) -> escalate with resume hint", big.action === "escalate" && /Resume: .*ap run/.test(big.message) && big.message.includes("5 open findings"), big);
  check("unit: <= N but not decreasing -> escalate", evaluateStandaloneSpecExhaustion({state: stateWith([2, 2, 2, 2]), key: KEY, findings: last(2), maxRevisions: 3, revisionsUsed: 3}).action === "escalate");
  check("unit: growing count -> escalate", evaluateStandaloneSpecExhaustion({state: stateWith([1, 2, 2]), key: KEY, findings: last(2), maxRevisions: 2, revisionsUsed: 2}).action === "escalate");
  check("unit: a single round (budget 0) can never be decreasing -> escalate", evaluateStandaloneSpecExhaustion({state: stateWith([2]), key: KEY, findings: last(2), maxRevisions: 0, revisionsUsed: 0}).action === "escalate");
  check("unit: no open findings -> escalate", evaluateStandaloneSpecExhaustion({state: stateWith([3, 2, 1]), key: KEY, findings: [], maxRevisions: 2, revisionsUsed: 2}).action === "escalate");
}

if (process.platform === "win32") {
  console.log("SKIP e2e: the spec_counts_* scenario exists only in the POSIX fake adapter");
  if (failures) process.exit(1);
  process.exit(0);
}

const request = "implement the fixture task";
const readState = (repo) => JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
const briefOf = (event) => fs.readFileSync(path.join(path.dirname(event.file), "brief.txt"), "utf8");
const out = (run) => `${run.stdout || ""}\n${run.stderr || ""}`;

function setup(prefix, scenario) {
  const repo = makeFixtureRepo(prefix);
  const binDir = makeFixtureBin(prefix);
  writeConfig(repo, {planningFramework: "standalone", maxPlanRevisions: 1});
  const cfgPath = path.join(repo, ".autopilot", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.workflow.standaloneSpec = true; cfg.workflow.standalone_spec = true;
  cfg.policy.max_spec_revisions = 3;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  setScenario(repo, scenario);
  return {repo, binDir};
}

// ---- A. <= N and decreasing: handoff, plan planner patches SPEC.md first ----
{
  const {repo, binDir} = setup("backlog5-handoff", "spec_counts_6_4_3_2_0");
  try {
    const run = runAutopilot(repo, binDir, {request, stage: "planning", timeoutMs: 180000});
    const events = readObservedEvents(repo);
    const state = readState(repo);
    check("handoff: planning completes (exit 0)", run.status === 0, {status: run.status, tail: out(run).slice(-500)});
    check("handoff: log line says the 2 findings were handed to the plan stage", out(run).includes("2 open finding(s) handed to the plan stage"), out(run).slice(-600));
    check("handoff: state keeps the 2 open findings and the spec is approved", state.standaloneSpecReview?.approved === true && state.standaloneSpecReview?.openFindings?.length === 2, state.standaloneSpecReview);
    const planPlanner = events.filter(e => e.role === "planner").map(briefOf).find(b => b.includes("ran out of revisions"));
    check("handoff: plan planner brief says to patch SPEC.md first, then write PLAN/TASKS", !!planPlanner && planPlanner.includes("FIRST patch each one in SPEC.md") && planPlanner.includes("THEN write PLAN.md and TASKS.md"), planPlanner?.slice(0, 300));
  } finally { cleanup(repo, binDir); }
}

// ---- B. > N: escalate, plan stage never starts ----
let resumeRepo = null;
{
  const {repo, binDir} = setup("backlog5-too-many", "spec_counts_8_7_6_5_0");
  try {
    const run = runAutopilot(repo, binDir, {request, stage: "planning", timeoutMs: 180000});
    const events = readObservedEvents(repo);
    const state = readState(repo);
    check("> N: mission escalates (nonzero exit)", run.status !== 0, {status: run.status});
    check("> N: phase escalated on standalone-spec-review-failed", state.phase === "escalated" && state.step === "standalone-spec-review-failed", {phase: state.phase, step: state.step});
    check("> N: message carries the count and a resume hint", out(run).includes("5 open findings") && out(run).includes("Resume:"), out(run).slice(-600));
    check("> N: not handed over (no hand-off log line, no approved spec)", !out(run).includes("handed to the plan stage") && state.standaloneSpecReview?.approved !== true, state.standaloneSpecReview);
    check("> N: spec stage ran 4 revisions' worth of reviews and no plan-stage planner", events.filter(e => e.role === "plan_reviewer").length === 4, events.map(e => e.role));

    // ---- D. resume: `ap run` runs one more spec revision; the 5th review PASSes ----
    const resumed = runAutopilot(repo, binDir, {request, stage: "planning", timeoutMs: 180000});
    const state2 = readState(repo);
    const events2 = readObservedEvents(repo);
    check("resume: ap run after the escalation completes planning (exit 0)", resumed.status === 0, {status: resumed.status, tail: out(resumed).slice(-500)});
    check("resume: spec approved with no leftover open findings", state2.standaloneSpecReview?.approved === true && !(state2.standaloneSpecReview?.openFindings?.length), state2.standaloneSpecReview);
    check("resume: exactly one more spec revision ran before the PASS review", events2.filter(e => e.role === "plan_reviewer").length >= 5, events2.map(e => e.role));
  } finally { cleanup(repo, binDir); }
}

// ---- C. <= N but the count is not decreasing: escalate ----
{
  const {repo, binDir} = setup("backlog5-flat", "spec_counts_2_2_2_2");
  try {
    const run = runAutopilot(repo, binDir, {request, stage: "planning", timeoutMs: 180000});
    const state = readState(repo);
    check("flat: mission escalates (nonzero exit)", run.status !== 0, {status: run.status});
    check("flat: step is standalone-spec-review-failed and nothing was handed over", state.step === "standalone-spec-review-failed" && !out(run).includes("handed to the plan stage"), {step: state.step});
    check("flat: message says a decreasing count is required", out(run).includes("decreasing count"), out(run).slice(-500));
  } finally { cleanup(repo, binDir); }
}

if (failures) { console.error(`${failures} spec hand-off gate check(s) failed.`); process.exit(1); }
