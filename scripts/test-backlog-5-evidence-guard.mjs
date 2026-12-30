#!/usr/bin/env node
// Backlog #5 Part 1 (Layer B — P0): evidence guard & PASS-refusal loop breaker.
//
// Covers:
// 1. Unit tests for `reviewerLinkedToolResults`, `resolveReviewerEvidence`,
//    `shouldRefusePassForEvidence`, `parseCommandSpec`, `isEquivalentRerun`,
//    `classifySandboxCacheErofs`, `doesGateCoverBlockedTool`,
//    `normalizeRefusalFingerprint`, and loop-breaker state helpers.
// 2. Real e2e subprocess tests (`node scripts/autopilot.mjs run`) in BOTH
//    standalone AND SpecKit loops covering:
//    - pass after EROFS + equivalent `--configLoader runner --no-cache` rerun
//    - fail -> implementer retry -> complete
//    - blocked (unresolved cache EROFS) -> retry reviewer once, then escalate
//      with zero implementer bounce and zero implementation budget consumed
//    - loop breaker on 0-file implementer run (2nd occurrence stops)
//    - loop breaker on 3x same normalized refusal regardless of file changes
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {
  linkedVerifyCommandsForPhase,
  reviewerLinkedToolResults,
  resolveReviewerEvidence,
  shouldRefusePassForEvidence,
  parseCommandSpec,
  isEquivalentRerun,
  classifySandboxCacheErofs,
  doesGateCoverBlockedTool,
  normalizeRefusalFingerprint,
  recordPassRefusalAndCheckLoopBreaker,
  noteImplementerTreeChangeForRefusalLoop,
} from "./failure-contract.mjs";
import {withoutOuterGitGuard} from "./test-fixtures/workflow-order-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(here, "..");

const tempDirs = new Set();
process.on("exit", () => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, {recursive: true, force: true}); } catch { /* best-effort */ }
  }
});

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail).slice(0, 1200)}` : ""}`);
  }
}

