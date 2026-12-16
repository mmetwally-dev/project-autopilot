#!/usr/bin/env node
// Backlog #3 (closed 2026-12-14): agy provider error NOT_FOUND (code 404)
// and similar provider errors with no file changes wait 30 s (injectable/
// overridable in tests), retry the same role/model once without consuming a
// revision/attempt counter, then fall back via the configured fallback path,
// and only escalate/stop (naming the real provider cause, never "violated
// relay policy") when no fallback is configured or fallbacks are exhausted.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  decodeAgyEvents,
  observeAgyEvents,
  detectAgyProviderError,
} from "./agy-events.mjs";
import { classifyObservedFailure } from "./failure-contract.mjs";
import {
  decideEscalationName,
  formatProviderErrorCause,
} from "./escalation-naming.mjs";
import { escalateIfProviderError } from "./planning-review-wiring.mjs";
import { classifyStatus } from "./watch-report.mjs";
import { withoutOuterGitGuard, makeSpecKitWorkflowOnly } from "./test-fixtures/workflow-order-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(here, "..");

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

// ── 1. Unit checks: detection, classification, naming, WATCH-REPORT ──────────
{
  const cid = "970fc6d6-0000-4000-8000-000000000001";
  const stdout404 = [
    JSON.stringify({ event: "init", conversation_id: cid, init: { cwd: "/repo" } }),
    JSON.stringify({ event: "step_update", step_update: { conversation_id: cid, step_index: 1, state: "DONE", step_type: "tool", tool_name: "view_file", tool_info: { name: "view_file", parameters: { TargetFile: "/repo/README.md" }, output: "ok" } } }),
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: cid,
        status: "ERROR",
        response: "",
        error: "NOT_FOUND (code 404): Requested entity was not found.",
        duration_seconds: 46,
        num_turns: 17,
      },
    }),
  ].join("\n");
  const stderr404 = 'AGY_ERROR {"status":"NOT_FOUND","error_code":404,"retryable":false}\n';

  const events = decodeAgyEvents(stdout404, stderr404);
  const detected = detectAgyProviderError(events);
  assert.ok(detected.length >= 1, "detectAgyProviderError must match NOT_FOUND 404");
  assert.equal(detected[0].status, "NOT_FOUND");
  assert.equal(detected[0].errorCode, 404);
  assert.equal(detected[0].adapter, "antigravity");

  const obs = observeAgyEvents(events, {});
  const f = classifyObservedFailure({ exitCode: 3, stdout: stdout404, stderr: stderr404, evidence: obs, adapter: "antigravity" });
  assert.equal(f.class, "PROVIDER_ERROR");
  assert.equal(f.domain, "infrastructure");
  assert.equal(f.retryable, true);

  // 503 UNAVAILABLE AGY_ERROR also classifies as PROVIDER_ERROR
  const stderr503 = 'AGY_ERROR {"status":"UNAVAILABLE","error_code":503,"retryable":true}\n';
  const obs503 = observeAgyEvents(decodeAgyEvents("", stderr503), {});
  const f503 = classifyObservedFailure({ exitCode: 3, stdout: "", stderr: stderr503, evidence: obs503, adapter: "antigravity" });
  assert.equal(f503.class, "PROVIDER_ERROR");

  // Negative controls: 429 rate-limit, auth, and denied_actions stay on their own classes
  const rlEvents = decodeAgyEvents("", 'AGY_ERROR {"status":"RESOURCE_EXHAUSTED","error_code":429,"retryable":true}\n');
  assert.equal(detectAgyProviderError(rlEvents).length, 0, "429 must not be misclassified as provider_error");
  const authEvents = decodeAgyEvents(JSON.stringify({ event: "result", result: { status: "ERROR", error: "authentication failed or timed out" } }), "");
  assert.equal(classifyObservedFailure({ exitCode: 1, evidence: observeAgyEvents(authEvents, {}), adapter: "antigravity" }).class, "AUTH_REQUIRED");

  // Escalation naming + WATCH-REPORT status classification
  const cause = formatProviderErrorCause(f, {
    roleName: "planner",
    adapter: "antigravity",
    model: "gemini-4-neon-medium",
    retryExhausted: true,
    fallbacksExhausted: true,
  });
  assert.equal(cause, "NOT_FOUND (code 404) from agy (gemini-4-neon-medium); retry + fallback exhausted");

  const naming = decideEscalationName({
    failureClass: "PROVIDER_ERROR",
    retryable: true,
    used: 0,
    limit: 0,
    budget: "infrastructureRetryBudget",
    evidence: [
      ...f.evidence,
      { source: "role-fallback", role: "planner", adapter: "antigravity", model: "gemini-4-neon-medium", fallbacksExhausted: true, retryExhausted: true, detail: cause },
    ],
  });
  assert.equal(naming.step, "provider_error_escalation");
  assert.match(naming.detail, /planner provider error: NOT_FOUND \(code 404\) from agy \(gemini-4-neon-medium\); retry \+ fallback exhausted/);

  // escalateIfProviderError ignores real policy violations and handles PROVIDER_ERROR
  assert.equal(
    escalateIfProviderError({}, {}, "t", { policyViolation: "git_commit_detected", failure: f }, { fatal: () => { throw new Error("must not fire"); } }),
    false,
    "real policyViolation must not be intercepted by escalateIfProviderError"
  );
  const escState = {};
  let escFatal = null;
  const escalated = escalateIfProviderError({}, escState, "standalone-plan-review", {
    role: "planner",
    adapter: "antigravity",
    model: "gemini-4-neon-medium",
    status: "failed",
    failure: {
      ...f,
      evidence: [
        ...f.evidence,
        { source: "role-fallback", role: "planner", adapter: "antigravity", model: "gemini-4-neon-medium", fallbacksExhausted: true, retryExhausted: true, detail: cause },
      ],
    },
  }, {
    fatal: (m) => { escFatal = m; },
    saveState: () => {},
    roleName: "planner",
  });
  assert.equal(escalated, true);
  assert.equal(escState.phase, "escalated");
  assert.equal(escState.step, "provider_error_escalation");
  assert.match(escFatal || "", /planner provider error: NOT_FOUND \(code 404\) from agy \(gemini-4-neon-medium\); retry \+ fallback exhausted/);

  const wrStatus = classifyStatus(escState, { operatorEvents: [], runs: [] });
  assert.equal(wrStatus.status, "ESCALATED");
  assert.match(wrStatus.stopLine, /provider_error_escalation/);
  assert.match(wrStatus.stopLine, /NOT_FOUND \(code 404\) from agy \(gemini-4-neon-medium\); retry \+ fallback exhausted/);
  console.log("PASS 1: unit checks (detection, classification, naming, WATCH-REPORT)");
}

