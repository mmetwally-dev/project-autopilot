#!/usr/bin/env node
// Backlog #7 (Part 2): skip the second verifier run after a FULL CONFIRMATION
// failure when the fix touched only test files (unit + both-loops E2E).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  RELATED_GATE_STATE_KEY,
  captureAnchorTree,
  recordPhaseGateForRelatedRetry,
  carryRelatedGateAnchorToNextPhase,
  recordPendingConfirmation,
  getPendingConfirmation,
  recordConfirmationFailure,
  getConfirmationFailure,
  clearConfirmationFailure,
  changedOnlyTestFilesSinceAnchor,
  clearRelatedGateState,
} from "./related-gate.mjs";
import { runFullConfirmationGate } from "./autopilot.mjs";
import {
  makeFixtureRepo,
  makeSpecKitWorkflowOnly,
  writeConfig,
  runAutopilot,
  cleanup as cleanupHarnessDirs,
} from "./test-fixtures/workflow-order-harness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(err?.stack || err);
  }
}

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-rg-skip-ver-"));
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
    return r.stdout;
  };
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "tests", "a.test.ts"), "test('a', () => {});\n");
  fs.writeFileSync(path.join(dir, "tests", "old.test.ts"), "test('old', () => {});\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return { dir, git, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function makeCustomBin(scriptBody) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-rg-skip-bin-"));
  const target = path.join(binDir, "cursor-agent");
  fs.writeFileSync(target, scriptBody, "utf8");
  fs.chmodSync(target, 0o755);
  return { binDir, cleanup: () => fs.rmSync(binDir, { recursive: true, force: true }) };
}

function listRunsByRole(repo, role) {
  const dirs = [];
  const missionsDir = path.join(repo, ".autopilot", "missions");
  if (fs.existsSync(missionsDir)) {
    for (const m of fs.readdirSync(missionsDir)) {
      const mr = path.join(missionsDir, m, "runs");
      if (fs.existsSync(mr)) dirs.push(mr);
    }
  }
  const legacyRuns = path.join(repo, ".autopilot", "runs");
  if (fs.existsSync(legacyRuns)) dirs.push(legacyRuns);
  const out = [];
  for (const runsDir of dirs) {
    for (const id of fs.readdirSync(runsDir).sort()) {
      const rp = path.join(runsDir, id, "result.json");
      if (!fs.existsSync(rp)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(rp, "utf8"));
        if (parsed && parsed.role === role) out.push(parsed);
      } catch {}
    }
  }
  return out;
}

