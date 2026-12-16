#!/usr/bin/env node
// Backlog #4: standalone spec-stage continuation scopes
// (`task:standalone:spec:planner` and `task:standalone:spec:plan_reviewer`)
// must be listed in PLANNING_CONTINUATION_SCOPES so clearPlanningContinuationScope
// resets them after each verdict / uncapped completion between review rounds.
import fs from "node:fs";
import path from "node:path";
import {
  PLANNING_CONTINUATION_SCOPES,
  isPlanningContinuationScope,
  hasSpentPlanningContinuations,
  clearPlanningContinuationScope,
  clearPlanningContinuations,
  handlePlanningContinuation,
} from "./planning-continuation.mjs";
import {
  continuationBudgetKey,
  backstopLedgerKey,
  readRolloverDeadEnds,
} from "./per-task-budget.mjs";
import {
  makeFixtureRepo,
  makeFixtureBin,
  writeConfig,
  runAutopilot,
  readObservedEvents,
  cleanup,
} from "./test-fixtures/workflow-order-harness.mjs";

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS ${name}`);
    return;
  }
  failures += 1;
  console.error(`FAIL ${name}${detail === undefined ? "" : ` :: ${JSON.stringify(detail)}`}`);
}

const SPEC_PLANNER_SCOPE = "task:standalone:spec:planner";
const SPEC_REVIEWER_SCOPE = "task:standalone:spec:plan_reviewer";

// ---- 1. Unit tests: spec scopes in PLANNING_CONTINUATION_SCOPES + clearPlanningContinuationScope ----
{
  check(
    "unit: PLANNING_CONTINUATION_SCOPES includes standalone spec planner & plan_reviewer",
    PLANNING_CONTINUATION_SCOPES.includes(SPEC_PLANNER_SCOPE)
      && PLANNING_CONTINUATION_SCOPES.includes(SPEC_REVIEWER_SCOPE)
      && isPlanningContinuationScope(SPEC_PLANNER_SCOPE)
      && isPlanningContinuationScope(SPEC_REVIEWER_SCOPE),
    PLANNING_CONTINUATION_SCOPES
  );

  const otherPlanningScope = "task:standalone:planning:plan_reviewer";
  const implScope = "task:standalone:phase-0:T0";
  const s = {
    continuationBudgets: {
      [continuationBudgetKey(SPEC_PLANNER_SCOPE)]: 1,
      [continuationBudgetKey(SPEC_REVIEWER_SCOPE)]: 2,
      [continuationBudgetKey(otherPlanningScope)]: 1,
      [continuationBudgetKey(implScope)]: 4,
    },
    noProgressGenerations: {
      [continuationBudgetKey(SPEC_PLANNER_SCOPE)]: 1,
      [continuationBudgetKey(implScope)]: 2,
    },
    rolloverDeadEnds: {
      [continuationBudgetKey(SPEC_PLANNER_SCOPE)]: [{ generation: 1, reason: "turns" }],
      [continuationBudgetKey(SPEC_REVIEWER_SCOPE)]: [{ generation: 1, reason: "turns" }],
      [continuationBudgetKey(implScope)]: [{ generation: 1, reason: "turns" }],
    },
    planningProgressDigests: {
      [SPEC_PLANNER_SCOPE]: "digest-spec-planner",
      [SPEC_REVIEWER_SCOPE]: "digest-spec-reviewer",
    },
    planReviewCappedNoVerdict: {
      [SPEC_REVIEWER_SCOPE]: 1,
      [otherPlanningScope]: 1,
    },
    backstopFirings: {
      [backstopLedgerKey(SPEC_PLANNER_SCOPE)]: [{ generation: 1 }],
      [backstopLedgerKey(SPEC_REVIEWER_SCOPE)]: [{ generation: 1 }],
    },
    lastContinuation: { key: continuationBudgetKey(SPEC_REVIEWER_SCOPE), scope: SPEC_REVIEWER_SCOPE, taskId: null },
    failureBudgets: { "task:standalone:phase-0:T0": 1 },
  };

  check("unit: hasSpentPlanningContinuations true with spec scopes", hasSpentPlanningContinuations(s) === true);

  const droppedPlanner = clearPlanningContinuationScope(s, SPEC_PLANNER_SCOPE);
  check("unit: clearPlanningContinuationScope clears spec planner entries (5)", droppedPlanner === 5, droppedPlanner);
  check("unit: spec planner keys deleted, spec reviewer & other scopes intact",
    !(continuationBudgetKey(SPEC_PLANNER_SCOPE) in s.continuationBudgets)
      && !(continuationBudgetKey(SPEC_PLANNER_SCOPE) in s.noProgressGenerations)
      && !(continuationBudgetKey(SPEC_PLANNER_SCOPE) in s.rolloverDeadEnds)
      && !(SPEC_PLANNER_SCOPE in s.planningProgressDigests)
      && !(backstopLedgerKey(SPEC_PLANNER_SCOPE) in s.backstopFirings)
      && s.continuationBudgets[continuationBudgetKey(SPEC_REVIEWER_SCOPE)] === 2
      && s.continuationBudgets[continuationBudgetKey(otherPlanningScope)] === 1
      && s.continuationBudgets[continuationBudgetKey(implScope)] === 4,
    s
  );
  check("unit: second clear of spec planner returns 0", clearPlanningContinuationScope(s, SPEC_PLANNER_SCOPE) === 0);

  const droppedReviewer = clearPlanningContinuationScope(s, SPEC_REVIEWER_SCOPE);
  check("unit: clearPlanningContinuationScope clears spec plan_reviewer entries (6)", droppedReviewer === 6, droppedReviewer);
  check("unit: spec plan_reviewer keys deleted, other planning + implementer + failureBudgets survive",
    !(continuationBudgetKey(SPEC_REVIEWER_SCOPE) in s.continuationBudgets)
      && !(continuationBudgetKey(SPEC_REVIEWER_SCOPE) in s.rolloverDeadEnds)
      && !(SPEC_REVIEWER_SCOPE in s.planningProgressDigests)
      && !(SPEC_REVIEWER_SCOPE in s.planReviewCappedNoVerdict)
      && !(backstopLedgerKey(SPEC_REVIEWER_SCOPE) in s.backstopFirings)
      && s.lastContinuation === undefined
      && s.continuationBudgets[continuationBudgetKey(otherPlanningScope)] === 1
      && s.planReviewCappedNoVerdict[otherPlanningScope] === 1
      && s.continuationBudgets[continuationBudgetKey(implScope)] === 4
      && s.failureBudgets["task:standalone:phase-0:T0"] === 1,
    s
  );

  const sOnlySpec = {
    continuationBudgets: { [continuationBudgetKey(SPEC_REVIEWER_SCOPE)]: 3 },
  };
  check("unit: hasSpentPlanningContinuations true when only spec reviewer budget spent", hasSpentPlanningContinuations(sOnlySpec) === true);
  check("unit: clearPlanningContinuations clears spec-only state", clearPlanningContinuations(sOnlySpec) === 1 && hasSpentPlanningContinuations(sOnlySpec) === false);
}

// ---- 2. Unit simulation: two spec review rounds, each capped once then cleared on verdict ----
{
  const s = {};
  const policy = { caps: { plan_reviewer: { max_turns: 30, extra_sessions: 4 } } };
  const cap = { capped: { type: "turns", used: 31, limit: 30 } };
  const budgetKey = continuationBudgetKey(SPEC_REVIEWER_SCOPE);

  const r1 = handlePlanningContinuation(s, "plan_reviewer", cap, SPEC_REVIEWER_SCOPE, policy, "capped");
  check("sim round 1: cap consumes session 1 of 4 extra (logs session 2 of 5)",
    r1.allowed === true && r1.used === 1 && r1.limit === 4 && s.continuationBudgets?.[budgetKey] === 1,
    { r1, budgets: s.continuationBudgets });

  const clearedR1 = clearPlanningContinuationScope(s, SPEC_REVIEWER_SCOPE);
  check("sim round 1: verdict clears budget key and dead ends",
    clearedR1 >= 2 && !(budgetKey in (s.continuationBudgets || {})) && readRolloverDeadEnds(s, SPEC_REVIEWER_SCOPE).length === 0,
    { clearedR1, s });

  const r2 = handlePlanningContinuation(s, "plan_reviewer", cap, SPEC_REVIEWER_SCOPE, policy, "capped");
  check("sim round 2: cap restarts at used=1 (logs session 2 of 5 again)",
    r2.allowed === true && r2.used === 1 && r2.limit === 4 && s.continuationBudgets?.[budgetKey] === 1,
    { r2, budgets: s.continuationBudgets });

  const clearedR2 = clearPlanningContinuationScope(s, SPEC_REVIEWER_SCOPE);
  check("sim round 2: verdict clears budget key again",
    clearedR2 >= 2 && !(budgetKey in (s.continuationBudgets || {})) && readRolloverDeadEnds(s, SPEC_REVIEWER_SCOPE).length === 0,
    { clearedR2, s });
}

// ---- 3. Subprocess e2e: two standalone spec review rounds, each capped once then verdict ----
{
  const ADAPTER_SOURCE = `
