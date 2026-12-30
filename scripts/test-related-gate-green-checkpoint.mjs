#!/usr/bin/env node
// Backlog #6 (g) first proposal: tests-green checkpoint for related retry gates.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { DEFAULTS, toRuntimeConfig, toNewLayoutConfig } from "./config-layout.mjs";
import { validateNewConfig } from "./config-validation.mjs";
import { buildEffectiveConfig, renderConfigShow } from "./config-show.mjs";
import { gateRow, buildGateEntries } from "./watch-report.mjs";
import { runFullConfirmationGate } from "./autopilot.mjs";
import {
  RELATED_GATE_STATE_KEY,
  DEFAULT_RETRY_RELATED_SINCE_GREEN,
  resolveRetryRelatedSinceGreen,
  relatedGateConfigDigest,
  captureAnchorTree,
  didAllRelatedTestCommandsPass,
  analyzeCompletedRelatedTestRun,
  recordRelatedGateGreenCheckpoint,
  selectRetryGate,
  recordPhaseGateForRelatedRetry,
  carryRelatedGateAnchorToNextPhase,
  recordPendingConfirmation,
  getPendingConfirmation,
  clearRelatedGateState,
  changedOnlyTestFilesSinceAnchor,
  formatRelatedGateLabel,
} from "./related-gate.mjs";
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-rg-green-cp-"));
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
  fs.writeFileSync(path.join(dir, "src", "c.ts"), "export const c = 3;\n");
  fs.writeFileSync(path.join(dir, "tests", "a.test.ts"), "test('a', () => {});\n");
  fs.writeFileSync(path.join(dir, "tests", "b.test.ts"), "test('b', () => {});\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return { dir, git, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function makeCustomBin(scriptBody) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-rg-green-bin-"));
  const target = path.join(binDir, "cursor-agent");
  fs.writeFileSync(target, scriptBody, "utf8");
  fs.chmodSync(target, 0o755);
  return { binDir, cleanup: () => fs.rmSync(binDir, { recursive: true, force: true }) };
}

function installTestAndLintGateScript(repo) {
  const scriptPath = path.join(repo, ".autopilot", "fake-gate.mjs");
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const mode = args[0] || "test";
const logPath = path.join(process.cwd(), ".autopilot", "gate-log.txt");
const lintOkMarker = path.join(process.cwd(), ".autopilot", "lint-ok");

if (mode === "lint") {
  const ok = !fs.existsSync(path.join(process.cwd(), "src", "b.ts")) || fs.existsSync(lintOkMarker);
  fs.appendFileSync(logPath, \`LINT:\${ok ? "PASS" : "FAIL"}\\n\`);
  if (!ok) {
    console.log("src/b.ts:1:1 error lint failure");
    process.exit(1);
  }
  console.log("lint ok");
  process.exit(0);
}

const relIdx = args.indexOf("--related");
if (relIdx >= 0) {
  const files = args.slice(relIdx + 1).sort();
  fs.appendFileSync(logPath, \`RELATED:\${files.join(",")}\\n\`);
} else {
  fs.appendFileSync(logPath, "FULL\\n");
}
console.log("Test Files  1 passed (1)");
process.exit(0);
`,
    "utf8"
  );
}

// (a) Related gate tests pass + lint fails -> checkpoint set and persisted separately from anchor;
// next round selects only the lint-fix file (+ unresolved) with log + label.
await test("(a) related tests pass + lint fails sets greenCheckpoint separately from anchor; next round selects only lint-fix file", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = {
      gates: {
        retry_gate: "related",
        retry_related_since_green: true,
        commands: ["npx vitest run", "npm run lint"],
      },
    };
    const phaseKey = "016:standalone:phase-0";
    const state = {};
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: {
        ok: true,
        commands: config.gates.commands,
        results: [
          { command: "npx vitest run", ok: true, exitCode: 0 },
          { command: "npm run lint", ok: true, exitCode: 0 },
        ],
      },
      repo: dir,
      gateId: "full-0",
    });
    const fullAnchorBefore = JSON.parse(JSON.stringify(state[RELATED_GATE_STATE_KEY].anchor));

    // Attempt 1 edits src/a.ts and src/b.ts
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 10;\n");
    fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 20;\n");
    const sel1 = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel1.mode, "related");
    assert.deepEqual(sel1.files, ["src/a.ts", "src/b.ts"]);
    assert.equal(sel1.usedGreenCheckpoint, undefined);

    // Related gate: vitest related PASSES (exit 0), lint FAILS (exit 1)
    const gate1 = {
      ok: false,
      command: "npm run lint",
      commands: sel1.commands,
      results: [
        { command: sel1.testCommands[0], ok: true, exitCode: 0 },
        { command: "npm run lint", ok: false, exitCode: 1 },
      ],
      relatedGate: {
        fileCount: sel1.files.length,
        files: sel1.files,
        testCommands: sel1.testCommands,
        anchorGateId: sel1.anchorGateId,
      },
    };
    const setOk = recordRelatedGateGreenCheckpoint({
      config,
      state,
      phaseKey,
      gate: gate1,
      repo: dir,
      gateId: "green-1",
    });
    assert.equal(setOk, true);
    const gc = state[RELATED_GATE_STATE_KEY].greenCheckpoint;
    assert.ok(gc && typeof gc === "object");
    assert.equal(gc.gateId, "green-1");
    assert.ok(gc.treeDigest);
    assert.ok(gc.head);
    assert.ok(gc.dirty);
    assert.ok(gc.recordedAt);
    // Full anchor was never mutated or replaced
    assert.deepEqual(state[RELATED_GATE_STATE_KEY].anchor, fullAnchorBefore);

    // Red-gate classification later runs recordPhaseGateForRelatedRetry with skipGreenCheckpoint:true
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: gate1,
      redGate: { classification: "BLOCKING", reason: "lint" },
      repo: dir,
      skipGreenCheckpoint: true,
    });
    assert.equal(state[RELATED_GATE_STATE_KEY].greenCheckpoint.gateId, "green-1");

    // Round-trip JSON persistence
    const reloaded = JSON.parse(JSON.stringify(state));

    // Attempt 2 edits ONLY src/b.ts to fix lint (src/a.ts untouched since green-1)
    fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 21;\n");
    const sel2 = selectRetryGate({ config, state: reloaded, phaseKey, repo: dir });
    assert.equal(sel2.mode, "related");
    assert.deepEqual(sel2.files, ["src/b.ts"]);
    assert.equal(sel2.usedGreenCheckpoint, true);
    assert.equal(sel2.greenCheckpointGateId, "green-1");
    assert.ok(sel2.label.includes(" · since green checkpoint"), sel2.label);

    // WATCH-REPORT gateRow also shows " · since green checkpoint"
    const row = gateRow(
      {
        status: "completed",
        ok: true,
        commands: sel2.commands,
        results: [{ command: sel2.commands[0], ok: true, exitCode: 0 }],
        relatedGate: {
          fileCount: sel2.files.length,
          files: sel2.files,
          sinceGreenCheckpoint: true,
        },
      },
      null,
      "Phase 1"
    );
    assert.ok(row.note.includes(" · since green checkpoint"), row.note);
    assert.equal(
      formatRelatedGateLabel(2, { pendingConfirmation: true, sinceGreenCheckpoint: true }),
      "RELATED GATE (2 files) — full confirmation pending · since green checkpoint"
    );

    const greenEvents = [
      {
        type: "gate_start",
        phase: 1,
        label: sel2.label,
        relatedGate: { fileCount: 1, files: ["src/b.ts"], sinceGreenCheckpoint: true },
        commands: sel2.commands,
        at: "2026-12-20T10:04:00.000Z",
      },
      {
        type: "gate_result",
        phase: 1,
        ok: true,
        label: sel2.label,
        relatedGate: { fileCount: 1, files: ["src/b.ts"], sinceGreenCheckpoint: true },
        commands: sel2.commands,
        results: [{ command: sel2.commands[0], ok: true, exitCode: 0 }],
        durationMs: 1200,
        at: "2026-12-20T10:04:01.200Z",
      },
    ];
    const builtRow = gateRow(buildGateEntries(greenEvents)[0], {}, "T1.1");
    assert.ok(builtRow.note.includes(" · since green checkpoint"), builtRow.note);
  } finally {
    cleanup();
  }
});