function readWatchEvents(repo) {
  const missionsDir = path.join(repo, ".autopilot", "missions");
  if (!fs.existsSync(missionsDir)) return [];
  const events = [];
  for (const m of fs.readdirSync(missionsDir)) {
    const ep = path.join(missionsDir, m, "watch-events.jsonl");
    if (!fs.existsSync(ep)) continue;
    for (const line of fs.readFileSync(ep, "utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { events.push(JSON.parse(line)); } catch {}
    }
  }
  return events;
}

// 1. Unit tests for changedOnlyTestFilesSinceAnchor
await test("changedOnlyTestFilesSinceAnchor classifies test-only, source, deleted, renamed, no-change, and head-changed", () => {
  const { dir, git, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";

    // Seed an anchor with src/a.ts already dirty
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 2;\n");
    const state = {};
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: { ok: false, commands: config.gates.commands, results: [{ command: "npx vitest run", ok: false }] },
      redGate: { classification: "ISOLATED", failures: [{ file: "tests/a.test.ts", title: "boom" }] },
      repo: dir,
      gateId: "full-confirm-fail-1",
    });

    // (a) No change -> false (no_changes)
    const noChg = changedOnlyTestFilesSinceAnchor({ state, phaseKey, repo: dir });
    assert.equal(noChg.testOnly, false);
    assert.equal(noChg.reason, "no_changes");

    // (b) Test-only change -> true
    fs.writeFileSync(path.join(dir, "tests", "a.test.ts"), "test('a', () => { /* fixed */ });\n");
    const testOnly = changedOnlyTestFilesSinceAnchor({ state, phaseKey, repo: dir });
    assert.equal(testOnly.testOnly, true);
    assert.deepEqual(testOnly.files, ["tests/a.test.ts"]);

    // (c) One source file changed alongside test -> false
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 3;\n");
    const withSrc = changedOnlyTestFilesSinceAnchor({ state, phaseKey, repo: dir });
    assert.equal(withSrc.testOnly, false);
    assert.equal(withSrc.reason, "non_test_file");
    assert.equal(withSrc.file, "src/a.ts");
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 2;\n");

    // (d) Deleted source file -> false
    fs.unlinkSync(path.join(dir, "src", "a.ts"));
    const delSrc = changedOnlyTestFilesSinceAnchor({ state, phaseKey, repo: dir });
    assert.equal(delSrc.testOnly, false);
    assert.equal(delSrc.reason, "non_test_file");
    assert.equal(delSrc.file, "src/a.ts");
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 2;\n");

    // (e) Renamed test -> test -> true
    git("mv", "tests/old.test.ts", "tests/renamed.test.ts");
    const renTest = changedOnlyTestFilesSinceAnchor({ state, phaseKey, repo: dir });
    assert.equal(renTest.testOnly, true);
    assert.deepEqual(renTest.files, ["tests/a.test.ts", "tests/renamed.test.ts"]);
    git("mv", "tests/renamed.test.ts", "tests/old.test.ts");
    git("reset", "-q", "HEAD", "tests/old.test.ts");

    // (f) Renamed source -> test (rename source is non-test!) -> false
    git("add", "src/a.ts");
    git("commit", "-q", "-m", "commit a");
    const anchorAtCommit = captureAnchorTree(dir);
    const stateRen = {
      [RELATED_GATE_STATE_KEY]: {
        phaseKey,
        anchor: { ...anchorAtCommit, gateId: "full-2", passed: false },
      },
    };
    git("mv", "src/a.ts", "tests/from-src.test.ts");
    const renSrcToTest = changedOnlyTestFilesSinceAnchor({ state: stateRen, phaseKey, repo: dir });
    assert.equal(renSrcToTest.testOnly, false);
    assert.equal(renSrcToTest.reason, "non_test_file");
    assert.equal(renSrcToTest.file, "src/a.ts");
    git("mv", "tests/from-src.test.ts", "src/a.ts");
    git("reset", "-q", "HEAD");

    // (g) Head changed -> false (head_changed)
    fs.writeFileSync(path.join(dir, "tests", "extra.test.ts"), "test('extra', () => {});\n");
    git("add", "tests/extra.test.ts");
    git("commit", "-q", "-m", "advance head");
    const headChg = changedOnlyTestFilesSinceAnchor({ state: stateRen, phaseKey, repo: dir });
    assert.equal(headChg.testOnly, false);
    assert.equal(headChg.reason, "head_changed");

    // (h) Diff error / missing head -> false
    const badTree = changedOnlyTestFilesSinceAnchor({ state: stateRen, phaseKey, currentTree: { dirty: {} } });
    assert.equal(badTree.testOnly, false);
    assert.equal(badTree.reason, "missing_head");
  } finally {
    cleanup();
  }
});

