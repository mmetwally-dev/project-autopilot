#!/usr/bin/env node
// Precheck failures have their own bounded phase budget; review and verification
// failures retain their existing independent budgets.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  enforceAttemptFailureForTests,
  enforceReviewOrVerifierAttemptFailureForTests,
  noteBudgetEscalationTriggerForTests,
} from "./autopilot.mjs";
import { failure } from "./failure-contract.mjs";
import { validateNewConfig } from "./config-validation.mjs";
import { DEFAULTS, toRuntimeConfig, toNewLayoutConfig } from "./config-layout.mjs";
import { resetOperatorEvent } from "./run-history.mjs";
import { budgetEscalationModel } from "./escalation-model.mjs";
import { buildBudgetEntries, buildReportModel, renderPipelineState } from "./watch-report.mjs";
import { createCheckpoint, decideTransition } from "./phase-stage-checkpoint.mjs";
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

const here = path.dirname(fileURLToPath(import.meta.url));
const RUN_TIMEOUT_MS = 180000;

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS ${name}`);
    passed += 1;
  } else {
    console.error(`FAIL ${name}${detail !== undefined ? ` :: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
    failed += 1;
  }
}

function readState(repo) {
  return JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout || "").trim()}`);
}

function makePatchedFixtureBin(prefix) {
  const binDir = makeFixtureBin(prefix);
  if (process.platform === "win32") return binDir;
  const cursorAgentPath = path.join(binDir, "cursor-agent");
  let src = fs.readFileSync(cursorAgentPath, "utf8");

  const implTarget = [
    "      *)",
    "        if printf '%s\\n' \"$PROMPT\" | grep -q '## Unlinked Gate Failures To Fix'; then",
  ].join("\n");
  const implReplacement = [
    "      *)",
    "        if [ -f \"./.autopilot/.autopilot-test-precheck-mode\" ]; then",
    "          mkdir -p src",
    "          printf 'attempt=%s\\n' \"$ATTEMPT\" > src/work.txt",
    "        fi",
    "        if printf '%s\\n' \"$PROMPT\" | grep -q '## Unlinked Gate Failures To Fix'; then",
  ].join("\n");
  assert.ok(src.includes(implTarget), "expected implementer default branch in fake-workflow-adapter.sh");
  src = src.replace(implTarget, implReplacement);

  const verifierTarget = [
    "    else",
    "      review_output PASS \"\"",
    "    fi",
  ].join("\n");
  const verifierReplacement = [
    "    elif [ -f \"./.autopilot/.autopilot-test-precheck-mode\" ] && [ \"$(cat ./.autopilot/.autopilot-test-precheck-mode)\" = \"mixed\" ] && phase_review_call; then",
    "      PATTEMPT=0",
    "      if [ -f \"./.autopilot/.autopilot-test-attempt\" ]; then PATTEMPT=\"$(cat ./.autopilot/.autopilot-test-attempt)\"; fi",
    "      if [ \"$PATTEMPT\" -eq 3 ]; then",
    "        review_output FAIL \"verifier denied attempt 1 (3 findings)\"",
    "      elif [ \"$PATTEMPT\" -eq 5 ]; then",
    "        review_output FAIL \"verifier denied attempt 2 (1 finding)\"",
    "      else",
    "        review_output PASS \"\"",
    "      fi",
    "    else",
    "      review_output PASS \"\"",
    "    fi",
  ].join("\n");
  const verifierIdx = src.lastIndexOf(verifierTarget);
  assert.ok(verifierIdx !== -1, "expected verifier else branch in fake-workflow-adapter.sh");
  src = src.slice(0, verifierIdx) + verifierReplacement + src.slice(verifierIdx + verifierTarget.length);

  fs.writeFileSync(cursorAgentPath, src, "utf8");
  fs.chmodSync(cursorAgentPath, 0o755);
  return binDir;
}