// (b) Related tests fail -> no checkpoint
await test("(b) related tests fail -> no greenCheckpoint created", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run", "npm run lint"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = {};
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: {
        ok: true,
        commands: config.gates.commands,
        results: [
          { command: "npx vitest run", ok: true, exitCode: 0 },
          { command: "npm run lint", ok: true, exitCode: 0 },
        ],
      },
      repo: dir,
      gateId: "full-0",
    });

    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 11;\n");
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    const redTestGate = {
      ok: false,
      command: sel.testCommands[0],
      commands: sel.commands,
      results: [
        { command: sel.testCommands[0], ok: false, exitCode: 1 },
        { command: "npm run lint", ok: true, exitCode: 0 },
      ],
      relatedGate: { fileCount: 1, files: sel.files, testCommands: sel.testCommands, anchorGateId: sel.anchorGateId },
    };
    assert.equal(recordRelatedGateGreenCheckpoint({ config, state, phaseKey, gate: redTestGate, repo: dir }), false);
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: redTestGate,
      redGate: { classification: "ISOLATED", failures: [{ file: "tests/a.test.ts", title: "a fails" }] },
      repo: dir,
    });
    assert.equal(state[RELATED_GATE_STATE_KEY].greenCheckpoint, undefined);
    assert.deepEqual(state[RELATED_GATE_STATE_KEY].unresolvedTests, ["tests/a.test.ts"]);
  } finally {
    cleanup();
  }
});

// (c) After a checkpoint, a later failed related gate keeps the old checkpoint and accumulates from it
await test("(c) later failed related gate keeps the previous greenCheckpoint and accumulates changes from it", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run", "npm run lint"] } };
    const phaseKey = "016:speckit:phase-0";
    const state = {};
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: {
        ok: true,
        commands: config.gates.commands,
        results: [
          { command: "npx vitest run", ok: true, exitCode: 0 },
          { command: "npm run lint", ok: true, exitCode: 0 },
        ],
      },
      repo: dir,
      gateId: "full-0",
    });

    // Attempt 1 edits src/a.ts -> tests pass, lint fails -> green-1 captured
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 10;\n");
    const sel1 = selectRetryGate({ config, state, phaseKey, repo: dir });
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: {
        ok: false,
        command: "npm run lint",
        commands: sel1.commands,
        results: [
          { command: sel1.testCommands[0], ok: true, exitCode: 0 },
          { command: "npm run lint", ok: false, exitCode: 1 },
        ],
        relatedGate: { fileCount: 1, files: sel1.files, testCommands: sel1.testCommands, anchorGateId: sel1.anchorGateId },
      },
      redGate: { classification: "BLOCKING", reason: "lint" },
      repo: dir,
      gateId: "green-1",
    });
    const gc1 = JSON.parse(JSON.stringify(state[RELATED_GATE_STATE_KEY].greenCheckpoint));
    assert.equal(gc1.gateId, "green-1");

    // Attempt 2 edits src/b.ts -> related tests FAIL on tests/b.test.ts
    fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 20;\n");
    const sel2 = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.deepEqual(sel2.files, ["src/b.ts"]);
    assert.equal(sel2.greenCheckpointGateId, "green-1");

    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: {
        ok: false,
        command: sel2.testCommands[0],
        commands: sel2.commands,
        results: [
          { command: sel2.testCommands[0], ok: false, exitCode: 1 },
          { command: "npm run lint", ok: true, exitCode: 0 },
        ],
        relatedGate: { fileCount: 1, files: sel2.files, testCommands: sel2.testCommands, anchorGateId: sel2.anchorGateId },
      },
      redGate: { classification: "ISOLATED", failures: [{ file: "tests/b.test.ts", title: "b fails" }] },
      repo: dir,
      gateId: "green-should-not-set",
    });
    // Must keep green-1 unchanged
    assert.deepEqual(state[RELATED_GATE_STATE_KEY].greenCheckpoint, gc1);

    // Attempt 3 edits src/c.ts -> accumulates src/b.ts + src/c.ts since green-1 (+ unresolved tests/b.test.ts), NOT src/a.ts
    fs.writeFileSync(path.join(dir, "src", "c.ts"), "export const c = 30;\n");
    const sel3 = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel3.mode, "related");
    assert.equal(sel3.usedGreenCheckpoint, true);
    assert.equal(sel3.greenCheckpointGateId, "green-1");
    assert.deepEqual(sel3.files, ["src/b.ts", "src/c.ts", "tests/b.test.ts"]);
  } finally {
    cleanup();
  }
});