// 2. Unit tests for confirmationFailure persistence, round-trip, overwrite, and clear conditions
await test("confirmationFailure survives JSON round-trip and failed confirmation anchor, and clears on pass/verifier/carry/clear", async () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";
    const s = { phaseIndex: 0, attempt: 1 };

    // Record provisional pendingConfirmation
    recordPendingConfirmation(s, {
      phaseKey,
      attempt: 1,
      verifierRunId: "ver-run-101",
      verifierFindings: ["minor note"],
      relatedGate: { fileCount: 1, files: ["src/a.ts"], anchorGateId: "full-0" },
      deltaDigest: "dd-1",
    });

    // Run full confirmation and fail (non-infra) -> confirmationFailure is recorded alongside failed anchor
    const cp = { deltaDigest: "dd-1" };
    const failRes = await runFullConfirmationGate({
      c: config,
      s,
      checkpoint: cp,
      pending: getPendingConfirmation(s, phaseKey),
      phase: { name: "Phase 1" },
      phaseTasks: [],
      phaseBaselineKey: "b1",
      mission: "016",
      missionDir: null,
      relatedGatePhaseKey: phaseKey,
      runFullGate: async () => ({
        ok: false,
        command: "npx vitest run",
        commands: ["npx vitest run"],
        results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: "FAIL tests/a.test.ts" }],
      }),
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.infrastructure, false);
    assert.equal(getPendingConfirmation(s, phaseKey), null);

    // JSON round-trip preserves confirmationFailure
    const reloaded = JSON.parse(JSON.stringify(s));
    const cf = getConfirmationFailure(reloaded, phaseKey);
    assert.ok(cf);
    assert.equal(cf.phaseKey, phaseKey);
    assert.equal(cf.verifierRunId, "ver-run-101");
    assert.deepEqual(cf.verifierFindings, ["minor note"]);
    assert.ok(cf.recordedAt);
    assert.equal(getConfirmationFailure(reloaded, "016:standalone:phase-1"), null);

    // Survives related-gate recording on retry
    recordPhaseGateForRelatedRetry({
      config,
      state: reloaded,
      phaseKey,
      gate: {
        ok: true,
        commands: ['npx vitest related --run "tests/a.test.ts"'],
        relatedGate: { files: ["tests/a.test.ts"], testCommands: ['npx vitest related --run "tests/a.test.ts"'] },
      },
      repo: dir,
    });
    assert.equal(getConfirmationFailure(reloaded, phaseKey)?.verifierRunId, "ver-run-101");

    // Overwritten by a newer confirmation failure
    recordConfirmationFailure(reloaded, {
      phaseKey,
      verifierRunId: "ver-run-202",
      verifierFindings: [],
    });
    assert.equal(getConfirmationFailure(reloaded, phaseKey)?.verifierRunId, "ver-run-202");

    // Cleared on confirmation pass
    recordPendingConfirmation(reloaded, {
      phaseKey,
      attempt: 2,
      verifierRunId: "ver-run-202",
      verifierFindings: [],
    });
    const passRes = await runFullConfirmationGate({
      c: config,
      s: reloaded,
      checkpoint: cp,
      pending: getPendingConfirmation(reloaded, phaseKey),
      phase: { name: "Phase 1" },
      phaseTasks: [],
      phaseBaselineKey: "b1",
      mission: "016",
      missionDir: null,
      relatedGatePhaseKey: phaseKey,
      runFullGate: async () => ({
        ok: true,
        commands: ["npx vitest run"],
        results: [{ command: "npx vitest run", ok: true }],
      }),
    });
    assert.equal(passRes.ok, true);
    assert.equal(getConfirmationFailure(reloaded, phaseKey), null);

    // Cleared by clearConfirmationFailure (verifier completion)
    recordConfirmationFailure(reloaded, { phaseKey, verifierRunId: "ver-303", verifierFindings: [] });
    assert.equal(clearConfirmationFailure(reloaded), true);
    assert.equal(getConfirmationFailure(reloaded, phaseKey), null);
    assert.equal(clearConfirmationFailure(reloaded), false);

    // carryRelatedGateAnchorToNextPhase builds a fresh object and never carries confirmationFailure
    reloaded[RELATED_GATE_STATE_KEY] = {
      phaseKey,
      configDigest: "cfg",
      anchor: { gateId: "full-ok", head: "h", dirty: {}, passed: true },
      unresolvedTests: [],
      confirmationFailure: { phaseKey, verifierRunId: "ver-404", verifierFindings: [], recordedAt: "now" },
    };
    assert.equal(carryRelatedGateAnchorToNextPhase(reloaded), true);
    assert.equal(reloaded[RELATED_GATE_STATE_KEY].confirmationFailure, undefined);
    assert.equal(getConfirmationFailure(reloaded, phaseKey), null);

    // Cleared by clearRelatedGateState
    recordConfirmationFailure(reloaded, { phaseKey, verifierRunId: "ver-505", verifierFindings: [] });
    clearRelatedGateState(reloaded);
    assert.equal(getConfirmationFailure(reloaded, phaseKey), null);
  } finally {
    cleanup();
  }
});