function setupPrecheckRepo(prefix, { framework, mode, failureBudgets = {} }) {
  const repo = makeFixtureRepo(prefix);
  const binDir = makePatchedFixtureBin(prefix);
  if (framework === "speckit") makeSpecKitPhaseFixture(repo);

  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "work.txt"), "initial\n");

  fs.writeFileSync(
    path.join(repo, "scripts", "precheck-check.mjs"),
    [
      'import fs from "node:fs";',
      'const mode = fs.existsSync(".autopilot/.autopilot-test-precheck-mode") ? fs.readFileSync(".autopilot/.autopilot-test-precheck-mode", "utf8").trim() : "";',
      'const attempt = Number((fs.existsSync(".autopilot/.autopilot-test-attempt") ? fs.readFileSync(".autopilot/.autopilot-test-attempt", "utf8") : "0").trim()) || 0;',
      'if (mode === "loop") {',
      '  console.error("src/work.txt(1,1): error TS2322: Type \'string\' is not assignable to type \'number\'.");',
      "  process.exit(2);",
      "}",
      'if (mode === "mixed" && (attempt === 1 || attempt === 4)) {',
      '  console.error(`src/work.txt(1,1): error TS2322: precheck failure on attempt ${attempt}`);',
      "  process.exit(2);",
      "}",
      "process.exit(0);",
      "",
    ].join("\n"),
    "utf8",
  );

  fs.writeFileSync(
    path.join(repo, "scripts", "lint-gate.mjs"),
    [
      'import fs from "node:fs";',
      'const mode = fs.existsSync(".autopilot/.autopilot-test-precheck-mode") ? fs.readFileSync(".autopilot/.autopilot-test-precheck-mode", "utf8").trim() : "";',
      'const attempt = Number((fs.existsSync(".autopilot/.autopilot-test-attempt") ? fs.readFileSync(".autopilot/.autopilot-test-attempt", "utf8") : "0").trim()) || 0;',
      'if (mode === "mixed" && attempt === 2) {',
      '  console.error("src/work.txt:1:1: error lint check failed");',
      "  process.exit(1);",
      "}",
      "process.exit(0);",
      "",
    ].join("\n"),
    "utf8",
  );

  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "add precheck and lint gate fixture scripts"]);

  writeConfig(repo, {
    planningFramework: framework,
    gatesCommands: mode === "mixed" ? ["node scripts/lint-gate.mjs"] : [],
    failureBudgets: {
      implementationFailureBudget: 5,
      verificationFailureBudget: 5,
      ...failureBudgets,
    },
    networkIsolation: false,
    baselineCheck: false,
  });

  const cfgPath = path.join(repo, ".autopilot", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.gates.precheck_commands = ["node scripts/precheck-check.mjs"];
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

  setScenario(repo, "success");
  fs.writeFileSync(path.join(repo, ".autopilot", ".autopilot-test-precheck-mode"), `${mode}\n`);
  git(repo, ["add", "-f", ".autopilot/.autopilot-test-precheck-mode"]);
  git(repo, ["commit", "-q", "-m", `precheck mode: ${mode}`]);

  return { repo, binDir };
}

