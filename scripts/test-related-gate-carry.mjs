#!/usr/bin/env node
// Backlog #7 (Part 1): cross-phase full anchor carry + baseline anchor + both-loops E2E.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  RELATED_GATE_STATE_KEY,
  relatedGateConfigDigest,
  relatedGateMissionScope,
  selectRetryGate,
  recordPhaseGateForRelatedRetry,
  carryRelatedGateAnchorToNextPhase,
  recordBaselineRelatedGateAnchor,
  recordPendingConfirmation,
  getPendingConfirmation,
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-rg-carry-"));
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
  fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 2;\n");
  fs.writeFileSync(path.join(dir, "tests", "a.test.ts"), "test('a', () => {});\n");
  fs.writeFileSync(path.join(dir, "tests", "b.test.ts"), "test('b', () => {});\n");
  fs.writeFileSync(path.join(dir, "README.md"), "# readme\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return { dir, git, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function makeCustomBin(scriptBody) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-rg-carry-bin-"));
  const target = path.join(binDir, "cursor-agent");
  fs.writeFileSync(target, scriptBody, "utf8");
  fs.chmodSync(target, 0o755);
  return { binDir, cleanup: () => fs.rmSync(binDir, { recursive: true, force: true }) };
}

// 1. Carry after passing full gate (plain pass + BASELINE_EXONERATED pass); drops pendingConfirmation & clears unresolvedTests
await test("carryRelatedGateAnchorToNextPhase carries passing full gate (including BASELINE_EXONERATED) and clears pendingConfirmation", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };

    // Plain full gate pass
    const state1 = {};
    const phase0 = "015:standalone:phase-0";
    recordPhaseGateForRelatedRetry({
      config,
      state: state1,
      phaseKey: phase0,
      gate: { ok: true, commands: config.gates.commands },
      repo: dir,
      gateId: "full-p0-pass",
    });
    assert.equal(state1[RELATED_GATE_STATE_KEY].anchor.passed, true);
    recordPendingConfirmation(state1, { phaseKey: phase0, attempt: 1, verifierRunId: "v1" });

    assert.equal(carryRelatedGateAnchorToNextPhase(state1), true);
    const carried = state1[RELATED_GATE_STATE_KEY];
    assert.equal(carried.carried, true);
    assert.equal(carried.fromPhaseKey, phase0);
    assert.equal(carried.phaseKey, null);
    assert.equal(carried.configDigest, relatedGateConfigDigest(config));
    assert.equal(carried.anchor.gateId, "full-p0-pass");
    assert.equal(carried.anchor.passed, true);
    assert.deepEqual(carried.unresolvedTests, []);
    assert.equal(carried.pendingConfirmation, undefined);

    // BASELINE_EXONERATED full gate pass
    const state2 = {};
    const phase1 = "015:speckit:phase-0";
    recordPhaseGateForRelatedRetry({
      config,
      state: state2,
      phaseKey: phase1,
      gate: { ok: false, commands: config.gates.commands, results: [{ command: "npx vitest run", ok: false }] },
      redGate: { classification: "BASELINE_EXONERATED", failures: [{ file: "tests/pre.test.ts", title: "pre" }] },
      repo: dir,
      gateId: "full-p0-exonerated",
    });
    assert.equal(state2[RELATED_GATE_STATE_KEY].anchor.passed, true);
    assert.equal(carryRelatedGateAnchorToNextPhase(state2), true);
    assert.equal(state2[RELATED_GATE_STATE_KEY].anchor.gateId, "full-p0-exonerated");
  } finally {
    cleanup();
  }
});