// Shared helper for writing the realistic gate script used by both E2E loops:
// - Full run: checks tests/other.test.ts when src/target.ts exists; if tests/other.test.ts still says "// stale", fails with Vitest output.
// - Related run: checks only the passed {files}; passes iff none of those passed files says "// stale".
function installFakeGateScript(repo, targetFileRel) {
  const scriptPath = path.join(repo, ".autopilot", "fake-gate.mjs");
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, `
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const relIdx = args.indexOf("--related");
const isRelated = relIdx !== -1;
const files = isRelated ? args.slice(relIdx + 1) : [];

fs.mkdirSync(".autopilot", { recursive: true });
fs.appendFileSync(".autopilot/gate-log.txt", (isRelated ? "RELATED:" + files.join(",") : "FULL") + "\\n");

const targetExists = fs.existsSync(${JSON.stringify(targetFileRel)});
const checkFile = (f) => {
  if (!fs.existsSync(f)) return true;
  if (f === "tests/other.test.ts" && targetExists) {
    return !fs.readFileSync(f, "utf8").includes("// stale");
  }
  return !fs.readFileSync(f, "utf8").includes("// broken");
};

const toCheck = isRelated ? files : ["tests/other.test.ts", "tests/p1.test.ts", "tests/p2.test.ts"];
const failed = toCheck.filter((f) => !checkFile(f));
if (failed.length) {
  for (const f of failed) {
    console.log(\`FAIL \${f} > compat suite > verifies target\\nAssertionError: stale fixture in \${f}\`);
  }
  process.exit(1);
}
console.log("Test Files  " + toCheck.length + " passed (" + toCheck.length + ")");
process.exit(0);
`, "utf8");
}

