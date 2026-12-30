#!/usr/bin/env node
// Backlog Open #7: Claude HTTP 403 account/subscription access refusal
// (Run 207 fixture: api_error_status=403, oauth_not_allowed_for_organization /
// oauth_org_not_allowed).
//
// Verifies:
// 1. Structured classification (ACCOUNT_ACCESS_REFUSED, non-retryable, zero
//    budget spent, preserves all structured fields, clear operator message).
// 2. Cross-adapter fallback (skips same-adapter models like claude/opus,
//    jumps straight to another adapter or free auto-fallback on another
//    adapter; no 3x / 60s retry wait).
// 3. escalation_model fallback to normal model without spending
//    implementationFailureBudget in BOTH standalone and SpecKit E2E loops,
//    recording the switch + 403 oauth_not_allowed_for_organization in
//    WATCH-REPORT.md and watch-events.jsonl.
// 4. Negative prose test: assistant prose mentioning billing/403 strings
//    never triggers classification or fallback.
// 5. Unknown PROCESS_EXIT_NONZERO: bounded retry, switches only on recurring
//    failure with no repo changes, and fails closed on partial edits / policy
//    violations / ambiguous outcomes (never silently rerun or reclassified).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { adapterDriver } from "./adapter-drivers.mjs";
import {
  FAILURE_CLASSES,
  classifyObservedFailure,
  recordFailureBudget,
  failure,
} from "./failure-contract.mjs";
import {
  decideRoleFallback,
  ACCOUNT_ACCESS_REFUSED_FAILURE_CLASS,
} from "./role-fallback.mjs";
import { extendFallbackWithFree } from "./free-fallback-discovery.mjs";
import { decideEscalationName } from "./escalation-naming.mjs";
import { decidePlanningReview } from "./planning-review-decision.mjs";
import {
  maybeSwitchFromUnavailableEscalationForTests,
  enforceAttemptFailureForTests,
} from "./autopilot.mjs";
import { extractEscalations, formatEscalationReason, buildReportModel } from "./watch-report.mjs";
import { withoutOuterGitGuard, makeSpecKitWorkflowOnly } from "./test-fixtures/workflow-order-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(here, "..");

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`PASS ${name}`);
    passed += 1;
  } else {
    console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
    failed += 1;
  }
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

// ── Exact Run 207 production fixture events ──
const RUN_207_ASSISTANT_EVENT = {
  type: "assistant",
  message: {
    model: "<synthetic>",
    role: "assistant",
    content: [
      {
        type: "text",
        text: "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)",
      },
    ],
  },
  error: "oauth_org_not_allowed",
  is_api_error_message: true,
  api_error_status: 403,
  api_error_code: "oauth_not_allowed_for_organization",
  api_error_type: "permission_error",
  api_error_origin: "first_party",
};

const RUN_207_RESULT_EVENT = {
  type: "result",
  subtype: "success",
  is_error: true,
  terminal_reason: "api_error",
  api_error_status: 403,
  api_error_code: "oauth_not_allowed_for_organization",
  api_error_type: "permission_error",
  api_error_origin: "first_party",
  result:
    "Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing (if you just paid, try again shortly)",
};