// 2. NO carry after a failed full gate (or missing anchor / missing passed flag)
await test("carryRelatedGateAnchorToNextPhase refuses to carry a failed full gate and deletes state", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const state = {};
    const phase0 = "015:standalone:phase-0";
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey: phase0,
      gate: { ok: false, commands: config.gates.commands, results: [{ command: "npx vitest run", ok: false }] },
      redGate: { classification: "ISOLATED", failures: [{ file: "tests/a.test.ts", title: "boom" }] },
      repo: dir,
      gateId: "full-p0-fail",
    });
    assert.equal(state[RELATED_GATE_STATE_KEY].anchor.passed, false);
    assert.equal(carryRelatedGateAnchorToNextPhase(state), false);
    assert.equal(state[RELATED_GATE_STATE_KEY], undefined);

    // Legacy/unknown passed flag must also not carry
    const legacyState = {
      [RELATED_GATE_STATE_KEY]: {
        phaseKey: phase0,
        configDigest: relatedGateConfigDigest(config),
        anchor: { gateId: "legacy-1", head: "abc", dirty: {} },
        unresolvedTests: [],
      },
    };
    assert.equal(carryRelatedGateAnchorToNextPhase(legacyState), false);
    assert.equal(legacyState[RELATED_GATE_STATE_KEY], undefined);
  } finally {
    cleanup();
  }
});

// 3. selectRetryGate with carried anchor: related for code-only, full non_code_file for .md/.json, full missing_anchor for other mission/loop
await test("selectRetryGate accepts carried anchor for next phase of same mission and enforces all full fallbacks", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx tsc --noEmit", "npx vitest run"] } };
    const state = {};
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey: "015-feat:standalone:phase-0",
      gate: { ok: true, commands: config.gates.commands },
      repo: dir,
      gateId: "full-p0",
    });
    carryRelatedGateAnchorToNextPhase(state);

    // Code-only change in phase 1 -> related
    fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 20;\n");
    const sel = selectRetryGate({ config, state, phaseKey: "015-feat:standalone:phase-1", repo: dir });
    assert.equal(sel.mode, "related");
    assert.equal(sel.anchorGateId, "full-p0");
    assert.equal(sel.carriedFrom, "015-feat:standalone:phase-0");
    assert.deepEqual(sel.files, ["src/b.ts"]);
    assert.equal(sel.commands[0], "npx tsc --noEmit");
    assert.equal(sel.commands[1], 'npx vitest related --run "src/b.ts"');

    // Different mission -> missing_anchor
    const diffMission = selectRetryGate({ config, state, phaseKey: "016-other:standalone:phase-0", repo: dir });
    assert.equal(diffMission.mode, "full");
    assert.equal(diffMission.reason, "missing_anchor");

    // Different loop -> missing_anchor
    const diffLoop = selectRetryGate({ config, state, phaseKey: "015-feat:speckit:phase-1", repo: dir });
    assert.equal(diffLoop.mode, "full");
    assert.equal(diffLoop.reason, "missing_anchor");

    // Non-code non-data change (.css) -> full non_code_file; allowed data (.md/.json) -> related under vitest
    fs.writeFileSync(path.join(dir, "styles.css"), "body {}\n");
    const cssSel = selectRetryGate({ config, state, phaseKey: "015-feat:standalone:phase-1", repo: dir });
    assert.equal(cssSel.mode, "full");
    assert.equal(cssSel.reason, "non_code_file");
    fs.unlinkSync(path.join(dir, "styles.css"));

    fs.writeFileSync(path.join(dir, "README.md"), "# updated\n");
    const mdSel = selectRetryGate({ config, state, phaseKey: "015-feat:standalone:phase-1", repo: dir });
    assert.equal(mdSel.mode, "related");
    assert.deepEqual(mdSel.dataFiles, ["README.md"]);

    fs.writeFileSync(path.join(dir, "README.md"), "# readme\n");
    fs.writeFileSync(path.join(dir, "notes.json"), "{}\n");
    const jsonSel = selectRetryGate({ config, state, phaseKey: "015-feat:standalone:phase-1", repo: dir });
    assert.equal(jsonSel.mode, "related");
    assert.deepEqual(jsonSel.dataFiles, ["notes.json"]);
    fs.unlinkSync(path.join(dir, "notes.json"));

    // Mission scope helper handles mission names containing `:phase-` or `-phase-`
    assert.equal(relatedGateMissionScope("015-fix-phase-1:standalone:phase-2"), "015-fix-phase-1:standalone");
    assert.equal(relatedGateMissionScope("015-fix:speckit:baseline"), "015-fix:speckit");
  } finally {
    cleanup();
  }
});