// ── 2. Fake agy binary helper ────────────────────────────────────────────────
function makeFakeAgyScript({ countFile, failPlanner, failImpl = {}, commitInPlanner = false }) {
  return `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const COUNT_FILE = ${JSON.stringify(countFile)};
const FAIL_PLANNER = ${JSON.stringify(failPlanner)};
const FAIL_IMPL = ${JSON.stringify(failImpl)};
const COMMIT_IN_PLANNER = ${JSON.stringify(Boolean(commitInPlanner))};

const args = process.argv.slice(2);
if (args.includes("--version")) {
  console.log("agy 1.0.0-fake");
  process.exit(0);
}
if (args.includes("--help")) {
  console.log("Usage: agy --mode --input-format --output-format --model --effort --conversation --continue -p --print-timeout");
  process.exit(0);
}
if (args[0] === "models") {
  console.log("gemini-4-neon-medium\\ngemini-4-flash-medium");
  process.exit(0);
}

const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "default";

let rawStdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { rawStdin += c; });
process.stdin.on("end", () => {
  let prompt = rawStdin;
  try {
    const first = JSON.parse(rawStdin.trim().split("\\n")[0]);
    const c = first?.message?.content ?? first?.content;
    prompt = typeof c === "string" ? c : JSON.stringify(c ?? rawStdin);
  } catch {}

  const roleMatch = prompt.match(/ROLE=([a-z_]+)/i);
  const role = roleMatch ? roleMatch[1].toLowerCase() : "unknown";
  const repoMatch = prompt.match(/REPOSITORY=([^\\n]+)/);
  const repoDir = repoMatch ? repoMatch[1].trim() : process.cwd();

  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  const finishOk = (sid, text) => {
    emit({ event: "init", conversation_id: sid });
    emit({ event: "step_update", step_update: { conversation_id: sid, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: text } });
    emit({ event: "result", result: { conversation_id: sid, status: "SUCCESS", response: text, duration_seconds: 1, num_turns: 1 } });
    process.exit(0);
  };
  const fail404 = (sid) => {
    emit({ event: "init", conversation_id: sid });
    emit({ event: "step_update", step_update: { conversation_id: sid, step_index: 1, state: "DONE", step_type: "tool", tool_name: "view_file", tool_info: { name: "view_file", parameters: { TargetFile: path.join(repoDir, "README.md") }, output: "ok" } } });
    emit({
      event: "result",
      result: {
        conversation_id: sid,
        status: "ERROR",
        response: "",
        error: "NOT_FOUND (code 404): Requested entity was not found.",
        duration_seconds: 46,
        num_turns: 17,
      },
    });
    process.stderr.write('AGY_ERROR {"status":"NOT_FOUND","error_code":404,"retryable":false}\\n');
    process.exit(3);
  };

  const bumpCount = () => {
    const counts = fs.existsSync(COUNT_FILE) ? JSON.parse(fs.readFileSync(COUNT_FILE, "utf8")) : {};
    const key = role + ":" + model;
    counts[key] = (counts[key] || 0) + 1;
    fs.writeFileSync(COUNT_FILE, JSON.stringify(counts));
    return counts[key];
  };

  if (role === "planner") {
    const count = bumpCount();
    if (COMMIT_IN_PLANNER) {
      fs.writeFileSync(path.join(repoDir, "rogue.txt"), "rogue\\n");
      execFileSync("git", ["add", "rogue.txt"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "rogue commit"], { cwd: repoDir });
      return finishOk("agy-planner-rogue", "Committed rogue change.");
    }
    const failLimit = Number(FAIL_PLANNER[model] || 0);
    if (count <= failLimit) {
      return fail404("agy-planner-" + model + "-" + count);
    }
    const planMatch = prompt.match(/Write the (?:narrative )?plan to exactly:\\s*(.*)/);
    const tasksMatch = prompt.match(/Write the phased checklist to exactly:\\s*(.*)/);
    if (planMatch && tasksMatch) {
      fs.writeFileSync(planMatch[1].trim(), "# Plan\\n\\nObjective: update README.md\\n");
      fs.writeFileSync(tasksMatch[1].trim(), "## Phase 1: General\\n\\n- [ ] T001 Update README.md\\n");
    } else {
      // SpecKit planning stage artifacts: write the file named in the prompt if present
      const specWrite = prompt.match(/specs\\/[^\\s]+\\.md/);
      if (specWrite) {
        const target = path.join(repoDir, specWrite[0]);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        if (target.endsWith("tasks.md")) {
          fs.writeFileSync(target, "## Phase 1: Setup\\n\\n- [ ] T001 Update README.md\\n");
        } else if (target.endsWith("plan.md")) {
          fs.writeFileSync(target, "# Plan\\n\\n## Summary\\nUpdate README.md\\n");
        } else {
          fs.writeFileSync(target, "# Feature Spec\\n\\n## Requirements\\n- FR-001: Update README.md\\n");
        }
      }
    }
    return finishOk("agy-planner-" + model, "Wrote the plan.");
  }

  if (role === "implementer") {
    const count = bumpCount();
    const failLimit = Number(FAIL_IMPL[model] || 0);
    if (count <= failLimit) {
      return fail404("agy-impl-" + model + "-" + count);
    }
    fs.appendFileSync(path.join(repoDir, "README.md"), "updated by " + model + "\\n");
    return finishOk("agy-impl-" + model, "AUTOPILOT_TASK_RESULT=" + JSON.stringify({
      summary: "updated README.md",
      taskLocalCheck: { command: "true", status: "passed", exitCode: 0, summary: "ok" },
    }));
  }

  return finishOk("agy-" + role, "AUTOPILOT_REVIEW=" + JSON.stringify({ decision: "PASS", findings: [] }));
});
`;
}

