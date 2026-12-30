#!/usr/bin/env node
// Backlog #4: final_review_fix_rounds enforcement across operator resets and
// watch-report counting/labeling (both standalone and SpecKit).
//
// Proves:
// 1. `runFinalReviewFixRounds` strictly enforces max 3 rounds; `ap reset --scope final:<loop>`
//    (and bare `ap reset`) only resets reviewer continuation allowance / failure counters and
//    never resets `finalReviewFixRoundsUsed` or grants a 4th fix round.
// 2. `watch-report.mjs` counts only reviewer-backed fix rounds toward `final_review_fix_rounds`
//    (ignoring pre-review final-gate fix rounds that have no reviewer), so 1 final-gate fix +
//    3 final-review fixes renders `3/3` / `fix round 3 of 3` (never `4/3` / `fix round 4 of 3`).
// 3. If `used > limit` ever occurs (e.g. lowered config limit), `watch-report.mjs` renders
//    `limit <M>` (with `, after reset` when an operator reset occurred) rather than `4 of 3`.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  FINAL_REVIEW_FIX_ROUNDS_STATE_KEY,
  runFinalReviewFixRounds,
} from "./final-review-fix-rounds.mjs";
import { buildReportModel, renderReport } from "./watch-report.mjs";
import { makeFixtureRepo, writeConfig, cleanup } from "./test-fixtures/workflow-order-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(here, "..");
const AP_CJS = path.join(skillRoot, "bin", "ap.cjs");

let passed = 0;
function check(name, cond, detail) {
  if (!cond) {
    console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
    process.exit(1);
  }
  passed += 1;
  console.log(`PASS ${name}`);
}

const FAIL_REVIEW = { status: "completed", review: { decision: "FAIL", findings: ["fix src/app.mjs"] } };