// (d) Timeout / interrupted / partial resume / skipped / BASELINE_EXONERATED / docsOnlySkip / infra / app-server-start-failed -> no checkpoint
await test("(d) timeout, interrupted, partial resume, skipped, baseline-exonerated, docsOnlySkip, infra, and app-server-start-failed never set greenCheckpoint", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run", "npm run lint"] } };
    const phaseKey = "016:standalone:phase-0";
    const testCmd = 'npx vitest related --run "src/a.ts"';
    const relatedGate = { fileCount: 1, files: ["src/a.ts"], testCommands: [testCmd], anchorGateId: "full-0" };

    const seedState = () => {
      const s = {};
      recordPhaseGateForRelatedRetry({
        config,
        state: s,
        phaseKey,
        gate: {
          ok: true,
          commands: config.gates.commands,
          results: [
            { command: "npx vitest run", ok: true, exitCode: 0 },
            { command: "npm run lint", ok: true, exitCode: 0 },
          ],
        },
        repo: dir,
        gateId: "full-0",
      });
      return s;
    };

    const rejectedCases = [
      ["timeout", { ok: false, commands: [testCmd], results: [{ command: testCmd, ok: false, exitCode: 124, timedOut: true }], relatedGate }, null],
      ["interrupted SIGTERM", { ok: false, commands: [testCmd], results: [{ command: testCmd, ok: false, exitCode: 143, signal: "SIGTERM" }], relatedGate }, null],
      ["interrupted empty results", { ok: true, commands: [testCmd], results: [], relatedGate }, null],
      ["partial resume (resumedPartial)", { ok: true, commands: [testCmd], results: [{ command: testCmd, ok: true, exitCode: 0, resumedPartial: true }], relatedGate }, null],
      ["resume skipped (resumedSkipped)", { ok: true, commands: [testCmd], results: [{ command: testCmd, ok: true, exitCode: 0, resumedSkipped: true }], relatedGate }, null],
      ["skipped test command (not reached after tsc fail)", { ok: false, commands: ["npx tsc --noEmit", testCmd], results: [{ command: "npx tsc --noEmit", ok: false, exitCode: 1 }], relatedGate }, null],
      ["baseline exonerated (gate flag)", { ok: false, baselineExonerated: true, commands: [testCmd, "npm run lint"], results: [{ command: testCmd, ok: true, exitCode: 0 }, { command: "npm run lint", ok: false, exitCode: 1 }], relatedGate }, { classification: "BASELINE_EXONERATED" }],
      ["docs-only skip", { ok: true, docsOnlySkip: true, commands: [testCmd], results: [{ command: testCmd, ok: true, exitCode: 0 }], relatedGate }, null],
      ["infrastructure failure (OOM on lint)", { ok: false, commands: [testCmd, "npm run lint"], results: [{ command: testCmd, ok: true, exitCode: 0 }, { command: "npm run lint", ok: false, exitCode: 137, signal: "SIGKILL", reason: "out-of-memory" }], relatedGate }, { classification: "BLOCKING", infrastructure: true }],
      ["app-server start failure", { ok: false, reason: "app-server-start-failed", commands: ["app_server.start_command", testCmd], results: [{ command: "app_server.start_command", ok: false, exitCode: 1, reason: "app-server-start-failed" }], relatedGate }, { classification: "BLOCKING", infrastructure: true }],
    ];

    for (const [label, gate, redGate] of rejectedCases) {
      assert.equal(didAllRelatedTestCommandsPass(gate, redGate), false, `${label}: didAllRelatedTestCommandsPass must be false`);
      const s = seedState();
      assert.equal(recordRelatedGateGreenCheckpoint({ config, state: s, phaseKey, gate, redGate, repo: dir }), false, `${label}: recordRelatedGateGreenCheckpoint must return false`);
      assert.equal(s[RELATED_GATE_STATE_KEY].greenCheckpoint, undefined, `${label}: greenCheckpoint must stay undefined`);
      recordPhaseGateForRelatedRetry({ config, state: s, phaseKey, gate, redGate, repo: dir });
      assert.equal(s[RELATED_GATE_STATE_KEY].greenCheckpoint, undefined, `${label}: recordPhaseGateForRelatedRetry must not set greenCheckpoint`);
    }

    // Multiple test commands: if 2nd test command is missing or failed, must reject; if both pass, accept
    const twoCmds = ['npx vitest related --run "src/a.ts"', 'npx vitest related --run --project e2e "src/a.ts"'];
    const twoMeta = { fileCount: 1, files: ["src/a.ts"], testCommands: twoCmds, anchorGateId: "full-0" };
    assert.equal(
      didAllRelatedTestCommandsPass({
        ok: false,
        commands: twoCmds,
        results: [{ command: twoCmds[0], ok: true, exitCode: 0 }, { command: twoCmds[1], ok: false, exitCode: 1 }],
        relatedGate: twoMeta,
      }),
      false
    );
    assert.equal(
      didAllRelatedTestCommandsPass({
        ok: false,
        commands: [...twoCmds, "npm run lint"],
        results: [
          { command: twoCmds[0], ok: true, exitCode: 0 },
          { command: twoCmds[1], ok: true, exitCode: 0 },
          { command: "npm run lint", ok: false, exitCode: 1 },
        ],
        relatedGate: twoMeta,
      }),
      true
    );
  } finally {
    cleanup();
  }
});

// (e) Full gate or full confirmation clears greenCheckpoint; phase pass does NOT carry it; clearRelatedGateState clears it
await test("(e) full gate and full confirmation (pass or fail) clear greenCheckpoint; phase carry does not carry it", async () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";

    let editVer = 5;
    const makeStateWithGreen = () => {
      const s = {};
      recordPhaseGateForRelatedRetry({
        config,
        state: s,
        phaseKey,
        gate: { ok: true, commands: config.gates.commands, results: [{ command: "npx vitest run", ok: true, exitCode: 0 }] },
        repo: dir,
        gateId: "full-0",
      });
      fs.writeFileSync(path.join(dir, "src", "a.ts"), `export const a = ${++editVer};\n`);
      const sel = selectRetryGate({ config, state: s, phaseKey, repo: dir });
      assert.equal(sel.mode, "related");
      recordPhaseGateForRelatedRetry({
        config,
        state: s,
        phaseKey,
        gate: {
          ok: true,
          commands: sel.commands,
          results: [{ command: sel.testCommands[0], ok: true, exitCode: 0 }],
          relatedGate: { fileCount: 1, files: sel.files, testCommands: sel.testCommands, anchorGateId: sel.anchorGateId },
        },
        repo: dir,
        gateId: "green-1",
      });
      assert.equal(s[RELATED_GATE_STATE_KEY].greenCheckpoint.gateId, "green-1");
      return s;
    };

    // 1. Plain full gate clears greenCheckpoint
    const sFull = makeStateWithGreen();
    recordPhaseGateForRelatedRetry({
      config,
      state: sFull,
      phaseKey,
      gate: { ok: true, commands: config.gates.commands, results: [{ command: "npx vitest run", ok: true, exitCode: 0 }] },
      repo: dir,
      gateId: "full-1",
    });
    assert.equal(sFull[RELATED_GATE_STATE_KEY].anchor.gateId, "full-1");
    assert.equal(sFull[RELATED_GATE_STATE_KEY].greenCheckpoint, undefined);

    // 2. Full confirmation FAIL clears greenCheckpoint
    const sConfirmFail = makeStateWithGreen();
    recordPendingConfirmation(sConfirmFail, { phaseKey, attempt: 1, verifierRunId: "v1" });
    const confFail = await runFullConfirmationGate({
      c: config,
      s: sConfirmFail,
      checkpoint: {},
      pending: getPendingConfirmation(sConfirmFail, phaseKey),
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
    assert.equal(confFail.ok, false);
    assert.equal(sConfirmFail[RELATED_GATE_STATE_KEY].greenCheckpoint, undefined);

    // 3. Full confirmation PASS clears greenCheckpoint; carryRelatedGateAnchorToNextPhase does NOT carry it
    const sCarry = makeStateWithGreen();
    recordPendingConfirmation(sCarry, { phaseKey, attempt: 1, verifierRunId: "v2" });
    await runFullConfirmationGate({
      c: config,
      s: sCarry,
      checkpoint: {},
      pending: getPendingConfirmation(sCarry, phaseKey),
      phase: { name: "Phase 1" },
      phaseTasks: [],
      phaseBaselineKey: "b1",
      mission: "016",
      missionDir: null,
      relatedGatePhaseKey: phaseKey,
      runFullGate: async () => ({
        ok: true,
        commands: ["npx vitest run"],
        results: [{ command: "npx vitest run", ok: true, exitCode: 0 }],
      }),
    });
    assert.equal(sCarry[RELATED_GATE_STATE_KEY].greenCheckpoint, undefined);
    // Even if greenCheckpoint were somehow present when phase completes, carry must drop it
    sCarry[RELATED_GATE_STATE_KEY].greenCheckpoint = { treeDigest: "x", head: "h", dirty: {}, recordedAt: "t", gateId: "stale" };
    assert.equal(carryRelatedGateAnchorToNextPhase(sCarry), true);
    assert.equal(sCarry[RELATED_GATE_STATE_KEY].greenCheckpoint, undefined);

    // 4. clearRelatedGateState clears everything
    const sClear = makeStateWithGreen();
    clearRelatedGateState(sClear);
    assert.equal(sClear[RELATED_GATE_STATE_KEY], undefined);
  } finally {
    cleanup();
  }
});