// 4. recordPhaseGateForRelatedRetry adopts carried anchor on related gate and replaces on full gate
await test("recordPhaseGateForRelatedRetry adopts carried anchor (tracks unresolvedTests on related, replaces anchor on full)", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const state = {};
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey: "015:standalone:phase-0",
      gate: { ok: true, commands: config.gates.commands },
      repo: dir,
      gateId: "full-p0",
    });
    carryRelatedGateAnchorToNextPhase(state);

    // Phase 1 attempt 1 runs a RELATED gate and FAILS on tests/b.test.ts
    fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 22;\n");
    const sel1 = selectRetryGate({ config, state, phaseKey: "015:standalone:phase-1", repo: dir });
    assert.equal(sel1.mode, "related");

    const adopted = recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey: "015:standalone:phase-1",
      gate: {
        ok: false,
        commands: sel1.commands,
        results: [{ command: sel1.commands[0], ok: false }],
        relatedGate: { files: sel1.files, testCommands: sel1.testCommands, anchorGateId: sel1.anchorGateId },
      },
      redGate: { classification: "ISOLATED", failures: [{ file: "tests/b.test.ts", title: "b fails" }] },
      repo: dir,
    });
    assert.equal(adopted, true);
    const adoptedState = state[RELATED_GATE_STATE_KEY];
    assert.equal(adoptedState.phaseKey, "015:standalone:phase-1");
    assert.equal(adoptedState.carried, undefined);
    assert.equal(adoptedState.fromPhaseKey, undefined);
    assert.equal(adoptedState.anchor.gateId, "full-p0");
    assert.deepEqual(adoptedState.unresolvedTests, ["tests/b.test.ts"]);

    // Phase 1 attempt 2 keeps tests/b.test.ts in selectedFiles
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 22;\n");
    const sel2 = selectRetryGate({ config, state, phaseKey: "015:standalone:phase-1", repo: dir });
    assert.equal(sel2.mode, "related");
    assert.equal(sel2.carriedFrom, null);
    assert.deepEqual(sel2.files, ["src/a.ts", "src/b.ts", "tests/b.test.ts"]);

    // Full gate replaces the anchor
    const replaced = recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey: "015:standalone:phase-1",
      gate: { ok: true, commands: config.gates.commands },
      repo: dir,
      gateId: "full-p1-confirm",
    });
    assert.equal(replaced, true);
    assert.equal(state[RELATED_GATE_STATE_KEY].phaseKey, "015:standalone:phase-1");
    assert.equal(state[RELATED_GATE_STATE_KEY].anchor.gateId, "full-p1-confirm");
    assert.equal(state[RELATED_GATE_STATE_KEY].anchor.passed, true);
    assert.deepEqual(state[RELATED_GATE_STATE_KEY].unresolvedTests, []);
  } finally {
    cleanup();
  }
});