// ── 1. Enforcement across operator reset (`final:standalone` & `final:speckit`) ──
for (const loop of ["standalone", "speckit"]) {
  const scope = `final:${loop}`;
  const repo = makeFixtureRepo(`bk4-enforce-${loop}-`);
  const statePath = path.join(repo, ".autopilot", "state.json");
  try {
    writeConfig(repo, { planningFramework: loop === "speckit" ? "speckit" : "standalone" });
    const state = {
      version: 1,
      mission: `016-${loop}-final`,
      missionSeq: "016",
      phase: "final_review",
      step: "final_review",
      continuationBudgets: { [`continuationAllowance:${scope}`]: 3 },
      rolloverDeadEnds: { [`continuationAllowance:${scope}`]: [{ generation: 1, tail: "dead" }] },
    };
    const saveState = () => fs.writeFileSync(statePath, JSON.stringify(state, null, 2));
    saveState();

    let fixCalls = 0;
    const first = await runFinalReviewFixRounds({
      state,
      policy: { final_review_fix_rounds: 3 },
      initialReview: FAIL_REVIEW,
      initialFindings: ["fix src/app.mjs"],
      saveState,
      deps: {
        buildFixBrief: () => "",
        runFixPass: async () => { fixCalls += 1; return { status: "completed", touchedFiles: ["src/app.mjs"] }; },
        runGate: async () => null,
        runFinalReview: async () => FAIL_REVIEW,
        checkEvidenceRefusal: () => null,
      },
    });
    check(`${loop}: max 3 rounds runs exactly 3 fix passes then escalates`,
      first.outcome === "escalate" && fixCalls === 3 && state[FINAL_REVIEW_FIX_ROUNDS_STATE_KEY] === 3,
      { outcome: first.outcome, fixCalls, used: state[FINAL_REVIEW_FIX_ROUNDS_STATE_KEY] });

    // Simulate operator `ap reset --scope final:<loop>` twice (and global `ap reset` if spent).
    const r1 = spawnSync(process.execPath, [AP_CJS, "reset", "--scope", scope, "--repo", repo], { encoding: "utf8" });
    check(`${loop}: ap reset --scope ${scope} exits 0`, r1.status === 0, r1.stdout + r1.stderr);

    const diskAfterScopeReset = JSON.parse(fs.readFileSync(statePath, "utf8"));
    check(`${loop}: continuation reset clears ${scope} allowance but preserves finalReviewFixRoundsUsed=3`,
      diskAfterScopeReset.continuationBudgets?.[`continuationAllowance:${scope}`] === undefined
      && diskAfterScopeReset[FINAL_REVIEW_FIX_ROUNDS_STATE_KEY] === 3,
      diskAfterScopeReset);

    // Re-add a continuation budget entry and reset a second time + also verify bare `ap reset`
    // (with a spent failureBudget so it has something to clear) still preserves finalReviewFixRoundsUsed=3.
    diskAfterScopeReset.continuationBudgets = { [`continuationAllowance:${scope}`]: 2 };
    diskAfterScopeReset.failureBudgets = { "adapterRetryBudget:mission": 1 };
    fs.writeFileSync(statePath, JSON.stringify(diskAfterScopeReset, null, 2));

    const r2 = spawnSync(process.execPath, [AP_CJS, "reset", "--scope", scope, "--repo", repo], { encoding: "utf8" });
    const rGlobal = spawnSync(process.execPath, [AP_CJS, "reset", "--repo", repo], { encoding: "utf8" });
    check(`${loop}: second scope reset and global reset exit 0`, r2.status === 0 && rGlobal.status === 0, r2.stderr + rGlobal.stderr);

    const resumedState = JSON.parse(fs.readFileSync(statePath, "utf8"));
    check(`${loop}: global reset also preserves finalReviewFixRoundsUsed=3`,
      resumedState[FINAL_REVIEW_FIX_ROUNDS_STATE_KEY] === 3, resumedState);

    let extraFixCalls = 0;
    const second = await runFinalReviewFixRounds({
      state: resumedState,
      policy: { final_review_fix_rounds: 3 },
      initialReview: FAIL_REVIEW,
      initialFindings: ["fix src/app.mjs"],
      saveState: () => fs.writeFileSync(statePath, JSON.stringify(resumedState, null, 2)),
      deps: {
        buildFixBrief: () => "",
        runFixPass: async () => { extraFixCalls += 1; return { status: "completed", touchedFiles: ["src/app.mjs"] }; },
        runGate: async () => null,
        runFinalReview: async () => FAIL_REVIEW,
        checkEvidenceRefusal: () => null,
      },
    });
    check(`${loop}: resumed run after resets runs 0 extra fix rounds and escalates`,
      second.outcome === "escalate" && extraFixCalls === 0 && resumedState[FINAL_REVIEW_FIX_ROUNDS_STATE_KEY] === 3,
      { outcome: second.outcome, extraFixCalls, used: resumedState[FINAL_REVIEW_FIX_ROUNDS_STATE_KEY] });
  } finally {
    cleanup(repo, null);
  }
}

// ── 2. Watch-report counting & labels (Mission 016 repro: gate fix + 3 review fixes) ──
const at = (h, m) => `2026-12-24T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00+03:00`;
const phases = [{ number: 1, name: "Phase 1 — Build", done: true, tasks: [{ text: "T1.1", done: true }] }];
const phaseRuns = [
  { id: "01-implementer", role: "implementer", status: "completed", phase: "1", task: "T1.1", taskRef: "T1.1", attempt: 1, started_at: at(0, 10), duration_ms: 1000 },
  { id: "02-verifier", role: "verifier", status: "completed", decision: "PASS", phase: "1", task: "T1.1", taskRef: "T1.1", attempt: 1, started_at: at(0, 15), duration_ms: 1000 },
];