// (f) Option false -> cumulative from full anchor, ignores any greenCheckpoint, no new checkpoint written
await test("(f) retry_related_since_green: false ignores greenCheckpoint, selects cumulatively from full anchor, and writes no new checkpoints", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const configOn = { gates: { retry_gate: "related", retry_related_since_green: true, commands: ["npx vitest run", "npm run lint"] } };
    const configOff = { gates: { retry_gate: "related", retry_related_since_green: false, commands: ["npx vitest run", "npm run lint"] } };
    const configOffTests = { tests: { retry_gate: "related", retry_related_since_green: false, gate_commands: ["npx vitest run", "npm run lint"] } };
    assert.equal(resolveRetryRelatedSinceGreen(configOffTests), false);

    const phaseKey = "016:standalone:phase-0";
    const state = {};
    recordPhaseGateForRelatedRetry({
      config: configOff,
      state,
      phaseKey,
      gate: {
        ok: true,
        commands: configOff.gates.commands,
        results: [
          { command: "npx vitest run", ok: true, exitCode: 0 },
          { command: "npm run lint", ok: true, exitCode: 0 },
        ],
      },
      repo: dir,
      gateId: "full-0",
    });

    // Attempt 1 edits src/a.ts -> tests pass, lint fails -> with option false, NO checkpoint written
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 10;\n");
    const sel1 = selectRetryGate({ config: configOff, state, phaseKey, repo: dir });
    assert.deepEqual(sel1.files, ["src/a.ts"]);
    const relGate = {
      ok: false,
      command: "npm run lint",
      commands: sel1.commands,
      results: [
        { command: sel1.testCommands[0], ok: true, exitCode: 0 },
        { command: "npm run lint", ok: false, exitCode: 1 },
      ],
      relatedGate: { fileCount: 1, files: sel1.files, testCommands: sel1.testCommands, anchorGateId: sel1.anchorGateId },
    };
    assert.equal(recordRelatedGateGreenCheckpoint({ config: configOff, state, phaseKey, gate: relGate, repo: dir }), false);
    recordPhaseGateForRelatedRetry({ config: configOff, state, phaseKey, gate: relGate, redGate: { classification: "BLOCKING", reason: "lint" }, repo: dir });
    assert.equal(state[RELATED_GATE_STATE_KEY].greenCheckpoint, undefined);

    // Even if a greenCheckpoint already exists (e.g. option was toggled false mid-phase), option false ignores it and selects cumulatively
    recordRelatedGateGreenCheckpoint({ config: configOn, state, phaseKey, gate: relGate, repo: dir, gateId: "green-before-toggle" });
    assert.ok(state[RELATED_GATE_STATE_KEY].greenCheckpoint);
    fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 20;\n");
    const selOff = selectRetryGate({ config: configOff, state, phaseKey, repo: dir });
    assert.equal(selOff.mode, "related");
    assert.equal(selOff.usedGreenCheckpoint, undefined);
    assert.deepEqual(selOff.files, ["src/a.ts", "src/b.ts"]);
    assert.ok(!selOff.label.includes("since green checkpoint"), selOff.label);
  } finally {
    cleanup();
  }
});

// (g) Skip-verifier still diffs against the FULL anchor, NOT greenCheckpoint
await test("(g) changedOnlyTestFilesSinceAnchor keeps diffing against the FULL anchor even when greenCheckpoint exists", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run", "npm run lint"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = {};
    // Full anchor after FULL CONFIRMATION FAIL
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: { ok: false, commands: config.gates.commands, results: [{ command: "npx vitest run", ok: false, exitCode: 1 }] },
      repo: dir,
      gateId: "full-confirm-fail",
    });

    // Fix 1 edits a SOURCE file src/a.ts -> related tests pass, lint fails -> greenCheckpoint captured AFTER src/a.ts edit
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 10;\n");
    const sel1 = selectRetryGate({ config, state, phaseKey, repo: dir });
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: {
        ok: false,
        command: "npm run lint",
        commands: sel1.commands,
        results: [
          { command: sel1.testCommands[0], ok: true, exitCode: 0 },
          { command: "npm run lint", ok: false, exitCode: 1 },
        ],
        relatedGate: { fileCount: 1, files: sel1.files, testCommands: sel1.testCommands, anchorGateId: sel1.anchorGateId },
      },
      redGate: { classification: "BLOCKING", reason: "lint" },
      repo: dir,
      gateId: "green-after-src",
    });
    assert.equal(state[RELATED_GATE_STATE_KEY].greenCheckpoint.gateId, "green-after-src");

    // Fix 2 edits ONLY a test file tests/a.test.ts since greenCheckpoint
    fs.writeFileSync(path.join(dir, "tests", "a.test.ts"), "test('a fixed', () => {});\n");
    const sel2 = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.deepEqual(sel2.files, ["tests/a.test.ts"]);

    // changedOnlyTestFilesSinceAnchor MUST still see src/a.ts vs FULL anchor -> testOnly: false!
    const skipCheck = changedOnlyTestFilesSinceAnchor({ state, phaseKey, repo: dir });
    assert.equal(skipCheck.testOnly, false);
    assert.equal(skipCheck.reason, "non_test_file");
    assert.equal(skipCheck.file, "src/a.ts");
  } finally {
    cleanup();
  }
});