// 5. pendingConfirmation round-trip + resume safety on a carried anchor
await test("pendingConfirmation and runFullConfirmationGate round-trip cleanly on a carried anchor across JSON resume", async () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const state = {};
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey: "015:speckit:phase-0",
      gate: { ok: true, commands: config.gates.commands },
      repo: dir,
      gateId: "full-p0",
    });
    carryRelatedGateAnchorToNextPhase(state);

    // Simulate stop + resume between phases via JSON round-trip
    const resumedBetweenPhases = JSON.parse(JSON.stringify(state));
    fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 33;\n");
    const phase1 = "015:speckit:phase-1";
    const sel = selectRetryGate({ config, state: resumedBetweenPhases, phaseKey: phase1, repo: dir });
    assert.equal(sel.mode, "related");
    assert.equal(sel.carriedFrom, "015:speckit:phase-0");

    // Related gate on attempt 1 passes, verifier passes -> recordPendingConfirmation
    recordPhaseGateForRelatedRetry({
      config,
      state: resumedBetweenPhases,
      phaseKey: phase1,
      gate: { ok: true, commands: sel.commands, relatedGate: { files: sel.files, testCommands: sel.testCommands, anchorGateId: sel.anchorGateId } },
      repo: dir,
    });
    recordPendingConfirmation(resumedBetweenPhases, {
      phaseKey: phase1,
      attempt: 1,
      verifierRunId: "ver-p1-1",
      verifierFindings: [],
      relatedGate: { fileCount: 1, files: ["src/b.ts"], anchorGateId: sel.anchorGateId },
      deltaDigest: "d-p1",
    });

    const resumedBeforeConfirm = JSON.parse(JSON.stringify(resumedBetweenPhases));
    const pending = getPendingConfirmation(resumedBeforeConfirm, phase1);
    assert.ok(pending);
    assert.equal(pending.verifierRunId, "ver-p1-1");

    const cp = { deltaDigest: "d-p1" };
    const conf = await runFullConfirmationGate({
      c: config,
      s: resumedBeforeConfirm,
      checkpoint: cp,
      pending,
      phase: { name: "Phase 2" },
      phaseTasks: [],
      phaseBaselineKey: "b1",
      mission: "015",
      missionDir: null,
      relatedGatePhaseKey: phase1,
      runFullGate: async () => ({
        ok: true,
        commands: ["npx vitest run"],
        results: [{ command: "npx vitest run", ok: true }],
        fullConfirmation: true,
      }),
    });
    assert.equal(conf.ok, true);
    assert.equal(getPendingConfirmation(resumedBeforeConfirm, phase1), null);
    assert.equal(resumedBeforeConfirm[RELATED_GATE_STATE_KEY].phaseKey, phase1);
    assert.equal(resumedBeforeConfirm[RELATED_GATE_STATE_KEY].anchor.passed, true);
  } finally {
    cleanup();
  }
});

// 6. SpecKit tasks.md refresh in carryRelatedGateAnchorToNextPhase prevents spurious non_code_file on Phase 2
await test("carryRelatedGateAnchorToNextPhase refreshes touched tasks.md paths so Phase 2 stays related in SpecKit", () => {
  const { dir, git, cleanup } = makeTempGitRepo();
  try {
    const specsDir = path.join(dir, "specs", "001-feat");
    fs.mkdirSync(specsDir, { recursive: true });
    const tasksPath = path.join(specsDir, "tasks.md");
    fs.writeFileSync(tasksPath, "## Phase 1\n- [ ] T1\n\n## Phase 2\n- [ ] T2\n");
    git("add", ".");
    git("commit", "-q", "-m", "add speckit tasks");

    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const state = {};
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey: "001-feat:speckit:phase-0",
      gate: { ok: true, commands: config.gates.commands },
      repo: dir,
      gateId: "full-speckit-p0",
    });

    // Simulate mark_tasks editing specs/001-feat/tasks.md
    fs.writeFileSync(tasksPath, "## Phase 1\n- [x] T1\n\n## Phase 2\n- [ ] T2\n");
    carryRelatedGateAnchorToNextPhase(state, { repo: dir, touchedPaths: [tasksPath] });

    // Phase 2 changes only code
    fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 99;\n");
    const sel = selectRetryGate({ config, state, phaseKey: "001-feat:speckit:phase-1", repo: dir });
    assert.equal(sel.mode, "related");
    assert.deepEqual(sel.files, ["src/b.ts"]);
    assert.equal(sel.carriedFrom, "001-feat:speckit:phase-0");
  } finally {
    cleanup();
  }
});

