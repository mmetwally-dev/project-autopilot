#!/usr/bin/env node
// Backlog #4: verify-evidence check for misreported attempted/missing Verify outcomes.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  findAgentVerifyEvidence,
  evaluateTaskVerifyEvidence,
} from "./phase-precheck.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name}: ${err?.message || err}`);
    failed += 1;
  }
}

const REAL_VERIFY_CMD = "npx vitest run 'apps/web/src/app/[locale]/(admin)/admin/PlanDistributionPanel.test.tsx'";

// ── 1. findAgentVerifyEvidence unit tests ─────────────────────────────────

check("findAgentVerifyEvidence: exact command passed", () => {
  const events = [
    {
      type: "item.completed",
      item: {
        id: "cmd-1",
        type: "command_execution",
        command: REAL_VERIFY_CMD,
        aggregated_output: " Test Files  1 passed (1)\n      Tests  4 passed (4)\n",
        exit_code: 0,
        status: "completed",
      },
    },
  ];
  const res = findAgentVerifyEvidence({ verifyCommand: REAL_VERIFY_CMD, events });
  assert.equal(res.found, true);
  assert.equal(res.passed, true);
  assert.equal(res.exitCode, 0);
  assert.ok(res.outputTail.includes("Tests  4 passed (4)"));
});

check("findAgentVerifyEvidence: chained after a heredoc (real mission run shape)", () => {
  const chainedCmd = [
    "cat <<'EOF' > .autopilot/missions/011/handoff/T13.md",
    "1. Done: updated PlanDistributionPanel",
    "2. Found: ok",
    "3. Next: verification still needed",
    "EOF",
    REAL_VERIFY_CMD,
  ].join("\n");
  const events = [
    {
      type: "item.started",
      item: { id: "cmd-2", type: "command_execution", command: chainedCmd, status: "in_progress" },
    },
    {
      type: "item.completed",
      item: {
        id: "cmd-2",
        type: "command_execution",
        command: chainedCmd,
        aggregated_output: " Test Files  1 passed (1)\n      Tests  4 passed (4)",
        exit_code: 0,
        status: "completed",
      },
    },
  ];
  const res = findAgentVerifyEvidence({ verifyCommand: REAL_VERIFY_CMD, events });
  assert.equal(res.found, true);
  assert.equal(res.passed, true);
  assert.equal(res.exitCode, 0);
  assert.ok(res.outputTail.includes("1 passed (1)"));
});

check("findAgentVerifyEvidence: single vs double quotes and collapsed whitespace", () => {
  const doubleQuoted = 'npx   vitest run "apps/web/src/app/[locale]/(admin)/admin/PlanDistributionPanel.test.tsx"';
  const events = [
    {
      type: "item.completed",
      item: {
        type: "command_execution",
        command: `echo ok && ${doubleQuoted}`,
        aggregated_output: " Test Files  1 passed (1)\n      Tests  4 passed (4)",
        exit_code: 0,
        status: "completed",
      },
    },
  ];
  const res = findAgentVerifyEvidence({ verifyCommand: REAL_VERIFY_CMD, events });
  assert.equal(res.found, true);
  assert.equal(res.passed, true);
  assert.equal(res.exitCode, 0);
});

check("findAgentVerifyEvidence: exit 0 but 'Tests 1 failed' -> not passed", () => {
  const events = [
    {
      type: "item.completed",
      item: {
        type: "command_execution",
        command: REAL_VERIFY_CMD,
        aggregated_output: " Test Files  1 failed (1)\n      Tests  1 failed | 3 passed (4)",
        exit_code: 0,
        status: "completed",
      },
    },
  ];
  const res = findAgentVerifyEvidence({ verifyCommand: REAL_VERIFY_CMD, events });
  assert.equal(res.found, true);
  assert.equal(res.passed, false);
  assert.equal(res.exitCode, 0);
});

check("findAgentVerifyEvidence: exit 1 -> not passed", () => {
  const events = [
    {
      type: "item.completed",
      item: {
        type: "command_execution",
        command: REAL_VERIFY_CMD,
        aggregated_output: "AssertionError: expected 1 to equal 2",
        exit_code: 1,
        status: "failed",
      },
    },
  ];
  const res = findAgentVerifyEvidence({ verifyCommand: REAL_VERIFY_CMD, events });
  assert.equal(res.found, true);
  assert.equal(res.passed, false);
  assert.equal(res.exitCode, 1);
});