function setupMission({
  framework = "standalone",
  plannerFallbacks = [{ adapter: "antigravity", model: "gemini-4-flash-medium", reasoning: "medium", variant: "" }],
  implementerFallbacks = [{ adapter: "antigravity", model: "gemini-4-flash-medium", reasoning: "medium", variant: "" }],
  failPlanner = {},
  failImpl = {},
  commitInPlanner = false,
  extraEnv = {},
  extraPolicy = {},
}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-provider-404-"));
  const repo = path.join(tmp, "repo");
  const binDir = path.join(tmp, "bin");
  const countFile = path.join(tmp, "counts.json");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "provider404-test@example.invalid"]);
  git(repo, ["config", "user.name", "Provider 404 Test"]);
  fs.writeFileSync(path.join(repo, "README.md"), "initial\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  if (framework === "speckit") {
    makeSpecKitWorkflowOnly(repo);
  }

  fs.writeFileSync(path.join(binDir, "agy"), makeFakeAgyScript({ countFile, failPlanner, failImpl, commitInPlanner }));
  fs.chmodSync(path.join(binDir, "agy"), 0o755);

  const baseRole = {
    adapter: "antigravity",
    model: "gemini-4-neon-medium",
    reasoning: "medium",
    variant: "",
    resume: false,
    model_source: "default",
    model_verified_at: null,
    capabilities_verified_at: null,
  };
  const plannerRole = { ...baseRole, fallbacks: plannerFallbacks };
  const implRole = { ...baseRole, fallbacks: implementerFallbacks };

  const config = {
    schema_version: "3.0",
    project: { repo: ".", planning_framework: framework, state_file: ".autopilot/state.json", runs_dir: ".autopilot/runs" },
    roles: { planner: plannerRole, plan_reviewer: baseRole, implementer: implRole, code_reviewer: baseRole, verifier: baseRole },
    workflow: {
      specReview: false,
      planReview: false,
      analysisAfterTasks: false,
      implementationReview: false,
      finalReview: false,
      autoApproveSpec: true,
      autoApprovePlan: true,
      parallelIndependentTasks: false,
      gsdPlanningReview: false,
      standaloneSpec: false,
      relaySafety: { block_git_commit_push: !commitInPlanner ? true : false, verify_read_only_by_snapshot: true, capture_touched_files: true, persist_role_sessions: true },
    },
    gates: { commands: [], env_allowlist: [], require_reviewer: false, network_isolation: true },
    policy: {
      max_plan_revisions: 2,
      retry_delay_ms: 0,
      checkpoint_after_task: true,
      checkpoint_after_phase: true,
      require_human_commit: true,
      fail_closed_on_relay_violation: true,
      failure_budgets: { implementationFailureBudget: 3, verificationFailureBudget: 3, adapterRetryBudget: 3, infrastructureRetryBudget: 2 },
      ...extraPolicy,
    },
    safety: { allow_git_commit: false, allow_git_push: false, allow_destructive_operations: false },
    planning: {
      speckit: { workflow_file: ".specify/workflows/speckit/workflow.yml", task_candidates: [".specify/tasks.md", "specs/*/tasks.md"] },
      gsd: { phase_root: ".planning/phases", run_plan_verify: false, run_state_validate: false, write_summary_artifacts: false, write_verification_artifacts: false, write_uat_artifact: false, use_gsd_tools_when_available: false, parallelization: { enabled: false, plan_level: false, task_level: false, max_concurrent_agents: 1, min_plans_for_parallel: 99 }, planning_review: { enabled: false, review_after_each_stage: false, stages: ["discuss"], max_revisions: 1, read_only_reviewer: true } },
    },
    capabilities: { project_defaults: [], role_requirements: {}, safety_denied: [], legacy_text_inference: false, verification: { browser: "native", require_browser: "never" } },
  };
  fs.mkdirSync(path.join(repo, ".autopilot"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify(config, null, 2));

  const base = withoutOuterGitGuard(process.env);
  const env = {
    ...base,
    PATH: `${binDir}:${base.PATH || ""}`,
    AUTOPILOT_TEST_PROVIDER_RETRY_WAIT_MS: "25",
    ...extraEnv,
  };
  const run = spawnSync(process.execPath, [path.join(skillRoot, "scripts", "autopilot.mjs"), "run", "update README.md", "--repo", repo], {
    cwd: repo,
    encoding: "utf8",
    env,
    timeout: 120000,
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  });
  const counts = fs.existsSync(countFile) ? JSON.parse(fs.readFileSync(countFile, "utf8")) : {};
  const state = fs.existsSync(path.join(repo, ".autopilot", "state.json"))
    ? JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"))
    : {};
  const runResults = [];
  (function walk(d) {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name === "result.json") runResults.push(JSON.parse(fs.readFileSync(full, "utf8")));
    }
  })(path.join(repo, ".autopilot"));
  runResults.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
  let watchReport = "";
  const missionDir = state.mission ? path.join(repo, ".autopilot", "missions", String(state.mission)) : null;
  if (missionDir && fs.existsSync(path.join(missionDir, "WATCH-REPORT.md"))) {
    watchReport = fs.readFileSync(path.join(missionDir, "WATCH-REPORT.md"), "utf8");
  }
  return { tmp, repo, run, counts, state, runResults, watchReport };
}