for (const loop of ["standalone", "speckit"]) {
  const scope = `final:${loop}`;
  const state = {
    mission: `016-${loop}`,
    phase: "final_review",
    step: "final_review",
    phaseIndex: 0,
    finalReviewFixRoundsUsed: 3,
    planningDetection: { framework: loop },
  };
  const runs = [
    ...phaseRuns,
    // Pre-review final-gate fix pass (no reviewer in this round!)
    { id: "709-implementer", role: "implementer", status: "completed", taskRef: `final-fix-${loop}-round-1`, started_at: at(1, 5), duration_ms: 60000 },
    // 3 reviewer-backed fix rounds
    { id: "710-code_reviewer", role: "code_reviewer", status: "completed", decision: "FAIL", taskRef: `final-review-${loop}`, started_at: at(1, 10), duration_ms: 60000, findings: ["f1"] },
    { id: "711-implementer", role: "implementer", status: "completed", taskRef: `final-fix-${loop}-round-1`, started_at: at(1, 15), duration_ms: 60000 },
    { id: "712-code_reviewer", role: "code_reviewer", status: "completed", decision: "FAIL", taskRef: `final-review-${loop}`, started_at: at(1, 20), duration_ms: 60000, findings: ["f2"] },
    { id: "713-implementer", role: "implementer", status: "completed", taskRef: `final-fix-${loop}-round-2`, started_at: at(1, 25), duration_ms: 60000 },
    { id: "714-code_reviewer", role: "code_reviewer", status: "completed", decision: "FAIL", taskRef: `final-review-${loop}`, started_at: at(1, 30), duration_ms: 60000, findings: ["f3"] },
    { id: "715-implementer", role: "implementer", status: "running", taskRef: `final-fix-${loop}-round-3`, started_at: at(1, 35) },
  ];
  const events = [
    { type: "gate_start", phase: null, label: "final gate", commands: ["npm run build"], command: "npm run build", at: at(1, 0) },
    { type: "gate_result", phase: null, label: "final gate", ok: false, commands: ["npm run build"], results: [{ command: "npm run build", ok: false, exitCode: 1 }], at: at(1, 4) },
    { type: "gate_start", phase: null, label: "final gate", commands: ["npm run build"], command: "npm run build", at: at(1, 7) },
    { type: "gate_result", phase: null, label: "final gate", ok: true, commands: ["npm run build"], results: [{ command: "npm run build", ok: true, exitCode: 0 }], at: at(1, 9) },
    { type: "operator", reason: "reset", scope: "continuation", contScope: scope, live: false, at: at(1, 18) },
    { type: "operator", reason: "reset", scope: "continuation", contScope: scope, live: false, at: at(1, 28) },
  ];
  const model = buildReportModel({ state, runs, events, phases, policy: { final_review_fix_rounds: 3 }, now: at(1, 36) });
  const report = renderReport(model, { stamp: "2026-12-24 01:36:00" });

  check(`${loop}: model.finalReview.fixRoundsUsed is 3 (excludes final-gate fix)`,
    model.finalReview.fixRoundsUsed === 3, model.finalReview.fixRoundsUsed);
  check(`${loop}: Stage line shows fix round 3 of 3 (never 4 of 3)`,
    report.includes("Stage:   FINAL REVIEW · fix round 3 of 3"), report.split("\n").find((l) => l.startsWith("Stage:")));
  check(`${loop}: CURRENT RUN stage shows fix round 3 of 3`,
    report.includes("stage:          FINAL REVIEW · fix round 3 of 3"), report.split("\n").find((l) => l.startsWith("stage:")));
  check(`${loop}: Retries line shows final_review_fix_rounds=3/3 (never 4/3)`,
    report.includes("final_review_fix_rounds=3/3") && !report.includes("final_review_fix_rounds=4/3"),
    report.split("\n").find((l) => l.startsWith("Retries:")));
  check(`${loop}: final gate fix keeps its gate-failed heading and review fixes reach Fix round 3 of 3 (never 4 of 3)`,
    report.includes("Fix round 1 of 3 — final gate failed (npm run build)")
    && report.includes("Fix round 3 of 3 — final review findings")
    && !report.includes("Fix round 4 of 3"),
    report);

  // Completed variant: header must show (fix rounds 3 of 3), never (fix rounds 4 of 3)
  const completedRuns = [
    ...runs.slice(0, -1),
    { ...runs[runs.length - 1], status: "completed", duration_ms: 60000 },
    { id: "716-code_reviewer", role: "code_reviewer", status: "completed", decision: "PASS", taskRef: `final-review-${loop}`, started_at: at(1, 40), duration_ms: 60000 },
  ];
  const passedModel = buildReportModel({ state: { ...state, phase: "complete" }, runs: completedRuns, events, phases, policy: { final_review_fix_rounds: 3 }, now: at(1, 41) });
  const passedReport = renderReport(passedModel, { stamp: "2026-12-24 01:41:00" });
  check(`${loop}: PASSED header shows (fix rounds 3 of 3)`,
    passedReport.includes("(fix rounds 3 of 3)") && !passedReport.includes("4 of 3"),
    passedReport.split("\n").find((l) => l.includes("FINAL REVIEW STAGE")));
}