// =========================================================================
// PART 1: Unit tests
// =========================================================================
{
  const linked = linkedVerifyCommandsForPhase(
    [{text: 'T1 ; verify: npx vitest run "apps/web/src/a.test.ts" "tests/unit/b.test.ts"'}],
    []
  );
  const ocBash = (command, exit, extra = {}) => ({
    observations: [{
      event: {
        type: "tool",
        part: {
          tool: "bash",
          state: {
            input: {command, ...(extra.workdir ? {workdir: extra.workdir} : {})},
            metadata: {exit, ...(extra.stderr ? {stderr: extra.stderr} : {}), ...(extra.stdout ? {stdout: extra.stdout} : {}), ...(extra.aggregated_output ? {aggregated_output: extra.aggregated_output} : {})},
          },
        },
      },
    }],
  });
  const cxExec = (command, exit_code, extra = {}) => ({
    observations: [{
      event: {
        item: {
          type: "command_execution",
          command,
          exit_code,
          ...(extra.cwd ? {cwd: extra.cwd} : {}),
          ...(extra.aggregated_output ? {aggregated_output: extra.aggregated_output} : {}),
          ...(extra.stderr ? {stderr: extra.stderr} : {}),
          ...(extra.stdout ? {stdout: extra.stdout} : {}),
        },
      },
    }],
  });

  // 1a. bash -lc / sh -c unwrapped; output & cwd preserved; EROFS + equivalent rerun -> pass
  const erofsOut = "Error: EROFS: read-only file system, open '/workspace/repository/node_modules/.vite-temp/vitest.config.ts.timestamp-1766731234567-abcd1234.mjs'\n    at Object.openSync (node:fs:581:18)";
  const combinedObs = {
    observations: [
      {
        event: {
          item: {
            type: "command_execution",
            command: '/bin/bash -lc \'npx vitest run "apps/web/src/a.test.ts" "tests/unit/b.test.ts"\'',
            exit_code: 1,
            cwd: "/workspace/repository",
            aggregated_output: erofsOut,
          },
        },
      },
      {
        event: {
          item: {
            type: "command_execution",
            command: '/bin/bash -lc \'npx vitest run --configLoader runner --no-cache "tests/unit/b.test.ts" "apps/web/src/a.test.ts"\'',
            exit_code: 0,
            cwd: "/workspace/repository",
            aggregated_output: " Test Files  2 passed (2)\n Tests  10 passed (10)\n",
          },
        },
      },
    ],
  };
  const extracted = reviewerLinkedToolResults(combinedObs, linked);
  check("unit/extract: bash -lc unwrapped and both runs extracted", extracted.length === 2, extracted);
  check("unit/extract: preserves aggregated_output/output and cwd",
    extracted[0]?.aggregated_output === erofsOut && extracted[0]?.cwd === "/workspace/repository", extracted[0]);
  const resolvedSuperseded = resolveReviewerEvidence({gateResults: [], toolResults: extracted});
  check("unit/resolve: EROFS + equivalent --configLoader runner --no-cache rerun -> pass",
    resolvedSuperseded.outcome === "pass" && resolvedSuperseded.refuse === false && resolvedSuperseded.superseded.length === 1,
    resolvedSuperseded);
  check("unit/shouldRefuse: returns null on superseded pass",
    shouldRefusePassForEvidence({gateResults: [], toolResults: extracted}) === null);

  // Also test sh -c unwrapping
  const shWrapped = reviewerLinkedToolResults(
    ocBash('sh -c \'npx vitest run "apps/web/src/a.test.ts" "tests/unit/b.test.ts"\'', 1, {stderr: erofsOut}),
    linked
  );
  check("unit/extract: sh -c unwrapped cleanly", shWrapped.length === 1 && shWrapped[0].stderr === erofsOut, shWrapped);

  // 1b. Unresolved cache EROFS -> blocked (never pass, never fail)
  for (const [label, cachePath] of [
    ["node_modules/.vite-temp", "/workspace/repository/node_modules/.vite-temp/vitest.config.ts.timestamp-123-abc.mjs"],
    ["node_modules/.vite", "/workspace/repository/apps/web/node_modules/.vite/deps/_metadata.json"],
    ["node_modules/.cache", "/workspace/repository/node_modules/.cache/vitest/results.json"],
    [".pytest_cache", "/workspace/repository/.pytest_cache/v/cache/nodeids"],
    ["__pycache__", "/workspace/repository/pkg/__pycache__/mod.cpython-312.pyc"],
    [".cache", "/workspace/repository/.cache/turbo/manifest.json"],
  ]) {
    const res = resolveReviewerEvidence({
      gateResults: [],
      toolResults: [{
        command: 'npx vitest run "apps/web/src/a.test.ts" "tests/unit/b.test.ts"',
        status: 1,
        stderr: `Error: EROFS: read-only file system, open '${cachePath}'`,
      }],
    });
    check(`unit/erofs: ${label} -> blocked`, res.outcome === "blocked" && res.refuse === true && res.reason === "sandbox_erofs" && res.erofsPath === cachePath, res);
  }

  // 1c. Repo-source EROFS or arbitrary stdout text or real test failure -> fail (NOT blocked)
  const repoErofs = resolveReviewerEvidence({
    gateResults: [],
    toolResults: [{
      command: 'npx vitest run "apps/web/src/a.test.ts"',
      status: 1,
      stderr: "Error: EROFS: read-only file system, open '/workspace/repository/src/generated.ts'",
    }],
  });
  check("unit/erofs: repo source EROFS -> fail (not blocked)", repoErofs.outcome === "fail" && repoErofs.reason === "failed", repoErofs);

  const stdoutProseErofs = resolveReviewerEvidence({
    gateResults: [],
    toolResults: [{
      command: 'npx vitest run "apps/web/src/a.test.ts"',
      status: 1,
      output: "Test output: EROFS: read-only file system happens on node_modules/.vite-temp when read-only\nAssertionError: expected 1 to equal 2",
    }],
  });
  check("unit/erofs: arbitrary stdout/test-failure text -> fail (not blocked)", stdoutProseErofs.outcome === "fail", stdoutProseErofs);

  const proseOnlyErofs = resolveReviewerEvidence({
    gateResults: [],
    toolResults: [{
      command: 'npx vitest run "apps/web/src/a.test.ts"',
      status: 1,
      output: "docs mention EROFS: read-only file system in node_modules/.vite-temp",
    }],
  });
  check("unit/erofs: prose without syscall line -> fail (not blocked)", proseOnlyErofs.outcome === "fail", proseOnlyErofs);

  const realFailure = resolveReviewerEvidence({
    gateResults: [],
    toolResults: [{
      command: 'npx vitest run "apps/web/src/a.test.ts"',
      status: 1,
      aggregated_output: "FAIL apps/web/src/a.test.ts\nAssertionError: expected false to be true",
    }],
  });
  check("unit/fail: real test failure -> fail", realFailure.outcome === "fail" && realFailure.reason === "failed", realFailure);

  // 1d. Weaker reruns and shell control operators do NOT supersede
  const baseFail = {
    command: 'npx vitest run "apps/web/src/a.test.ts" "tests/unit/b.test.ts"',
    status: 1,
    cwd: "/workspace/repository",
    stderr: erofsOut,
  };
  const nonSupersedingCases = [
    ["-t filter", {command: 'npx vitest run -t "only one" "apps/web/src/a.test.ts" "tests/unit/b.test.ts"', status: 0, cwd: "/workspace/repository"}],
    ["--testNamePattern", {command: 'npx vitest run --testNamePattern "only one" "apps/web/src/a.test.ts" "tests/unit/b.test.ts"', status: 0, cwd: "/workspace/repository"}],
    ["--passWithNoTests", {command: 'npx vitest run --passWithNoTests "apps/web/src/a.test.ts" "tests/unit/b.test.ts"', status: 0, cwd: "/workspace/repository"}],
    ["--exclude", {command: 'npx vitest run --exclude "tests/unit/**" "apps/web/src/a.test.ts" "tests/unit/b.test.ts"', status: 0, cwd: "/workspace/repository"}],
    ["different --config", {command: 'npx vitest run --config vitest.alt.ts "apps/web/src/a.test.ts" "tests/unit/b.test.ts"', status: 0, cwd: "/workspace/repository"}],
    ["different -c", {command: 'npx vitest run -c vitest.alt.ts "apps/web/src/a.test.ts" "tests/unit/b.test.ts"', status: 0, cwd: "/workspace/repository"}],
    ["different --project", {command: 'npx vitest run --project unit "apps/web/src/a.test.ts" "tests/unit/b.test.ts"', status: 0, cwd: "/workspace/repository"}],
    ["missing target", {command: 'npx vitest run "apps/web/src/a.test.ts"', status: 0, cwd: "/workspace/repository"}],
    ["pipe tail", {command: 'npx vitest run "apps/web/src/a.test.ts" "tests/unit/b.test.ts" | tail -n 5', status: 0, cwd: "/workspace/repository"}],
    ["background &", {command: 'npx vitest run "apps/web/src/a.test.ts" "tests/unit/b.test.ts" &', status: 0, cwd: "/workspace/repository"}],
    ["newline", {command: 'npx vitest run "apps/web/src/a.test.ts" "tests/unit/b.test.ts"\necho ok', status: 0, cwd: "/workspace/repository"}],
    ["cd &&", {command: 'cd apps/web && npx vitest run "src/a.test.ts" "../../tests/unit/b.test.ts"', status: 0, cwd: "/workspace/repository"}],
    ["|| true", {command: 'npx vitest run "apps/web/src/a.test.ts" "tests/unit/b.test.ts" || true', status: 0, cwd: "/workspace/repository"}],
    ["semicolon", {command: 'npx vitest run "apps/web/src/a.test.ts" "tests/unit/b.test.ts"; true', status: 0, cwd: "/workspace/repository"}],
    ["mismatched cwd", {command: 'npx vitest run "apps/web/src/a.test.ts" "tests/unit/b.test.ts"', status: 0, cwd: "/workspace/other"}],
  ];
  for (const [label, passRec] of nonSupersedingCases) {
    const res = resolveReviewerEvidence({gateResults: [], toolResults: [baseFail, passRec]});
    check(`unit/reject-rerun: ${label} does NOT supersede`, res.outcome === "blocked", {label, res});
  }

  // 1e. Quoted `|` inside `--grep "a|b"` is NOT falsely rejected
  const quotedPipeFail = {
    command: '/bin/bash -lc \'npx vitest run --grep "a|b" "apps/web/src/a.test.ts"\'',
    status: 1,
    stderr: erofsOut,
  };
  const quotedPipePass = {
    command: '/bin/bash -lc \'npx vitest run --configLoader runner --no-cache --grep "a|b" "apps/web/src/a.test.ts"\'',
    status: 0,
  };
  const quotedSpec = parseCommandSpec(quotedPipePass.command);
  check("unit/tokenizer: quoted | inside --grep \"a|b\" has hasShellControl === false",
    quotedSpec.hasShellControl === false && quotedSpec.flags.some((f) => f.name === "--grep" && f.value === "a|b"),
    quotedSpec);
  const quotedPipeRes = resolveReviewerEvidence({gateResults: [], toolResults: [quotedPipeFail, quotedPipePass]});
  check("unit/tokenizer: quoted --grep \"a|b\" rerun supersedes EROFS -> pass",
    quotedPipeRes.outcome === "pass", quotedPipeRes);

  // 1f. Later substantive failure invalidates earlier PASS (preserving history)
  const passThenFail = resolveReviewerEvidence({
    gateResults: [],
    toolResults: [
      {command: 'npx vitest run "apps/web/src/a.test.ts"', status: 0},
      {command: 'npx vitest run "apps/web/src/a.test.ts"', status: 1, aggregated_output: "AssertionError: broke"},
    ],
  });
  check("unit/timeline: later substantive failure invalidates earlier PASS",
    passThenFail.outcome === "fail" && passThenFail.history.length === 2, passThenFail);

  // 1g. Fragment commands do NOT false-match (l.includes(normCmd) fixed)
  for (const frag of ["vitest", "run", "npx", "node", "apps/web/src/a.test.ts", "test-all.mjs"]) {
    const fragRes = reviewerLinkedToolResults(cxExec(frag, 1), [...linked, "node scripts/test-all.mjs"]);
    check(`unit/fragment: '${frag}' does not false-match`, fragRes.length === 0, fragRes);
  }

  // 1h. Unknown command conservative exact matching
  const unknownCmd = "make verify-smoke";
  const unknownOk = isEquivalentRerun({command: unknownCmd, status: 1}, {command: `/bin/bash -lc '${unknownCmd}'`, status: 0});
  const unknownExtraFlag = isEquivalentRerun({command: unknownCmd, status: 1}, {command: `${unknownCmd} --fast`, status: 0});
  check("unit/unknown: exact unwrapped match supersedes, extra flag rejected", unknownOk === true && unknownExtraFlag === false);

  // 1i. Gate clearance at verifier stage
  const blockedTool = {
    command: 'npx vitest run "apps/web/src/a.test.ts"',
    status: 1,
    stderr: erofsOut,
  };
  check("unit/gate-clear: full passing vitest gate clears blocked tool",
    resolveReviewerEvidence({gateResults: [{command: "npx vitest run", exitCode: 0, ok: true}], toolResults: [blockedTool]}).outcome === "pass");
  check("unit/gate-clear: excluded target does NOT clear blocked tool",
    resolveReviewerEvidence({gateResults: [{command: "npx vitest run --exclude apps/web/**", exitCode: 0, ok: true}], toolResults: [blockedTool]}).outcome === "blocked");
  check("unit/gate-clear: unrelated gate (lint/true) does NOT clear blocked tool",
    resolveReviewerEvidence({gateResults: [{command: "true", exitCode: 0, ok: true}], toolResults: [blockedTool]}).outcome === "blocked");
  check("unit/gate-clear: relatedGate with different targets does NOT clear blocked tool",
    resolveReviewerEvidence({gateResults: [{command: "npx vitest related apps/web/other.ts", exitCode: 0, ok: true}], toolResults: [blockedTool]}).outcome === "blocked");
  check("unit/gate-clear: passing gate NEVER clears substantive tool failure",
    resolveReviewerEvidence({gateResults: [{command: "npx vitest run", exitCode: 0, ok: true}], toolResults: [{command: 'npx vitest run "apps/web/src/a.test.ts"', status: 1, aggregated_output: "AssertionError: real"}]}).outcome === "fail");

  // 1j. Fingerprint normalization + loop breaker unit tests
  const fp1 = normalizeRefusalFingerprint({
    role: "code_reviewer",
    outcome: "fail",
    reason: "failed",
    command: '/bin/bash -lc \'npx vitest run "a.test.ts"\'',
    exitCode: 1,
    output: "Error at /tmp/vitest.config.ts.timestamp-1766731234567-abcd1234.mjs 2026-12-26T10:00:00.123Z 42ms",
  });
  const fp2 = normalizeRefusalFingerprint({
    role: "code_reviewer",
    outcome: "fail",
    reason: "failed",
    command: 'npx vitest run "a.test.ts"',
    exitCode: 1,
    output: "Error at /tmp/vitest.config.ts.timestamp-1999999999999-deadbeef.mjs 2026-12-26T11:22:33.999Z 180ms",
  });
  check("unit/fingerprint: strips variable timestamps and temp hashes", fp1 === fp2, {fp1, fp2});

  const loopState = {};
  const r1 = recordPassRefusalAndCheckLoopBreaker(loopState, {scope: "standalone:phase-0:code_reviewer", role: "code_reviewer", refusal: {fingerprint: fp1}});
  noteImplementerTreeChangeForRefusalLoop(loopState, "standalone:phase-0:", {treeChanged: false});
  const r2 = recordPassRefusalAndCheckLoopBreaker(loopState, {scope: "standalone:phase-0:code_reviewer", role: "code_reviewer", refusal: {fingerprint: fp2}});
  check("unit/loop-breaker: 0-file implementer run triggers on 2nd occurrence",
    r1.stop === false && r2.stop === true && r2.reason === "no_change_recurrence", {r1, r2});

  const loopState3x = {};
  const t1 = recordPassRefusalAndCheckLoopBreaker(loopState3x, {scope: "speckit:phase-0:code_reviewer", role: "code_reviewer", refusal: {fingerprint: fp1}});
  noteImplementerTreeChangeForRefusalLoop(loopState3x, "speckit:phase-0:", {treeChanged: true});
  const t2 = recordPassRefusalAndCheckLoopBreaker(loopState3x, {scope: "speckit:phase-0:code_reviewer", role: "code_reviewer", refusal: {fingerprint: fp2}});
  noteImplementerTreeChangeForRefusalLoop(loopState3x, "speckit:phase-0:", {treeChanged: true});
  const t3 = recordPassRefusalAndCheckLoopBreaker(loopState3x, {scope: "speckit:phase-0:code_reviewer", role: "code_reviewer", refusal: {fingerprint: fp2}});
  check("unit/loop-breaker: 3x recurrence stops regardless of changes",
    !t1.stop && !t2.stop && t3.stop && t3.reason === "max_recurrences", {t1, t2, t3});
}