check("findAgentVerifyEvidence: no matching command -> not found", () => {
  const events = [
    {
      type: "item.completed",
      item: {
        type: "command_execution",
        command: "git status",
        aggregated_output: "On branch verify-evidence",
        exit_code: 0,
        status: "completed",
      },
    },
  ];
  const res = findAgentVerifyEvidence({ verifyCommand: REAL_VERIFY_CMD, events });
  assert.equal(res.found, false);
  assert.equal(res.passed, false);
  assert.equal(res.exitCode, null);
  assert.equal(res.outputTail, "");
});

check("findAgentVerifyEvidence: verify command only inside heredoc body -> not found", () => {
  const heredocOnly = [
    "cat <<'EOF' > handoff.md",
    `3. Next: run ${REAL_VERIFY_CMD}`,
    "EOF",
  ].join("\n");
  const events = [
    {
      type: "item.completed",
      item: {
        type: "command_execution",
        command: heredocOnly,
        aggregated_output: "",
        exit_code: 0,
        status: "completed",
      },
    },
  ];
  const res = findAgentVerifyEvidence({ verifyCommand: REAL_VERIFY_CMD, events });
  assert.equal(res.found, false);
  assert.equal(res.passed, false);
});

check("findAgentVerifyEvidence: non-codex events -> not found", () => {
  const events = [
    {
      type: "tool_use",
      part: {
        tool: "bash",
        state: {
          status: "completed",
          input: { command: REAL_VERIFY_CMD },
          output: "Tests 4 passed (4)",
          metadata: { exit: 0 },
        },
      },
    },
    { type: "assistant", message: { content: [{ type: "text", text: "done" }] } },
  ];
  const res = findAgentVerifyEvidence({ verifyCommand: REAL_VERIFY_CMD, events });
  assert.equal(res.found, false);
  assert.equal(res.passed, false);
  assert.equal(res.exitCode, null);
});

// ── 2. evaluateTaskVerifyEvidence decision helper unit tests ──────────────

const SAMPLE_TASK = {
  text: `- [ ] T13 PlanDistributionPanel — Verify: ${REAL_VERIFY_CMD}`,
};