// ── 3. Over-limit label formatting when used > limit (with and without reset) ──
{
  const runs = [
    ...phaseRuns,
    { id: "10-code_reviewer", role: "code_reviewer", status: "completed", decision: "FAIL", taskRef: "final-review-standalone", started_at: at(1, 10), duration_ms: 1000, findings: ["a"] },
    { id: "11-implementer", role: "implementer", status: "completed", taskRef: "final-fix-standalone-round-1", started_at: at(1, 12), duration_ms: 1000 },
    { id: "12-code_reviewer", role: "code_reviewer", status: "completed", decision: "FAIL", taskRef: "final-review-standalone", started_at: at(1, 14), duration_ms: 1000, findings: ["b"] },
    { id: "13-implementer", role: "implementer", status: "completed", taskRef: "final-fix-standalone-round-2", started_at: at(1, 16), duration_ms: 1000 },
    { id: "14-code_reviewer", role: "code_reviewer", status: "completed", decision: "FAIL", taskRef: "final-review-standalone", started_at: at(1, 18), duration_ms: 1000, findings: ["c"] },
    { id: "15-implementer", role: "implementer", status: "running", taskRef: "final-fix-standalone-round-3", started_at: at(1, 20) },
  ];
  const state = { mission: "016-over", phase: "final_review", step: "final_review", phaseIndex: 0, planningDetection: { framework: "standalone" } };
  const noResetReport = renderReport(buildReportModel({ state, runs, events: [], phases, policy: { final_review_fix_rounds: 2 }, now: at(1, 21) }), { stamp: "2026-12-24 01:21:00" });
  assert.ok(!noResetReport.includes("3 of 2") && !noResetReport.includes("3/2"), "never prints 3 of 2 or 3/2");
  check("over-limit without reset labels limit clearly",
    noResetReport.includes("FINAL REVIEW · fix round 3 (limit 2)")
    && noResetReport.includes("final_review_fix_rounds=3 (limit 2)")
    && noResetReport.includes("Fix round 3 (limit 2) — final review findings"),
    noResetReport);

  const resetEvents = [{ type: "operator", reason: "reset", scope: "continuation", contScope: "final:standalone", live: false, at: at(1, 19) }];
  const afterResetReport = renderReport(buildReportModel({ state, runs, events: resetEvents, phases, policy: { final_review_fix_rounds: 2 }, now: at(1, 21) }), { stamp: "2026-12-24 01:21:00" });
  check("over-limit after reset labels (limit 2, after reset)",
    afterResetReport.includes("FINAL REVIEW · fix round 3 (limit 2, after reset)")
    && afterResetReport.includes("final_review_fix_rounds=3 (limit 2, after reset)")
    && afterResetReport.includes("Fix round 3 (limit 2, after reset) — final review findings"),
    afterResetReport);
}

console.log(`\n${passed} passed`);
