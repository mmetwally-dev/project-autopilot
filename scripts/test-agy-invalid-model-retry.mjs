#!/usr/bin/env node
// Backlog #5: transient agy "invalid model selection" (agy_invalid_model_selection)
// is retried ONCE for the same candidate (short wait), then moves to the role's
// next fallback; escalates only when every candidate fails the same way.
// Other INVOCATION_MISMATCH causes keep today's handling.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { decodeAgyEvents, observeAgyEvents, isAgyInvalidModelSelectionFailure } from "./agy-events.mjs";
import { classifyObservedFailure } from "./failure-contract.mjs";
import { decideRoleFallback, AGY_INVALID_MODEL_REASON } from "./role-fallback.mjs";
import * as standalone from "../adapters/standalone.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(here, "..");

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

function withoutOuterGitGuard(env) {
  const out = { ...env };
  for (const k of Object.keys(out)) {
    if (k.startsWith("AUTOPILOT_GIT_GUARD") || k === "GIT_EXEC_PATH" || k === "GIT_CONFIG_PARAMETERS") delete out[k];
  }
  return out;
}

// ── 1. Pure unit checks ──────────────────────────────────────────────────────
{
  const rejection = 'invalid model selection (--model "gemini-4-hydrogen-medium" --effort "medium"): --effort is not supported';
  const events = decodeAgyEvents("", rejection);
  const obs = observeAgyEvents(events);
  const f = classifyObservedFailure({ exitCode: 1, stdout: "", stderr: rejection, evidence: obs, adapter: "antigravity" });
  assert.equal(f.class, "INVOCATION_MISMATCH");
  assert.equal(f.retryable, false);
  assert.equal(isAgyInvalidModelSelectionFailure(f, "antigravity"), true, "agy_invalid_model_selection must be detected");

  // Other INVOCATION_MISMATCH (e.g. OpenCode agent_not_found / invalid_model) must NOT match
  const opencodeFail = classifyObservedFailure({
    exitCode: 1,
    stdout: "",
    stderr: "Agent not found: foo",
    evidence: [{ type: "agent_not_found", source: "opencode", message: "Agent not found: foo" }],
    adapter: "opencode",
  });
  assert.equal(opencodeFail.class, "INVOCATION_MISMATCH");
  assert.equal(isAgyInvalidModelSelectionFailure(opencodeFail, "opencode"), false, "other INVOCATION_MISMATCH must stay untouched");

  const roleConfig = {
    adapter: "antigravity",
    model: "gemini-4-hydrogen-medium",
    reasoning: "medium",
    fallbacks: [{ adapter: "antigravity", model: "gemini-3.8-flash-medium", reasoning: "medium" }],
  };
  const sw = decideRoleFallback({
    role: "implementer",
    roleConfig,
    activeModel: null,
    failureClass: "INVOCATION_MISMATCH",
    failureReason: AGY_INVALID_MODEL_REASON,
  });
  assert.equal(sw.action, "switch", "agy_invalid_model_selection switches to fallback");
  assert.equal(sw.next.model, "gemini-3.8-flash-medium");

  const esc = decideRoleFallback({
    role: "implementer",
    roleConfig,
    activeModel: roleConfig.fallbacks[0],
    failureClass: "INVOCATION_MISMATCH",
    failureReason: AGY_INVALID_MODEL_REASON,
  });
  assert.equal(esc.action, "escalate", "agy_invalid_model_selection escalates when all candidates fail");

  const other = decideRoleFallback({
    role: "implementer",
    roleConfig,
    activeModel: null,
    failureClass: "INVOCATION_MISMATCH",
  });
  assert.equal(other.action, "none", "other INVOCATION_MISMATCH causes keep action: none");
  console.log("PASS 1: unit checks for isAgyInvalidModelSelectionFailure and decideRoleFallback");
}