// ── 3. Case (a): first call 404, retry succeeds -> mission continues, no fallback ──
{
  const { tmp, run, counts, state, runResults } = setupMission({
    failPlanner: { "gemini-4-neon-medium": 1 },
  });
  try {
    const output = `${run.stdout || ""}\n${run.stderr || ""}`;
    assert.equal(counts["planner:gemini-4-neon-medium"], 2, `Case (a) should call primary planner twice, got ${JSON.stringify(counts)}`);
    assert.equal(counts["planner:gemini-4-flash-medium"] || 0, 0, `Case (a) must not switch to fallback, got ${JSON.stringify(counts)}`);
    assert.equal(state.activeRoleModels?.planner, undefined, "Case (a) must not record sticky fallback");
    assert.deepEqual(state.failureBudgets || {}, {}, "Case (a) must not spend failure budgets on provider retry");
    const plannerRuns = runResults.filter((r) => r.role === "planner");
    assert.equal(plannerRuns.length, 2);
    assert.equal(plannerRuns[0].failure?.class, "PROVIDER_ERROR");
    assert.equal(plannerRuns[0].sessionNumber, plannerRuns[1].sessionNumber, "Case (a) must keep same session slot");
    assert.equal(plannerRuns[0].planRevision, plannerRuns[1].planRevision, "Case (a) must not consume a plan revision");
    assert.equal(plannerRuns[1].failure, null);
    assert.equal(plannerRuns[1].status, "completed");
    assert.match(output, /planner: provider error \(NOT_FOUND \(code 404\) from agy \(gemini-4-neon-medium\)\); waiting 25ms before retrying once/);
    if (state.step === "read_only_containment_unavailable") {
      console.log("PASS 2: Case (a) first call 404, wait+retry succeeds -> planner completes, no fallback (downstream read-only skipped: bwrap unavailable)");
    } else {
      assert.equal(run.status, 0, `Case (a) must exit 0, got ${run.status}:\n${output.slice(-1500)}`);
      assert.equal(state.phase, "complete", `Case (a) should reach complete, got ${state.phase}`);
      console.log("PASS 2: Case (a) first call 404, wait+retry succeeds -> mission continues, no fallback");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 4. Case (b): 404 twice -> fallback model used ────────────────────────────
{
  const { tmp, run, counts, state, runResults } = setupMission({
    failPlanner: { "gemini-4-neon-medium": 2, "gemini-4-flash-medium": 0 },
  });
  try {
    const output = `${run.stdout || ""}\n${run.stderr || ""}`;
    assert.equal(counts["planner:gemini-4-neon-medium"], 2, `Case (b) should try primary twice before fallback, got ${JSON.stringify(counts)}`);
    assert.equal(counts["planner:gemini-4-flash-medium"], 1, `Case (b) should succeed on fallback, got ${JSON.stringify(counts)}`);
    assert.equal(state.activeRoleModels?.planner?.model, "gemini-4-flash-medium", "Case (b) must record sticky fallback for planner");
    assert.match(output, /fallback: planner antigravity\/gemini-4-neon-medium → antigravity\/gemini-4-flash-medium \(PROVIDER_ERROR\)/);
    const plannerRuns = runResults.filter((r) => r.role === "planner");
    assert.equal(plannerRuns.length, 3);
    assert.equal(plannerRuns[0].failure?.class, "PROVIDER_ERROR");
    assert.equal(plannerRuns[1].failure?.class, "PROVIDER_ERROR");
    assert.equal(plannerRuns[2].failure, null);
    assert.equal(plannerRuns[2].status, "completed");
    if (state.step === "read_only_containment_unavailable") {
      console.log("PASS 3: Case (b) 404 twice -> switches to fallback model and planner completes (downstream read-only skipped: bwrap unavailable)");
    } else {
      assert.equal(run.status, 0, `Case (b) must exit 0, got ${run.status}:\n${output.slice(-1500)}`);
      assert.equal(state.phase, "complete", `Case (b) should reach complete, got ${state.phase}`);
      console.log("PASS 3: Case (b) 404 twice -> switches to fallback model and mission completes");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 5. Case (c): 404 + no fallback -> stop with provider-error message (not relay policy) ──
{
  const { tmp, run, counts, state, watchReport } = setupMission({
    plannerFallbacks: [],
    failPlanner: { "gemini-4-neon-medium": 5 },
  });
  try {
    const output = `${run.stdout || ""}\n${run.stderr || ""}`;
    assert.notEqual(run.status, 0, "Case (c) must exit non-zero");
    assert.equal(counts["planner:gemini-4-neon-medium"], 2, `Case (c) should retry primary once before stopping, got ${JSON.stringify(counts)}`);
    assert.equal(state.phase, "escalated", `Case (c) phase must be escalated, got ${state.phase}`);
    assert.equal(state.step, "provider_error_escalation", `Case (c) step must be provider_error_escalation, got ${state.step}`);
    assert.match(output, /planner provider error: NOT_FOUND \(code 404\) from agy \(gemini-4-neon-medium\); retry exhausted, no fallback configured/);
    assert.doesNotMatch(output, /violated relay policy/i, "Case (c) must NOT report relay policy");
    assert.match(watchReport, /provider_error_escalation/, "WATCH-REPORT must record provider_error_escalation");
    assert.match(watchReport, /NOT_FOUND \(code 404\) from agy \(gemini-4-neon-medium\)/, "WATCH-REPORT must name real provider cause");
    assert.doesNotMatch(watchReport, /violated relay policy/i, "WATCH-REPORT must NOT say violated relay policy");
    console.log("PASS 4: Case (c) 404 + no fallback -> stops naming provider error (not relay policy) in stdout + WATCH-REPORT");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 6. Case (c2): 404 on SpecKit planner + fallback exhausted -> stops with provider error ──
{
  const { tmp, run, counts, state } = setupMission({
    framework: "speckit",
    plannerFallbacks: [{ adapter: "antigravity", model: "gemini-4-flash-medium", reasoning: "medium", variant: "" }],
    failPlanner: { "gemini-4-neon-medium": 5, "gemini-4-flash-medium": 5 },
  });
  try {
    const output = `${run.stdout || ""}\n${run.stderr || ""}`;
    assert.notEqual(run.status, 0, "Case (c2) must exit non-zero when fallback also fails 404");
    assert.equal(counts["planner:gemini-4-neon-medium"], 2, `Case (c2) primary count=${JSON.stringify(counts)}`);
    assert.equal(counts["planner:gemini-4-flash-medium"], 2, `Case (c2) fallback count=${JSON.stringify(counts)}`);
    assert.equal(state.phase, "escalated");
    assert.equal(state.step, "provider_error_escalation");
    assert.match(output, /planner provider error: NOT_FOUND \(code 404\) from agy \(gemini-4-flash-medium\); retry \+ fallback exhausted/);
    assert.doesNotMatch(output, /violated relay policy/i);
    console.log("PASS 5: Case (c2) SpecKit planner 404 + fallback exhausted -> stops with provider error");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 7. Case (c3): Implementer role 404 retry -> fallback -> succeeds ───────
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-provider-404-impl-"));
  const repo = path.join(tmp, "repo");
  const binDir = path.join(tmp, "bin");
  const countFile = path.join(tmp, "counts.json");
  try {
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "provider404-test@example.invalid"]);
    git(repo, ["config", "user.name", "Provider 404 Test"]);
    fs.writeFileSync(path.join(repo, "README.md"), "initial\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "init"]);
    fs.writeFileSync(path.join(binDir, "agy"), makeFakeAgyScript({ countFile, failPlanner: {}, failImpl: { "gemini-4-neon-medium": 2, "gemini-4-flash-medium": 0 } }));
    fs.chmodSync(path.join(binDir, "agy"), 0o755);

    const baseRole = {
      adapter: "antigravity", model: "gemini-4-neon-medium", reasoning: "medium", variant: "",
      resume: false, model_source: "default", model_verified_at: null, capabilities_verified_at: null,
    };
    const implRole = { ...baseRole, fallbacks: [{ adapter: "antigravity", model: "gemini-4-flash-medium", reasoning: "medium", variant: "" }] };
    const cfg = {
      schema_version: "3.0",
      project: { repo: ".", planning_framework: "standalone", state_file: ".autopilot/state.json", runs_dir: ".autopilot/runs" },
      roles: { planner: baseRole, plan_reviewer: baseRole, implementer: implRole, code_reviewer: baseRole, verifier: baseRole },
      workflow: {
        specReview: false, planReview: false, analysisAfterTasks: false, implementationReview: false, finalReview: false,
        autoApproveSpec: true, autoApprovePlan: true, parallelIndependentTasks: false, gsdPlanningReview: false, standaloneSpec: false,
        relaySafety: { block_git_commit_push: true, verify_read_only_by_snapshot: true, capture_touched_files: true, persist_role_sessions: true },
      },
      gates: { commands: [], env_allowlist: [], require_reviewer: false, network_isolation: true },
      policy: {
        max_plan_revisions: 2, retry_delay_ms: 0, provider_error_retry_delay_ms: 20, checkpoint_after_task: true, checkpoint_after_phase: true,
        require_human_commit: true, fail_closed_on_relay_violation: true,
        failure_budgets: { implementationFailureBudget: 3, verificationFailureBudget: 3, adapterRetryBudget: 3, infrastructureRetryBudget: 2 },
      },
      safety: { allow_git_commit: false, allow_git_push: false, allow_destructive_operations: false },
      planning: { speckit: { workflow_file: ".specify/workflows/speckit/workflow.yml", task_candidates: [".specify/tasks.md", "specs/*/tasks.md"] }, gsd: { phase_root: ".planning/phases", run_plan_verify: false, run_state_validate: false, write_summary_artifacts: false, write_verification_artifacts: false, write_uat_artifact: false, use_gsd_tools_when_available: false, parallelization: { enabled: false, plan_level: false, task_level: false, max_concurrent_agents: 1, min_plans_for_parallel: 99 }, planning_review: { enabled: false, review_after_each_stage: false, stages: ["discuss"], max_revisions: 1, read_only_reviewer: true } } },
      capabilities: { project_defaults: [], role_requirements: {}, safety_denied: [], legacy_text_inference: false, verification: { browser: "native", require_browser: "never" } },
    };
    const missionDir = path.join(repo, ".autopilot", "missions", "001-impl-test");
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(path.join(missionDir, "PLAN.md"), "# Plan\n\nObjective: update README.md\n");
    fs.writeFileSync(path.join(missionDir, "TASKS.md"), "## Phase 1: General\n\n- [ ] T001 Update README.md\n");
    fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify(cfg, null, 2));
    fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify({
      version: 1, phase: "tasks_ready", step: "tasks_ready", phaseIndex: 0, attempt: 1, mission: "001-impl-test", planningRequest: "update README.md",
    }, null, 2));

    const base = withoutOuterGitGuard(process.env);
    const run = spawnSync(process.execPath, [path.join(skillRoot, "scripts", "autopilot.mjs"), "run", "update README.md", "--repo", repo], {
      cwd: repo, encoding: "utf8", env: { ...base, PATH: `${binDir}:${base.PATH || ""}`, AUTOPILOT_TEST_PROVIDER_RETRY_WAIT_MS: "20" }, timeout: 120000, stdio: ["ignore", "pipe", "pipe"], shell: false,
    });
    const output = `${run.stdout || ""}\n${run.stderr || ""}`;
    const counts = fs.existsSync(countFile) ? JSON.parse(fs.readFileSync(countFile, "utf8")) : {};
    const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
    assert.equal(counts["implementer:gemini-4-neon-medium"], 2, `implementer primary count=${JSON.stringify(counts)}`);
    assert.equal(counts["implementer:gemini-4-flash-medium"], 1, `implementer fallback count=${JSON.stringify(counts)}`);
    assert.equal(state.activeRoleModels?.implementer?.model, "gemini-4-flash-medium");
    assert.match(output, /implementer: provider error \(NOT_FOUND \(code 404\) from agy \(gemini-4-neon-medium\)\); waiting 20ms before retrying once/);
    if (state.step === "read_only_containment_unavailable") {
      console.log("PASS 6: Case (c3) implementer role 404 retry + fallback succeeds (downstream verifier skipped: bwrap unavailable)");
    } else {
      assert.equal(run.status, 0, `Case (c3) implementer fallback must exit 0, got ${run.status}:\n${output.slice(-1500)}`);
      console.log("PASS 6: Case (c3) implementer role 404 retry + fallback succeeds");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 8. Case (d): Real relay-policy violation still reports relay policy ────
{
  const { tmp, run } = setupMission({
    commitInPlanner: true,
  });
  try {
    const output = `${run.stdout || ""}\n${run.stderr || ""}`;
    assert.notEqual(run.status, 0, "Case (d) real policy violation must exit non-zero");
    assert.match(output, /violated relay policy/i, "Case (d) real policy violation must still report relay policy");
    assert.doesNotMatch(output, /provider error/i, "Case (d) must not misreport policy violation as provider error");
    console.log("PASS 7: Case (d) real relay-policy violation still reports relay policy");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log("test-backlog-3-provider-404-retry: ALL CHECKS PASSED");