// =========================================================================
// PART 2: Standalone + SpecKit E2E tests
// =========================================================================
if (process.platform === "win32") {
  console.log("test-backlog-5-evidence-guard: SKIP e2e on win32 (POSIX bubblewrap envelope).");
  process.exit(failures === 0 ? 0 : 1);
}

function git(cwd, args, env) {
  const r = spawnSync("git", args, {cwd, encoding: "utf8", stdio: "pipe", env: withoutOuterGitGuard(env || process.env), shell: false});
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout || "").trim()}`);
  return (r.stdout || "").trim();
}

function makeE2eRepo(prefix, {framework, scenario}) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.add(repo);
  const env = withoutOuterGitGuard(process.env);
  git(repo, ["init", "-q"], env);
  git(repo, ["config", "user.email", "evidence-guard@example.invalid"], env);
  git(repo, ["config", "user.name", "EG"], env);
  fs.writeFileSync(path.join(repo, ".gitignore"), ".autopilot/\n");
  fs.writeFileSync(path.join(repo, "README.md"), "fixture\n");
  fs.writeFileSync(path.join(repo, "tracked.txt"), "tracked\n");
  if (framework === "speckit") {
    const wfDir = path.join(repo, ".specify", "workflows", "speckit");
    fs.mkdirSync(wfDir, {recursive: true});
    fs.writeFileSync(path.join(wfDir, "workflow.yml"), [
      "- id: specify",
      "  type: command",
      "  command: /speckit.specify",
      "- id: review-spec",
      "  type: gate",
      "  message: Review the spec",
      "- id: plan",
      "  type: command",
      "  command: /speckit.plan",
      "- id: review-plan",
      "  type: gate",
      "  message: Review the plan",
      "- id: tasks",
      "  type: command",
      "  command: /speckit.tasks",
      "- id: review-tasks",
      "  type: gate",
      "  message: Review the tasks",
      "- id: implement",
      "  type: command",
      "  command: /speckit.implement",
      "",
    ].join("\n"));
  }
  fs.mkdirSync(path.join(repo, ".autopilot"), {recursive: true});
  fs.writeFileSync(path.join(repo, ".autopilot", ".autopilot-test-scenario"), scenario);
  git(repo, ["add", "-A"], env);
  git(repo, ["add", "-f", ".autopilot/.autopilot-test-scenario"], env);
  git(repo, ["commit", "-q", "-m", "init"], env);
  return repo;
}

// Single-file POSIX cursor stub for planner/plan_reviewer/implementer/verifier.
// Supports both standalone and SpecKit planning, plus 0-file vs file-changing
// implementer modes driven by .autopilot/.autopilot-test-scenario.
const CURSOR_STUB = `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then echo "fake-cursor-eg 1.0.0"; exit 0; fi
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
SCENARIO="pass_after_rerun"
if [ -f "./.autopilot/.autopilot-test-scenario" ]; then
  SCENARIO="$(cat "./.autopilot/.autopilot-test-scenario")"