// ── 1. Structured classification & operator naming (Run 207 fixture) ──
{
  check("1a: ACCOUNT_ACCESS_REFUSED is in FAILURE_CLASSES",
    FAILURE_CLASSES.includes("ACCOUNT_ACCESS_REFUSED"));

  const claude = adapterDriver("claude");
  const events = [RUN_207_ASSISTANT_EVENT, RUN_207_RESULT_EVENT];
  const obs = claude.observe(events, {});
  const refusalObs = obs.filter((o) => o.type === "account_access_refused");

  check("1b: Claude observer emits structured account_access_refused observation",
    refusalObs.length === 1, refusalObs);
  const ev = refusalObs[0] || {};
  check("1c: structured terminal API error fields preserved on observation",
    ev.is_error === true &&
    ev.terminal_reason === "api_error" &&
    ev.api_error_status === 403 &&
    ev.api_error_code === "oauth_not_allowed_for_organization" &&
    ev.api_error_type === "permission_error" &&
    ev.error === "oauth_org_not_allowed" &&
    ev.is_api_error_message === true &&
    ev.reason === "oauth_not_allowed_for_organization",
    ev);

  const classified = classifyObservedFailure({
    exitCode: 1,
    stdout: events.map((e) => JSON.stringify(e)).join("\n"),
    stderr: "",
    startError: null,
    timedOut: false,
    driverless: false,
    evidence: obs,
  });
  check("1d: classified as ACCOUNT_ACCESS_REFUSED/adapter/non-retryable (not PROCESS_EXIT_NONZERO, AUTH_REQUIRED, or RATE_LIMITED)",
    classified?.class === "ACCOUNT_ACCESS_REFUSED" &&
    classified?.domain === "adapter" &&
    classified?.retryable === false,
    classified);

  // Direct stdout fallback without pre-populated evidence also classifies Run 207
  const direct = classifyObservedFailure({
    exitCode: 1,
    stdout: JSON.stringify(RUN_207_RESULT_EVENT),
    stderr: "",
    startError: null,
    timedOut: false,
    driverless: false,
    evidence: [],
  });
  check("1e: direct classifyObservedFailure on Run 207 result line classifies as ACCOUNT_ACCESS_REFUSED",
    direct?.class === "ACCOUNT_ACCESS_REFUSED" && direct?.retryable === false, direct);

  // Zero adapterRetryBudget consumed
  const budgetState = {};
  const budget = recordFailureBudget(budgetState, { failure_budgets: { adapterRetryBudget: 3 } }, classified, "adapter:claude:implementer");
  check("1f: ACCOUNT_ACCESS_REFUSED spends zero adapterRetryBudget",
    budget.allowed === false && budget.used === 0 && Object.keys(budgetState.failureBudgets || {}).length === 0,
    { budget, budgetState });

  // Clear operator escalation naming (not generic login AUTH_REQUIRED / QUOTA_EXCEEDED)
  const naming = decideEscalationName({
    failureClass: classified.class,
    retryable: classified.retryable,
    used: budget.used,
    limit: budget.limit,
    budget: budget.budget,
    evidence: classified.evidence,
  });
  check("1g: decideEscalationName uses distinct step and names 403 + oauth_not_allowed_for_organization without mislabeling login",
    naming.step === "account_access_refused_escalation" &&
    naming.detail.includes("403") &&
    naming.detail.includes("oauth_not_allowed_for_organization") &&
    !/logged out/i.test(naming.detail) &&
    !/QUOTA_EXCEEDED/i.test(naming.detail),
    naming);

  // Planning review decision treats ACCOUNT_ACCESS_REFUSED as non-retryable escalation
  const planDecision = decidePlanningReview({ failure: classified, budget, scope: "adapter:claude:plan_reviewer" });
  check("1h: decidePlanningReview escalates ACCOUNT_ACCESS_REFUSED immediately",
    planDecision.action === "escalate" && planDecision.code === "PLANNING_REVIEW_NON_RETRYABLE", planDecision);
}

