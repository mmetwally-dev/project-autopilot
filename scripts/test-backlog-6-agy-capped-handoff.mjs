#!/usr/bin/env node
// Backlog Open #6: AGY (antigravity) CAPPED runs must persist conversation_id
// into result.sessionId, trigger the 1-turn wrap-up resume (`--conversation
// <sessionId>`), write a real hand-off note, and pass it to the next
// continuation session — verified across BOTH standalone AND SpecKit loops,
// for both write (`implementer`) and read-only (`verifier`) roles, plus the
// non-resumable fallback when killed before any conversation_id arrives.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {adapterDriver, sessionIdFromEvents} from "./adapter-drivers.mjs";
import {agySessionIdFromEvents} from "./agy-events.mjs";
import {loadAndMigrateConfig} from "./config-migration.mjs";
import {executionEnvelopeContext} from "./execution-envelope.mjs";
import {makeSpecKitWorkflowOnly, withoutOuterGitGuard} from "./test-fixtures/workflow-order-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(here, "..");

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`PASS ${name}`);
    return true;
  }
  failures += 1;
  console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
  return false;
}

// ---------------------------------------------------------------------------
// Part 1: Unit checks for AGY conversation_id -> sessionIdFromEvents
// ---------------------------------------------------------------------------
{
  const driver = adapterDriver("antigravity");
  const cidInit = "9ec58bfd-4e9c-4f5e-83a5-9d907e9c6b1f";
  const cidStep = "4a7b2c1d-1234-4abc-9def-0123456789ab";
  const cidProse = "11111111-2222-4333-8444-555555555555";
  const usage = {input_tokens: 1000, output_tokens: 40, thinking_tokens: 0, cache_read_tokens: 100, total_tokens: 1140};

  // 1. Truncated stream after init + step_update (no final result event)
  const truncatedStdout = [
    JSON.stringify({event: "init", conversation_id: cidInit, init: {cwd: "/repo", model: "gemini-4-hydrogen-high"}}),
    JSON.stringify({event: "step_update", step_update: {conversation_id: cidInit, step_index: 0, state: "DONE", step_type: "user_input"}}),
    JSON.stringify({event: "step_update", step_update: {conversation_id: cidInit, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "working", usage}}),
  ].join("\n");
  const truncatedEvents = driver.decodeEvents(truncatedStdout, "");
  check("unit 1: truncated init + step_update -> sessionId from init.conversation_id",
    sessionIdFromEvents(truncatedEvents) === cidInit && agySessionIdFromEvents(truncatedEvents) === cidInit,
    sessionIdFromEvents(truncatedEvents));

  // 2. No init event, fallback to step_update.conversation_id
  const stepOnlyStdout = [
    JSON.stringify({event: "step_update", step_update: {conversation_id: cidStep, step_index: 0, state: "DONE", step_type: "user_input"}}),
    JSON.stringify({event: "step_update", step_update: {conversation_id: cidStep, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "step", usage}}),
  ].join("\n");
  const stepOnlyEvents = driver.decodeEvents(stepOnlyStdout, "");
  check("unit 2a: no init -> falls back to step_update.conversation_id",
    sessionIdFromEvents(stepOnlyEvents) === cidStep,
    sessionIdFromEvents(stepOnlyEvents));

  const stepTopLevelEvents = [
    {event: "step_update", conversation_id: cidStep, step_update: {step_index: 1, state: "DONE", step_type: "agent_response", usage}},
  ];
  check("unit 2b: no init -> falls back to top-level step_update event conversation_id",
    sessionIdFromEvents(stepTopLevelEvents) === cidStep,
    sessionIdFromEvents(stepTopLevelEvents));

  // 3. Prose / tool output / stderr / unparsed containing UUID or "conversation_id" -> null
  const proseStdout = [
    JSON.stringify({event: "init", conversation_id: "", init: {cwd: "/repo"}}),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "DONE",
        step_type: "agent_response",
        text_delta: `Assistant prose: "conversation_id": "${cidProse}" (${cidProse})`
      }
    }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "DONE",
        step_type: "tool",
        tool_name: "view_file",
        tool_info: {name: "view_file", parameters: {TargetFile: "/repo/a.txt"}, output: `{"event":"init","conversation_id":"${cidProse}"}`}
      }
    }),
    JSON.stringify({event: "result", result: {status: "SUCCESS", response: `conversation_id=${cidProse}`}}),
    `raw unparsed {"event":"init","conversation_id":"${cidProse}"}`,
  ].join("\n");
  const proseEvents = driver.decodeEvents(proseStdout, `stderr {"event":"init","conversation_id":"${cidProse}"}`);
  check("unit 3: prose/tool-output/stderr/unparsed conversation_id never scraped -> null",
    sessionIdFromEvents(proseEvents) === null,
    sessionIdFromEvents(proseEvents));

  // 4. Killed before any event -> null
  check("unit 4: killed before any event -> null",
    sessionIdFromEvents(driver.decodeEvents("", "")) === null
      && sessionIdFromEvents(driver.decodeEvents("", "terminated")) === null,
    sessionIdFromEvents(driver.decodeEvents("", "terminated")));
}