function seedCommittedTestFixture(repo) {
  fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
  fs.writeFileSync(path.join(repo, "tests", "other.test.ts"), "// stale\ntest('other', () => {});\n");
  const r = spawnSync("git", ["add", "tests/other.test.ts"], { cwd: repo, encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  const c = spawnSync("git", ["commit", "-q", "-m", "add other test"], { cwd: repo, encoding: "utf8" });
  if (c.status !== 0) throw new Error(c.stderr || c.stdout);
}

// 3. E2E Standalone (A): test-only fix after FULL CONFIRMATION FAIL skips second verifier
await test("E2E standalone (A): test-only fix after FULL CONFIRMATION FAIL skips second verifier", () => {
  const repo = makeFixtureRepo("skip-ver-sa-a");
  seedCommittedTestFixture(repo);
  installFakeGateScript(repo, "src/p1.ts");
  const { binDir, cleanup: cleanupBin } = makeCustomBin(`#!/bin/sh
set -eu
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
case "$ROLE" in
  planner)
    MDIR=$(ls -d .autopilot/missions/* 2>/dev/null | head -n 1 || true)
    if [ -z "$MDIR" ]; then MDIR=".autopilot/missions/001-skip-ver"; fi
    mkdir -p "$MDIR"
    printf '# Plan\\n\\nStandalone skip verifier test.\\n' > "$MDIR/PLAN.md"
    printf '## Phase 1: Impl\\n\\n- [ ] T1.1 Create src/p1.ts and tests/p1.test.ts — files: src/p1.ts, tests/p1.test.ts ; accept: files exist ; verify: true\\n' > "$MDIR/TASKS.md"
    printf 'planner ok\\n'
    ;;
  plan_reviewer|code_reviewer|verifier)
    printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}\\n'
    ;;
  implementer)
    mkdir -p src tests
    if printf '%s\\n' "$PROMPT" | grep -q 'tests/other.test.ts'; then
      printf '// fixed\\ntest("other", () => {});\\n' > tests/other.test.ts
    else
      printf 'export const p1 = 1;\\n' > src/p1.ts
      printf 'test("p1", () => {});\\n' > tests/p1.test.ts
    fi
    printf 'implementer ok\\nAUTOPILOT_TASK_RESULT={"summary":"ok","taskLocalCheck":{"command":"true","status":"passed","exitCode":0,"summary":"ok"}}\\n'
    ;;
  *)
    printf 'ok\\n'
    ;;
esac
`);
  try {
    writeConfig(repo, {
      planningFramework: "standalone",
      gatesCommands: ["node .autopilot/fake-gate.mjs # vitest"],
      networkIsolation: false,
      baselineCheck: true,
    });
    const cfgPath = path.join(repo, ".autopilot", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.gates.retry_gate = "related";
    cfg.gates.retry_test_command = "node .autopilot/fake-gate.mjs --related {files} # vitest";
    cfg.workflow.finalReview = false;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const run = runAutopilot(repo, binDir, { request: "skip verifier standalone test-only", timeoutMs: 90000 });
    assert.equal(run.status, 0, `standalone A failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);

    const verRuns = listRunsByRole(repo, "verifier");
    assert.equal(verRuns.length, 1, `expected verifier to run once, got ${verRuns.length}`);
    const crRuns = listRunsByRole(repo, "code_reviewer");
    assert.equal(crRuns.length, 2, `expected code_reviewer to run on every round (2), got ${crRuns.length}`);

    assert.ok(run.stdout.includes("FULL CONFIRMATION FAIL"), run.stdout);
    assert.ok(run.stdout.includes("[gate] verifier skipped: fix touched only test files since FULL CONFIRMATION FAIL (1 files); reusing verifier approval"), run.stdout);
    assert.ok(run.stdout.includes("FULL CONFIRMATION PASS"), run.stdout);

    const skippedEvts = readWatchEvents(repo).filter((e) => e.type === "verifier_skipped");
    assert.equal(skippedEvts.length, 1);
    assert.equal(skippedEvts[0].phase, 1);
    assert.equal(skippedEvts[0].files, 1);
    assert.equal(skippedEvts[0].reason, "test_only_fix_after_confirmation_fail");

    const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
    assert.equal(state.phase, "complete");
  } finally {
    cleanupBin();
    cleanupHarnessDirs();
  }
});

// 4. E2E Standalone (B): source file edited alongside test fix -> verifier runs a second time
await test("E2E standalone (B): source file fix after FULL CONFIRMATION FAIL runs verifier a second time", () => {
  const repo = makeFixtureRepo("skip-ver-sa-b");
  seedCommittedTestFixture(repo);
  installFakeGateScript(repo, "src/p1.ts");
  const { binDir, cleanup: cleanupBin } = makeCustomBin(`#!/bin/sh
set -eu
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
case "$ROLE" in
  planner)
    MDIR=$(ls -d .autopilot/missions/* 2>/dev/null | head -n 1 || true)
    if [ -z "$MDIR" ]; then MDIR=".autopilot/missions/001-skip-ver-b"; fi
    mkdir -p "$MDIR"
    printf '# Plan\\n\\nStandalone re-verify test.\\n' > "$MDIR/PLAN.md"
    printf '## Phase 1: Impl\\n\\n- [ ] T1.1 Create src/p1.ts and tests/p1.test.ts — files: src/p1.ts, tests/p1.test.ts ; accept: files exist ; verify: true\\n' > "$MDIR/TASKS.md"
    printf 'planner ok\\n'
    ;;
  plan_reviewer|code_reviewer|verifier)
    printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}\\n'
    ;;
  implementer)
    mkdir -p src tests
    if printf '%s\\n' "$PROMPT" | grep -q 'tests/other.test.ts'; then
      printf 'export const p1 = 2;\\n' > src/p1.ts
      printf '// fixed\\ntest("other", () => {});\\n' > tests/other.test.ts
    else
      printf 'export const p1 = 1;\\n' > src/p1.ts
      printf 'test("p1", () => {});\\n' > tests/p1.test.ts
    fi
    printf 'implementer ok\\nAUTOPILOT_TASK_RESULT={"summary":"ok","taskLocalCheck":{"command":"true","status":"passed","exitCode":0,"summary":"ok"}}\\n'
    ;;
  *)
    printf 'ok\\n'
    ;;
esac
`);
  try {
    writeConfig(repo, {
      planningFramework: "standalone",
      gatesCommands: ["node .autopilot/fake-gate.mjs # vitest"],
      networkIsolation: false,
      baselineCheck: true,
    });
    const cfgPath = path.join(repo, ".autopilot", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.gates.retry_gate = "related";
    cfg.gates.retry_test_command = "node .autopilot/fake-gate.mjs --related {files} # vitest";
    cfg.workflow.finalReview = false;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const run = runAutopilot(repo, binDir, { request: "reverify standalone source edit", timeoutMs: 90000 });
    assert.equal(run.status, 0, `standalone B failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);

    const verRuns = listRunsByRole(repo, "verifier");
    assert.equal(verRuns.length, 2, `expected verifier to run twice when source changed, got ${verRuns.length}`);
    assert.ok(!run.stdout.includes("[gate] verifier skipped:"), run.stdout);
    assert.equal(readWatchEvents(repo).filter((e) => e.type === "verifier_skipped").length, 0);

    const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
    assert.equal(state.phase, "complete");
  } finally {
    cleanupBin();
    cleanupHarnessDirs();
  }
});

// 5. E2E SpecKit (A): Phase 2 test-only fix after FULL CONFIRMATION FAIL skips second verifier
await test("E2E speckit (A): test-only fix after FULL CONFIRMATION FAIL skips second verifier", () => {
  const repo = makeFixtureRepo("skip-ver-sk-a");
  makeSpecKitWorkflowOnly(repo);
  seedCommittedTestFixture(repo);
  installFakeGateScript(repo, "src/p2.ts");
  const { binDir, cleanup: cleanupBin } = makeCustomBin(`#!/bin/sh
set -eu
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
case "$ROLE" in
  planner)
    STEP=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Planning phase: \\(.*\\)\\.$/\\1/p' | head -n 1)
    mkdir -p .specify specs/001-skip-speckit
    case "$STEP" in
      specify)
        printf '{"feature_directory":"specs/001-skip-speckit"}' > .specify/feature.json
        printf '# Spec\\n\\nSkip verifier speckit.\\n' > specs/001-skip-speckit/spec.md
        ;;
      plan)
        printf '# Plan\\n\\nSkip verifier plan.\\n' > specs/001-skip-speckit/plan.md
        ;;
      tasks)
        printf '## Phase 1: Setup\\n\\n- [ ] Create src/p1.ts\\n\\n## Phase 2: Feature\\n\\n- [ ] Create src/p2.ts and tests/p2.test.ts\\n' > specs/001-skip-speckit/tasks.md
        ;;
    esac
    printf 'planner ok\\n'
    ;;
  plan_reviewer|code_reviewer|verifier)
    printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}\\n'
    ;;
  implementer)
    mkdir -p src tests
    if printf '%s\\n' "$PROMPT" | grep -q 'tests/other.test.ts'; then
      printf '// fixed\\ntest("other", () => {});\\n' > tests/other.test.ts
    elif printf '%s\\n' "$PROMPT" | grep -q 'Create src/p2.ts'; then
      printf 'export const p2 = 2;\\n' > src/p2.ts
      printf 'test("p2", () => {});\\n' > tests/p2.test.ts
    else
      printf 'export const p1 = 1;\\n' > src/p1.ts
      printf 'test("p1", () => {});\\n' > tests/p1.test.ts
    fi
    printf 'implementer ok\\nAUTOPILOT_TASK_RESULT={"summary":"ok","taskLocalCheck":{"command":"true","status":"passed","exitCode":0,"summary":"ok"}}\\n'
    ;;
  *)
    printf 'ok\\n'
    ;;
esac
`);
  try {
    writeConfig(repo, {
      planningFramework: "speckit",
      gatesCommands: ["node .autopilot/fake-gate.mjs # vitest"],
      networkIsolation: false,
      baselineCheck: false,
    });
    const cfgPath = path.join(repo, ".autopilot", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.gates.retry_gate = "related";
    cfg.gates.retry_test_command = "node .autopilot/fake-gate.mjs --related {files} # vitest";
    cfg.workflow.finalReview = false;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const run = runAutopilot(repo, binDir, { request: "skip verifier speckit test-only", timeoutMs: 90000 });
    assert.equal(run.status, 0, `speckit A failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);

    const verRuns = listRunsByRole(repo, "verifier");
    const p2VerRuns = verRuns.filter((r) => r.phase === 2 || r.phase === 1 /* 0-indexed vs 1-indexed */);
    // Phase 1 runs verifier once, Phase 2 runs verifier once (skipped on retry) -> 2 total verifier runs across 2 phases.
    assert.equal(verRuns.length, 2, `expected 2 total verifier runs (1 in Phase 1 + 1 in Phase 2), got ${verRuns.length}: ${JSON.stringify(p2VerRuns.map(r => r.phase))}`);

    assert.ok(run.stdout.includes("FULL CONFIRMATION FAIL"), run.stdout);
    assert.ok(run.stdout.includes("[gate] verifier skipped: fix touched only test files since FULL CONFIRMATION FAIL (1 files); reusing verifier approval"), run.stdout);
    assert.ok(run.stdout.includes("FULL CONFIRMATION PASS"), run.stdout);

    const skippedEvts = readWatchEvents(repo).filter((e) => e.type === "verifier_skipped");
    assert.equal(skippedEvts.length, 1);
    assert.equal(skippedEvts[0].phase, 2);
    assert.equal(skippedEvts[0].files, 1);
    assert.equal(skippedEvts[0].reason, "test_only_fix_after_confirmation_fail");

    const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
    assert.equal(state.phase, "complete");
  } finally {
    cleanupBin();
    cleanupHarnessDirs();
  }
});

// 6. E2E SpecKit (B): Phase 2 source file edit after FULL CONFIRMATION FAIL runs verifier a second time
await test("E2E speckit (B): source file fix after FULL CONFIRMATION FAIL runs verifier a second time", () => {
  const repo = makeFixtureRepo("skip-ver-sk-b");
  makeSpecKitWorkflowOnly(repo);
  seedCommittedTestFixture(repo);
  installFakeGateScript(repo, "src/p2.ts");
  const { binDir, cleanup: cleanupBin } = makeCustomBin(`#!/bin/sh
set -eu
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
case "$ROLE" in
  planner)
    STEP=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Planning phase: \\(.*\\)\\.$/\\1/p' | head -n 1)
    mkdir -p .specify specs/001-skip-speckit-b
    case "$STEP" in
      specify)
        printf '{"feature_directory":"specs/001-skip-speckit-b"}' > .specify/feature.json
        printf '# Spec\\n\\nRe-verify speckit.\\n' > specs/001-skip-speckit-b/spec.md
        ;;
      plan)
        printf '# Plan\\n\\nRe-verify plan.\\n' > specs/001-skip-speckit-b/plan.md
        ;;
      tasks)
        printf '## Phase 1: Setup\\n\\n- [ ] Create src/p1.ts\\n\\n## Phase 2: Feature\\n\\n- [ ] Create src/p2.ts and tests/p2.test.ts\\n' > specs/001-skip-speckit-b/tasks.md
        ;;
    esac
    printf 'planner ok\\n'
    ;;
  plan_reviewer|code_reviewer|verifier)
    printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}\\n'
    ;;
  implementer)
    mkdir -p src tests
    if printf '%s\\n' "$PROMPT" | grep -q 'tests/other.test.ts'; then
      printf 'export const p2 = 20;\\n' > src/p2.ts
      printf '// fixed\\ntest("other", () => {});\\n' > tests/other.test.ts
    elif printf '%s\\n' "$PROMPT" | grep -q 'Create src/p2.ts'; then
      printf 'export const p2 = 2;\\n' > src/p2.ts
      printf 'test("p2", () => {});\\n' > tests/p2.test.ts
    else
      printf 'export const p1 = 1;\\n' > src/p1.ts
      printf 'test("p1", () => {});\\n' > tests/p1.test.ts
    fi
    printf 'implementer ok\\nAUTOPILOT_TASK_RESULT={"summary":"ok","taskLocalCheck":{"command":"true","status":"passed","exitCode":0,"summary":"ok"}}\\n'
    ;;
  *)
    printf 'ok\\n'
    ;;
esac
`);
  try {
    writeConfig(repo, {
      planningFramework: "speckit",
      gatesCommands: ["node .autopilot/fake-gate.mjs # vitest"],
      networkIsolation: false,
      baselineCheck: false,
    });
    const cfgPath = path.join(repo, ".autopilot", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.gates.retry_gate = "related";
    cfg.gates.retry_test_command = "node .autopilot/fake-gate.mjs --related {files} # vitest";
    cfg.workflow.finalReview = false;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const run = runAutopilot(repo, binDir, { request: "reverify speckit source edit", timeoutMs: 90000 });
    assert.equal(run.status, 0, `speckit B failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);

    const verRuns = listRunsByRole(repo, "verifier");
    // Phase 1 runs verifier once, Phase 2 runs verifier twice -> 3 total verifier runs.
    assert.equal(verRuns.length, 3, `expected 3 total verifier runs (1 in Phase 1 + 2 in Phase 2), got ${verRuns.length}`);
    assert.ok(!run.stdout.includes("[gate] verifier skipped:"), run.stdout);
    assert.equal(readWatchEvents(repo).filter((e) => e.type === "verifier_skipped").length, 0);

    const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
    assert.equal(state.phase, "complete");
  } finally {
    cleanupBin();
    cleanupHarnessDirs();
  }
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