function readMissionWatchEvents(repo) {
  const missionsRoot = path.join(repo, ".autopilot", "missions");
  if (!fs.existsSync(missionsRoot)) return [];
  const dirs = fs.readdirSync(missionsRoot).filter((d) => fs.statSync(path.join(missionsRoot, d)).isDirectory()).sort();
  if (!dirs.length) return [];
  const eventsPath = path.join(missionsRoot, dirs[dirs.length - 1], "watch-events.jsonl");
  if (!fs.existsSync(eventsPath)) return [];
  return fs.readFileSync(eventsPath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

// Configuration, report, reset history, and escalation model contracts.
{
  check("default precheck budget is 3", DEFAULTS.retries.precheck === 3, DEFAULTS.retries);
  for (const value of [-1, 1.5]) {
    const result = validateNewConfig({retries: {precheck: value}});
    check(`invalid precheck ${value} rejected`, !result.valid && result.errors.some(e => e.includes("retries.precheck")), result.errors);
  }
  const rt = toRuntimeConfig({retries: {precheck: 2}});
  check("precheck layout round trip", rt.policy.failure_budgets.precheckFailureBudget === 2 && toNewLayoutConfig(rt).retries.precheck === 2, rt.policy);
  for (const framework of ["standalone", "speckit"]) {
    const scope = framework === "standalone" ? "standalone:phase-0" : "speckit:Phase 1";
    const key = `precheckFailureBudget:task:${scope}`;
    const state = {phase: "implementing", step: "implement", phaseIndex: 0, failureBudgets: {[key]: 2}, phases: [{name: "Phase 1"}]};
    const cfg = {roles: {implementer: {escalation_model: {adapter: "claude", model: "sonnet"}}}};
    noteBudgetEscalationTriggerForTests(state, cfg, scope, {budget: "precheckFailureBudget", used: 2, limit: 3});
    check(`${framework}: precheck does not trigger model escalation`, !state.budgetEscalations && budgetEscalationModel(state, cfg, scope) === null, state.budgetEscalations);
    const entries = buildBudgetEntries(state, {}, null, {phaseName: "Phase 1"});
    check(`${framework}: current phase precheck report budget`, entries.find(e => e.domain === "precheck")?.used === 2 && entries.find(e => e.domain === "precheck")?.limit === 3, entries);
    const model = buildReportModel({state, runs: [], events: [], phases: [{number: 1, name: "Phase 1", tasks: []}], policy: {}, now: "2026-12-10T10:05:00Z"});
    check(`${framework}: retries header displays precheck`, renderPipelineState(model).includes("precheck=2/3"), renderPipelineState(model));
    check(`${framework}: reset history names retries`, resetOperatorEvent({scope: key}).scope === "retries" && resetOperatorEvent({scope: key}).key === key);
  }
}

// Exercise both reset paths with a real implementation escalation and real model.
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "precheck-reset-"));
  const dir = path.join(repo, ".autopilot");
  fs.mkdirSync(dir);
  writeConfig(repo, {planningFramework: "standalone"});
  const scope = "standalone:phase-0";
  const decisionScope = `task:${scope}`;
  const key = `precheckFailureBudget:${decisionScope}`;
  const implKey = `implementationFailureBudget:${decisionScope}`;
  const cfg = {roles: {implementer: {adapter: "cursor", model: "primary", escalation_model: {adapter: "claude", model: "sonnet"}}}};
  const state = {version: 1, phase: "implementing", phaseIndex: 0, failureBudgets: {[key]: 2, [implKey]: 3}};
  noteBudgetEscalationTriggerForTests(state, cfg, scope, {budget: "implementationFailureBudget", used: 3, limit: 5});
  check("implementation failure activates escalation model", budgetEscalationModel(state, cfg, scope)?.model === "sonnet", state.budgetEscalations);
  const original = JSON.stringify(state.budgetEscalations);
  noteBudgetEscalationTriggerForTests(state, cfg, scope, {budget: "precheckFailureBudget", used: 3, limit: 3});
  check("precheck failure preserves existing escalation", JSON.stringify(state.budgetEscalations) === original, state.budgetEscalations);
  try {
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
    const offline = spawnSync(process.execPath, [path.join(here, "autopilot.mjs"), "reset", "--yes", "--repo", repo, "--scope", key], {cwd: repo, encoding: "utf8"});
    const reset = readState(repo);
    check("offline precheck reset preserves implementation escalation model", offline.status === 0 && !reset.failureBudgets[key] && budgetEscalationModel(reset, cfg, scope)?.model === "sonnet", {status: offline.status, stdout: offline.stdout, stderr: offline.stderr, state: reset});
    const liveScript = `
      import fs from "node:fs";
      import {applyPendingBudgetResetForTests} from ${JSON.stringify(new URL("./autopilot.mjs", import.meta.url).href)};
      const state = JSON.parse(fs.readFileSync(".autopilot/state.json", "utf8"));
      applyPendingBudgetResetForTests(state, ${JSON.stringify(decisionScope)});
      fs.writeFileSync(".autopilot/state.json", JSON.stringify(state));
    `;
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
    fs.writeFileSync(path.join(dir, "reset-request.json"), JSON.stringify({key, scope: decisionScope}));
    const live = spawnSync(process.execPath, ["--input-type=module", "-e", liveScript], {cwd: repo, encoding: "utf8"});
    const liveState = readState(repo);
    check("live precheck reset preserves implementation escalation model", live.status === 0 && !liveState.failureBudgets[key] && budgetEscalationModel(liveState, cfg, scope)?.model === "sonnet", {status: live.status, stdout: live.stdout, stderr: live.stderr, state: liveState});
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
    fs.writeFileSync(path.join(dir, "reset-request.json"), JSON.stringify({key: implKey, scope: decisionScope}));
    const scopedScript = liveScript.replace(
      `applyPendingBudgetResetForTests(state, ${JSON.stringify(decisionScope)})`,
      `applyPendingBudgetResetForTests(state, ${JSON.stringify(decisionScope)}, "precheckFailureBudget")`,
    );
    const scopedLive = spawnSync(process.execPath, ["--input-type=module", "-e", scopedScript], {cwd: repo, encoding: "utf8"});
    const scopedState = readState(repo);
    const queued = JSON.parse(fs.readFileSync(path.join(dir, "reset-request.json"), "utf8"));
    check("precheck decision preserves queued implementation reset and escalation", scopedLive.status === 0 && scopedState.failureBudgets[implKey] === 3 && budgetEscalationModel(scopedState, cfg, scope)?.model === "sonnet" && queued.key === implKey, {status: scopedLive.status, stderr: scopedLive.stderr, state: scopedState, queued});
    fs.rmSync(path.join(dir, "reset-request.json"), {force: true});
    const verKey = `verificationFailureBudget:${decisionScope}`;
    const withVerification = {...state, failureBudgets: {...state.failureBudgets, [verKey]: 1}};
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(withVerification));
    const unrelatedReset = spawnSync(process.execPath, [path.join(here, "autopilot.mjs"), "reset", "--yes", "--repo", repo, "--scope", verKey], {cwd: repo, encoding: "utf8"});
    check("verification reset preserves implementation escalation", unrelatedReset.status === 0 && budgetEscalationModel(readState(repo), cfg, scope)?.model === "sonnet", {status: unrelatedReset.status, stderr: unrelatedReset.stderr});
    fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
    const implReset = spawnSync(process.execPath, [path.join(here, "autopilot.mjs"), "reset", "--yes", "--repo", repo, "--scope", implKey], {cwd: repo, encoding: "utf8"});
    check("matching implementation reset clears escalation", implReset.status === 0 && !readState(repo).budgetEscalations, {status: implReset.status, stderr: implReset.stderr});
  } finally {
    fs.rmSync(repo, {recursive: true, force: true});
  }
}