// (h) Config layout, validation (accepts true/false, rejects non-boolean), schema, example, docs, config-show
// (i) Toggling tests.retry_related_since_green does NOT change relatedGateConfigDigest
await test("(h)+(i) config validation, schema, example, docs, config-show, and digest stability", () => {
  assert.equal(DEFAULT_RETRY_RELATED_SINCE_GREEN, true);
  assert.equal(DEFAULTS.tests.retry_related_since_green, true);
  assert.equal(resolveRetryRelatedSinceGreen({}), true);
  assert.equal(resolveRetryRelatedSinceGreen({ tests: { retry_related_since_green: false } }), false);
  assert.equal(resolveRetryRelatedSinceGreen({ gates: { retry_related_since_green: false } }), false);

  const rtFalse = toRuntimeConfig({ tests: { retry_related_since_green: false } });
  assert.equal(rtFalse.gates.retry_related_since_green, false);
  const backFalse = toNewLayoutConfig(rtFalse);
  assert.equal(backFalse.tests.retry_related_since_green, false);

  assert.equal(validateNewConfig({ tests: { retry_related_since_green: true } }).errors.length, 0);
  assert.equal(validateNewConfig({ tests: { retry_related_since_green: false } }).errors.length, 0);
  for (const bad of ["true", "false", 1, 0, null, [], {}]) {
    const res = validateNewConfig({ tests: { retry_related_since_green: bad } });
    assert.ok(res.errors.length > 0, `expected validation error for ${JSON.stringify(bad)}`);
  }

  const eff = buildEffectiveConfig({ tests: { retry_related_since_green: false } });
  const shown = renderConfigShow(eff, { showOnly: "tests.retry_related_since_green" });
  assert.ok(shown.includes("tests.retry_related_since_green: false [from config.json]"), shown);

  const schema = JSON.parse(fs.readFileSync(path.join(repoRoot, "config.schema.json"), "utf8"));
  const prop = schema.properties.tests.properties.retry_related_since_green;
  assert.equal(prop.type, "boolean");
  assert.equal(prop.default, true);
  assert.ok(typeof prop.description === "string" && prop.description.length > 10);

  const example = JSON.parse(fs.readFileSync(path.join(repoRoot, "config.example.json"), "utf8"));
  assert.equal(example.tests.retry_related_since_green, true);

  const docs = fs.readFileSync(path.join(repoRoot, "docs", "configuration.md"), "utf8");
  assert.ok(docs.includes("`tests.retry_related_since_green`"));

  // (i) Toggling retry_related_since_green must NOT change relatedGateConfigDigest
  const baseCfg = {
    gates: {
      retry_gate: "related",
      commands: ["npx vitest run", "npm run lint"],
      retry_max_files: 40,
      retry_related_since_green: true,
    },
  };
  const toggledCfg = {
    gates: {
      ...baseCfg.gates,
      retry_related_since_green: false,
    },
  };
  const omittedCfg = {
    gates: {
      retry_gate: "related",
      commands: ["npx vitest run", "npm run lint"],
      retry_max_files: 40,
    },
  };
  assert.equal(relatedGateConfigDigest(baseCfg), relatedGateConfigDigest(toggledCfg));
  assert.equal(relatedGateConfigDigest(baseCfg), relatedGateConfigDigest(omittedCfg));
});

// Requirement 3 structural + ordering check across both loops in autopilot.mjs
await test("autopilot.mjs persists greenCheckpoint via saveState immediately after gate before evaluateRedGateForVerifier in both loops", () => {
  const src = fs.readFileSync(path.join(repoRoot, "scripts", "autopilot.mjs"), "utf8");
  assert.equal(src.split("persistGreenCheckpointAfterRelatedGate({").length - 1, 3, "expected helper definition + 2 loop call sites for persistGreenCheckpointAfterRelatedGate");
  assert.equal(src.split("rollbackGreenCheckpointIfDisallowed({").length - 1, 3, "expected helper definition + 2 loop call sites for rollbackGreenCheckpointIfDisallowed");
  for (const loopTag of ["standalone_delta_mismatch", "speckit_delta_mismatch"]) {
    const idx = src.indexOf(loopTag);
    assert.ok(idx > 0);
    const windowStart = src.lastIndexOf("persistGreenCheckpointAfterRelatedGate({", idx);
    const evalIdx = src.indexOf("evaluateRedGateForVerifier({", idx);
    assert.ok(windowStart > 0 && windowStart < evalIdx, `expected greenCheckpoint persistence before evaluateRedGateForVerifier near ${loopTag}`);
  }
});

// E2E Standalone: Attempt 1 tests pass + lint fails -> greenCheckpoint persisted -> Attempt 2 lint fix selects only lint-fix file
await test("E2E standalone: related gate tests pass + lint fails -> greenCheckpoint persisted; lint-fix round selects only lint-fix file", () => {
  const repo = makeFixtureRepo("green-cp-e2e-standalone");
  installTestAndLintGateScript(repo);
  const { binDir, cleanup: cleanupBin } = makeCustomBin(`#!/bin/sh
set -eu
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
case "$ROLE" in
  planner)
    MDIR=$(ls -d .autopilot/missions/* 2>/dev/null | head -n 1 || true)
    if [ -z "$MDIR" ]; then MDIR=".autopilot/missions/001-green-cp-sa"; fi
    mkdir -p "$MDIR"
    printf '# Plan\\n\\nStandalone green checkpoint e2e.\\n' > "$MDIR/PLAN.md"
    printf '## Phase 1: Impl\\n\\n- [ ] T1.1 Create src/a.ts and src/b.ts — files: src/a.ts, src/b.ts ; accept: files exist ; verify: true\\n' > "$MDIR/TASKS.md"
    printf 'planner ok\\n'
    ;;
  plan_reviewer|code_reviewer|verifier)
    printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}\\n'
    ;;
  implementer)
    mkdir -p src .autopilot
    if printf '%s\\n' "$PROMPT" | grep -q 'lint failure'; then
      printf 'export const b = 22; // lint fixed\\n' > src/b.ts
      touch .autopilot/lint-ok
    else
      printf 'export const a = 1;\\n' > src/a.ts
      printf 'export const b = 2;\\n' > src/b.ts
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
      gatesCommands: [
        "node .autopilot/fake-gate.mjs test # vitest",
        "node .autopilot/fake-gate.mjs lint # eslint",
      ],
      networkIsolation: false,
      baselineCheck: true,
    });
    const cfgPath = path.join(repo, ".autopilot", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.gates.retry_gate = "related";
    cfg.gates.retry_test_command = "node .autopilot/fake-gate.mjs test --related {files} # vitest";
    cfg.gates.retry_related_since_green = true;
    cfg.workflow.finalReview = false;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const run = runAutopilot(repo, binDir, { request: "green cp e2e standalone", timeoutMs: 90000 });
    assert.equal(run.status, 0, `standalone failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);

    const gateLog = fs.readFileSync(path.join(repo, ".autopilot", "gate-log.txt"), "utf8").trim().split(/\r?\n/);
    // Baseline: FULL, LINT:FAIL -> Attempt 1: RELATED:src/a.ts,src/b.ts, LINT:FAIL ->
    // Attempt 2: RELATED:src/b.ts (only lint-fix file!), LINT:PASS -> FULL CONFIRMATION: FULL, LINT:PASS
    const relatedLines = gateLog.filter((l) => l.startsWith("RELATED:"));
    assert.equal(relatedLines.length, 2, gateLog.join("\n"));
    assert.equal(relatedLines[0], "RELATED:src/a.ts,src/b.ts", gateLog.join("\n"));
    assert.equal(relatedLines[1], "RELATED:src/b.ts", gateLog.join("\n"));

    assert.ok(run.stdout.includes("[gate] related selection since green checkpoint "), run.stdout);
    assert.ok(run.stdout.includes(" · since green checkpoint"), run.stdout);

    const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
    assert.equal(state.phase, "complete");
    assert.equal(state[RELATED_GATE_STATE_KEY]?.greenCheckpoint, undefined);
  } finally {
    cleanupBin();
    cleanupHarnessDirs();
  }
});