// ── 2. Cross-adapter fallback (skip same-adapter models) ──
{
  const roleConfig = {
    adapter: "claude",
    model: "sonnet[1m]",
    fallbacks: [
      { adapter: "claude", model: "opus" },
      { adapter: "claude", model: "haiku" },
      { adapter: "antigravity", model: "gemini-4-hydrogen-high" },
    ],
  };

  const d1 = decideRoleFallback({
    role: "implementer",
    roleConfig,
    activeModel: null,
    failureClass: ACCOUNT_ACCESS_REFUSED_FAILURE_CLASS,
  });
  check("2a: decideRoleFallback skips claude/opus & claude/haiku and jumps straight to antigravity",
    d1.action === "switch" && d1.next?.adapter === "antigravity" && d1.next?.model === "gemini-4-hydrogen-high",
    d1);

  const sameOnlyConfig = {
    adapter: "claude",
    model: "sonnet[1m]",
    fallbacks: [{ adapter: "claude", model: "opus" }],
  };
  const d2 = decideRoleFallback({
    role: "implementer",
    roleConfig: sameOnlyConfig,
    activeModel: null,
    failureClass: ACCOUNT_ACCESS_REFUSED_FAILURE_CLASS,
  });
  check("2b: same-adapter-only fallbacks escalate instead of retrying claude/opus",
    d2.action === "escalate", d2);

  // Auto-discovered free fallback: NEVER on claude, CAN pick another adapter's free model
  const freeSwitched = await extendFallbackWithFree({
    decision: d2,
    role: "implementer",
    roleConfig: sameOnlyConfig,
    failureClass: ACCOUNT_ACCESS_REFUSED_FAILURE_CLASS,
    adapters: {
      claude: { free_model_pattern: "-free$" },
      opencode: { free_model_pattern: "-free$" },
    },
    discover: async (adapterId) => {
      if (adapterId === "claude") throw new Error("must never discover free models on the refused adapter");
      if (adapterId === "opencode") return ["opencode/beam-free"];
      return [];
    },
  });
  check("2c: extendFallbackWithFree never probes refused adapter and can switch to free model on another adapter",
    freeSwitched.action === "switch" && freeSwitched.next?.adapter === "opencode" && freeSwitched.next?.model === "opencode/beam-free",
    freeSwitched);
}