// ── 2. Fake agy binary helper ────────────────────────────────────────────────
function makeFakeAgyScript({ countFile, failPrimary, failFallback }) {
  return `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const COUNT_FILE = ${JSON.stringify(countFile)};
const FAIL_LIMITS = {
  "gemini-4-hydrogen-medium": ${Number(failPrimary)},
  "gemini-3.8-flash-medium": ${Number(failFallback)},
};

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
  console.log("gemini-4-hydrogen-medium\\ngemini-3.8-flash-medium");
  process.exit(0);
}

const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args[modelIdx + 1] : "default";
const effortIdx = args.indexOf("--effort");
const effort = effortIdx >= 0 ? args[effortIdx + 1] : "medium";

let rawStdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { rawStdin += c; });
process.stdin.on("end", () => {
  // stream-json input wraps prompt in a JSON line or raw text
  let prompt = rawStdin;
  try {
    const first = JSON.parse(rawStdin.trim().split("\\n")[0]);
    const c = first?.message?.content ?? first?.content;
    prompt = typeof c === "string" ? c : JSON.stringify(c ?? rawStdin);
  } catch {}

  const roleMatch = prompt.match(/ROLE=([a-z_]+)/i);
  const role = roleMatch ? roleMatch[1].toLowerCase() : "unknown";

  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  const finishOk = (sid, text) => {
    emit({ type: "system", subtype: "init", session_id: sid });
    emit({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
    emit({ type: "result", subtype: "success", is_error: false, result: text });
    process.exit(0);
  };

  if (role === "implementer") {
    const counts = fs.existsSync(COUNT_FILE) ? JSON.parse(fs.readFileSync(COUNT_FILE, "utf8")) : {};
    counts[model] = (counts[model] || 0) + 1;
    fs.writeFileSync(COUNT_FILE, JSON.stringify(counts));

    const failLimit = Number(FAIL_LIMITS[model] || 0);
    if (counts[model] <= failLimit) {
      process.stderr.write('invalid model selection (--model "' + model + '" --effort "' + effort + '"): --effort is not supported\\n');
      process.exit(1);
    }
    const repoMatch = prompt.match(/REPOSITORY=([^\\n]+)/);
    const repoDir = repoMatch ? repoMatch[1].trim() : process.cwd();
    fs.appendFileSync(path.join(repoDir, "README.md"), "updated by " + model + "\\n");
    return finishOk("agy-impl-" + model, "AUTOPILOT_TASK_RESULT=" + JSON.stringify({
      summary: "updated README.md",
      taskLocalCheck: { command: "true", status: "passed", exitCode: 0, summary: "ok" },
    }));
  }

  if (role === "planner") {
    const planMatch = prompt.match(/Write the (?:narrative )?plan to exactly:\\s*(.*)/);
    const tasksMatch = prompt.match(/Write the phased checklist to exactly:\\s*(.*)/);
    if (planMatch && tasksMatch) {
      fs.writeFileSync(planMatch[1].trim(), "# Plan\\n\\nObjective: update README.md\\n");
      fs.writeFileSync(tasksMatch[1].trim(), "## Phase 1: General\\n\\n- [ ] T001 Update README.md\\n");
    }
    return finishOk("agy-planner", "Wrote the plan.");
  }

  return finishOk("agy-" + role, "AUTOPILOT_REVIEW=" + JSON.stringify({ decision: "PASS", findings: [] }));
});
`;
}

