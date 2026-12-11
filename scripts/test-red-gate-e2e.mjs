#!/usr/bin/env node
// Backlog #6 E2E tests for BOTH standalone and SpecKit loops:
// 1. Isolated red test -> type-check & lint still run -> one verifier with gate
//    findings + independent findings in one FAIL -> implementer receives both ->
//    code review -> gate -> verifier PASS -> mission completes.
// 2. Blocking type-check failure (after vitest failure) -> NO verifier run on
//    attempt 1 -> findings reach implementer -> green attempt 2 -> verifier PASS.
// 3. Blocking lint failure -> NO verifier run on attempt 1 -> findings reach
//    implementer -> green attempt 2 -> verifier PASS.
// 4. Blocking app-server start failure -> NO verifier run -> findings reach
//    implementer -> tasks never ticked on red gate.
import fs from "node:fs";
import path from "node:path";
import {
  makeFixtureRepo,
  makeFixtureBin,
  makeSpecKitPhaseFixture,
  setScenario,
  writeConfig,
  runAutopilot,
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

function missionDirOf(repo) {
  const root = path.join(repo, ".autopilot", "missions");
  if (!fs.existsSync(root)) return null;
  const dirs = fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory()).sort();
  return dirs.length ? path.join(root, dirs[dirs.length - 1]) : null;
}

function enableImplementerPromptRecording(repo) {
  const dir = path.join(repo, ".autopilot");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".autopilot-test-record-impl-prompts"), "1\n");
}

function readImplementerPrompts(repo) {
  const dir = path.join(repo, ".autopilot");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => /^\.autopilot-test-impl-prompt-\d+\.txt$/.test(f))
    .sort((a, b) => {
      const na = Number(/(\d+)/.exec(a)?.[1] || 0);
      const nb = Number(/(\d+)/.exec(b)?.[1] || 0);
      return na - nb;
    })
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
}

function readReports(repo) {
  const mdir = missionDirOf(repo);
  if (!mdir) return { report: "", watch: "" };
  const rPath = path.join(mdir, "REPORT.md");
  const wPath = path.join(mdir, "WATCH-REPORT.md");
  return {
    report: fs.existsSync(rPath) ? fs.readFileSync(rPath, "utf8") : "",
    watch: fs.existsSync(wPath) ? fs.readFileSync(wPath, "utf8") : "",
  };
}