check("decision: attempted + evidence pass -> completed (no orchestrator run)", () => {
  let orchestratorCalls = 0;
  const events = [
    {
      type: "item.completed",
      item: {
        type: "command_execution",
        command: REAL_VERIFY_CMD,
        aggregated_output: " Test Files  1 passed (1)\n      Tests  4 passed (4)",
        exit_code: 0,
        status: "completed",
      },
    },
  ];
  const res = evaluateTaskVerifyEvidence({
    task: SAMPLE_TASK,
    taskLocalCheckStatus: "attempted",
    events,
    cwd: "/repo",
    env: {},
    shellGuard: {},
    runCommand: () => {
      orchestratorCalls += 1;
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(res.action, "completed");
  assert.equal(res.source, "agent_evidence");
  assert.equal(res.command, REAL_VERIFY_CMD);
  assert.equal(res.exitCode, 0);
  assert.equal(orchestratorCalls, 0);
});

check("decision: attempted + no evidence + orchestrator pass -> completed", () => {
  const calls = [];
  const res = evaluateTaskVerifyEvidence({
    task: SAMPLE_TASK,
    taskLocalCheckStatus: "attempted",
    events: [],
    cwd: "/repo",
    env: { TEST: "1" },
    shellGuard: { mode: "test" },
    runCommand: (cwd, cmd, env, guard, opts) => {
      calls.push({ cwd, cmd, env, guard, opts });
      return { status: 0, stdout: "Tests 4 passed (4)\n", stderr: "" };
    },
  });
  assert.equal(res.action, "completed");
  assert.equal(res.source, "orchestrator");
  assert.equal(res.command, REAL_VERIFY_CMD);
  assert.equal(res.exitCode, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cwd, "/repo");
  assert.equal(calls[0].opts.untrusted, true);
  assert.equal(calls[0].opts.pipe, true);
});

check("decision: attempted + orchestrator fail -> continue with failure output", () => {
  const res = evaluateTaskVerifyEvidence({
    task: SAMPLE_TASK,
    taskLocalCheckStatus: "attempted",
    events: [],
    cwd: "/repo",
    env: {},
    shellGuard: {},
    runCommand: () => ({ status: 1, stdout: "", stderr: "FAIL PlanDistributionPanel.test.tsx" }),
  });
  assert.equal(res.action, "continue");
  assert.equal(res.reason, "verify_failed");
  assert.equal(res.source, "orchestrator");
  assert.equal(res.exitCode, 1);
  assert.equal(res.command, REAL_VERIFY_CMD);
  assert.ok(res.output.includes("FAIL PlanDistributionPanel.test.tsx"));
});

check("decision: passed -> unchanged (never runs orchestrator)", () => {
  let called = false;
  const res = evaluateTaskVerifyEvidence({
    task: SAMPLE_TASK,
    taskLocalCheckStatus: "passed",
    events: [],
    cwd: "/repo",
    runCommand: () => {
      called = true;
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(res.action, "unchanged");
  assert.equal(res.reason, "already_passed");
  assert.equal(called, false);
});

check("decision: failed -> unchanged (preserves existing failed-check path)", () => {
  let called = false;
  const res = evaluateTaskVerifyEvidence({
    task: SAMPLE_TASK,
    taskLocalCheckStatus: "failed",
    events: [],
    cwd: "/repo",
    runCommand: () => {
      called = true;
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(res.action, "unchanged");
  assert.equal(res.reason, "reported_failed");
  assert.equal(called, false);
});

check("decision: no Verify command -> unchanged (never runs orchestrator)", () => {
  let called = false;
  const res = evaluateTaskVerifyEvidence({
    task: { text: "- [ ] T14 Task without a verify clause" },
    taskLocalCheckStatus: "attempted",
    events: [],
    cwd: "/repo",
    runCommand: () => {
      called = true;
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(res.action, "unchanged");
  assert.equal(res.reason, "no_verify_command");
  assert.equal(called, false);
});

// ── 3. Wiring checks: both Standalone and SpecKit loops call shared helper ─

check("wiring: autopilot.mjs exposes events on relay result and wires runTaskVerifyEvidence in BOTH loops", () => {
  const auto = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");

  assert.ok(
    auto.includes("evaluateTaskVerifyEvidence"),
    "autopilot.mjs must import and delegate to evaluateTaskVerifyEvidence",
  );
  assert.ok(
    auto.includes("function runTaskVerifyEvidence("),
    "runTaskVerifyEvidence shared helper missing",
  );
  assert.ok(
    auto.includes('Object.defineProperty(result,"events"'),
    "runRelay must attach decoded events to result in memory without serializing to result.json",
  );

  const cappedEvCalls = auto.match(/runTaskVerifyEvidence\(c,s,\{task:phaseTasks\[taskIndex\],taskLocalCheckStatus:null,events:taskImpl\.events,cwd:repo\}\)/g) || [];
  assert.equal(cappedEvCalls.length, 2, "expected 2 capped verify-evidence call sites (Standalone + SpecKit)");

  const attemptedEvCalls = auto.match(/runTaskVerifyEvidence\(c,s,\{task:phaseTasks\[taskIndex\],taskLocalCheckStatus:parsed\.taskLocalCheck\.status,events:taskImpl\.events,cwd:repo\}\)/g) || [];
  assert.equal(attemptedEvCalls.length, 2, "expected 2 attempted verify-evidence call sites (Standalone + SpecKit)");

  const agentLogs = auto.match(/Task \$\{taskId\}: verify passed \(agent run evidence\) — task done/g) || [];
  assert.equal(agentLogs.length, 4, "expected agent-evidence pass log at all 4 sites");

  const orchLogs = auto.match(/Task \$\{taskId\}: verify passed \(orchestrator run\) — task done/g) || [];
  assert.equal(orchLogs.length, 4, "expected orchestrator-run pass log at all 4 sites");
});

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