// ── 3. Negative prose test (ordinary assistant messages must NEVER trigger) ──
{
  const claude = adapterDriver("claude");
  const proseEvents = [
    {
      type: "assistant",
      message: {
        model: "claude-sonnet-5-5",
        role: "assistant",
        content: [
          {
            type: "text",
            text: "Note: if you see 'Claude Code can't use your Claude subscription, usually because your plan has ended or a payment is past due · Pay or renew at https://claude.ai/settings/billing' with oauth_not_allowed_for_organization or oauth_org_not_allowed, check billing.\nAUTOPILOT_TASK_RESULT={\"summary\":\"documented error\",\"taskLocalCheck\":{\"command\":\"true\",\"status\":\"passed\",\"exitCode\":0,\"summary\":\"ok\"}}",
          },
        ],
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "Documented plan has ended / payment is past due / https://claude.ai/settings/billing / oauth_not_allowed_for_organization.\nAUTOPILOT_TASK_RESULT={\"summary\":\"documented error\",\"taskLocalCheck\":{\"command\":\"true\",\"status\":\"passed\",\"exitCode\":0,\"summary\":\"ok\"}}",
    },
  ];
  const obs = claude.observe(proseEvents, {});
  check("4a: successful assistant prose mentioning billing/403 codes produces 0 account_access_refused observations",
    obs.filter((o) => o.type === "account_access_refused").length === 0, obs);

  const f = classifyObservedFailure({
    exitCode: 0,
    stdout: proseEvents.map((e) => JSON.stringify(e)).join("\n"),
    stderr: "",
    hasValidSentinel: true,
    driverless: false,
    evidence: obs,
  });
  check("4b: classifyObservedFailure returns null for successful prose mentioning billing/403", f === null, f);

  // Even a text-only error result with a valid sentinel must NOT trigger text fallback
  const sentinelWithText = [
    {
      type: "result",
      subtype: "success",
      is_error: true,
      result: "payment is past due\nAUTOPILOT_REVIEW={\"decision\":\"PASS\",\"findings\":[]}",
    },
  ];
  const fWithSentinel = classifyObservedFailure({
    exitCode: 1,
    stdout: JSON.stringify(sentinelWithText[0]),
    stderr: "",
    hasValidSentinel: true,
    driverless: false,
    evidence: claude.observe(sentinelWithText, {}),
  });
  check("4c: text-only fallback does not fire when a valid sentinel is present",
    fWithSentinel?.class !== "ACCOUNT_ACCESS_REFUSED", fWithSentinel);
}

// ── 4. Unknown PROCESS_EXIT_NONZERO: partial edits fail closed, recurrence with no changes switches ──
{
  const escModel = { adapter: "claude", model: "claude-sonnet-5-5[1m]" };
  const normalModel = { adapter: "antigravity", model: "gemini-4-hydrogen-high" };
  const cfg = {
    roles: {
      implementer: {
        adapter: normalModel.adapter,
        model: normalModel.model,
        escalation_model: escModel,
      },
    },
    policy: {
      failure_budgets: { adapterRetryBudget: 3 },
      retry_delay_ms: 0,
    },
  };

  // 4a. Unknown crash with partial repository edits -> NEVER switch or silently rerun/reclassify
  const partialState = {
    mission: "partial-crash-fixture",
    escalationPending: {
      implementer: { scopeKey: "standalone:phase-0", to: escModel, from: normalModel },
    },
    failureBudgets: {
      "adapterRetryBudget:adapter:claude:implementer": 2, // 3rd failure exhausts budget
    },
  };
  const partialCrash = {
    role: "implementer",
    adapter: escModel.adapter,
    model: escModel.model,
    escalated: true,
    status: "failed",
    touchedFiles: ["src/partial.js"],
    treeChanged: true,
    failure: failure("PROCESS_EXIT_NONZERO", "adapter", true, [{ source: "attempt", message: "segfault" }]),
  };

  const obsPartial = classifyObservedFailure({ exitCode: 139, stdout: "", stderr: "", driverless: false, evidence: [] });
  check("5a: unknown crash stays PROCESS_EXIT_NONZERO (not reclassified)",
    obsPartial?.class === "PROCESS_EXIT_NONZERO", obsPartial);

  check("5b: maybeSwitchFromUnavailableEscalation refuses to switch on partial edits",
    maybeSwitchFromUnavailableEscalationForTests(partialState, cfg, "standalone:phase-0", partialCrash, "implementer") === false);

  const enforcedPartial = enforceAttemptFailureForTests(
    cfg, partialState, "standalone:phase-0", [partialCrash], { ok: true }, { returnEscalation: true }
  );
  check("5c: enforceAttemptFailure fails closed when budget exhausts on partial-edit crash",
    enforcedPartial.budget.allowed === false && enforcedPartial.escalate !== undefined && !enforcedPartial.budget.escalationUnavailable,
    enforcedPartial);

  // 4b. Unknown crash with policy violation or ambiguous completed status -> NEVER switch
  const policyState = {
    mission: "policy-crash-fixture",
    escalationPending: { implementer: { scopeKey: "standalone:phase-0", to: escModel, from: normalModel } },
  };
  check("5d: maybeSwitch refuses on policyViolation",
    maybeSwitchFromUnavailableEscalationForTests(policyState, cfg, "standalone:phase-0", {
      ...partialCrash, touchedFiles: [], treeChanged: false, policyViolation: "git_commit_detected",
    }, "implementer") === false);
  check("5e: maybeSwitch refuses on ambiguous completed status",
    maybeSwitchFromUnavailableEscalationForTests(policyState, cfg, "standalone:phase-0", {
      ...partialCrash, touchedFiles: [], treeChanged: false, status: "completed",
    }, "implementer") === false);

  // 4c. Unknown PROCESS_EXIT_NONZERO with NO repo changes -> keeps bounded retry on 1st, switches on 2nd recurrence
  const noChangeState = {
    mission: "no-change-crash-fixture",
    escalationPending: {
      implementer: { scopeKey: "standalone:phase-0", to: escModel, from: normalModel },
    },
  };
  const cleanCrash = {
    role: "implementer",
    adapter: escModel.adapter,
    model: escModel.model,
    escalated: true,
    status: "failed",
    touchedFiles: [],
    treeChanged: false,
    failure: failure("PROCESS_EXIT_NONZERO", "adapter", true, [{ source: "attempt", message: "unknown exit 1" }]),
  };
  const rec1 = enforceAttemptFailureForTests(cfg, noChangeState, "standalone:phase-0", [cleanCrash], { ok: true }, { returnEscalation: true });
  check("5f: 1st unknown PROCESS_EXIT_NONZERO with no repo changes keeps bounded retry (does NOT switch immediately)",
    rec1.budget.allowed === true &&
    maybeSwitchFromUnavailableEscalationForTests(noChangeState, cfg, "standalone:phase-0", cleanCrash, "implementer", { requireRecurrence: true, stalled: rec1.stalled }) === false,
    rec1);

  const rec2 = enforceAttemptFailureForTests(cfg, noChangeState, "standalone:phase-0", [cleanCrash], { ok: true }, { returnEscalation: true });
  check("5g: 2nd recurring unknown PROCESS_EXIT_NONZERO with no repo changes switches back to normal model",
    maybeSwitchFromUnavailableEscalationForTests(noChangeState, cfg, "standalone:phase-0", cleanCrash, "implementer", { requireRecurrence: true, stalled: rec2.stalled }) === true &&
    noChangeState.escalationUnavailable?.["standalone:phase-0"]?.to === `${normalModel.adapter}/${normalModel.model}`,
    { rec2, escalationUnavailable: noChangeState.escalationUnavailable });
}

// ── 5. E2E Helpers (fake claude + fake agy CLIs) ──
const FAKE_CLAUDE_LAUNCHER = `#!/bin/sh
# real target: "claude.com"
set -eu
exec "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/claude.com" "$@"
`;

function makeFakeClaudeTarget() {
  return `#!/usr/bin/env node
"use strict";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.284 (Claude Code)"); process.exit(0); }
if (args.includes("--help")) {
  console.log("--model --effort -p --output-format --input-format --allowedTools --disallowedTools --settings --permission-mode --continue --session-id --resume");
  process.exit(0);
}
if (args[0] === "auth" && args[1] === "status") { console.log("Logged in using OAuth (claude.ai)"); process.exit(0); }
let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  const roleMatch = stdin.match(/ROLE=([a-z_]+)/i);
  const role = roleMatch ? roleMatch[1].toLowerCase() : "probe";
  if (role === "probe") {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "OK" }) + "\\n");
    process.exit(0);
  }
  // Emit exact Run 207 structured events and exit 1
  process.stdout.write(JSON.stringify(${JSON.stringify(RUN_207_ASSISTANT_EVENT)}) + "\\n");
  process.stdout.write(JSON.stringify(${JSON.stringify(RUN_207_RESULT_EVENT)}) + "\\n");
  process.exit(1);
});
`;
}

function makeFakeAgyBin() {
  return `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("agy 1.0.0-fake"); process.exit(0); }
if (args.includes("--help")) {
  console.log("Usage: agy --mode --input-format --output-format --model --effort --conversation --continue -p --print-timeout");
  process.exit(0);
}
if (args[0] === "models") { console.log("gemini-4-hydrogen-medium\\ngemini-4-flash-medium"); process.exit(0); }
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

  if (role === "planner") {
    const planMatch = prompt.match(/Write the (?:narrative )?plan to exactly:\\s*(.*)/);
    const tasksMatch = prompt.match(/Write the phased checklist to exactly:\\s*(.*)/);
    if (planMatch && tasksMatch) {
      fs.writeFileSync(planMatch[1].trim(), "# Plan\\n\\nObjective: update README.md\\n");
      fs.writeFileSync(tasksMatch[1].trim(), "## Phase 1: Fixture\\n\\n- [ ] T001 Update README.md\\n");
      return finishOk("agy-planner", "Wrote plan and tasks.");
    }
    const featureFromPrompt = prompt.match(/specs\\/([^\\/\\s]+)\\//);
    if (/Planning phase: specify/.test(prompt)) {
      const dir = path.join(repoDir, "specs", "001-fixture-feature");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "spec.md"), "# Spec\\n\\nUpdate README.md.\\n");
      fs.mkdirSync(path.join(repoDir, ".specify"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, ".specify", "feature.json"), JSON.stringify({ feature_directory: "specs/001-fixture-feature" }));
      return finishOk("agy-planner-specify", "Wrote spec.");
    }
    if (/Planning phase: plan/.test(prompt) && featureFromPrompt) {
      fs.writeFileSync(path.join(repoDir, "specs", featureFromPrompt[1], "plan.md"), "# Plan\\n\\nUpdate README.md.\\n");
      return finishOk("agy-planner-plan", "Wrote plan.");
    }
    if (/Planning phase: tasks/.test(prompt) && featureFromPrompt) {
      fs.writeFileSync(path.join(repoDir, "specs", featureFromPrompt[1], "tasks.md"), "## Phase 1: Fixture\\n\\n- [ ] T001 Update README.md (README.md:1)\\n");
      return finishOk("agy-planner-tasks", "Wrote tasks.");
    }
    return finishOk("agy-planner", "Wrote plan.");
  }

  if (role === "implementer") {
    fs.appendFileSync(path.join(repoDir, "README.md"), "edit-by-" + model + "\\n");
    return finishOk("agy-impl-" + model, "AUTOPILOT_TASK_RESULT=" + JSON.stringify({
      summary: "updated README.md",
      taskLocalCheck: { command: "true", status: "passed", exitCode: 0, summary: "ok" },
    }));
  }

  if (role === "code_reviewer") {
    const finding = "T001: README.md still needs a final verification marker";
    if (!prompt.includes("Round 1:") && !prompt.includes("Round 2:")) {
      return finishOk("agy-cr-1", "AUTOPILOT_REVIEW=" + JSON.stringify({ decision: "FAIL", findings: [finding] }));
    }
    if (prompt.includes("Round 1:") && !prompt.includes("Round 2:")) {
      return finishOk("agy-cr-2", "AUTOPILOT_REVIEW=" + JSON.stringify({
        decision: "FAIL",
        findings: [finding],
        previous: [{ finding, status: "not_fixed" }],
      }));
    }
    return finishOk("agy-cr-pass", "AUTOPILOT_REVIEW=" + JSON.stringify({
      decision: "PASS",
      findings: [],
      previous: [{ finding, status: "fixed" }],
    }));
  }

  return finishOk("agy-" + role, "AUTOPILOT_REVIEW=" + JSON.stringify({ decision: "PASS", findings: [] }));
});
`;
}

function readAllRunResults(root) {
  const results = [];
  (function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "result.json") results.push(JSON.parse(fs.readFileSync(full, "utf8")));
    }
  })(root);
  return results.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