fi
if [ "$ROLE" = "planner" ]; then
  STEP=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Planning phase: \\([^.]*\\)\\..*/\\1/p' | head -n 1)
  if [ -n "$STEP" ]; then
    mkdir -p .specify specs/001-eg-feature
    case "$STEP" in
      specify)
        printf '{"feature_directory":"specs/001-eg-feature"}' > .specify/feature.json
        printf '# Spec\\n\\nFixture.\\n' > specs/001-eg-feature/spec.md
        ;;
      plan)
        printf '# Plan\\n\\nFixture.\\n' > specs/001-eg-feature/plan.md
        ;;
      tasks)
        printf '## Phase 1: Verify\\n\\n- [ ] Do the fixture task ; verify: npx vitest run "apps/web/a.test.ts"\\n' > specs/001-eg-feature/tasks.md
        ;;
    esac
    echo "speckit planner ok"
    exit 0
  fi
  PLAN_FILE=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Write the narrative plan to exactly: //p' | head -n 1)
  if [ -z "$PLAN_FILE" ]; then PLAN_FILE=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Write the plan to exactly: //p' | head -n 1); fi
  TASKS_FILE=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Write the phased checklist to exactly: //p' | head -n 1)
  mkdir -p "$(dirname "$PLAN_FILE")" "$(dirname "$TASKS_FILE")"
  printf '# Plan\\n\\nObjective: fixture.\\n' > "$PLAN_FILE"
  printf '## Phase 1: Verify\\n\\n- [ ] Do the fixture task — accept: done ; verify: npx vitest run "apps/web/a.test.ts"\\n' > "$TASKS_FILE"
  echo "standalone planner ok"
  exit 0