function addAppServerToConfig(repo, startCommand) {
  const cfgPath = path.join(repo, ".autopilot", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.gates = cfg.gates || {};
  cfg.gates.app_server = {
    start_command: startCommand,
    ready_url: "/health",
    ready_timeout_ms: 2000,
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}

const VITEST_ISOLATED_CMD =
  'ATTEMPT=$(cat .autopilot/.autopilot-test-attempt 2>/dev/null || echo 0); ' +
  'if [ "$ATTEMPT" -le 1 ]; then ' +
  'printf " ❯ feature.test.mjs (1 test | 1 failed) 5ms\\n FAIL  feature.test.mjs > suite > check 1\\nAssertionError: expected 1 to be 2\\n Test Files  1 failed | 2 passed (3)\\n Tests  1 failed | 10 passed (11)\\n"; ' +
  'exit 1; else printf " Test Files  3 passed (3)\\n Tests  11 passed (11)\\n"; exit 0; fi # vitest';

const TYPECHECK_PASS_CMD = 'echo "typecheck-ran" >> .autopilot/.gate-seq.log; echo "tsc ok" # tsc';
const LINT_PASS_CMD = 'echo "lint-ran" >> .autopilot/.gate-seq.log; echo "eslint ok" # eslint';

const TYPECHECK_FAIL_ONCE_CMD =
  'ATTEMPT=$(cat .autopilot/.autopilot-test-attempt 2>/dev/null || echo 0); ' +
  'echo "typecheck-ran" >> .autopilot/.gate-seq.log; ' +
  'if [ "$ATTEMPT" -le 1 ]; then echo "src/app.ts(5,2): error TS2339: Property x does not exist"; exit 2; else echo "tsc ok"; exit 0; fi # tsc';

const LINT_FAIL_ONCE_CMD =
  'ATTEMPT=$(cat .autopilot/.autopilot-test-attempt 2>/dev/null || echo 0); ' +
  'echo "lint-ran" >> .autopilot/.gate-seq.log; ' +
  'if [ "$ATTEMPT" -le 1 ]; then echo "src/app.ts:1:1 error no-unused-vars"; exit 1; else echo "eslint ok"; exit 0; fi # eslint';

const VITEST_PASS_CMD = 'printf " Test Files  3 passed (3)\\n Tests  11 passed (11)\\n" # vitest';

for (const framework of ["standalone", "speckit"]) {
  // ── 1. ISOLATED red test: type-check & lint still run, verifier runs ONCE with
  //       gate + independent findings, implementer gets both in one fix cycle ──
  {
    const repo = makeFixtureRepo(`rg6-iso-${framework}`);
    const binDir = makeFixtureBin(`rg6-iso-${framework}`);
    try {
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: [VITEST_ISOLATED_CMD, TYPECHECK_PASS_CMD, LINT_PASS_CMD],
        baselineCheck: false,
        networkIsolation: false,
      });
      setScenario(repo, "red_gate_isolated");
      enableImplementerPromptRecording(repo);
      const run = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 120000 });
      check(`${framework}/isolated: mission completed (exit 0)`, run.status === 0, { status: run.status, stderr: (run.stderr || "").slice(-400) });

      const events = readObservedEvents(repo);
      const verifiers = events.filter((e) => e.role === "verifier");
      const implementers = events.filter((e) => e.role === "implementer");
      check(`${framework}/isolated: verifier ran twice (isolated FAIL then green PASS)`, verifiers.length === 2, { count: verifiers.length });
      check(`${framework}/isolated: implementer ran at least twice`, implementers.length >= 2, { count: implementers.length });

      const seqLogPath = path.join(repo, ".autopilot", ".gate-seq.log");
      const seqLog = fs.existsSync(seqLogPath) ? fs.readFileSync(seqLogPath, "utf8") : "";
      check(`${framework}/isolated: type-check ran after vitest failure`, seqLog.includes("typecheck-ran"), seqLog);
      check(`${framework}/isolated: lint ran after vitest failure`, seqLog.includes("lint-ran"), seqLog);

      const v1 = verifiers[0] ? JSON.parse(fs.readFileSync(verifiers[0].file, "utf8")) : null;
      const v2 = verifiers[1] ? JSON.parse(fs.readFileSync(verifiers[1].file, "utf8")) : null;
      check(`${framework}/isolated: round-1 verifier returned FAIL`, v1?.review?.decision === "FAIL", v1?.review);
      check(`${framework}/isolated: round-2 verifier returned PASS`, v2?.review?.decision === "PASS", v2?.review);

      const implPrompts = readImplementerPrompts(repo);
      const retryPrompt = implPrompts[implPrompts.length - 1] || "";
      check(`${framework}/isolated: recorded at least 2 implementer prompts`, implPrompts.length >= 2, { count: implPrompts.length });
      check(`${framework}/isolated: implementer retry received gate finding`, retryPrompt.includes("feature.test.mjs"), retryPrompt.slice(-500));
      check(`${framework}/isolated: implementer retry received independent finding`, retryPrompt.includes("Independent gap: missing empty-state guard"), retryPrompt.slice(-500));

      const { report, watch } = readReports(repo);
      check(`${framework}/isolated: REPORT.md shows continued (isolated)`, report.includes("GATE FAIL — verification continued (isolated)"), report.slice(-400));
      check(`${framework}/isolated: WATCH-REPORT.md shows continued (isolated)`, watch.includes("GATE FAIL — verification continued (isolated)"), watch.slice(-400));
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── 2. BLOCKING type-check failure (after vitest failure): NO verifier on attempt 1 ──
  {
    const repo = makeFixtureRepo(`rg6-tsc-${framework}`);
    const binDir = makeFixtureBin(`rg6-tsc-${framework}`);
    try {
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: [VITEST_ISOLATED_CMD, TYPECHECK_FAIL_ONCE_CMD, LINT_PASS_CMD],
        baselineCheck: false,
        networkIsolation: false,
      });
      setScenario(repo, "success");
      enableImplementerPromptRecording(repo);
      const run = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 120000 });
      check(`${framework}/blocking-tsc: mission completed on attempt 2`, run.status === 0, { status: run.status, stderr: (run.stderr || "").slice(-400) });

      const events = readObservedEvents(repo);
      const verifiers = events.filter((e) => e.role === "verifier");
      check(`${framework}/blocking-tsc: verifier skipped on attempt 1 (1 total run)`, verifiers.length === 1, { count: verifiers.length });

      const seqLogPath = path.join(repo, ".autopilot", ".gate-seq.log");
      const seqLog = fs.existsSync(seqLogPath) ? fs.readFileSync(seqLogPath, "utf8") : "";
      check(`${framework}/blocking-tsc: type-check and lint ran after vitest failure`, seqLog.includes("typecheck-ran") && seqLog.includes("lint-ran"), seqLog);

      const implPrompts = readImplementerPrompts(repo);
      const retryPrompt = implPrompts[implPrompts.length - 1] || "";
      check(`${framework}/blocking-tsc: implementer retry received type-check finding`, retryPrompt.includes("TS2339") || retryPrompt.includes("type-check"), retryPrompt.slice(-500));

      const { report, watch } = readReports(repo);
      check(`${framework}/blocking-tsc: REPORT.md shows skipped (blocking: type-check)`, report.includes("GATE FAIL — verification skipped (blocking: type-check)"), report.slice(-400));
      check(`${framework}/blocking-tsc: WATCH-REPORT.md shows skipped (blocking: type-check)`, watch.includes("GATE FAIL — verification skipped (blocking: type-check)"), watch.slice(-400));
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── 3. BLOCKING lint failure: NO verifier on attempt 1 ──
  {
    const repo = makeFixtureRepo(`rg6-lint-${framework}`);
    const binDir = makeFixtureBin(`rg6-lint-${framework}`);
    try {
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: [VITEST_PASS_CMD, LINT_FAIL_ONCE_CMD],
        baselineCheck: false,
        networkIsolation: false,
      });
      setScenario(repo, "success");
      enableImplementerPromptRecording(repo);
      const run = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 120000 });
      check(`${framework}/blocking-lint: mission completed on attempt 2`, run.status === 0, { status: run.status, stderr: (run.stderr || "").slice(-400) });

      const events = readObservedEvents(repo);
      const verifiers = events.filter((e) => e.role === "verifier");
      check(`${framework}/blocking-lint: verifier skipped on attempt 1 (1 total run)`, verifiers.length === 1, { count: verifiers.length });

      const implPrompts = readImplementerPrompts(repo);
      const retryPrompt = implPrompts[implPrompts.length - 1] || "";
      check(`${framework}/blocking-lint: implementer retry received lint finding`, retryPrompt.includes("no-unused-vars") || retryPrompt.includes("lint"), retryPrompt.slice(-500));

      const { report, watch } = readReports(repo);
      check(`${framework}/blocking-lint: REPORT.md shows skipped (blocking: lint)`, report.includes("GATE FAIL — verification skipped (blocking: lint)"), report.slice(-400));
      check(`${framework}/blocking-lint: WATCH-REPORT.md shows skipped (blocking: lint)`, watch.includes("GATE FAIL — verification skipped (blocking: lint)"), watch.slice(-400));
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── 4. BLOCKING app-server start failure (infrastructure): NO verifier run, NO implementer retry, infra escalation recorded, tasks never ticked ──
  {
    const repo = makeFixtureRepo(`rg6-app-${framework}`);
    const binDir = makeFixtureBin(`rg6-app-${framework}`);
    try {
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: [VITEST_PASS_CMD],
        baselineCheck: false,
        networkIsolation: false,
        failureBudgets: { infrastructureRetryBudget: 2 },
      });
      addAppServerToConfig(repo, "echo 'EADDRINUSE: port busy' >&2; exit 1");
      setScenario(repo, "success");
      enableImplementerPromptRecording(repo);
      const run = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 120000 });
      const runDiag = { status: run.status, stdout: (run.stdout || "").slice(-500), stderr: (run.stderr || "").slice(-500) };
      check(`${framework}/blocking-app-server: mission did not pass on persistent app-server start failure`, run.status !== 0, runDiag);

      const events = readObservedEvents(repo);
      const verifiers = events.filter((e) => e.role === "verifier");
      const implementers = events.filter((e) => e.role === "implementer");
      check(`${framework}/blocking-app-server: verifier never ran (0 runs)`, verifiers.length === 0, { count: verifiers.length, ...runDiag });
      check(`${framework}/blocking-app-server: no implementer retry (1 initial run only)`, implementers.length === 1, { count: implementers.length, ...runDiag });

      const statePath = path.join(repo, ".autopilot", "state.json");
      const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
      const infraSteps = new Set(["infrastructureRetryBudget_exhausted", "identical_infrastructure_retries"]);
      check(
        `${framework}/blocking-app-server: existing infrastructure escalation/step recorded`,
        state.phase === "escalated" && infraSteps.has(state.step) && state.lastFailure?.domain === "infrastructure" && state.lastFailure?.class === "SERVER_UNAVAILABLE",
        { phase: state.phase, step: state.step, lastFailure: state.lastFailure, ...runDiag },
      );

      const { report, watch } = readReports(repo);
      check(`${framework}/blocking-app-server: REPORT.md shows skipped (blocking: app-server-start)`, report.includes("GATE FAIL — verification skipped (blocking: app-server-start)"), { report: report.slice(-400), ...runDiag });
      check(`${framework}/blocking-app-server: WATCH-REPORT.md shows skipped (blocking: app-server-start)`, watch.includes("GATE FAIL — verification skipped (blocking: app-server-start)"), { watch: watch.slice(-400), ...runDiag });

      const mdir = missionDirOf(repo);
      const tasksFile = framework === "speckit"
        ? path.join(repo, "specs", "001-fixture-feature", "tasks.md")
        : (mdir ? path.join(mdir, "TASKS.md") : null);
      if (tasksFile && fs.existsSync(tasksFile)) {
        const tasksText = fs.readFileSync(tasksFile, "utf8");
        check(`${framework}/blocking-app-server: tasks remained unchecked on red gate`, !/^\s*-\s*\[x\]/im.test(tasksText), tasksText);
      }
    } finally {
      cleanup(repo, binDir);
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed.`);
process.exit(failed === 0 ? 0 : 1);