import fs from "node:fs";

const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write("fake-spec-cap 1.0.0\\n"); process.exit(0); }
if (args.includes("--help")) {
  process.stdout.write("Usage: opencode [command]\\n  run [message..]\\n    -m, --model <model>\\n    --variant <level>\\n    --agent <agent>\\n");
  process.exit(0);
}
if (args[0] === "models") { process.stdout.write("opencode/fake-cap-model\\n"); process.exit(0); }

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { data += c; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function emit(obj) {
  if (!("session_id" in obj)) obj.session_id = "fixture-spec-cap-session";
  process.stdout.write(JSON.stringify(obj) + "\\n");
}
const tiny = { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } };
async function spinToCap(turns = 50) {
  emit({ type: "step_start", part: { type: "step-start" } });
  for (let i = 0; i < turns; i++) {
    emit({ type: "step_finish", part: { type: "step-finish", tokens: tiny } });
    await sleep(80);
  }
}

const prompt = (await readStdin()) + " " + args.join(" ");

if (prompt.includes("Write your hand-off note NOW")) {
  const m = /Write your hand-off note NOW to (\\S+)/.exec(prompt);
  if (m) {
    const p = m[1].replace(/[.,;:]+$/, "");
    fs.mkdirSync(p.split("/").slice(0, -1).join("/") || ".", { recursive: true });
    fs.writeFileSync(p, "1. Done — partial.\\n2. Found — checked first section.\\n3. Next — continue.\\n4. Dead ends — none.\\n");
  }
  emit({ type: "step_start", part: { type: "step-start" } });
  emit({ type: "step_finish", part: { type: "step-finish", tokens: tiny } });
  await sleep(60);
  emit({ type: "text", part: { type: "text", text: "wrap-up note written" } });
  process.exit(0);
}