fi
if [ "$ROLE" = "implementer" ]; then
  if [ "$SCENARIO" = "loop_0file" ] || [ "$SCENARIO" = "blocked_erofs" ]; then
    # Change ZERO files in the worktree (treeChanged === false)
    printf 'AUTOPILOT_TASK_RESULT={"summary":"no changes needed","taskLocalCheck":{"command":"true","status":"passed","exitCode":0,"summary":"ok"}}\\n'
    exit 0
  fi
  COUNT=1
  if [ -f "./.impl-change-count" ]; then COUNT=$(( $(cat "./.impl-change-count") + 1 )); fi
  printf '%s' "$COUNT" > "./.impl-change-count"
  printf 'change %s\\n' "$COUNT" > "./impl-touch.txt"
  printf 'AUTOPILOT_TASK_RESULT={"summary":"updated impl-touch.txt","taskLocalCheck":{"command":"true","status":"passed","exitCode":0,"summary":"ok"}}\\n'
  exit 0
fi
printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}\\n'
exit 0
`;

// Node claude.com stub that runs code_reviewer inside bubblewrap and emits
// realistic Codex-style command_execution events with aggregated_output/cwd.
const CLAUDE_CODE_REVIEWER_STUB = `#!/usr/bin/env node
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write("fake-claude-eg 1.0.0\\n"); process.exit(0); }

