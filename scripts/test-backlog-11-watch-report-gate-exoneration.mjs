#!/usr/bin/env node
// Backlog Open #11: WATCH-REPORT.md gate exoneration status & breakdown tests.
// Covers:
// 1. Flaky-only rerun pass -> STATUS: PASS, note mentions flaky rerun passed + file name,
//    and does NOT contain "pre-existing failures only" or "GATE FAIL".
// 2. Pre-existing baseline-only pass -> STATUS: PASS, note mentions pre-existing baseline failures.
// 3. Mixed flaky + pre-existing -> STATUS: PASS, note mentions both counts.
// 4. Genuine blocking gate failure (lint / type-check / isolated regression) -> STATUS: FAIL.
// 5. Legacy watch-events.jsonl with "baseline-exonerated: pre-existing failures only" -> STATUS: PASS.
// 6. Real standalone and SpecKit E2E loops emit structured flakyFiles & preExistingCount
//    on gate_classification events for both RELATED GATE and FULL CONFIRMATION without
//    printing "pre-existing failures only" on flaky-only exonerations.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import {
  classifyRedGate,
  formatExoneratedGateHeader,
  formatRedGateReportLine,
} from "./red-gate-classifier.mjs";
import {
  buildReportModel,
  buildGateEntries,
  decodeLiveProgress,
  gateRow,
  gateStatusText,
  renderImplementationStage,
  renderReport,
} from "./watch-report.mjs";
import {
  makeFixtureRepo,
  makeSpecKitPhaseFixture,
  writeConfig,
  runAutopilot,
} from "./test-fixtures/workflow-order-harness.mjs";