function setupCase({ failPrimary, failFallback }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-agy-invalid-"));
  const repo = path.join(tmp, "repo");
  const binDir = path.join(tmp, "bin");
  const countFile = path.join(tmp, "counts.json");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "agy-test@example.invalid"]);
  git(repo, ["config", "user.name", "Agy Test"]);
  fs.writeFileSync(path.join(repo, "README.md"), "initial\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);

  fs.writeFileSync(path.join(binDir, "agy"), makeFakeAgyScript({ countFile, failPrimary, failFallback }));
  fs.chmodSync(path.join(binDir, "agy"), 0o755);

  const agyRole = {
    adapter: "antigravity",
    model: "gemini-4-hydrogen-medium",
    reasoning: "medium",
    variant: "",
    resume: false,
    model_source: "default",
    model_verified_at: null,
    capabilities_verified_at: null,
  };
  const implRole = {
    ...agyRole,
    fallbacks: [
      { adapter: "antigravity", model: "gemini-3.8-flash-medium", reasoning: "medium", variant: "" },
    ],
  };
  const config = {
    schema_version: "3.0",
    project: { repo: ".", planning_framework: "standalone", state_file: ".autopilot/state.json", runs_dir: ".autopilot/runs" },
    roles: { planner: agyRole, plan_reviewer: agyRole, implementer: implRole, code_reviewer: agyRole, verifier: agyRole },
    workflow: {
      specReview: false, planReview: false, analysisAfterTasks: false, implementationReview: false, finalReview: false,
      autoApproveSpec: true, autoApprovePlan: true, parallelIndependentTasks: false, gsdPlanningReview: false, standaloneSpec: false,
      relaySafety: { block_git_commit_push: true, verify_read_only_by_snapshot: true, capture_touched_files: true, persist_role_sessions: true },
    },
    gates: { commands: [], env_allowlist: [], require_reviewer: false, network_isolation: true },
    policy: {
      max_plan_revisions: 2, retry_delay_ms: 0, checkpoint_after_task: true, checkpoint_after_phase: true,
      require_human_commit: true, fail_closed_on_relay_violation: true,
      failure_budgets: { implementationFailureBudget: 3, verificationFailureBudget: 3, adapterRetryBudget: 3, infrastructureRetryBudget: 2 },
    },
    safety: { allow_git_commit: false, allow_git_push: false, allow_destructive_operations: false },
    planning: {
      speckit: { workflow_file: ".specify/workflows/speckit/workflow.yml", task_candidates: [".specify/tasks.md", "specs/*/tasks.md"] },
      gsd: { phase_root: ".planning/phases", run_plan_verify: false, run_state_validate: false, write_summary_artifacts: false, write_verification_artifacts: false, write_uat_artifact: false, use_gsd_tools_when_available: false, parallelization: { enabled: false, plan_level: false, task_level: false, max_concurrent_agents: 1, min_plans_for_parallel: 99 }, planning_review: { enabled: false, review_after_each_stage: false, stages: ["discuss"], max_revisions: 1, read_only_reviewer: true } },
    },
    capabilities: { project_defaults: [], role_requirements: {}, safety_denied: [], legacy_text_inference: false, verification: { browser: "native", require_browser: "never" } },
  };
  const planFile = standalone.planPath(repo, "001-agy-test");
  const tasksFile = standalone.tasksPath(repo, "001-agy-test");
  fs.mkdirSync(path.dirname(planFile), { recursive: true });
  fs.writeFileSync(planFile, "# Plan\n\nObjective: update README.md\n");
  fs.writeFileSync(tasksFile, "## Phase 1: General\n\n- [ ] T001 Update README.md\n");
  fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify(config, null, 2));
  fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify({
    version: 1,
    phase: "tasks_ready",
    step: "tasks_ready",
    phaseIndex: 0,
    attempt: 1,
    mission: "001-agy-test",
    planningRequest: "update README.md",
  }, null, 2));

  const base = withoutOuterGitGuard(process.env);
  const env = {
    ...base,
    PATH: `${binDir}:${base.PATH || ""}`,
  };
  const run = spawnSync(process.execPath, [path.join(skillRoot, "scripts", "autopilot.mjs"), "run", "update README.md", "--repo", repo], {
    cwd: repo, encoding: "utf8", env, timeout: 120000, stdio: ["ignore", "pipe", "pipe"], shell: false,
  });
  const counts = fs.existsSync(countFile) ? JSON.parse(fs.readFileSync(countFile, "utf8")) : {};
  const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
  const runDetails = [];
  (function walk(d) {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name === "result.json") {
        const dir = path.dirname(full);
        const errPath = path.join(dir, "stderr.log");
        const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
        runDetails.push({
          dir: path.basename(dir),
          role: parsed.role ?? null,
          taskRef: parsed.taskRef ?? null,
          failure: parsed.failure ?? null,
          stderr: fs.existsSync(errPath) ? fs.readFileSync(errPath, "utf8").slice(-300) : null,
        });
      }
    }
  })(path.join(repo, ".autopilot"));
  return { tmp, repo, run, counts, state, runDetails };
}