// E2E SpecKit: Phase 1 full -> Phase 2 attempt 1 tests pass + lint fails -> greenCheckpoint persisted -> attempt 2 lint fix selects only lint-fix file
await test("E2E speckit: Phase 2 related gate tests pass + lint fails -> greenCheckpoint persisted; lint-fix round selects only lint-fix file", () => {
  const repo = makeFixtureRepo("green-cp-e2e-speckit");
  makeSpecKitWorkflowOnly(repo);
  installTestAndLintGateScript(repo);
  const { binDir, cleanup: cleanupBin } = makeCustomBin(`#!/bin/sh
set -eu
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
case "$ROLE" in
  planner)
    STEP=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Planning phase: \\(.*\\)\\.$/\\1/p' | head -n 1)
    mkdir -p .specify specs/001-green-cp-sk
    case "$STEP" in
      specify)
        printf '{"feature_directory":"specs/001-green-cp-sk"}' > .specify/feature.json
        printf '# Spec\\n\\nGreen checkpoint speckit.\\n' > specs/001-green-cp-sk/spec.md
        ;;
      plan)
        printf '# Plan\\n\\nGreen checkpoint speckit plan.\\n' > specs/001-green-cp-sk/plan.md
        ;;
      tasks)
        printf '## Phase 1: Setup\\n\\n- [ ] Create src/p1.ts\\n\\n## Phase 2: Feature\\n\\n- [ ] Create src/a.ts and src/b.ts\\n' > specs/001-green-cp-sk/tasks.md
        ;;
    esac
    printf 'planner ok\\n'
    ;;
  plan_reviewer|code_reviewer|verifier)
    printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}\\n'
    ;;
  implementer)
    mkdir -p src .autopilot
    if printf '%s\\n' "$PROMPT" | grep -q 'Create src/p1.ts'; then
      printf 'export const p1 = 1;\\n' > src/p1.ts
      touch .autopilot/lint-ok
    elif printf '%s\\n' "$PROMPT" | grep -q 'lint failure'; then
      printf 'export const b = 22; // lint fixed\\n' > src/b.ts
      touch .autopilot/lint-ok
    else
      printf 'export const a = 1;\\n' > src/a.ts
      printf 'export const b = 2;\\n' > src/b.ts
      rm -f .autopilot/lint-ok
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
      gatesCommands: [
        "node .autopilot/fake-gate.mjs test # vitest",
        "node .autopilot/fake-gate.mjs lint # eslint",
      ],
      networkIsolation: false,
      baselineCheck: false,
    });
    const cfgPath = path.join(repo, ".autopilot", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.gates.retry_gate = "related";
    cfg.gates.retry_test_command = "node .autopilot/fake-gate.mjs test --related {files} # vitest";
    cfg.gates.retry_related_since_green = true;
    cfg.workflow.finalReview = false;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const run = runAutopilot(repo, binDir, { request: "green cp e2e speckit", timeoutMs: 90000 });
    assert.equal(run.status, 0, `speckit failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);

    const gateLog = fs.readFileSync(path.join(repo, ".autopilot", "gate-log.txt"), "utf8").trim().split(/\r?\n/);
    const relatedLines = gateLog.filter((l) => l.startsWith("RELATED:"));
    assert.equal(relatedLines.length, 2, gateLog.join("\n"));
    assert.equal(relatedLines[0], "RELATED:src/a.ts,src/b.ts", gateLog.join("\n"));
    assert.equal(relatedLines[1], "RELATED:src/b.ts", gateLog.join("\n"));

    assert.ok(run.stdout.includes("[gate] related selection since green checkpoint "), run.stdout);
    assert.ok(run.stdout.includes(" · since green checkpoint"), run.stdout);

    const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
    assert.equal(state.phase, "complete");
    assert.equal(state[RELATED_GATE_STATE_KEY]?.greenCheckpoint, undefined);
  } finally {
    cleanupBin();
    cleanupHarnessDirs();
  }
});


// ---------------------------------------------------------------------------
// Backlog #6 (i): checkpoint advances after a COMPLETE, PARSEABLE related run
// even when some tests failed; failed files are carried as unresolved.
// ---------------------------------------------------------------------------
const FAIL_LOG = [
  " ✓ tests/b.test.ts (2 tests) 5ms",
  " ❯ tests/a.test.ts (1 test | 1 failed) 7ms",
  "   × a fails 3ms",
  " FAIL  tests/a.test.ts > a fails",
  "AssertionError: nope",
  "",
  " Test Files  1 failed | 1 passed (2)",
  "      Tests  1 failed | 2 passed (3)",
  "",
].join("\n");

function seedFullAnchor(config, state, phaseKey, dir) {
  recordPhaseGateForRelatedRetry({
    config,
    state,
    phaseKey,
    gate: {
      ok: true,
      commands: config.gates.commands,
      results: [
        { command: "npx vitest run", ok: true, exitCode: 0 },
        { command: "npm run lint", ok: true, exitCode: 0 },
      ],
    },
    repo: dir,
    gateId: "full-0",
  });
}

function failedRelatedGate(sel, { tail = FAIL_LOG, exitCode = 1, extra = {} } = {}) {
  return {
    ok: false,
    command: sel.testCommands[0],
    commands: sel.commands,
    results: [
      { command: sel.testCommands[0], ok: exitCode === 0, exitCode, tail, ...extra },
      { command: "npm run lint", ok: true, exitCode: 0 },
    ],
    relatedGate: { fileCount: sel.files.length, files: sel.files, testCommands: sel.testCommands, anchorGateId: sel.anchorGateId },
  };
}

await test("(i-a/b/d) complete related run with 1 failed test advances checkpoint, carries failed file; fix round selects fix files + that test; passing run clears it", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", retry_related_since_green: true, commands: ["npx vitest run", "npm run lint"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = {};
    seedFullAnchor(config, state, phaseKey, dir);

    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 11;\n");
    const sel1 = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel1.mode, "related");
    const gate1 = failedRelatedGate(sel1);
    assert.equal(didAllRelatedTestCommandsPass(gate1), false);

    assert.equal(recordRelatedGateGreenCheckpoint({ config, state, phaseKey, gate: gate1, repo: dir, gateId: "green-f1" }), true);
    const gc = state[RELATED_GATE_STATE_KEY].greenCheckpoint;
    assert.equal(gc.gateId, "green-f1");
    assert.equal(gc.withFailures, 1);
    assert.deepEqual(gc.failedFiles, ["tests/a.test.ts"]);
    assert.deepEqual(state[RELATED_GATE_STATE_KEY].unresolvedTests, ["tests/a.test.ts"]);

    // red-gate classification later: skipGreenCheckpoint, same failure list -> checkpoint kept, unresolved stays
    recordPhaseGateForRelatedRetry({
      config, state, phaseKey, gate: gate1,
      redGate: { classification: "ISOLATED", failures: [{ file: "tests/a.test.ts", title: "a fails" }] },
      repo: dir, skipGreenCheckpoint: true, carryFailedFiles: gc.failedFiles,
    });
    assert.equal(state[RELATED_GATE_STATE_KEY].greenCheckpoint.gateId, "green-f1");
    assert.deepEqual(state[RELATED_GATE_STATE_KEY].unresolvedTests, ["tests/a.test.ts"]);

    // even if the red-gate list lacks the file, the carried file stays unresolved
    recordPhaseGateForRelatedRetry({
      config, state, phaseKey, gate: gate1,
      redGate: { classification: "ISOLATED", failures: [] },
      repo: dir, skipGreenCheckpoint: true, carryFailedFiles: gc.failedFiles,
    });
    assert.deepEqual(state[RELATED_GATE_STATE_KEY].unresolvedTests, ["tests/a.test.ts"]);

    // Fix round edits only src/b.ts -> selection = fix file + carried failed test
    fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 21;\n");
    const sel2 = selectRetryGate({ config, state: JSON.parse(JSON.stringify(state)), phaseKey, repo: dir });
    assert.equal(sel2.mode, "related");
    assert.equal(sel2.usedGreenCheckpoint, true);
    assert.deepEqual(sel2.files, ["src/b.ts", "tests/a.test.ts"]);
    assert.deepEqual(sel2.unresolvedTests, ["tests/a.test.ts"]);

    // (b) carried test passes in the next related run -> removed from unresolved
    const gate2 = {
      ok: true,
      commands: sel2.commands,
      results: [
        { command: sel2.testCommands[0], ok: true, exitCode: 0 },
        { command: "npm run lint", ok: true, exitCode: 0 },
      ],
      relatedGate: { fileCount: sel2.files.length, files: sel2.files, testCommands: sel2.testCommands, anchorGateId: sel2.anchorGateId },
    };
    assert.equal(recordRelatedGateGreenCheckpoint({ config, state, phaseKey, gate: gate2, repo: dir, gateId: "green-p2" }), true);
    assert.equal(state[RELATED_GATE_STATE_KEY].greenCheckpoint.withFailures, undefined);
    recordPhaseGateForRelatedRetry({ config, state, phaseKey, gate: gate2, repo: dir, skipGreenCheckpoint: true });
    assert.deepEqual(state[RELATED_GATE_STATE_KEY].unresolvedTests, []);
    assert.equal(state[RELATED_GATE_STATE_KEY].greenCheckpoint.gateId, "green-p2");
  } finally {
    cleanup();
  }
});