function runAutopilot(repo, binDir, args, timeoutMs = 180000) {
  const base = withoutOuterGitGuard({ ...process.env });
  const env = { ...base, PATH: `${binDir}:${base.PATH || ""}` };
  return spawnSync(process.execPath, [path.join(skillRoot, "scripts", "autopilot.mjs"), ...args, "--repo", repo], {
    cwd: repo,
    encoding: "utf8",
    env,
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  });
}

function setupE2ERepo({ framework, implementerConfig }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `ap-b7-${framework}-`));
  const repo = path.join(tmp, "repo");
  const binDir = path.join(tmp, "bin");
  const logFile = path.join(tmp, "calls.json");
  const simStateFile = path.join(tmp, "sim-state.json");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "backlog7-test@example.invalid"]);
  git(repo, ["config", "user.name", "Backlog 7 Test"]);
  fs.writeFileSync(path.join(repo, "README.md"), "initial\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);

  if (framework === "speckit") {
    makeSpecKitWorkflowOnly(repo);
  }

  fs.writeFileSync(path.join(binDir, "claude"), FAKE_CLAUDE_LAUNCHER);
  fs.chmodSync(path.join(binDir, "claude"), 0o755);
  fs.writeFileSync(path.join(binDir, "claude.com"), makeFakeClaudeTarget());
  fs.chmodSync(path.join(binDir, "claude.com"), 0o755);
  fs.writeFileSync(path.join(binDir, "agy"), makeFakeAgyBin());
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

  const config = {
    schema_version: "3.0",
    project: { repo: ".", planning_framework: framework, state_file: ".autopilot/state.json", runs_dir: ".autopilot/runs" },
    roles: {
      planner: agyRole,
      plan_reviewer: agyRole,
      implementer: implementerConfig(agyRole),
      code_reviewer: agyRole,
      verifier: agyRole,
    },
    workflow: {
      specReview: false,
      planReview: true,
      analysisAfterTasks: false,
      implementationReview: true,
      finalReview: false,
      autoApproveSpec: false,
      autoApprovePlan: false,
      parallelIndependentTasks: false,
      gsdPlanningReview: false,
      standaloneSpec: false,
      relaySafety: { block_git_commit_push: true, verify_read_only_by_snapshot: true, capture_touched_files: true, persist_role_sessions: true },
    },
    gates: { commands: [], env_allowlist: [], require_reviewer: true, network_isolation: true },
    policy: {
      max_plan_revisions: 3,
      retry_delay_ms: 60000, // Deliberately 60s to prove no 60s retry wait occurs!
      escalate_after_not_fixed: 1,
      checkpoint_after_task: true,
      checkpoint_after_phase: true,
      require_human_commit: true,
      fail_closed_on_relay_violation: true,
      free_model_auto_fallback: false,
      failure_budgets: {
        implementationFailureBudget: 5,
        verificationFailureBudget: 5,
        adapterRetryBudget: 3,
        infrastructureRetryBudget: 2,
      },
    },
    safety: { allow_git_commit: false, allow_git_push: false, allow_destructive_operations: false },
    planning: {
      speckit: { workflow_file: ".specify/workflows/speckit/workflow.yml", task_candidates: [".specify/tasks.md", "specs/*/tasks.md", "specs/*/tasks/*.md"] },
      gsd: { phase_root: ".planning/phases", run_plan_verify: false, run_state_validate: false, write_summary_artifacts: true, write_verification_artifacts: true, write_uat_artifact: true, use_gsd_tools_when_available: false, parallelization: { enabled: false, plan_level: false, task_level: false, max_concurrent_agents: 1, min_plans_for_parallel: 99 }, planning_review: { enabled: false, review_after_each_stage: true, stages: ["discuss", "research", "plan", "plan-check"], max_revisions: 3, read_only_reviewer: true } },
    },
    capabilities: { project_defaults: [], role_requirements: {}, safety_denied: [], legacy_text_inference: false, verification: { browser: "native", require_browser: "when-task-requires" } },
  };

  fs.mkdirSync(path.join(repo, ".autopilot"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify(config, null, 2));

  return { tmp, repo, binDir, logFile };
}

function readWatchEvents(missionDir) {
  const file = path.join(missionDir, "watch-events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function findMissionDir(repo) {
  const missionsRoot = path.join(repo, ".autopilot", "missions");
  for (const name of fs.readdirSync(missionsRoot)) {
    if (name === "planning") continue;
    return path.join(missionsRoot, name);
  }
  return null;
}

// ── 6. E2E Cross-adapter fallback: claude/sonnet[1m] skips claude/opus, jumps straight to antigravity ──
{
  const env = setupE2ERepo({
    framework: "standalone",
    implementerConfig: () => ({
      adapter: "claude",
      model: "sonnet[1m]",
      reasoning: "low",
      variant: "",
      resume: false,
      model_source: "default",
      model_verified_at: null,
      capabilities_verified_at: null,
      fallbacks: [
        { adapter: "claude", model: "opus", reasoning: "low", variant: "" },
        { adapter: "antigravity", model: "gemini-4-hydrogen-medium", reasoning: "medium", variant: "" },
      ],
    }),
  });
  try {
    const startMs = Date.now();
    const run = runAutopilot(env.repo, env.binDir, ["run", "update README"]);
    const elapsedMs = Date.now() - startMs;
    check("6a: standalone cross-adapter fallback mission completed without 60s wait",
      run.status === 0 && elapsedMs < 45000,
      { status: run.status, elapsedMs, stderr: (run.stderr || "").slice(-1000), stdout: (run.stdout || "").slice(-1000) });

    const results = readAllRunResults(path.join(env.repo, ".autopilot"));
    const implRuns = results.filter((r) => r.role === "implementer");
    check("6b: claude/sonnet[1m] called once, claude/opus NEVER called, antigravity called directly",
      implRuns.some((r) => r.adapter === "claude" && r.model === "sonnet[1m]" && r.failure?.class === "ACCOUNT_ACCESS_REFUSED") &&
      implRuns.filter((r) => r.adapter === "claude").length === 1 &&
      !implRuns.some((r) => r.adapter === "claude" && r.model === "opus") &&
      implRuns.some((r) => r.adapter === "antigravity" && r.status === "completed"),
      implRuns.map((r) => ({ adapter: r.adapter, model: r.model, status: r.status, failure: r.failure?.class })));

    const state = JSON.parse(fs.readFileSync(path.join(env.repo, ".autopilot", "state.json"), "utf8"));
    check("6c: zero adapterRetryBudget consumed by ACCOUNT_ACCESS_REFUSED",
      Object.keys(state.failureBudgets || {}).filter((k) => k.startsWith("adapterRetryBudget:")).length === 0,
      state.failureBudgets);
  } finally {
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
}

// ── 7. E2E escalation_model fallback in BOTH standalone and SpecKit loops ──
for (const framework of ["standalone", "speckit"]) {
  const env = setupE2ERepo({
    framework,
    implementerConfig: (agyRole) => ({
      ...agyRole,
      escalation_model: { adapter: "claude", model: "claude-sonnet-5-5[1m]", reasoning: "high" },
    }),
  });
  try {
    const startMs = Date.now();
    const run = runAutopilot(env.repo, env.binDir, ["run", "update README"]);
    const elapsedMs = Date.now() - startMs;
    check(`7a (${framework}): mission completed via escalation_model fallback to normal without 60s retry wait`,
      run.status === 0 && elapsedMs < 45000,
      { status: run.status, elapsedMs, stderr: (run.stderr || "").slice(-1200), stdout: (run.stdout || "").slice(-1200) });

    const results = readAllRunResults(path.join(env.repo, ".autopilot"));
    const claudeRuns = results.filter((r) => r.adapter === "claude");
    check(`7b (${framework}): claude escalation_model invoked exactly once (no 3x identical-infrastructure retries)`,
      claudeRuns.length === 1 &&
      claudeRuns[0].model === "claude-sonnet-5-5[1m]" &&
      claudeRuns[0].failure?.class === "ACCOUNT_ACCESS_REFUSED",
      claudeRuns.map((r) => ({ adapter: r.adapter, model: r.model, status: r.status, failure: r.failure?.class })));

    const state = JSON.parse(fs.readFileSync(path.join(env.repo, ".autopilot", "state.json"), "utf8"));
    check(`7c (${framework}): no adapterRetryBudget spent and implementationFailureBudget spent only for the 2 CR FAILs (not for 403)`,
      Object.keys(state.failureBudgets || {}).filter((k) => k.startsWith("adapterRetryBudget:")).length === 0 &&
      Object.entries(state.failureBudgets || {}).every(([k, v]) => !k.startsWith("implementationFailureBudget:") || v === 2),
      state.failureBudgets);

    const missionDir = findMissionDir(env.repo);
    const events = missionDir ? readWatchEvents(missionDir) : [];
    const unavailEvent = events.find((ev) => ev.type === "model_escalation" && ev.source === "escalation_unavailable");
    check(`7d (${framework}): watch-events.jsonl records escalation_unavailable switch with 403 oauth_not_allowed_for_organization`,
      Boolean(unavailEvent) &&
      unavailEvent.unavailable === true &&
      unavailEvent.apiErrorStatus === 403 &&
      unavailEvent.apiErrorCode === "oauth_not_allowed_for_organization" &&
      unavailEvent.reason === "oauth_not_allowed_for_organization",
      unavailEvent);

    const watchReportPath = missionDir ? path.join(missionDir, "WATCH-REPORT.md") : "";
    const watchReport = watchReportPath && fs.existsSync(watchReportPath) ? fs.readFileSync(watchReportPath, "utf8") : "";
    check(`7e (${framework}): WATCH-REPORT.md records escalation model unavailable switch and 403 oauth_not_allowed_for_organization`,
      watchReport.includes("escalation model unavailable → back to") &&
      watchReport.includes("403 oauth_not_allowed_for_organization") &&
      watchReport.includes("account/subscription access refused"),
      watchReport);
  } finally {
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
}

console.log("");
if (failed > 0) {
  console.error(`${failed} checks failed, ${passed} passed.`);
  process.exit(1);
}
console.log(`All ${passed} checks passed.`);