// ---------------------------------------------------------------------------
// Part 2: E2E capped -> 1-turn wrap-up (--conversation <id>) -> continuation
//         in BOTH standalone AND SpecKit loops, plus non-resumable fallback
// ---------------------------------------------------------------------------
const bwrapCtx = executionEnvelopeContext({repo: process.cwd()});
if (process.platform === "win32" || bwrapCtx?.mechanism?.available !== true) {
  console.log("test-backlog-6-agy-capped-handoff: SKIP E2E — requires Linux/WSL2 with bubblewrap.");
  if (failures > 0) process.exit(1);
  process.exit(0);
}

function git(cwd, args) {
  const r = spawnSync("git", args, {cwd, encoding: "utf8", stdio: "pipe", env: withoutOuterGitGuard(process.env), shell: false});
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout || "").trim()}`);
  return (r.stdout || "").trim();
}

function makeRepo(prefix) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `ap-b6-${prefix}-`));
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "b6@example.invalid"]);
  git(repo, ["config", "user.name", "Backlog 6 Test"]);
  fs.writeFileSync(path.join(repo, "README.md"), "init\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

function makeFakeHome(prefix) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `ap-b6-home-${prefix}-`));
  const agyDir = path.join(home, ".gemini", "antigravity-cli");
  fs.mkdirSync(agyDir, {recursive: true});
  fs.writeFileSync(path.join(agyDir, "antigravity-oauth-token"), "{\"access_token\":\"fake\"}\n", {mode: 0o600});
  fs.writeFileSync(path.join(agyDir, "settings.json"), "{\"permissions\":{\"allow\":[]}}\n", {mode: 0o600});
  return home;
}

function makeConfig(repo, framework, {capImplementer = true, capVerifier = true} = {}) {
  const agyRole = {
    adapter: "antigravity",
    model: "gemini-4-hydrogen-high",
    reasoning: "high",
    variant: "",
    resume: false,
    model_source: "default",
    model_verified_at: null,
    capabilities_verified_at: null
  };
  const caps = {};
  if (capImplementer) caps.implementer = {max_turns: 2, max_tokens: 300000, extra_sessions: 2, wrap_up_at_tokens: 250000};
  if (capVerifier) caps.verifier = {max_turns: 2, max_tokens: 300000, extra_sessions: 2, wrap_up_at_tokens: 250000};
  const cfg = {
    schema_version: "3.0",
    project: {repo: ".", planning_framework: framework, state_file: ".autopilot/state.json", runs_dir: ".autopilot/runs"},
    roles: {planner: agyRole, plan_reviewer: agyRole, implementer: agyRole, code_reviewer: agyRole, verifier: agyRole},
    workflow: {
      specReview: true, planReview: true, analysisAfterTasks: true, implementationReview: false, finalReview: false,
      autoApproveSpec: false, autoApprovePlan: false, parallelIndependentTasks: false, gsdPlanningReview: false, standaloneSpec: false,
      relaySafety: {block_git_commit_push: true, verify_read_only_by_snapshot: true, capture_touched_files: true, persist_role_sessions: true}
    },
    gates: {commands: [], env_allowlist: [], require_reviewer: true, network_isolation: true},
    policy: {
      max_plan_revisions: 3, retry_delay_ms: 0, checkpoint_after_task: true, checkpoint_after_phase: true,
      require_human_commit: true, fail_closed_on_relay_violation: true,
      failure_budgets: {implementationFailureBudget: 5, verificationFailureBudget: 5, adapterRetryBudget: 5, infrastructureRetryBudget: 5},
      ...(capImplementer ? {per_task_max_turns: 2, per_task_max_tokens: 300000, continuation_allowance: 2, handoff_wrapup_tokens: 250000} : {}),
      caps,
    },
    safety: {allow_git_commit: false, allow_git_push: false, allow_destructive_operations: false},
    planning: {
      speckit: {workflow_file: ".specify/workflows/speckit/workflow.yml", task_candidates: [".specify/tasks.md", "specs/*/tasks.md", "specs/*/tasks/*.md"]},
      gsd: {phase_root: ".planning/phases", run_plan_verify: true, run_state_validate: true, write_summary_artifacts: true, write_verification_artifacts: true, write_uat_artifact: true, use_gsd_tools_when_available: false, parallelization: {enabled: false, plan_level: false, task_level: false, max_concurrent_agents: 1, min_plans_for_parallel: 99}, planning_review: {enabled: false, review_after_each_stage: true, stages: ["discuss", "research", "plan", "plan-check"], max_revisions: 3, read_only_reviewer: true}}
    },
    capabilities: {project_defaults: [], role_requirements: {}, safety_denied: [], legacy_text_inference: false, verification: {browser: "native", require_browser: "when-task-requires"}}
  };
  const cfgFile = path.join(repo, ".autopilot", "config.json");
  fs.mkdirSync(path.dirname(cfgFile), {recursive: true});
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
  loadAndMigrateConfig(cfgFile, {persist: true});
}

function makeFakeAgy(binDir, {verifierEmitInit = true} = {}) {
  const agyPath = path.join(binDir, "agy");
  fs.writeFileSync(agyPath, `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write("agy 1.1.19\\n");
  process.exit(0);
}