const cwd = process.cwd();
function readScenario() {
  try { return fs.readFileSync(path.join(cwd, ".autopilot", ".autopilot-test-scenario"), "utf8").trim(); } catch { return "pass_after_rerun"; }
}
function readImplChangeCount() {
  try {
    const raw = fs.readFileSync(path.join(cwd, "impl-touch.txt"), "utf8").trim();
    const m = raw.match(/change\\s+(\\d+)/);
    return m ? Number(m[1]) : 0;
  } catch { return 0; }
}

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", c => { stdin += c; });
process.stdin.on("end", () => {
  const role = stdin.trimStart().split(/\\r?\\n/, 1)[0].slice("ROLE=".length).trim();
  const scenario = readScenario();
  const linkedCmd = '/bin/bash -lc \\'npx vitest run "apps/web/a.test.ts"\\'';
  const rerunCmd = '/bin/bash -lc \\'npx vitest run --configLoader runner --no-cache "apps/web/a.test.ts"\\'';
  const implChanges = readImplChangeCount();

  if (role === "code_reviewer") {
    if (scenario === "pass_after_rerun") {
      process.stdout.write(JSON.stringify({
        type: "item.completed",
        item: {
          type: "command_execution",
          command: linkedCmd,
          status: "completed",
          exit_code: 1,
          cwd,
          aggregated_output: "Error: EROFS: read-only file system, open '/workspace/repository/node_modules/.vite-temp/vitest.config.ts.timestamp-1766731234567-abcd1234.mjs'"
        }
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "item.completed",
        item: {
          type: "command_execution",
          command: rerunCmd,
          status: "completed",
          exit_code: 0,
          cwd,
          aggregated_output: " Test Files  1 passed (1)\\n Tests  5 passed (5)\\n"
        }
      }) + "\\n");
    } else if (scenario === "blocked_erofs") {
      process.stdout.write(JSON.stringify({
        type: "item.completed",
        item: {
          type: "command_execution",
          command: linkedCmd,
          status: "completed",
          exit_code: 1,
          cwd,
          aggregated_output: "Error: EROFS: read-only file system, open '/workspace/repository/node_modules/.vite-temp/vitest.config.ts.timestamp-1766731234567-abcd1234.mjs'"
        }
      }) + "\\n");
    } else if (scenario === "fail_then_pass") {
      if (implChanges <= 1) {
        process.stdout.write(JSON.stringify({
          type: "item.completed",
          item: {
            type: "command_execution",
            command: linkedCmd,
            status: "completed",
            exit_code: 1,
            cwd,
            aggregated_output: "FAIL apps/web/a.test.ts\\nAssertionError: expected 1 to equal 2"
          }
        }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({
          type: "item.completed",
          item: {
            type: "command_execution",
            command: linkedCmd,
            status: "completed",
            exit_code: 0,
            cwd,
            aggregated_output: " Test Files  1 passed (1)\\n"
          }
        }) + "\\n");
      }
    } else if (scenario === "loop_0file" || scenario === "loop_3x") {
      const ts = Date.now() + implChanges * 10000;
      const hash = Math.random().toString(16).slice(2, 10).padEnd(8, "a");
      process.stdout.write(JSON.stringify({
        type: "item.completed",
        item: {
          type: "command_execution",
          command: linkedCmd,
          status: "completed",
          exit_code: 1,
          cwd,
          aggregated_output: "FAIL apps/web/a.test.ts (timestamp-" + ts + "-" + hash + ")\\nAssertionError: expected 1 to equal 2"
        }
      }) + "\\n");
    }
  }

  let previous;
  if (role === "code_reviewer") {
    const m = stdin.match(/(?:FEEDBACK TO ADDRESS|Unconfirmed earlier findings):\\r?\\n([\\s\\S]*?)(?:\\r?\\n\\r?\\n|$)/);
    if (m) {
      const items = m[1].split(/\\r?\\n/).map(l => l.trim()).filter(Boolean)
        .map(l => l.replace(/^\\d+\\.\\s*/, ""))
        .map(f => ({finding: f, status: "fixed"}));
      if (items.length) previous = items;
    }
  }
  const payload = previous ? {decision: "PASS", findings: [], previous} : {decision: "PASS", findings: []};
  process.stdout.write(JSON.stringify({type: "agent_message", text: "AUTOPILOT_REVIEW=" + JSON.stringify(payload)}) + "\\n");
  process.exit(0);
});
`;

function makeE2eBin() {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-eg-bin-"));
  tempDirs.add(binDir);
  const cursorPath = path.join(binDir, "cursor-agent");
  fs.writeFileSync(cursorPath, CURSOR_STUB);
  fs.chmodSync(cursorPath, 0o755);
  const claudeLauncher = path.join(binDir, "claude");
  fs.copyFileSync(path.join(here, "test-fixtures", "fake-claude-launcher.sh"), claudeLauncher);
  fs.chmodSync(claudeLauncher, 0o755);
  const claudeTarget = path.join(binDir, "claude.com");
  fs.writeFileSync(claudeTarget, CLAUDE_CODE_REVIEWER_STUB);
  fs.chmodSync(claudeTarget, 0o755);
  return binDir;
}

function writeE2eConfig(repo, {framework, implBudget = 5}) {
  const config = {
    schema_version: "3.0",
    project: {repo: ".", planning_framework: framework, state_file: ".autopilot/state.json", runs_dir: ".autopilot/runs"},
    roles: {
      planner: {adapter: "cursor", model: "", reasoning: "", variant: "", resume: false, model_source: "default", model_verified_at: null, capabilities_verified_at: null},
      plan_reviewer: {adapter: "cursor", model: "", reasoning: "", variant: "", resume: false, model_source: "default", model_verified_at: null, capabilities_verified_at: null},
      implementer: {adapter: "cursor", model: "", reasoning: "", variant: "", resume: false, model_source: "default", model_verified_at: null, capabilities_verified_at: null},
      code_reviewer: {adapter: "claude", model: "sonnet", reasoning: "low", variant: "", resume: false, model_source: "default", model_verified_at: null, capabilities_verified_at: null},
      verifier: {adapter: "cursor", model: "", reasoning: "", variant: "", resume: false, model_source: "default", model_verified_at: null, capabilities_verified_at: null},
    },
    workflow: {
      specReview: true, planReview: true, analysisAfterTasks: false, implementationReview: true, finalReview: true,
      autoApproveSpec: false, autoApprovePlan: false, parallelIndependentTasks: false, gsdPlanningReview: false, standaloneSpec: false,
      relaySafety: {block_git_commit_push: true, verify_read_only_by_snapshot: true, capture_touched_files: true, persist_role_sessions: true},
    },
    gates: {commands: ["true"], require_reviewer: true, network_isolation: true},
    policy: {
      max_plan_revisions: 3, retry_delay_ms: 0, checkpoint_after_task: true, checkpoint_after_phase: true,
      require_human_commit: true, fail_closed_on_relay_violation: true,
      failure_budgets: {implementationFailureBudget: implBudget, verificationFailureBudget: 5, adapterRetryBudget: 5, infrastructureRetryBudget: 5},
    },
    safety: {allow_git_commit: false, allow_git_push: false, allow_destructive_operations: false},
    planning: {
      speckit: {workflow_file: ".specify/workflows/speckit/workflow.yml", task_candidates: [".specify/tasks.md", "specs/*/tasks.md", "specs/*/tasks/*.md"]},
      gsd: {phase_root: ".planning/phases", run_plan_verify: true, run_state_validate: true, write_summary_artifacts: true, write_verification_artifacts: true, write_uat_artifact: true, use_gsd_tools_when_available: false, parallelization: {enabled: false, plan_level: false, task_level: false, max_concurrent_agents: 1, min_plans_for_parallel: 99}, planning_review: {enabled: false, review_after_each_stage: true, stages: ["discuss", "research", "plan", "plan-check"], max_revisions: 3, read_only_reviewer: true}},
    },
    capabilities: {project_defaults: [], role_requirements: {}, safety_denied: [], legacy_text_inference: false, verification: {browser: "native", require_browser: "when-task-requires"}},
  };
  fs.mkdirSync(path.join(repo, ".autopilot"), {recursive: true});
  fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify(config, null, 2));
}

function runAutopilotE2e(repo, binDir) {
  const base = withoutOuterGitGuard({...process.env});
  const env = {...base, PATH: `${binDir}:${base.PATH || ""}`};
  return spawnSync(process.execPath, [path.join(skillRoot, "scripts", "autopilot.mjs"), "run", "implement fixture", "--repo", repo], {
    cwd: repo, encoding: "utf8", env, timeout: 240000, stdio: ["ignore", "pipe", "pipe"], shell: false,
  });
}

function roleRunCount(repo, role) {
  const out = [];
  (function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "result.json") out.push(full);
    }
  })(path.join(repo, ".autopilot"));
  return out.filter((f) => {
    try { return JSON.parse(fs.readFileSync(f, "utf8"))?.role === role; } catch { return false; }
  }).length;
}

function readState(repo) {
  const p = path.join(repo, ".autopilot", "state.json");
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
}

const binDir = makeE2eBin();

for (const framework of ["standalone", "speckit"]) {
  // E2E 1: pass after EROFS + equivalent --configLoader runner --no-cache rerun
  {
    const repo = makeE2eRepo(`ap-eg-${framework}-pass-`, {framework, scenario: "pass_after_rerun"});
    try {
      writeE2eConfig(repo, {framework});
      const r = runAutopilotE2e(repo, binDir);
      const implRuns = roleRunCount(repo, "implementer");
      const revRuns = roleRunCount(repo, "code_reviewer");
      check(`e2e/${framework}/pass_after_rerun: mission completes (exit 0)`, r.status === 0, {status: r.status, stderr: r.stderr.slice(-600)});
      check(`e2e/${framework}/pass_after_rerun: no extra implementer bounce (1 impl run)`, implRuns === 1, {implRuns});
      check(`e2e/${framework}/pass_after_rerun: 1 phase code_reviewer + 1 final review`, revRuns === 2, {revRuns});
    } finally {
      fs.rmSync(repo, {recursive: true, force: true});
    }
  }

  // E2E 2: fail -> implementer -> pass
  {
    const repo = makeE2eRepo(`ap-eg-${framework}-fail-`, {framework, scenario: "fail_then_pass"});
    try {
      writeE2eConfig(repo, {framework});
      const r = runAutopilotE2e(repo, binDir);
      const implRuns = roleRunCount(repo, "implementer");
      check(`e2e/${framework}/fail_then_pass: mission completes (exit 0)`, r.status === 0, {status: r.status, stderr: r.stderr.slice(-600)});
      check(`e2e/${framework}/fail_then_pass: bounced to implementer (>= 2 impl runs)`, implRuns >= 2, {implRuns});
    } finally {
      fs.rmSync(repo, {recursive: true, force: true});
    }
  }

  // E2E 3: blocked (unresolved cache EROFS) -> retry reviewer once, then escalate without implementer bounce
  {
    const repo = makeE2eRepo(`ap-eg-${framework}-blocked-`, {framework, scenario: "blocked_erofs"});
    try {
      writeE2eConfig(repo, {framework});
      const r = runAutopilotE2e(repo, binDir);
      const state = readState(repo);
      const implRuns = roleRunCount(repo, "implementer");
      const revRuns = roleRunCount(repo, "code_reviewer");
      const implBudgetUsed = Object.entries(state?.failureBudgets || {})
        .filter(([k]) => k.startsWith("implementationFailureBudget:"))
        .reduce((acc, [, v]) => acc + Number(v || 0), 0);
      check(`e2e/${framework}/blocked_erofs: escalates (nonzero exit)`, r.status !== 0, {status: r.status});
      check(`e2e/${framework}/blocked_erofs: state escalated at sandbox_cache_erofs`,
        state?.phase === "escalated" && state?.step === "sandbox_cache_erofs",
        {phase: state?.phase, step: state?.step});
      check(`e2e/${framework}/blocked_erofs: retried reviewer once (2 code_reviewer runs)`, revRuns === 2, {revRuns});
      check(`e2e/${framework}/blocked_erofs: did NOT bounce to implementer (1 impl run)`, implRuns === 1, {implRuns});
      check(`e2e/${framework}/blocked_erofs: did NOT consume implementationFailureBudget`, implBudgetUsed === 0, state?.failureBudgets);
    } finally {
      fs.rmSync(repo, {recursive: true, force: true});
    }
  }

  // E2E 4: loop breaker on 0-file implementer run (2nd normalized refusal stops)
  {
    const repo = makeE2eRepo(`ap-eg-${framework}-loop0-`, {framework, scenario: "loop_0file"});
    try {
      writeE2eConfig(repo, {framework, implBudget: 5});
      const r = runAutopilotE2e(repo, binDir);
      const state = readState(repo);
      const implRuns = roleRunCount(repo, "implementer");
      const revRuns = roleRunCount(repo, "code_reviewer");
      check(`e2e/${framework}/loop_0file: escalates (nonzero exit)`, r.status !== 0, {status: r.status});
      check(`e2e/${framework}/loop_0file: step is pass_refusal_loop_breaker`,
        state?.phase === "escalated" && state?.step === "pass_refusal_loop_breaker",
        {phase: state?.phase, step: state?.step});
      check(`e2e/${framework}/loop_0file: stopped on 2nd refusal after 0-file impl (2 rev, 2 impl)`,
        revRuns === 2 && implRuns === 2, {revRuns, implRuns});
    } finally {
      fs.rmSync(repo, {recursive: true, force: true});
    }
  }

  // E2E 5: loop breaker on 3x same normalized refusal regardless of file changes
  {
    const repo = makeE2eRepo(`ap-eg-${framework}-loop3x-`, {framework, scenario: "loop_3x"});
    try {
      writeE2eConfig(repo, {framework, implBudget: 5});
      const r = runAutopilotE2e(repo, binDir);
      const state = readState(repo);
      const implRuns = roleRunCount(repo, "implementer");
      const revRuns = roleRunCount(repo, "code_reviewer");
      check(`e2e/${framework}/loop_3x: escalates (nonzero exit)`, r.status !== 0, {status: r.status});
      check(`e2e/${framework}/loop_3x: step is pass_refusal_loop_breaker`,
        state?.phase === "escalated" && state?.step === "pass_refusal_loop_breaker",
        {phase: state?.phase, step: state?.step});
      check(`e2e/${framework}/loop_3x: stopped on 3rd refusal despite changes (3 rev, 3 impl)`,
        revRuns === 3 && implRuns === 3, {revRuns, implRuns});
    } finally {
      fs.rmSync(repo, {recursive: true, force: true});
    }
  }
}

console.log(failures === 0 ? "test-backlog-5-evidence-guard: OK" : `test-backlog-5-evidence-guard: ${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