const tempDirs = new Set();
process.on("exit", () => {
  for (const d of tempDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function makeCustomBin(scriptBody) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-b11-bin-"));
  tempDirs.add(binDir);
  for (const name of ["cursor", "cursor-agent", "claude", "codex", "opencode", "agent"]) {
    const p = path.join(binDir, name);
    fs.writeFileSync(p, scriptBody, { mode: 0o755 });
  }
  return binDir;
}

function makeGateModel(events, { runs = [], phases = [{ number: 1, name: "Phase 1", done: false, tasks: [{ text: "T1.1" }] }] } = {}) {
  return buildReportModel({
    state: { mission: "m-b11", phase: "verifying", step: "verify", phaseIndex: 0, attempt: 1 },
    runs: runs.length ? runs : [
      {
        id: "01-implementer-111111",
        role: "implementer",
        phase: "1",
        attempt: "1",
        taskRef: "T1.1",
        status: "completed",
        started_at: "2026-12-27T10:00:00.000Z",
        finished_at: "2026-12-27T10:01:00.000Z",
        durationMs: 60000,
      },
    ],
    phases,
    events,
    policy: { continuation_allowance: 5 },
  });
}

function extractGateRows(rendered) {
  return rendered.split("\n").filter((l) => l.includes("GATE (orchestrator)"));
}

// 1. Flaky-only rerun pass (RELATED GATE + FULL CONFIRMATION)
test("1. flaky-only rerun pass renders STATUS PASS, names flaky file, and never says pre-existing failures only", () => {
  const events = [
    {
      type: "gate_start",
      phase: 1,
      label: "RELATED GATE (2 files) — full confirmation pending",
      relatedGate: { fileCount: 2, files: ["src/a.ts", "tests/unit/recent-actions.test.ts"] },
      commands: ["npx vitest related --run src/a.ts tests/unit/recent-actions.test.ts"],
      at: "2026-12-27T10:02:00.000Z",
    },
    {
      type: "gate_result",
      phase: 1,
      ok: false,
      label: "RELATED GATE (2 files) — full confirmation pending",
      relatedGate: { fileCount: 2, files: ["src/a.ts", "tests/unit/recent-actions.test.ts"] },
      commands: ["npx vitest related --run src/a.ts tests/unit/recent-actions.test.ts"],
      results: [{ command: "npx vitest related --run src/a.ts tests/unit/recent-actions.test.ts", ok: false, exitCode: 1 }],
      durationMs: 12000,
      at: "2026-12-27T10:02:12.000Z",
    },
    {
      type: "gate_classification",
      phase: 1,
      classification: "BASELINE_EXONERATED",
      reason: "flaky-only",
      flakyFiles: ["tests/unit/recent-actions.test.ts"],
      preExistingCount: 0,
      commands: ["npx vitest related --run src/a.ts tests/unit/recent-actions.test.ts"],
      results: [{ command: "npx vitest related --run src/a.ts tests/unit/recent-actions.test.ts", ok: false, exitCode: 1 }],
      at: "2026-12-27T10:02:15.000Z",
    },
    {
      type: "gate_start",
      phase: 1,
      label: "FULL CONFIRMATION",
      fullConfirmation: true,
      commands: ["npx vitest run"],
      at: "2026-12-27T10:04:00.000Z",
    },
    {
      type: "gate_result",
      phase: 1,
      ok: false,
      label: "FULL CONFIRMATION FAIL",
      fullConfirmation: true,
      commands: ["npx vitest run"],
      results: [{ command: "npx vitest run", ok: false, exitCode: 1 }],
      durationMs: 45000,
      at: "2026-12-27T10:04:45.000Z",
    },
    {
      type: "gate_classification",
      phase: 1,
      classification: "BASELINE_EXONERATED",
      reason: "flaky-only",
      flakyFiles: ["tests/unit/recent-actions.test.ts"],
      preExistingCount: 0,
      commands: ["npx vitest run"],
      results: [{ command: "npx vitest run", ok: false, exitCode: 1 }],
      at: "2026-12-27T10:04:50.000Z",
    },
  ];

  const entries = buildGateEntries(events);
  assert.equal(entries.length, 2);
  assert.equal(gateStatusText(entries[0]), "PASS");
  assert.equal(gateStatusText(entries[1]), "PASS");

  const model = makeGateModel(events);
  const rendered = renderImplementationStage(model, 0);
  const rows = extractGateRows(rendered);
  assert.equal(rows.length, 2, `expected 2 gate rows:\n${rendered}`);

  for (const rowLine of rows) {
    assert.ok(/\bPASS\b/.test(rowLine), `expected STATUS PASS in row: ${rowLine}`);
    assert.ok(!/\bFAIL\b\s+00:/.test(rowLine), `STATUS must not be FAIL in row: ${rowLine}`);
    assert.ok(rowLine.includes("PASS after flaky rerun"), `expected flaky rerun note in row: ${rowLine}`);
    assert.ok(rowLine.includes("1 passed alone: tests/unit/recent-actions.test.ts"), `expected flaky file in row: ${rowLine}`);
    assert.ok(!rowLine.includes("pre-existing failures only"), `must not say pre-existing failures only: ${rowLine}`);
    assert.ok(!rowLine.includes("GATE FAIL"), `must not say GATE FAIL: ${rowLine}`);
  }
  assert.ok(rows[0].includes("RELATED GATE (2 files)"), rows[0]);
  assert.ok(rows[1].includes("FULL CONFIRMATION PASS"), rows[1]);
  assert.ok(!rows[1].includes("FULL CONFIRMATION FAIL"), rows[1]);

  const live = decodeLiveProgress({ events, limit: 20 });
  const clsEntries = live.filter((e) => e.kind === "GATE" && e.text.includes("flaky rerun"));
  assert.equal(clsEntries.length, 2);
  for (const e of clsEntries) {
    assert.ok(!e.text.includes("pre-existing failures only"), e.text);
    assert.ok(!e.text.includes("GATE FAIL"), e.text);
    assert.ok(e.text.includes("recent-actions.test.ts"), e.text);
  }
});

// 2. Pre-existing baseline-only pass
test("2. pre-existing baseline-only pass renders STATUS PASS and accurate baseline count", () => {
  const events = [
    {
      type: "gate_start",
      phase: 1,
      commands: ["npx vitest run"],
      at: "2026-12-27T10:02:00.000Z",
    },
    {
      type: "gate_result",
      phase: 1,
      ok: false,
      commands: ["npx vitest run"],
      results: [{ command: "npx vitest run", ok: false, exitCode: 1 }],
      durationMs: 15000,
      at: "2026-12-27T10:02:15.000Z",
    },
    {
      type: "gate_classification",
      phase: 1,
      classification: "BASELINE_EXONERATED",
      reason: "pre-existing-only",
      flakyFiles: [],
      preExistingCount: 4,
      commands: ["npx vitest run"],
      results: [{ command: "npx vitest run", ok: false, exitCode: 1 }],
      at: "2026-12-27T10:02:20.000Z",
    },
  ];
  const entries = buildGateEntries(events);
  assert.equal(gateStatusText(entries[0]), "PASS");
  const row = gateRow(entries[0], {}, null);
  assert.equal(row.status, "PASS");
  assert.ok(row.note.includes("PASS (pre-existing baseline failures only: 4)"), row.note);
  assert.ok(!row.note.includes("GATE FAIL"), row.note);

  const rendered = renderImplementationStage(makeGateModel(events), 0);
  const gateLine = extractGateRows(rendered)[0];
  assert.ok(/\bPASS\b/.test(gateLine), gateLine);
  assert.ok(gateLine.includes("PASS (pre-existing baseline failures only: 4)"), gateLine);
});

// 3. Mixed flaky + pre-existing
test("3. mixed flaky + pre-existing renders STATUS PASS and shows both counts", () => {
  const cls = classifyRedGate({
    gate: {
      ok: false,
      command: "npx vitest run",
      results: [{
        command: "npx vitest run",
        ok: false,
        exitCode: 1,
        tail: [
          " FAIL  tests/pre.test.ts > suite > old fail",
          "AssertionError: old",
          " FAIL  tests/flaky-a.test.ts > suite > transient",
          "AssertionError: transient",
          " FAIL  tests/flaky-b.test.ts > suite > transient2",
          "AssertionError: transient2",
          " Test Files  3 failed | 10 passed (13)",
          " Tests  3 failed | 20 passed (23)",
        ].join("\n"),
      }],
    },
    baselineSplit: {
      outcome: "ok",
      preExisting: [{ file: "tests/pre.test.ts", title: "suite > old fail", firstCheck: "AssertionError: old", checks: 1 }],
      newFailures: [],
      flakyFiles: ["tests/flaky-a.test.ts", "tests/flaky-b.test.ts"],
    },
  });
  assert.equal(cls.classification, "BASELINE_EXONERATED");
  assert.equal(cls.reason, "flaky-and-pre-existing");

  const events = [
    { type: "gate_start", phase: 1, commands: ["npx vitest run"], at: "2026-12-27T10:02:00.000Z" },
    { type: "gate_result", phase: 1, ok: false, commands: ["npx vitest run"], results: [{ command: "npx vitest run", ok: false, exitCode: 1 }], durationMs: 15000, at: "2026-12-27T10:02:15.000Z" },
    {
      type: "gate_classification",
      phase: 1,
      classification: cls.classification,
      reason: cls.reason,
      flakyFiles: cls.flakyFiles,
      preExistingCount: cls.preExistingCheckCount,
      commands: ["npx vitest run"],
      results: [{ command: "npx vitest run", ok: false, exitCode: 1 }],
      at: "2026-12-27T10:02:20.000Z",
    },
  ];
  const entries = buildGateEntries(events);
  const row = gateRow(entries[0], {}, null);
  assert.equal(row.status, "PASS");
  assert.ok(row.note.includes("PASS (2 flaky passed alone + 1 pre-existing)"), row.note);
  assert.ok(!row.note.includes("pre-existing failures only"), row.note);
  assert.ok(!row.note.includes("GATE FAIL"), row.note);

  const reportLine = formatRedGateReportLine({
    classification: cls.classification,
    reason: cls.reason,
    flakyFiles: cls.flakyFiles,
    preExistingCount: cls.preExistingCheckCount,
  });
  assert.ok(reportLine.includes("2 flaky passed alone + 1 pre-existing"), reportLine);
  assert.ok(!reportLine.includes("pre-existing failures only"), reportLine);
});

// 4. Genuine blocking gate failure & isolated regression -> STATUS: FAIL
test("4. genuine blocking gate failure and isolated regression still render STATUS FAIL", () => {
  for (const [classification, reason, expectedHeader] of [
    ["BLOCKING", "lint", "GATE FAIL — verification skipped (blocking: lint)"],
    ["ISOLATED", null, "GATE FAIL — verification continued (isolated)"],
  ]) {
    const events = [
      { type: "gate_start", phase: 1, commands: ["npm run lint"], at: "2026-12-27T10:02:00.000Z" },
      { type: "gate_result", phase: 1, ok: false, commands: ["npm run lint"], results: [{ command: "npm run lint", ok: false, exitCode: 1 }], durationMs: 5000, at: "2026-12-27T10:02:05.000Z" },
      { type: "gate_classification", phase: 1, classification, reason, commands: ["npm run lint"], results: [{ command: "npm run lint", ok: false, exitCode: 1 }], at: "2026-12-27T10:02:06.000Z" },
    ];
    const entries = buildGateEntries(events);
    const row = gateRow(entries[0], {}, null);
    assert.equal(row.status, "FAIL", `${classification}/${reason}`);
    assert.ok(row.note.includes(expectedHeader), row.note);
  }
});

// 5. Legacy watch-events.jsonl compatibility
test("5. legacy watch-events.jsonl with baseline-exonerated pre-existing failures only still shows STATUS PASS", () => {
  // 5a: legacy gate_classification without flakyFiles/preExistingCount
  const legacyEventsA = [
    { type: "gate_start", phase: 1, commands: ["npx vitest run"], at: "2026-12-20T10:00:00.000Z" },
    { type: "gate_result", phase: 1, ok: false, commands: ["npx vitest run"], results: [{ command: "npx vitest run", ok: false, exitCode: 1 }], durationMs: 10000, at: "2026-12-20T10:00:10.000Z" },
    { type: "gate_classification", phase: 1, classification: "BASELINE_EXONERATED", reason: "pre-existing-only", commands: ["npx vitest run"], results: [{ command: "npx vitest run", ok: false, exitCode: 1 }], at: "2026-12-20T10:00:11.000Z" },
  ];
  const entriesA = buildGateEntries(legacyEventsA);
  assert.equal(gateStatusText(entriesA[0]), "PASS");
  const rowA = gateRow(entriesA[0], {}, null);
  assert.equal(rowA.status, "PASS");
  assert.ok(rowA.note.includes("PASS (pre-existing baseline failures only)"), rowA.note);

  // 5b: legacy event carrying raw "baseline-exonerated: pre-existing failures only" string
  const legacyEventsB = [
    { type: "gate_start", phase: 1, fullConfirmation: true, label: "FULL CONFIRMATION", commands: ["npx vitest run"], at: "2026-12-20T10:00:00.000Z" },
    { type: "gate_result", phase: 1, ok: false, fullConfirmation: true, label: "GATE FAIL — verification continued (baseline-exonerated: pre-existing failures only)", commands: ["npx vitest run"], results: [{ command: "npx vitest run", ok: false, exitCode: 1 }], durationMs: 10000, at: "2026-12-20T10:00:10.000Z" },
  ];
  const entriesB = buildGateEntries(legacyEventsB);
  assert.equal(gateStatusText(entriesB[0]), "PASS");
  const rowB = gateRow(entriesB[0], {}, null);
  assert.equal(rowB.status, "PASS");
  assert.ok(rowB.note.includes("PASS (pre-existing baseline failures only)"), rowB.note);
  assert.ok(rowB.note.includes("FULL CONFIRMATION PASS"), rowB.note);

  // 5c: formatExoneratedGateHeader fallback when reason is legacy string
  assert.equal(
    formatExoneratedGateHeader({ reason: "baseline-exonerated: pre-existing failures only" }),
    "PASS (pre-existing baseline failures only)",
  );
});

// 6. Both standalone and SpecKit E2E loops emit flakyFiles + preExistingCount on RELATED GATE & FULL CONFIRMATION
function setupTwoPhaseRepo(framework) {
  const repo = makeFixtureRepo(`b11-${framework}`);
  tempDirs.add(repo);
  if (framework === "speckit") makeSpecKitPhaseFixture(repo);

  // Commit phase-1 pre-existing failing test, phase-2 flaky test, and control passing test
  fs.mkdirSync(path.join(repo, "tests", "unit"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src", "p1.ts"), "export const p1 = 0;\n");
  fs.writeFileSync(path.join(repo, "src", "p2.ts"), "export const p2 = 0;\n");
  fs.writeFileSync(path.join(repo, "tests", "unit", "pre.test.ts"), "// pre-existing failure on baseline\n");
  fs.writeFileSync(path.join(repo, "tests", "unit", "flaky.test.ts"), "// passes alone on isolated rerun\n");
  fs.writeFileSync(path.join(repo, "tests", "unit", "control.test.ts"), "// always passes\n");

  const fakeGatePath = path.join(repo, ".autopilot", "fake-gate.mjs");
  fs.mkdirSync(path.dirname(fakeGatePath), { recursive: true });
  // Fake gate script:
  // - Single file mode (`--single <file>`):
  //   - tests/unit/pre.test.ts -> fails (both baseline & live)
  //   - tests/unit/flaky.test.ts -> fails inside baseline-split cwd if pre-existing, passes when run alone in live repo
  //   - tests/unit/control.test.ts -> passes
  // - Related or Full mode:
  //   - Phase 1 (before src/p2.ts changes from 0 to 2): fails tests/unit/pre.test.ts (1 pre-existing check)
  //   - Phase 2 (after src/p2.ts changes to 2): fails tests/unit/flaky.test.ts ONLY (0 pre-existing checks, 1 flaky!)
  fs.writeFileSync(fakeGatePath, `
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const cwd = process.cwd();
const isSingle = args[0] === "--single";
const p2Body = fs.existsSync(path.join(cwd, "src/p2.ts")) ? fs.readFileSync(path.join(cwd, "src/p2.ts"), "utf8") : "";
const inPhase2 = p2Body.includes("p2 = 2");

if (isSingle) {
  const file = args[1] || "";
  if (file.endsWith("pre.test.ts")) {
    console.log(" FAIL  tests/unit/pre.test.ts > pre suite > known old bug");
    console.log("AssertionError: known old failure");
    console.log(" Test Files  1 failed (1)");
    console.log(" Tests  1 failed (1)");
    process.exit(1);
  }
  console.log(" ✓ " + file + " (1 test) 1ms");
  console.log(" Test Files  1 passed (1)");
  console.log(" Tests  1 passed (1)");
  process.exit(0);
}

console.log(" ✓ tests/unit/control.test.ts (1 test) 1ms");
if (!inPhase2) {
  console.log(" FAIL  tests/unit/pre.test.ts > pre suite > known old bug");
  console.log("AssertionError: known old failure");
  console.log(" Test Files  1 failed | 1 passed (2)");
  console.log(" Tests  1 failed | 1 passed (2)");
  process.exit(1);
}
console.log(" FAIL  tests/unit/flaky.test.ts > flaky suite > transient timing");
console.log("AssertionError: transient timing");
console.log(" Test Files  1 failed | 1 passed (2)");
console.log(" Tests  1 failed | 1 passed (2)");
process.exit(1);
`);

  const git = (args) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  };
  git(["add", "-A"]);
  git(["add", "-f", ".autopilot/fake-gate.mjs"]);
  git(["commit", "-q", "-m", "fixture repo"]);

  writeConfig(repo, {
    planningFramework: framework,
    gatesCommands: ["node .autopilot/fake-gate.mjs # vitest"],
    networkIsolation: false,
    baselineCheck: false,
  });
  const cfgPath = path.join(repo, ".autopilot", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.gates.retry_gate = "related";
  cfg.gates.retry_test_command = "node .autopilot/fake-gate.mjs --related {files} # vitest";
  cfg.gates.timeout_rerun_command = "node .autopilot/fake-gate.mjs --single {files}";
  cfg.workflow.finalReview = false;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  return repo;
}

for (const framework of ["standalone", "speckit"]) {
  test(`6. ${framework} E2E emits flakyFiles + preExistingCount on RELATED GATE & FULL CONFIRMATION and renders PASS`, () => {
    const repo = setupTwoPhaseRepo(framework);
    const binDir = makeCustomBin(`#!/bin/sh
set -eu
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
case "$ROLE" in
  planner)
    ${framework === "standalone" ? `
    MDIR=$(ls -d .autopilot/missions/* 2>/dev/null | head -n 1 || true)
    if [ -z "$MDIR" ]; then MDIR=".autopilot/missions/001-b11"; fi
    mkdir -p "$MDIR"
    printf '# Plan\\n\\nTwo phase fixture.\\n' > "$MDIR/PLAN.md"
    cat > "$MDIR/TASKS.md" <<'EOF'
## Phase 1: Baseline Seed

- [ ] T1.1 Update src/p1.ts — files: src/p1.ts ; accept: updated ; verify: true

## Phase 2: Flaky Gate Check

- [ ] T2.1 Update src/p2.ts — files: src/p2.ts ; accept: updated ; verify: true
EOF
    ` : `
    STEP=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Planning phase: \\(.*\\)\\.$/\\1/p' | head -n 1)
    mkdir -p .specify specs/001-fixture-feature
    case "$STEP" in
      specify)
        printf '{"feature_directory":"specs/001-fixture-feature"}' > .specify/feature.json
        printf '# Spec\\n\\nFixture spec.\\n' > specs/001-fixture-feature/spec.md
        ;;
      plan)
        printf '# Plan\\n\\nFixture plan.\\n' > specs/001-fixture-feature/plan.md
        ;;
      tasks)
        cat > specs/001-fixture-feature/tasks.md <<'EOF'
## Phase 1: Baseline Seed

- [ ] T001 Update src/p1.ts

## Phase 2: Flaky Gate Check

- [ ] T002 Update src/p2.ts
EOF
        ;;
    esac
    `}
    printf 'planner ok\\n'
    ;;
  plan_reviewer|code_reviewer|verifier)
    printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}\\n'
    ;;
  implementer)
    if printf '%s\\n' "$PROMPT" | grep -q 'Phase 2'; then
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

    const run = runAutopilot(repo, binDir, { request: `b11 ${framework} flaky gate test`, timeoutMs: 120000 });
    assert.equal(run.status, 0, `${framework} E2E failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);

    const mRoot = path.join(repo, ".autopilot", "missions");
    const dirs = fs.readdirSync(mRoot).filter((d) => fs.statSync(path.join(mRoot, d)).isDirectory()).sort();
    assert.ok(dirs.length > 0, "expected mission directory");
    const mDir = path.join(mRoot, dirs[dirs.length - 1]);

    const events = fs.readFileSync(path.join(mDir, "watch-events.jsonl"), "utf8")
      .split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    const clsEvents = events.filter((e) => e.type === "gate_classification");
    assert.ok(clsEvents.length >= 3, `expected >= 3 gate_classification events (P1 full, P2 related, P2 full confirmation), got ${clsEvents.length}: ${JSON.stringify(clsEvents)}`);

    const p1Cls = clsEvents.find((e) => e.phase === 1);
    assert.ok(p1Cls, "expected phase 1 gate_classification");
    assert.equal(p1Cls.classification, "BASELINE_EXONERATED");
    assert.deepEqual(p1Cls.flakyFiles, []);
    assert.equal(p1Cls.preExistingCount, 1);

    const p2Cls = clsEvents.filter((e) => e.phase === 2);
    assert.ok(p2Cls.length >= 2, `expected >= 2 phase 2 gate_classification events (RELATED GATE + FULL CONFIRMATION), got ${p2Cls.length}`);
    for (const evt of p2Cls) {
      assert.equal(evt.classification, "BASELINE_EXONERATED");
      assert.equal(evt.reason, "flaky-only");
      assert.deepEqual(evt.flakyFiles, ["tests/unit/flaky.test.ts"]);
      assert.equal(evt.preExistingCount, 0);
    }

    // Console & REPORT.md must NOT say "pre-existing failures only" for Phase 2 flaky rerun
    assert.ok(run.stdout.includes("GATE PASS — verification continued (flaky rerun: 1 passed alone: tests/unit/flaky.test.ts)"), run.stdout);
    const reportMd = fs.readFileSync(path.join(mDir, "REPORT.md"), "utf8");
    assert.ok(reportMd.includes("GATE PASS — verification continued (flaky rerun: 1 passed alone: tests/unit/flaky.test.ts)"), reportMd);

    // WATCH-REPORT.md rendering checks
    const watchReport = fs.readFileSync(path.join(mDir, "WATCH-REPORT.md"), "utf8");
    const gateLines = watchReport.split("\n").filter((l) => l.includes("GATE (orchestrator)"));
    assert.ok(gateLines.length >= 3, `expected >= 3 gate rows in WATCH-REPORT.md:\n${watchReport}`);
    for (const line of gateLines) {
      assert.ok(/\bPASS\b/.test(line), `expected STATUS PASS on gate row: ${line}`);
      assert.ok(!line.includes("GATE FAIL"), `must not render GATE FAIL: ${line}`);
    }
    const p2RelatedLine = gateLines.find((l) => l.includes("RELATED GATE") && l.includes("flaky.test.ts"));
    const p2ConfirmLine = gateLines.find((l) => l.includes("FULL CONFIRMATION PASS") && l.includes("flaky.test.ts"));
    assert.ok(p2RelatedLine, `expected Phase 2 RELATED GATE row with flaky.test.ts:\n${watchReport}`);
    assert.ok(p2ConfirmLine, `expected Phase 2 FULL CONFIRMATION PASS row with flaky.test.ts:\n${watchReport}`);
    assert.ok(!p2RelatedLine.includes("pre-existing failures only"), p2RelatedLine);
    assert.ok(!p2ConfirmLine.includes("pre-existing failures only"), p2ConfirmLine);
  });
}