const flagValue = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
};

const home = process.env.HOME || "";
const mode = flagValue("--mode");
const convArg = flagValue("--conversation");
const settingsArg = flagValue("--settings");
const verifierEmitInit = ${JSON.stringify(verifierEmitInit)};

if (settingsArg) {
  if (!fs.existsSync(settingsArg)) {
    process.stderr.write("missing --settings file: " + settingsArg + "\\n");
    process.exit(2);
  }
  JSON.parse(fs.readFileSync(settingsArg, "utf8"));
}

let rawStdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => { rawStdin += chunk; });
process.stdin.on("end", () => {
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const emit = obj => process.stdout.write(JSON.stringify(obj) + "\\n");
  const usage = {input_tokens: 500, output_tokens: 20, thinking_tokens: 0, cache_read_tokens: 100, total_tokens: 620};

  let prompt = rawStdin;
  for (const line of rawStdin.split(/\\r?\\n/).filter(Boolean)) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && parsed.event === "user" && typeof parsed.message?.content === "string") {
        prompt = parsed.message.content;
        break;
      }
    } catch {}
  }

  const roleLine = (prompt.trimStart().split(/\\r?\\n/, 1)[0] || "");
  const role = roleLine.startsWith("ROLE=") ? roleLine.slice("ROLE=".length) : "";
  const convDir = path.join(home, ".gemini", "antigravity-cli", "conversations");

  (async () => {
    // 1-turn wrap-up resume (--conversation <id>)
    if (convArg) {
      const convFile = path.join(convDir, convArg + ".json");
      if (!fs.existsSync(convFile)) {
        emit({event: "result", result: {conversation_id: convArg, status: "ERROR", error: "Conversation not found: " + convArg, num_turns: 0}});
        process.stderr.write("Conversation not found: " + convArg + "\\n");
        process.exit(1);
      }
      const saved = JSON.parse(fs.readFileSync(convFile, "utf8"));
      const match = /Write your hand-off note NOW to (\\S+)/.exec(prompt);
      if (!match) {
        process.stderr.write("fake-agy wrap-up: missing note path in prompt\\n");
        process.exit(1);
      }
      const notePath = match[1].replace(/[.,;:]+$/, "");
      const marker = "AGY-WRAPUP-REAL-NOTE-" + (saved.role || role || "unknown") + " cid=" + convArg;
      fs.mkdirSync(path.dirname(notePath), {recursive: true});
      const isReadOnly = mode === "plan";
      const noteBody = isReadOnly
        ? [
            "## Checked and clear",
            "- README.md (" + marker + ")",
            "",
            "## Findings (final)",
            "- (none)",
            "",
            "## Remaining",
            "- Final PASS confirmation (" + marker + ")",
            "",
            "## Dead ends",
            "- (none)",
          ].join("\\n") + "\\n"
        : [
            "## 1. Done",
            "- Prepared README.md edit (" + marker + ")",
            "",
            "## 2. Found",
            "- README.md:1 needs fixture line (" + marker + ")",
            "",
            "## 3. Next",
            "- Append line to README.md and emit AUTOPILOT_TASK_RESULT (" + marker + ")",
            "",
            "## 4. Dead ends",
            "- (none)",
          ].join("\\n") + "\\n";
      fs.writeFileSync(notePath, noteBody);
      fs.writeFileSync(path.join(path.dirname(notePath), "wrapup-receipt-" + (saved.role || role) + ".json"), JSON.stringify({
        conversationId: convArg,
        role: saved.role || role,
        mode,
        settingsArg,
        notePath,
        args,
      }));
      emit({event: "init", conversation_id: convArg, init: {cwd: process.cwd(), model: "gemini-4-hydrogen-high"}});
      emit({event: "step_update", step_update: {conversation_id: convArg, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: "wrote note", usage}});
      emit({event: "result", result: {conversation_id: convArg, status: "SUCCESS", response: "wrote note", duration_seconds: 1, num_turns: 1, usage}});
      process.exit(0);
    }

    const cid = "agy-" + (role || "role") + "-" + crypto.randomUUID();
    const persistConv = () => {
      fs.mkdirSync(convDir, {recursive: true});
      fs.writeFileSync(path.join(convDir, cid + ".json"), JSON.stringify({cid, role, mode, cwd: process.cwd()}));
    };

    const finish = (text) => {
      emit({event: "step_update", step_update: {conversation_id: cid, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: text, usage}});
      emit({event: "result", result: {conversation_id: cid, status: "SUCCESS", response: text, duration_seconds: 1, num_turns: 1, usage}});
      process.exit(0);
    };

    if (role === "planner") {
      persistConv();
      emit({event: "init", conversation_id: cid, init: {cwd: process.cwd(), model: "gemini-4-hydrogen-high"}});
      const specStepMatch = prompt.match(/^Planning phase:\\s*(specify|plan|tasks)\\./m);
      const specStep = specStepMatch ? specStepMatch[1] : null;
      if (specStep === "specify") {
        const fdir = path.join("specs", "001-agy-feature");
        fs.mkdirSync(".specify", {recursive: true});
        fs.writeFileSync(path.join(".specify", "feature.json"), JSON.stringify({feature_directory: "specs/001-agy-feature"}));
        fs.mkdirSync(path.join(fdir, "checklists"), {recursive: true});
        fs.writeFileSync(path.join(fdir, "spec.md"), "# Spec\\n\\nAdd a fixture line to README.md\\n");
        fs.writeFileSync(path.join(fdir, "checklists", "requirements.md"), "- [x] Spec ready\\n");
        return finish("Created spec.md");
      }
      if (specStep === "plan") {
        const fdir = path.join("specs", "001-agy-feature");
        fs.mkdirSync(fdir, {recursive: true});
        fs.writeFileSync(path.join(fdir, "plan.md"), "# Plan\\n\\nAppend agy-impl-done to README.md\\n");
        return finish("Created plan.md");
      }
      if (specStep === "tasks") {
        const fdir = path.join("specs", "001-agy-feature");
        fs.mkdirSync(fdir, {recursive: true});
        fs.writeFileSync(path.join(fdir, "tasks.md"), "## Phase 1: General\\n\\n- [ ] T001 Add a fixture line to README.md — accept: done ; verify: check\\n");
        return finish("Created tasks.md");
      }
      const planMatch = prompt.match(/Write the (?:narrative )?plan to exactly:\\s*(.*)/);
      const tasksMatch = prompt.match(/Write the phased checklist to exactly:\\s*(.*)/);
      const legacyM = !planMatch ? prompt.match(/Write the plan to exactly:\\s*(.*)/) : null;
      const planPath = planMatch ? planMatch[1].trim() : legacyM ? legacyM[1].trim() : null;
      if (!planPath) { process.stderr.write("fake-agy: no plan path in prompt\\n"); process.exit(1); }
      fs.mkdirSync(path.dirname(planPath), {recursive: true});
      fs.writeFileSync(planPath, "# Plan\\n\\nObjective: add a fixture line to README.md\\n");
      const tasksPath = tasksMatch ? tasksMatch[1].trim() : planPath.replace(/PLAN\\.md$/, "TASKS.md");
      fs.writeFileSync(tasksPath, "## Phase 1: General\\n\\n- [ ] 1. Add a fixture line to README.md — accept: done ; verify: check\\n");
      return finish("Wrote standalone plan.");
    }

    if (role === "plan_reviewer") {
      persistConv();
      emit({event: "init", conversation_id: cid, init: {cwd: process.cwd(), model: "gemini-4-hydrogen-high"}});
      return finish("AUTOPILOT_REVIEW=" + JSON.stringify({decision: "PASS", findings: []}));
    }

    if (role === "implementer") {
      persistConv();
      emit({event: "init", conversation_id: cid, init: {cwd: process.cwd(), model: "gemini-4-hydrogen-high"}});
      if (prompt.includes("AGY-WRAPUP-REAL-NOTE-implementer")) {
        fs.appendFileSync("README.md", "agy-impl-done\\n");
        return finish("Implemented after wrapup.\\nAUTOPILOT_TASK_RESULT=" + JSON.stringify({
          summary: "Added fixture line to README.md after continuation.",
          taskLocalCheck: {command: "check", status: "passed", exitCode: 0, summary: "ok"}
        }));
      }
      // First run: emit 3 turns (> max_turns: 2) and hold open WITHOUT result so cap monitor kills it.
      for (let i = 1; i <= 3; i += 1) {
        emit({event: "step_update", step_update: {conversation_id: cid, step_index: i, state: "DONE", step_type: "agent_response", text_delta: "impl turn " + i, usage}});
        await sleep(30);
      }
      await sleep(5000);
      return finish("AUTOPILOT_TASK_RESULT=" + JSON.stringify({summary: "late", taskLocalCheck: {command: "check", status: "passed", exitCode: 0, summary: "ok"}}));
    }

    if (role === "code_reviewer") {
      persistConv();
      emit({event: "init", conversation_id: cid, init: {cwd: process.cwd(), model: "gemini-4-hydrogen-high"}});
      return finish("AUTOPILOT_REVIEW=" + JSON.stringify({decision: "PASS", findings: []}));
    }

    if (role === "verifier") {
      if (verifierEmitInit) {
        persistConv();
        emit({event: "init", conversation_id: cid, init: {cwd: process.cwd(), model: "gemini-4-hydrogen-high"}});
        if (prompt.includes("AGY-WRAPUP-REAL-NOTE-verifier")) {
          return finish("AUTOPILOT_REVIEW=" + JSON.stringify({decision: "PASS", findings: []}));
        }
        // First run: emit 3 turns (> max_turns: 2) and hold open WITHOUT result so cap monitor kills it.
        for (let i = 1; i <= 3; i += 1) {
          emit({event: "step_update", step_update: {conversation_id: cid, step_index: i, state: "DONE", step_type: "agent_response", text_delta: "verify turn " + i, usage}});
          await sleep(30);
        }
        await sleep(5000);
        return finish("AUTOPILOT_REVIEW=" + JSON.stringify({decision: "INCOMPLETE", findings: []}));
      }
      // verifierEmitInit === false: test non-resumable fallback (killed before any init / conversation_id)
      const briefPath = path.join(process.cwd(), ".autopilot");
      const hasPriorFallback = prompt.includes("Checked and clear: (none)") || prompt.includes("Prior dead ends");
      void briefPath;
      if (hasPriorFallback) {
        emit({event: "init", conversation_id: cid, init: {cwd: process.cwd(), model: "gemini-4-hydrogen-high"}});
        return finish("AUTOPILOT_REVIEW=" + JSON.stringify({decision: "PASS", findings: []}));
      }
      for (let i = 1; i <= 3; i += 1) {
        emit({event: "step_update", step_update: {step_index: i, state: "DONE", step_type: "agent_response", text_delta: "no-cid turn " + i, usage}});
        await sleep(30);
      }
      await sleep(5000);
      return finish("AUTOPILOT_REVIEW=" + JSON.stringify({decision: "INCOMPLETE", findings: []}));
    }

    process.stderr.write("fake-agy: unknown role " + role + "\\n");
    process.exit(1);
  })();
});
`, "utf8");
  fs.chmodSync(agyPath, 0o755);
}

function findFiles(root, predicate) {
  const found = [];
  (function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (predicate(full, entry.name)) found.push(full);
    }
  })(root);
  return found;
}

function loadRuns(repo) {
  return findFiles(path.join(repo, ".autopilot"), (_f, n) => n === "result.json")
    .map(file => {
      const dir = path.dirname(file);
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      const statusFile = path.join(dir, "status.json");
      const status = fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, "utf8")) : {};
      const briefFile = path.join(dir, "brief.txt");
      const brief = fs.existsSync(briefFile) ? fs.readFileSync(briefFile, "utf8") : "";
      return {file, dir, data, status, brief};
    })
    .sort((a, b) => Date.parse(a.data.startedAt || 0) - Date.parse(b.data.startedAt || 0));
}

// ---------------------------------------------------------------------------
// Run E2E in both standalone and SpecKit
// ---------------------------------------------------------------------------
for (const framework of ["standalone", "speckit"]) {
  const repo = makeRepo(framework);
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), `ap-b6-bin-${framework}-`));
  const fakeHome = makeFakeHome(framework);
  try {
    if (framework === "speckit") makeSpecKitWorkflowOnly(repo);
    makeConfig(repo, framework, {capImplementer: true, capVerifier: true});
    makeFakeAgy(binDir, {verifierEmitInit: true});

    const env = {...withoutOuterGitGuard({...process.env}), HOME: fakeHome, PATH: `${binDir}:${process.env.PATH || ""}`};
    const r = spawnSync(process.execPath, [path.join(skillRoot, "scripts", "autopilot.mjs"), "run", "add a fixture line to README.md", "--repo", repo], {
      cwd: repo, env, encoding: "utf8", timeout: 180000, stdio: ["ignore", "pipe", "pipe"], shell: false
    });
    check(`[${framework}] mission completes cleanly (exit 0)`, r.status === 0, {
      status: r.status,
      stderr: r.stderr?.slice(-800),
      stdout: r.stdout?.slice(-800)
    });

    const runs = loadRuns(repo);
    for (const roleName of ["implementer", "verifier"]) {
      const roleRuns = runs.filter(x => x.data.role === roleName);
      const cappedRun = roleRuns.find(x => x.data.capped?.wrapUp === true && x.status.note !== "wrap-up");
      const wrapRun = roleRuns.find(x => x.status.note === "wrap-up");
      const contRun = roleRuns.find(x => x.status.note !== "wrap-up" && x.data.status === "completed" && !x.data.capped);

      check(`[${framework}] ${roleName}: capped run recorded non-null sessionId from init.conversation_id`,
        Boolean(cappedRun?.data?.sessionId) && cappedRun.data.sessionId.startsWith(`agy-${roleName}-`),
        cappedRun?.data);

      check(`[${framework}] ${roleName}: wrapUp status is model_wrote with resumedSession=true`,
        cappedRun?.data?.wrapUp?.status === "model_wrote" && cappedRun?.data?.wrapUp?.resumedSession === true,
        cappedRun?.data?.wrapUp);

      const wrapArgs = wrapRun?.data?.invocation?.args || [];
      const convIdx = wrapArgs.indexOf("--conversation");
      const resumedCid = convIdx >= 0 ? wrapArgs[convIdx + 1] : null;
      check(`[${framework}] ${roleName}: wrap-up run invoked with --conversation <sessionId>`,
        Boolean(resumedCid) && resumedCid === cappedRun?.data?.sessionId,
        {resumedCid, expected: cappedRun?.data?.sessionId, wrapArgs});

      const expectedMode = roleName === "verifier" ? "plan" : "accept-edits";
      const modeIdx = wrapArgs.indexOf("--mode");
      check(`[${framework}] ${roleName}: wrap-up run preserves --mode ${expectedMode} and --settings`,
        modeIdx >= 0 && wrapArgs[modeIdx + 1] === expectedMode && wrapArgs.includes("--settings"),
        wrapArgs);

      const marker = `AGY-WRAPUP-REAL-NOTE-${roleName}`;
      const expectedCidTag = `cid=${cappedRun?.data?.sessionId}`;
      check(`[${framework}] ${roleName}: continuation brief receives real wrap-up handoff note (not empty fallback)`,
        Boolean(contRun)
          && contRun.brief.includes(marker)
          && contRun.brief.includes(expectedCidTag)
          && !contRun.brief.includes("Checked and clear: (none)"),
        {hasCont: Boolean(contRun), expectedCidTag, briefSnippet: contRun?.brief?.slice(0, 600)});

      check(`[${framework}] ${roleName}: wrap-up run completed with matching sessionId`,
        wrapRun?.data?.status === "completed" && wrapRun?.data?.sessionId === cappedRun?.data?.sessionId,
        wrapRun?.data);
    }
  } finally {
    fs.rmSync(repo, {recursive: true, force: true});
    fs.rmSync(binDir, {recursive: true, force: true});
    fs.rmSync(fakeHome, {recursive: true, force: true});
  }
}

// ---------------------------------------------------------------------------
// Scenario 3: Run killed before any conversation_id arrives -> sessionId: null
//             and existing non-resumable orchestrator fallback preserved
// ---------------------------------------------------------------------------
{
  const repo = makeRepo("no-cid");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-b6-bin-nocid-"));
  const fakeHome = makeFakeHome("nocid");
  try {
    makeConfig(repo, "standalone", {capImplementer: false, capVerifier: true});
    makeFakeAgy(binDir, {verifierEmitInit: false});

    const env = {...withoutOuterGitGuard({...process.env}), HOME: fakeHome, PATH: `${binDir}:${process.env.PATH || ""}`};
    const r = spawnSync(process.execPath, [path.join(skillRoot, "scripts", "autopilot.mjs"), "run", "add a fixture line to README.md", "--repo", repo], {
      cwd: repo, env, encoding: "utf8", timeout: 180000, stdio: ["ignore", "pipe", "pipe"], shell: false
    });
    check("[no-cid] mission completes after orchestrator fallback (exit 0)", r.status === 0, {
      status: r.status,
      stderr: r.stderr?.slice(-600),
      stdout: r.stdout?.slice(-600)
    });

    const runs = loadRuns(repo);
    const verifierRuns = runs.filter(x => x.data.role === "verifier");
    const cappedV = verifierRuns.find(x => x.data.capped?.wrapUp === true);
    const wrapV = verifierRuns.find(x => x.status.note === "wrap-up");
    check("[no-cid] verifier killed before any conversation_id records sessionId: null",
      cappedV != null && cappedV.data.sessionId === null,
      cappedV?.data);
    check("[no-cid] wrap-up resume is NOT spawned and falls back to orchestrator_fallback",
      wrapV == null && cappedV?.data?.wrapUp?.status === "orchestrator_fallback" && cappedV?.data?.wrapUp?.resumeTurn === "not_resumable",
      cappedV?.data?.wrapUp);
  } finally {
    fs.rmSync(repo, {recursive: true, force: true});
    fs.rmSync(binDir, {recursive: true, force: true});
    fs.rmSync(fakeHome, {recursive: true, force: true});
  }
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\ntest-backlog-6-agy-capped-handoff: ALL CHECKS PASSED");