// 1. Direct contract check: precheck uses {ok:true} -> precheckFailureBudget;
//    blocking gate + verifier DENIED -> verificationFailureBudget; code-review FAIL -> implementationFailureBudget.
{
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-precheck-unit-"));
  try {
    const c = { policy: { failure_budgets: { implementationFailureBudget: 5, verificationFailureBudget: 5 } }, roles: {} };
    const s = { mission: "016-test", phaseIndex: 10, failureBudgets: {} };
    const scope = "standalone:phase-10";
    const taskKey = `task:${scope}`;
    const cpBase = createCheckpoint({
      framework: "standalone",
      mission: "016-test",
      phaseIndex: 10,
      phaseName: "Phase 11",
      tasks: [{ file: "TASKS.md", text: "Fix bug" }],
      repoRoot: tmpDir,
      baselineKey: "bl-10",
      at: "2026-12-21T00:00:00Z",
    });

    // 2 precheck failures -> precheckFailureBudget = 2, verificationFailureBudget = 0
    for (let i = 1; i <= 2; i++) {
      const failResult = { role: "implementer", status: "failed", failure: failure("IMPLEMENTATION_REJECTED", "implementation", true, [`precheck fail ${i}`]) };
      const rec = enforceAttemptFailureForTests(c, s, scope, [failResult], { ok: true }, { returnEscalation: true, budgetOverride: "precheckFailureBudget" });
      check(`unit precheck #${i}: allowed without escalating`, rec.budget.allowed === true && !rec.escalate, rec);
      check(`unit precheck #${i}: charges precheckFailureBudget`, rec.budget.budget === "precheckFailureBudget", rec.budget);
      const tr = decideTransition(cpBase, rec);
      check(`unit precheck #${i}: restarts at implementer`, tr.ok && tr.nextStage === "implementer", tr);
    }
    check("unit after 2 prechecks: precheckFailureBudget=2, verificationFailureBudget=undefined",
      s.failureBudgets[`precheckFailureBudget:${taskKey}`] === 2
      && s.failureBudgets[`verificationFailureBudget:${taskKey}`] === undefined,
      s.failureBudgets);

    // 1 blocking gate failure after review -> verificationFailureBudget = 1
    {
      const cpVerifier = { ...cpBase, nextStage: "verifier", deltaDigest: "sha256:" + "a".repeat(64) };
      const nextCp = enforceReviewOrVerifierAttemptFailureForTests({
        c, s, taskScope: scope, results: [], gate: { ok: false, command: "npm run lint" },
        checkpoint: cpVerifier, applyTransition: (tr) => { assert.ok(tr.ok, JSON.stringify(tr)); return { ...cpVerifier, nextStage: tr.nextStage, revision: tr.revision + 1 }; },
        persistState: () => {}, fail: (msg) => { throw new Error(`unexpected fail: ${msg}`); },
      });
      check("unit blocking gate: returns to implementer", nextCp.nextStage === "implementer", nextCp);
      check("unit blocking gate: verificationFailureBudget=1", s.failureBudgets[`verificationFailureBudget:${taskKey}`] === 1, s.failureBudgets);
    }

    // 2 verifier denials -> verificationFailureBudget = 3 (not exhausted under limit 5)
    for (let i = 1; i <= 2; i++) {
      const cpVerifier = { ...cpBase, nextStage: "verifier", deltaDigest: "sha256:" + "a".repeat(64) };
      const vv = { role: "verifier", status: "completed", failure: failure("VERIFICATION_REJECTED", "verification", true, [`finding ${i}`]) };
      const nextCp = enforceReviewOrVerifierAttemptFailureForTests({
        c, s, taskScope: scope, results: [vv], gate: { ok: true },
        checkpoint: cpVerifier, applyTransition: (tr) => { assert.ok(tr.ok, JSON.stringify(tr)); return { ...cpVerifier, nextStage: tr.nextStage, revision: tr.revision + 1 }; },
        persistState: () => {}, fail: (msg) => { throw new Error(`unexpected fail: ${msg}`); },
      });
      check(`unit verifier denial #${i}: returns to implementer`, nextCp.nextStage === "implementer", nextCp);
    }
    check("unit mixed totals: precheckFailureBudget=2, verificationFailureBudget=3 (< 5)",
      s.failureBudgets[`precheckFailureBudget:${taskKey}`] === 2
      && s.failureBudgets[`verificationFailureBudget:${taskKey}`] === 3,
      s.failureBudgets);

    // Code-review FAIL still charges implementationFailureBudget
    {
      const cpReview = { ...cpBase, nextStage: "code_reviewer", deltaDigest: "sha256:" + "b".repeat(64) };
      const rv = { role: "code_reviewer", status: "completed", failure: failure("IMPLEMENTATION_REJECTED", "implementation", true, ["review finding"]) };
      enforceReviewOrVerifierAttemptFailureForTests({
        c, s, taskScope: scope, results: [rv], gate: { ok: true },
        checkpoint: cpReview, applyTransition: (tr) => { assert.ok(tr.ok, JSON.stringify(tr)); return { ...cpReview, nextStage: tr.nextStage }; },
        persistState: () => {}, fail: (msg) => { throw new Error(`unexpected fail: ${msg}`); },
      });
      check("unit code-review FAIL: charges implementationFailureBudget (now 1) and leaves verificationFailureBudget=3",
        s.failureBudgets[`implementationFailureBudget:${taskKey}`] === 1
        && s.failureBudgets[`verificationFailureBudget:${taskKey}`] === 3,
        s.failureBudgets);
    }

    // Two prechecks leave all five review failures available, independent of verification.
    for (let i = 2; i <= 4; i++) {
      const cpReview = { ...cpBase, nextStage: "code_reviewer", deltaDigest: "sha256:" + "b".repeat(64) };
      const rv = { role: "code_reviewer", status: "completed", failure: failure("IMPLEMENTATION_REJECTED", "implementation", true, [`review finding ${i}`]) };
      enforceReviewOrVerifierAttemptFailureForTests({
        c, s, taskScope: scope, results: [rv], gate: { ok: true }, checkpoint: cpReview,
        applyTransition: (tr) => ({...cpReview, nextStage: tr.nextStage}), persistState: () => {},
        fail: (msg) => { throw new Error(`review failed early: ${msg}`); },
      });
    }
    check("four review failures still fit after two prechecks", s.failureBudgets[`implementationFailureBudget:${taskKey}`] === 4, s.failureBudgets);

    // The third precheck failure exhausts its own budget.
    const failResult = { role: "implementer", status: "failed", failure: failure("IMPLEMENTATION_REJECTED", "implementation", true, ["same precheck err"]) };
    const rec = enforceAttemptFailureForTests(c, s, scope, [failResult], { ok: true }, { returnEscalation: true, budgetOverride: "precheckFailureBudget" });
    check("unit repeat precheck #3: escalates on precheckFailureBudget_exhausted",
      rec.budget.allowed === false && rec.escalate?.step === "precheckFailureBudget_exhausted" && rec.budget.budget === "precheckFailureBudget", rec);

  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 2. Real E2E loops (both standalone and SpecKit):
//    (a) 2 precheck fails + 1 blocking gate fail + 2 verifier denials in one phase -> converges (limit 5),
//        precheckFailureBudget=2, verificationFailureBudget=3.
//    (b) Same precheck error repeated 3 times -> stops via precheckFailureBudget exhausted.
for (const framework of ["standalone", "speckit"]) {
  // (a) Mixed sequence does NOT exhaust verificationFailureBudget (limit 5)
  {
    const { repo, binDir } = setupPrecheckRepo(`precheck-mixed-${framework}`, { framework, mode: "mixed" });
    try {
      const run = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: RUN_TIMEOUT_MS });
      const state = readState(repo);
      const events = readObservedEvents(repo);
      const watchEvents = readMissionWatchEvents(repo);
      const precheckFails = watchEvents.filter((e) => e.type === "precheck" && e.ok === false);
      const verifiers = events.filter((e) => e.role === "verifier" && e.decision != null);
      const implKey = Object.keys(state.failureBudgets || {}).find((k) => k.startsWith(`precheckFailureBudget:task:${framework}:`));
      const verKey = Object.keys(state.failureBudgets || {}).find((k) => k.startsWith(`verificationFailureBudget:task:${framework}:`));

      check(`${framework} mixed: mission completed (exit 0, not escalated)`,
        run.status === 0 && state.phase === "complete",
        { status: run.status, phase: state.phase, step: state.step, stderr: (run.stderr || "").slice(-400) });
      check(`${framework} mixed: observed 2 precheck failures`, precheckFails.length === 2, { count: precheckFails.length });
      check(`${framework} mixed: observed 2 verifier denials + 1 verifier PASS`,
        verifiers.filter((v) => v.decision === "FAIL").length === 2 && verifiers.filter((v) => v.decision === "PASS").length >= 1,
        verifiers.map((v) => v.decision));
      check(`${framework} mixed: precheckFailureBudget counter === 2`,
        Boolean(implKey) && state.failureBudgets[implKey] === 2,
        { implKey, failureBudgets: state.failureBudgets });
      check(`${framework} mixed: verificationFailureBudget counter === 3 (not 5/5 exhausted)`,
        Boolean(verKey) && state.failureBudgets[verKey] === 3,
        { verKey, failureBudgets: state.failureBudgets });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // (b) Same precheck error repeated 3 times -> stops via precheckFailureBudget exhausted
  {
    const { repo, binDir } = setupPrecheckRepo(`precheck-loop-${framework}`, { framework, mode: "loop" });
    try {
      const run = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: RUN_TIMEOUT_MS });
      const state = readState(repo);
      const watchEvents = readMissionWatchEvents(repo);
      const precheckFails = watchEvents.filter((e) => e.type === "precheck" && e.ok === false);
      const implKey = Object.keys(state.failureBudgets || {}).find((k) => k.startsWith(`precheckFailureBudget:task:${framework}:`));
      const verKey = Object.keys(state.failureBudgets || {}).find((k) => k.startsWith(`verificationFailureBudget:task:${framework}:`));

      check(`${framework} repeat-loop: mission escalates (nonzero exit, phase=escalated)`,
        run.status !== 0 && state.phase === "escalated",
        { status: run.status, phase: state.phase, step: state.step });
      check(`${framework} repeat-loop: step is precheckFailureBudget_exhausted`,
        state.step === "precheckFailureBudget_exhausted",
        { step: state.step });
      check(`${framework} repeat-loop: 3 precheck failures stopped loop at limit 3`,
        precheckFails.length === 3 && Boolean(implKey) && state.failureBudgets[implKey] === 3,
        { precheckFails: precheckFails.length, implKey, failureBudgets: state.failureBudgets });
      check(`${framework} repeat-loop: verificationFailureBudget was never charged`,
        verKey === undefined,
        { verKey, failureBudgets: state.failureBudgets });
      check(`${framework} repeat-loop: lastFailure is IMPLEMENTATION_REJECTED`,
        state.lastFailure?.class === "IMPLEMENTATION_REJECTED" && state.lastFailure?.domain === "implementation",
        state.lastFailure);
      check(`${framework} repeat-loop: implementation budget untouched`, !Object.keys(state.failureBudgets).some(k => k.startsWith("implementationFailureBudget:")), state.failureBudgets);
      check(`${framework} repeat-loop: checkpoint and feedback preserved`, state.phaseExecutionCheckpoint?.nextStage === "implementer" && Object.keys(state.reviewFeedback || {}).length > 0, {checkpoint: state.phaseExecutionCheckpoint, feedback: state.reviewFeedback});
      const args = [path.join(here, "autopilot.mjs"), "reset", "--yes", "--repo", repo];
      if (framework === "standalone") args.push("--scope", implKey);
      const reset = spawnSync(process.execPath, args, {cwd: repo, encoding: "utf8", timeout: 60000});
      const resetState = readState(repo);
      check(`${framework}: reset clears precheck and keeps feedback and checkpoint`, reset.status === 0 && !resetState.failureBudgets?.[implKey] && JSON.stringify(resetState.reviewFeedback) === JSON.stringify(state.reviewFeedback) && JSON.stringify(resetState.phaseExecutionCheckpoint) === JSON.stringify(state.phaseExecutionCheckpoint), {status: reset.status, stderr: reset.stderr});
      fs.writeFileSync(path.join(repo, ".autopilot", ".autopilot-test-precheck-mode"), "mixed\n");
      const eventsBefore = readObservedEvents(repo).length;
      const resumed = runAutopilot(repo, binDir, {request: "implement the fixture task", timeoutMs: RUN_TIMEOUT_MS});
      const afterEvents = readObservedEvents(repo).slice(eventsBefore);
      check(`${framework}: reset resumes at implementer and completes`, resumed.status === 0 && afterEvents[0]?.role === "implementer", {status: resumed.status, events: afterEvents.map(e => e.role), stderr: resumed.stderr.slice(-400)});
    } finally {
      cleanup(repo, binDir);
    }
  }
}

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