await test("(i-c) timeout / interrupted / partial resume / unparseable output / truncated / baseline-exonerated never move the checkpoint; earlier checkpoint kept", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = { gates: { retry_gate: "related", retry_related_since_green: true, commands: ["npx vitest run", "npm run lint"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = {};
    seedFullAnchor(config, state, phaseKey, dir);
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 12;\n");
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    const okGate = { ok: true, commands: sel.commands, results: [{ command: sel.testCommands[0], ok: true, exitCode: 0 }, { command: "npm run lint", ok: true, exitCode: 0 }], relatedGate: { fileCount: 1, files: sel.files, testCommands: sel.testCommands } };
    assert.equal(recordRelatedGateGreenCheckpoint({ config, state, phaseKey, gate: okGate, repo: dir, gateId: "green-early" }), true);
    fs.writeFileSync(path.join(dir, "src", "c.ts"), "export const c = 33;\n");
    const sel2 = selectRetryGate({ config, state, phaseKey, repo: dir });

    const truncatedLog = FAIL_LOG.replace("1 failed | 1 passed (2)", "3 failed | 1 passed (4)");
    const cases = [
      ["timeout", failedRelatedGate(sel2, { exitCode: 124, extra: { timedOut: true } }), null],
      ["interrupted SIGTERM", failedRelatedGate(sel2, { exitCode: 143, extra: { signal: "SIGTERM" } }), null],
      ["exit code 2 (crash)", failedRelatedGate(sel2, { exitCode: 2 }), null],
      ["partial resume", failedRelatedGate(sel2, { extra: { resumedPartial: true } }), null],
      ["resume skipped", failedRelatedGate(sel2, { extra: { resumedSkipped: true } }), null],
      ["unparseable output", failedRelatedGate(sel2, { tail: "Segmentation fault\nboom" }), null],
      ["truncated failure list", failedRelatedGate(sel2, { tail: truncatedLog }), null],
      ["baseline exonerated", { ...failedRelatedGate(sel2), baselineExonerated: true }, { classification: "BASELINE_EXONERATED" }],
      ["infrastructure", failedRelatedGate(sel2), { classification: "BLOCKING", infrastructure: true }],
      ["docs-only skip", { ...failedRelatedGate(sel2), docsOnlySkip: true }, null],
    ];
    for (const [label, gate, redGate] of cases) {
      assert.equal(analyzeCompletedRelatedTestRun(gate, redGate).complete, false, `${label}: must not be complete`);
      const before = JSON.stringify(state[RELATED_GATE_STATE_KEY]);
      assert.equal(recordRelatedGateGreenCheckpoint({ config, state, phaseKey, gate, redGate, repo: dir, gateId: "green-bad" }), false, label);
      assert.equal(JSON.stringify(state[RELATED_GATE_STATE_KEY]), before, `${label}: state must be untouched`);
      assert.equal(state[RELATED_GATE_STATE_KEY].greenCheckpoint.gateId, "green-early", label);
    }
    // control: same shape but complete + parseable advances
    assert.equal(analyzeCompletedRelatedTestRun(failedRelatedGate(sel2)).complete, true);
  } finally {
    cleanup();
  }
});

await test("(i-e/f) retry_related_since_green:false writes no checkpoint on a failed-but-complete run; a full gate clears checkpoint and carried failures", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const off = { gates: { retry_gate: "related", retry_related_since_green: false, commands: ["npx vitest run", "npm run lint"] } };
    const on = { gates: { retry_gate: "related", retry_related_since_green: true, commands: ["npx vitest run", "npm run lint"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = {};
    seedFullAnchor(on, state, phaseKey, dir);
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 13;\n");
    const sel = selectRetryGate({ config: on, state, phaseKey, repo: dir });
    const gate = failedRelatedGate(sel);
    assert.equal(recordRelatedGateGreenCheckpoint({ config: off, state, phaseKey, gate, repo: dir }), false);
    assert.equal(state[RELATED_GATE_STATE_KEY].greenCheckpoint, undefined);
    assert.equal(recordRelatedGateGreenCheckpoint({ config: on, state, phaseKey, gate, repo: dir, gateId: "g1" }), true);
    assert.ok(state[RELATED_GATE_STATE_KEY].greenCheckpoint);
    recordPhaseGateForRelatedRetry({
      config: on, state, phaseKey,
      gate: { ok: true, commands: on.gates.commands, results: [{ command: "npx vitest run", ok: true, exitCode: 0 }, { command: "npm run lint", ok: true, exitCode: 0 }] },
      repo: dir, gateId: "full-1",
    });
    assert.equal(state[RELATED_GATE_STATE_KEY].greenCheckpoint, undefined);
    assert.deepEqual(state[RELATED_GATE_STATE_KEY].unresolvedTests, []);
  } finally {
    cleanup();
  }
});

function installFailingTestGateScript(repo) {
  const scriptPath = path.join(repo, ".autopilot", "fake-gate.mjs");
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(
    scriptPath,
    `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
const mode = args[0] || "test";
const logPath = path.join(process.cwd(), ".autopilot", "gate-log.txt");
if (mode === "lint") {
  fs.appendFileSync(logPath, "LINT:PASS\\n");
  console.log("lint ok");
  process.exit(0);
}
const relIdx = args.indexOf("--related");
if (relIdx >= 0) {
  const files = args.slice(relIdx + 1).sort();
  fs.appendFileSync(logPath, \`RELATED:\${files.join(",")}\\n\`);
  const fixed = fs.existsSync(path.join(process.cwd(), ".autopilot", "test-fixed"));
  if (!fixed) {
    console.log(${JSON.stringify(FAIL_LOG)});
    process.exit(1);
  }
} else {
  fs.appendFileSync(logPath, "FULL\\n");
}
console.log("Test Files  1 passed (1)");
process.exit(0);
`,
    "utf8"
  );
}

function failingTestBin(plannerBlock, implementerSetup) {
  return makeCustomBin(`#!/bin/sh
set -eu
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
case "$ROLE" in
${plannerBlock}
  plan_reviewer|code_reviewer|verifier)
    PREV=$(printf '%s\\n' "$PROMPT" | node -e 'const t=require("fs").readFileSync(0,"utf8");const i=t.indexOf("Previous findings from all earlier review rounds");const out=[];if(i>=0){for(const l of t.slice(i).split("\\n")){const m=/^\\d+\\. (.*)$/.exec(l);if(m)out.push({finding:m[1],status:"fixed"});}}console.log(JSON.stringify(out))')
    printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[],"previous":%s}\\n' "$PREV"
    ;;
  implementer)
    mkdir -p src .autopilot
${implementerSetup}
    printf 'implementer ok\\nAUTOPILOT_TASK_RESULT={"summary":"ok","taskLocalCheck":{"command":"true","status":"passed","exitCode":0,"summary":"ok"}}\\n'
    ;;
  *)
    printf 'ok\\n'
    ;;
esac
`);
}

function assertFailedTestCarriedRun(run, repo) {
  assert.equal(run.status, 0, `failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
  const gateLog = fs.readFileSync(path.join(repo, ".autopilot", "gate-log.txt"), "utf8").trim().split(/\r?\n/);
  const relatedLines = gateLog.filter((l) => l.startsWith("RELATED:"));
  assert.equal(relatedLines.length, 2, gateLog.join("\n"));
  assert.equal(relatedLines[0], "RELATED:src/a.ts,src/b.ts,tests/a.test.ts", gateLog.join("\n"));
  assert.equal(relatedLines[1], "RELATED:src/b.ts,tests/a.test.ts", gateLog.join("\n"));
  assert.ok(run.stdout.includes("[gate] related selection since green checkpoint "), run.stdout);
  assert.ok(run.stdout.includes("[gate] green checkpoint advanced with 1 failed test file(s) carried as unresolved"), run.stdout);
  const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
  assert.equal(state.phase, "complete");
  assert.equal(state[RELATED_GATE_STATE_KEY]?.greenCheckpoint, undefined);
}

function applyRelatedConfig(repo) {
  const cfgPath = path.join(repo, ".autopilot", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.gates.retry_gate = "related";
  cfg.gates.retry_test_command = "node .autopilot/fake-gate.mjs test --related {files} # vitest";
  cfg.gates.retry_related_since_green = true;
  cfg.workflow.finalReview = false;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}

await test("(i) E2E standalone: related run with 1 failed test advances checkpoint; fix round selects fix file + failed test", () => {
  const repo = makeFixtureRepo("green-cp-fail-e2e-standalone");
  installFailingTestGateScript(repo);
  const { binDir, cleanup: cleanupBin } = failingTestBin(
`  planner)
    MDIR=$(ls -d .autopilot/missions/* 2>/dev/null | head -n 1 || true)
    if [ -z "$MDIR" ]; then MDIR=".autopilot/missions/001-green-cp-fail-sa"; fi
    mkdir -p "$MDIR"
    printf '# Plan\\n\\nStandalone failed-test checkpoint e2e.\\n' > "$MDIR/PLAN.md"
    printf '## Phase 1: Impl\\n\\n- [ ] T1.1 Create src/a.ts, src/b.ts and tests/a.test.ts — files: src/a.ts, src/b.ts, tests/a.test.ts ; accept: files exist ; verify: true\\n' > "$MDIR/TASKS.md"
    printf 'planner ok\\n'
    ;;`,
`    if test -f src/a.ts; then
      printf 'export const b = 22; // test fixed\\n' > src/b.ts
      touch .autopilot/test-fixed
    else
      mkdir -p tests
      printf 'test("a", () => {});\\n' > tests/a.test.ts
      printf 'export const a = 1;\\n' > src/a.ts
      printf 'export const b = 2;\\n' > src/b.ts
    fi`);
  try {
    writeConfig(repo, {
      planningFramework: "standalone",
      gatesCommands: ["node .autopilot/fake-gate.mjs test # vitest", "node .autopilot/fake-gate.mjs lint # eslint"],
      networkIsolation: false,
      baselineCheck: true,
    });
    applyRelatedConfig(repo);
    const run = runAutopilot(repo, binDir, { request: "green cp failed test standalone", timeoutMs: 90000 });
    assertFailedTestCarriedRun(run, repo);
  } finally {
    cleanupBin();
    cleanupHarnessDirs();
  }
});

await test("(i) E2E speckit: related run with 1 failed test advances checkpoint; fix round selects fix file + failed test", () => {
  const repo = makeFixtureRepo("green-cp-fail-e2e-speckit");
  makeSpecKitWorkflowOnly(repo);
  installFailingTestGateScript(repo);
  const { binDir, cleanup: cleanupBin } = failingTestBin(
`  planner)
    STEP=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Planning phase: \\(.*\\)\\.$/\\1/p' | head -n 1)
    mkdir -p .specify specs/001-green-cp-fail-sk
    case "$STEP" in
      specify)
        printf '{"feature_directory":"specs/001-green-cp-fail-sk"}' > .specify/feature.json
        printf '# Spec\\n\\nFailed test checkpoint speckit.\\n' > specs/001-green-cp-fail-sk/spec.md
        ;;
      plan)
        printf '# Plan\\n\\nFailed test checkpoint speckit plan.\\n' > specs/001-green-cp-fail-sk/plan.md
        ;;
      tasks)
        printf '## Phase 1: Setup\\n\\n- [ ] Create src/p1.ts\\n\\n## Phase 2: Feature\\n\\n- [ ] Create src/a.ts, src/b.ts and tests/a.test.ts\\n' > specs/001-green-cp-fail-sk/tasks.md
        ;;
    esac
    printf 'planner ok\\n'
    ;;`,
`    if printf '%s\\n' "$PROMPT" | grep -q 'Create src/p1.ts'; then
      printf 'export const p1 = 1;\\n' > src/p1.ts
      touch .autopilot/test-fixed
    elif test -f src/a.ts; then
      printf 'export const b = 22; // test fixed\\n' > src/b.ts
      touch .autopilot/test-fixed
    else
      mkdir -p tests
      printf 'test("a", () => {});\\n' > tests/a.test.ts
      printf 'export const a = 1;\\n' > src/a.ts
      printf 'export const b = 2;\\n' > src/b.ts
      rm -f .autopilot/test-fixed
    fi`);
  try {
    writeConfig(repo, {
      planningFramework: "speckit",
      gatesCommands: ["node .autopilot/fake-gate.mjs test # vitest", "node .autopilot/fake-gate.mjs lint # eslint"],
      networkIsolation: false,
      baselineCheck: false,
    });
    applyRelatedConfig(repo);
    const run = runAutopilot(repo, binDir, { request: "green cp failed test speckit", timeoutMs: 90000 });
    assertFailedTestCarriedRun(run, repo);
  } finally {
    cleanupBin();
    cleanupHarnessDirs();
  }
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