// ── 3. Case A: fails once on primary then succeeds -> no fallback, no escalation
{
  const { tmp, run, counts, state, runDetails } = setupCase({ failPrimary: 1, failFallback: 0 });
  try {
    const implRuns = runDetails.filter((r) => r.role === "implementer");
    assert.equal(counts["gemini-4-hydrogen-medium"], 2, `Case A should try primary twice, got ${JSON.stringify(counts)}`);
    assert.equal(counts["gemini-3.8-flash-medium"] || 0, 0, `Case A should not switch to fallback, got ${JSON.stringify(counts)}`);
    assert.equal(implRuns.length, 2, `Case A should have 2 implementer runs, got ${JSON.stringify(implRuns)}`);
    assert.equal(implRuns[0].failure?.class, "INVOCATION_MISMATCH");
    assert.equal(implRuns[1].failure, null);
    if (state.step === "read_only_containment_unavailable") {
      console.log("SKIP Case A full-mission completion (read_only_containment_unavailable: bwrap unavailable in this environment)");
    } else {
      assert.equal(run.status, 0, `Case A should exit 0, phase=${state.phase} step=${state.step} runs=${JSON.stringify(runDetails)} stderr:\n${(run.stderr || "").slice(-1000)}`);
      assert.equal(state.phase, "complete", `Case A mission should reach phase=complete, got ${state.phase}`);
      console.log("PASS 2: Case A (fail once then succeed -> same-candidate retry, no escalation)");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 4. Case B: primary fails twice -> moves to fallback -> succeeds
{
  const { tmp, run, counts, state, runDetails } = setupCase({ failPrimary: 2, failFallback: 0 });
  try {
    const implRuns = runDetails.filter((r) => r.role === "implementer");
    assert.equal(counts["gemini-4-hydrogen-medium"], 2, `Case B should try primary twice before switching, got ${JSON.stringify(counts)}`);
    assert.equal(counts["gemini-3.8-flash-medium"], 1, `Case B should succeed on fallback, got ${JSON.stringify(counts)}`);
    assert.equal(state.activeRoleModels?.implementer?.model, "gemini-3.8-flash-medium", "Case B should record sticky fallback");
    assert.equal(implRuns.length, 3, `Case B should have 3 implementer runs, got ${JSON.stringify(implRuns)}`);
    assert.equal(implRuns[0].failure?.class, "INVOCATION_MISMATCH");
    assert.equal(implRuns[1].failure?.class, "INVOCATION_MISMATCH");
    assert.equal(implRuns[2].failure, null);
    if (state.step === "read_only_containment_unavailable") {
      console.log("SKIP Case B full-mission completion (read_only_containment_unavailable: bwrap unavailable in this environment)");
    } else {
      assert.equal(run.status, 0, `Case B should exit 0, phase=${state.phase} step=${state.step} runs=${JSON.stringify(runDetails)} stderr:\n${(run.stderr || "").slice(-1000)}`);
      assert.equal(state.phase, "complete", `Case B mission should reach phase=complete, got ${state.phase}`);
      console.log("PASS 3: Case B (primary fails twice -> switches to fallback and succeeds)");
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ── 5. Case C: every candidate fails -> escalates
{
  const { tmp, run, counts, state } = setupCase({ failPrimary: 5, failFallback: 5 });
  try {
    assert.notEqual(run.status, 0, "Case C should escalate when all candidates fail");
    assert.equal(counts["gemini-4-hydrogen-medium"], 2, `Case C should try primary twice, got ${JSON.stringify(counts)}`);
    assert.equal(counts["gemini-3.8-flash-medium"], 2, `Case C should try fallback twice, got ${JSON.stringify(counts)}`);
    assert.equal(state.phase, "escalated", `Case C state.phase should be escalated, got ${state.phase}`);
    assert.equal(state.step, "non_retryable_failure", `Case C state.step should be non_retryable_failure, got ${state.step}`);
    console.log("PASS 4: Case C (every candidate fails twice -> escalates)");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

console.log("test-agy-invalid-model-retry: ALL CHECKS PASSED");