const gen2 = prompt.includes("Prior dead ends (continuation context")
  || prompt.includes("Prior planner handoff note (continuation context")
  || prompt.includes("Prior reviewer handoff note (continuation context");

if (prompt.includes("Write the feature specification for this request")) {
  if (!gen2) {
    await spinToCap(50);
  } else {
    const specMatch = /Write the feature specification for this request to exactly: (\\S+)/.exec(prompt);
    const codemapMatch = /Write the code map to exactly: (\\S+)/.exec(prompt);
    if (specMatch) {
      const p = specMatch[1].replace(/[.,;:]+$/, "");
      fs.mkdirSync(p.split("/").slice(0, -1).join("/") || ".", { recursive: true });
      fs.writeFileSync(p, "# Spec\\n\\n## Requirements\\n\\n- **FR-001**: System MUST perform the fixture task.\\n");
    }
    if (codemapMatch) {
      const p = codemapMatch[1].replace(/[.,;:]+$/, "");
      fs.mkdirSync(p.split("/").slice(0, -1).join("/") || ".", { recursive: true });
      fs.writeFileSync(p, "# Codemap\\n\\n- README.md\\n");
    }
    emit({ type: "text", part: { type: "text", text: "spec planner complete" } });
  }
} else if (prompt.includes("Review the feature specification before planning starts")) {
  if (!gen2) {
    await spinToCap(55);
  } else if (prompt.includes("Prior findings to re-check:")) {
    emit({ type: "text", part: { type: "text", text: 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}' } });
  } else {
    emit({ type: "text", part: { type: "text", text: 'AUTOPILOT_REVIEW={"decision":"FAIL","findings":[{"location":"SPEC.md FR-001","problem":"Needs measurable detail","correction":"Add acceptance metric"}]}' } });
  }
} else if (prompt.includes("Create or continue an implementation plan")) {
  const planMatch = /Write the narrative plan to exactly: (\\S+)/.exec(prompt);
  const tasksMatch = /Write the phased checklist to exactly: (\\S+)/.exec(prompt);
  if (planMatch) {
    const p = planMatch[1].replace(/[.,;:]+$/, "");
    fs.mkdirSync(p.split("/").slice(0, -1).join("/") || ".", { recursive: true });
    fs.writeFileSync(p, "# Plan\\n\\nObjective: fixture.\\n");
  }
  if (tasksMatch) {
    const p = tasksMatch[1].replace(/[.,;:]+$/, "");
    fs.mkdirSync(p.split("/").slice(0, -1).join("/") || ".", { recursive: true });
    fs.writeFileSync(p, "## Phase 1: General\\n\\n- [ ] **1.1** Fixture task (FR-001) — accept: done ; verify: none\\n");
  }
  emit({ type: "text", part: { type: "text", text: "plan complete" } });
} else if (prompt.includes("Review the standalone Autopilot plan")) {
  emit({ type: "text", part: { type: "text", text: 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}' } });
} else {
  emit({ type: "text", part: { type: "text", text: 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}' } });
}
`;

  const repo = makeFixtureRepo("backlog4-spec-cont-reset");
  const binDir = makeFixtureBin("backlog4-spec-cont-reset");
  try {
    const fixtureB64 = Buffer.from(ADAPTER_SOURCE, "utf8").toString("base64");
    const runnerPosix = `await import("data:text/javascript;base64,"+process.env.FIXTURE_B64)`;
    const runnerWin = `await import('data:text/javascript;base64,'+process.env.FIXTURE_B64)`;
    if (process.platform === "win32") {
      fs.writeFileSync(
        path.join(binDir, "opencode.cmd"),
        `@echo off\r\nset "FIXTURE_B64=${fixtureB64}"\r\n"${process.execPath}" --input-type=module -e "${runnerWin}" opencode %*\r\nexit /b %errorlevel%\r\n`
      );
    } else {
      const shim = path.join(binDir, "opencode");
      fs.writeFileSync(
        shim,
        `#!/bin/sh\nFIXTURE_B64='${fixtureB64}'\nexport FIXTURE_B64\nexec "${process.execPath}" --input-type=module -e '${runnerPosix}' opencode "$@"\n`
      );
      fs.chmodSync(shim, 0o755);
    }

    writeConfig(repo, { planningFramework: "standalone", maxPlanRevisions: 2 });
    const configPath = path.join(repo, ".autopilot", "config.json");
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    config.workflow.standaloneSpec = true;
    config.workflow.standalone_spec = true;
    config.roles.planner.adapter = "opencode";
    config.roles.plan_reviewer.adapter = "opencode";
    config.policy = {
      ...config.policy,
      max_spec_revisions: 3,
      per_task_timeout_ms: 60000,
      per_task_max_turns: 30,
      caps: {
        planner: { max_turns: 30, max_tokens: 200000, extra_sessions: 2 },
        plan_reviewer: { max_turns: 30, max_tokens: 150000, extra_sessions: 4 },
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

    const run = runAutopilot(repo, binDir, {
      request: "spec continuation reset probe",
      stage: "planning",
      timeoutMs: process.platform === "win32" ? 240000 : 180000,
    });
    const output = `${run.stdout}\n${run.stderr}`;
    const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
    const events = readObservedEvents(repo);
    const runMeta = events.map((e) => {
      const dir = path.dirname(e.file);
      const status = fs.existsSync(path.join(dir, "status.json"))
        ? JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"))
        : null;
      const result = fs.existsSync(path.join(dir, "result.json"))
        ? JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8"))
        : null;
      return { role: e.role, wrapUp: Boolean(e.wrapUp), status, result };
    });

    const specPlannerRuns = runMeta.filter((m) => !m.wrapUp && m.status?.taskRef === "standalone-spec-planner");
    const specReviewerRuns = runMeta.filter((m) => !m.wrapUp && m.status?.taskRef === "standalone-spec-plan_reviewer");
    const specReviewerLogMatches = output.match(/Standalone spec review hit the turns cap \([^)]+\); continuing as session 2 of 5\./g) || [];
    const specPlannerLogMatches = output.match(/Standalone spec planner hit the turns cap \([^)]+\); continuing as session 2 of 3\./g) || [];

    check(
      "e2e: planning stage completes cleanly with standaloneSpecReview.approved === true",
      run.status === 0 && state.phase === "tasks_ready" && state.standaloneSpecReview?.approved === true,
      { status: run.status, phase: state.phase, standaloneSpecReview: state.standaloneSpecReview, tail: output.slice(-800) }
    );
    check(
      "e2e: spec planner ran 2 rounds (capped + completed each = 4 runs) and both rounds logged 'session 2 of 3'",
      specPlannerRuns.length === 4
        && specPlannerLogMatches.length === 2
        && !/Standalone spec planner .*session 3 of 3/.test(output),
      { specPlannerRuns: specPlannerRuns.length, specPlannerLogMatches }
    );
    check(
      "e2e: spec plan_reviewer ran 2 rounds (capped + verdict each = 4 runs), round 1 FAIL then round 2 PASS",
      specReviewerRuns.length === 4
        && specReviewerRuns[0]?.result?.status === "capped"
        && specReviewerRuns[1]?.result?.review?.decision === "FAIL"
        && specReviewerRuns[2]?.result?.status === "capped"
        && specReviewerRuns[3]?.result?.review?.decision === "PASS",
      specReviewerRuns.map((r) => ({ status: r.result?.status, decision: r.result?.review?.decision }))
    );
    check(
      "e2e: BOTH spec review rounds logged 'continuing as session 2 of 5' and NEVER 'session 3 of 5'",
      specReviewerLogMatches.length === 2 && !/Standalone spec review .*session 3 of 5/.test(output),
      { specReviewerLogMatches, tail: output.slice(-800) }
    );
    check(
      "e2e: spec continuation budget keys cleared after verdict (absent from state.json continuationBudgets)",
      !state.continuationBudgets
        || (!(`continuationAllowance:${SPEC_PLANNER_SCOPE}` in state.continuationBudgets)
          && !(`continuationAllowance:${SPEC_REVIEWER_SCOPE}` in state.continuationBudgets)),
      state.continuationBudgets
    );
  } finally {
    cleanup(repo, binDir);
  }
}

if (failures) {
  console.error(`${failures} test-backlog-4-spec-continuation-reset check(s) failed.`);
  process.exit(1);
}
console.log("test-backlog-4-spec-continuation-reset: ALL CHECKS PASSED");