// 7. Step 6: Baseline carry (passed + accepted -> carried anchor; failed / skipped -> no anchor)
await test("runMissionBaselineCheck seeds Phase 1 carried anchor on passed/accepted baseline and not on failed/disabled", async () => {
  const { dir, git, cleanup } = makeTempGitRepo();
  try {
    fs.writeFileSync(path.join(dir, "tests", "pre.test.ts"), "test('pre', () => {});\n");
    git("add", ".");
    git("commit", "-q", "-m", "add pre test");

    const autopilotUrl = pathToFileURL(path.join(repoRoot, "scripts", "autopilot.mjs")).href;
    const script = `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import path from "node:path";
      import { runMissionBaselineCheck } from ${JSON.stringify(autopilotUrl)};
      import { RELATED_GATE_STATE_KEY, selectRetryGate } from ${JSON.stringify(pathToFileURL(path.join(repoRoot, "scripts", "related-gate.mjs")).href)};

      const repoRoot = ${JSON.stringify(dir)};
      const cfg = {
        project: { repo: ".", planning_framework: "standalone" },
        gates: { retry_gate: "related", commands: ["npx vitest run"], baseline_check: true, network_isolation: false },
      };

      // (a) Passed baseline -> stores carried anchor -> Phase 1 code change runs RELATED
      const sPass = { phase: "planning", step: "planning_new_request", missionSeq: "001", planningRequest: "build widget", baselineCheck: { status: "pending" } };
      const rPass = await runMissionBaselineCheck(cfg, sPass, {
        repoRoot,
        resumePhase: "planning",
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error(m); },
        gatesFn: async (_c, _s, opts) => ({
          ok: true,
          results: opts.commands.map((command) => ({ command, ok: true, exitCode: 0, durationMs: 10, tail: "" })),
        }),
      });
      assert.equal(rPass.ok, true);
      assert.equal(sPass[RELATED_GATE_STATE_KEY].carried, true);
      assert.equal(sPass[RELATED_GATE_STATE_KEY].fromPhaseKey, "001-build-widget:standalone:baseline");
      assert.equal(sPass[RELATED_GATE_STATE_KEY].anchor.passed, true);
      assert.deepEqual(sPass[RELATED_GATE_STATE_KEY].unresolvedTests, []);

      fs.writeFileSync(path.join(repoRoot, "src", "a.ts"), "export const a = 42;\\n");
      const sel1 = selectRetryGate({ config: cfg, state: sPass, phaseKey: "001-build-widget:standalone:phase-0", repo: repoRoot });
      assert.equal(sel1.mode, "related");
      assert.equal(sel1.carriedFrom, "001-build-widget:standalone:baseline");
      assert.deepEqual(sel1.files, ["src/a.ts"]);

      // (b) Accepted baseline -> stores carried anchor with unresolvedTests: [] (accepted failures are NOT unresolved)
      fs.writeFileSync(path.join(repoRoot, "src", "a.ts"), "export const a = 1;\\n");
      const sAcc = { phase: "tasks_ready", step: "tasks_ready", mission: "002-acc-feat", baselineCheck: { status: "pending" } };
      const rAcc = await runMissionBaselineCheck(cfg, sAcc, {
        repoRoot,
        resumePhase: "tasks_ready",
        site: "pre_implementation",
        acceptBaseline: true,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error(m); },
        gatesFn: async (_c, _s, opts) => ({
          ok: false,
          results: opts.commands.map((command) => ({
            command,
            ok: false,
            exitCode: 1,
            durationMs: 10,
            tail: "FAIL tests/pre.test.ts > pre > fails\\nAssertionError: pre-existing",
          })),
        }),
      });
      assert.equal(rAcc.ok, true);
      assert.equal(rAcc.accepted, true);
      assert.equal(sAcc[RELATED_GATE_STATE_KEY].carried, true);
      assert.equal(sAcc[RELATED_GATE_STATE_KEY].fromPhaseKey, "002-acc-feat:standalone:baseline");
      assert.deepEqual(sAcc[RELATED_GATE_STATE_KEY].unresolvedTests, []);

      // (c) Failed baseline (not accepted) -> NO carried anchor
      const sFail = { phase: "tasks_ready", step: "tasks_ready", mission: "003-fail-feat", baselineCheck: { status: "pending" } };
      let failMsg = null;
      const rFail = await runMissionBaselineCheck(cfg, sFail, {
        repoRoot,
        resumePhase: "tasks_ready",
        site: "pre_implementation",
        acceptBaseline: false,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { failMsg = m; },
        gatesFn: async (_c, _s, opts) => ({
          ok: false,
          results: opts.commands.map((command) => ({
            command,
            ok: false,
            exitCode: 1,
            durationMs: 10,
            tail: "FAIL tests/pre.test.ts > pre > fails\\nAssertionError: broken",
          })),
        }),
      });
      assert.equal(rFail.ok, false);
      assert.ok(failMsg);
      assert.equal(sFail[RELATED_GATE_STATE_KEY], undefined);

      // (d) Disabled baseline -> NO carried anchor
      const cfgOff = { ...cfg, gates: { ...cfg.gates, baseline_check: false } };
      const sOff = { phase: "planning", missionSeq: "004", planningRequest: "off feat" };
      const rOff = await runMissionBaselineCheck(cfgOff, sOff, {
        repoRoot,
        resumePhase: "planning",
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error(m); },
      });
      assert.equal(rOff.skipped, true);
      assert.equal(sOff[RELATED_GATE_STATE_KEY], undefined);
    `;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(r.status, 0, `subprocess failed:\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
  } finally {
    cleanup();
  }
});

// 8. E2E BOTH loops (standalone & speckit): Phase 1 passes with full confirmation -> Phase 2 attempt 1 runs RELATED gate
await test("E2E standalone: baseline anchor -> Phase 1 related + full confirm -> Phase 2 attempt 1 runs RELATED gate", () => {
  const repo = makeFixtureRepo("carry-e2e-standalone");
  const { binDir, cleanup: cleanupBin } = makeCustomBin(`#!/bin/sh
set -eu
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
case "$ROLE" in
  planner)
    MDIR=$(ls -d .autopilot/missions/* 2>/dev/null | head -n 1 || true)
    if [ -z "$MDIR" ]; then
      MDIR=".autopilot/missions/001-carry-e2e-standalone"
    fi
    mkdir -p "$MDIR"
    printf '# Plan\\n\\nTwo phase standalone plan.\\n' > "$MDIR/PLAN.md"
    printf '## Phase 1: Code One\\n\\n- [ ] T1.1 Create src/p1.ts — files: src/p1.ts ; accept: file exists ; verify: true\\n\\n## Phase 2: Code Two\\n\\n- [ ] T2.1 Create src/p2.ts — files: src/p2.ts ; accept: file exists ; verify: true\\n' > "$MDIR/TASKS.md"
    printf 'planner ok\\n'
    ;;
  plan_reviewer|code_reviewer|verifier)
    printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}\\n'
    ;;
  implementer)
    mkdir -p src
    if printf '%s\\n' "$PROMPT" | grep -q 'Create src/p2.ts'; then
      printf 'export const p2 = 2;\\n' > src/p2.ts
    else
      printf 'export const p1 = 1;\\n' > src/p1.ts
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
      gatesCommands: ["mkdir -p .autopilot; echo FULL >> .autopilot/gate-log.txt # vitest"],
      networkIsolation: false,
      baselineCheck: true,
    });
    const cfgPath = path.join(repo, ".autopilot", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.gates.retry_gate = "related";
    cfg.gates.retry_test_command = "mkdir -p .autopilot; echo RELATED:{files} >> .autopilot/gate-log.txt # vitest";
    cfg.workflow.finalReview = false;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const run = runAutopilot(repo, binDir, { request: "carry e2e standalone", timeoutMs: 90000 });
    assert.equal(run.status, 0, `standalone failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);

    const gateLog = fs.readFileSync(path.join(repo, ".autopilot", "gate-log.txt"), "utf8").trim().split(/\r?\n/);
    // Baseline FULL -> P1 RELATED -> P1 FULL CONFIRM -> P2 RELATED -> P2 FULL CONFIRM
    assert.equal(gateLog[0], "FULL", gateLog.join("\n"));
    assert.ok(gateLog[1].startsWith("RELATED:") && gateLog[1].includes("src/p1.ts"), gateLog.join("\n"));
    assert.equal(gateLog[2], "FULL", gateLog.join("\n"));
    assert.ok(gateLog[3].startsWith("RELATED:") && gateLog[3].includes("src/p2.ts"), gateLog.join("\n"));
    assert.equal(gateLog[4], "FULL", gateLog.join("\n"));
    assert.ok(run.stdout.includes(":standalone:baseline)"), run.stdout);
    assert.ok(run.stdout.includes("carried from "), run.stdout);
    assert.ok(run.stdout.includes(":standalone:phase-0)"), run.stdout);

    const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
    assert.equal(state.phase, "complete");
  } finally {
    cleanupBin();
    cleanupHarnessDirs();
  }
});

await test("E2E speckit: Phase 1 passes with full confirmation -> Phase 2 attempt 1 runs RELATED gate", () => {
  const repo = makeFixtureRepo("carry-e2e-speckit");
  makeSpecKitWorkflowOnly(repo);
  const { binDir, cleanup: cleanupBin } = makeCustomBin(`#!/bin/sh
set -eu
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
case "$ROLE" in
  planner)
    STEP=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Planning phase: \\(.*\\)\\.$/\\1/p' | head -n 1)
    mkdir -p .specify specs/001-carry-speckit
    case "$STEP" in
      specify)
        printf '{"feature_directory":"specs/001-carry-speckit"}' > .specify/feature.json
        printf '# Spec\\n\\nCarry e2e.\\n' > specs/001-carry-speckit/spec.md
        ;;
      plan)
        printf '# Plan\\n\\nCarry e2e plan.\\n' > specs/001-carry-speckit/plan.md
        ;;
      tasks)
        printf '## Phase 1: Code One\\n\\n- [ ] Create src/p1.ts\\n\\n## Phase 2: Code Two\\n\\n- [ ] Create src/p2.ts\\n' > specs/001-carry-speckit/tasks.md
        ;;
    esac
    printf 'planner ok\\n'
    ;;
  plan_reviewer|code_reviewer|verifier)
    printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}\\n'
    ;;
  implementer)
    mkdir -p src
    if printf '%s\\n' "$PROMPT" | grep -q 'Create src/p2.ts'; then
      printf 'export const p2 = 2;\\n' > src/p2.ts
    else
      printf 'export const p1 = 1;\\n' > src/p1.ts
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
      gatesCommands: ["mkdir -p .autopilot; echo FULL >> .autopilot/gate-log.txt # vitest"],
      networkIsolation: false,
      baselineCheck: false,
    });
    const cfgPath = path.join(repo, ".autopilot", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.gates.retry_gate = "related";
    cfg.gates.retry_test_command = "mkdir -p .autopilot; echo RELATED:{files} >> .autopilot/gate-log.txt # vitest";
    cfg.workflow.finalReview = false;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const run = runAutopilot(repo, binDir, { request: "carry e2e speckit", timeoutMs: 90000 });
    assert.equal(run.status, 0, `speckit failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);

    const gateLog = fs.readFileSync(path.join(repo, ".autopilot", "gate-log.txt"), "utf8").trim().split(/\r?\n/);
    // Phase 1 runs FULL (no anchor), carries anchor (refreshed for tasks.md) -> Phase 2 attempt 1 runs RELATED -> FULL CONFIRMATION
    assert.equal(gateLog[0], "FULL", gateLog.join("\n"));
    assert.ok(gateLog[1].startsWith("RELATED:") && gateLog[1].includes("src/p2.ts"), gateLog.join("\n"));
    assert.equal(gateLog[2], "FULL", gateLog.join("\n"));
    assert.ok(run.stdout.includes("carried from ") && run.stdout.includes(":speckit:phase-0)"), run.stdout);

    const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
    assert.equal(state.phase, "complete");
  } finally {
    cleanupBin();
    cleanupHarnessDirs();
  }
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
