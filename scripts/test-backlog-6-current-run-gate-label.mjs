#!/usr/bin/env node
// Backlog #6: CURRENT RUN `run:` line shows the same label as the GATE row NOTE
// (`GATE (orchestrator, no agent) · <label>`), or bare `GATE (orchestrator, no agent)` when none.
import assert from "node:assert/strict";
import {
  buildGateEntries,
  buildReportModel,
  gateRow,
  gateRowLabel,
  renderCurrentRun,
} from "./watch-report.mjs";

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name}: ${err?.stack || err}`);
    failed += 1;
  }
}

const makeRun = (overrides = {}) => ({
  id: "01-implementer-aaaaaaaa",
  dirName: "01-implementer-aaaaaaaa",
  role: "implementer",
  phase: "2",
  attempt: "1",
  taskRef: "T2.1",
  status: "completed",
  resolvedModel: "gpt-5",
  started_at: "2026-12-25T10:00:00.000Z",
  finished_at: "2026-12-25T10:02:00.000Z",
  duration_ms: 120000,
  ...overrides,
});

const PHASES = [
  { number: 1, name: "Phase 1 — Base", done: true, tasks: [{ text: "T1.1", done: true }] },
  { number: 2, name: "Phase 2 — Feature", done: false, tasks: [{ text: "T2.1", done: false }] },
];

function renderGateModel(events) {
  return buildReportModel({
    state: { mission: "017-implement-sprint-23", phase: "implementing", step: "gate", phaseIndex: 1, attempt: 1 },
    runs: [makeRun()],
    phases: PHASES,
    events,
    ownerAlive: true,
    now: "2026-12-25T10:05:00.000Z",
  });
}

function runLineOf(model) {
  const cur = renderCurrentRun(model);
  const line = cur.split("\n").find((l) => l.startsWith("run:"));
  assert.ok(line, `missing run: line in:\n${cur}`);
  return line;
}

// 1. Running FULL with reader-tests reason
test("running FULL with reader-tests reason matches GATE row label", () => {
  const events = [
    {
      type: "gate_start",
      phase: 2,
      fullReason: { reason: "too_many_reader_tests", count: 116, maxReaderTests: 60 },
      commands: ["npx vitest run"],
      at: "2026-12-25T10:03:00.000Z",
    },
  ];
  const model = renderGateModel(events);
  const line = runLineOf(model);
  const gate = buildGateEntries(events)[0];
  const row = gateRow(gate, model, "T2.1");

  assert.equal(line, "run:            GATE (orchestrator, no agent) · FULL (reader tests 116 > 60)");
  assert.equal(gateRowLabel(gate), "FULL (reader tests 116 > 60)");
  assert.ok(row.note.startsWith("FULL (reader tests 116 > 60)"), row.note);
});

// 2. All other fullReason variants match GATE row label
test("every fullReason variant on running gate matches GATE row label", () => {
  const cases = [
    [{ reason: "too_many_files", count: 52, maxFiles: 40 }, "FULL (52 files > 40)"],
    [{ reason: "selected_ratio", count: 769, total: 1186, threshold: 0.5 }, "FULL (selected 769/1186 ≥ 50 %)"],
    [{ reason: "non_code_file", file: "README.md" }, "FULL (non-code file: README.md)"],
    [{ reason: "shared_or_config_path", file: "package.json" }, "FULL (shared/config file: package.json)"],
    [{ reason: "missing_anchor" }, "FULL (no anchor)"],
    [{ reason: "config_digest_changed" }, "FULL (gate config changed)"],
    [{ reason: "deleted_or_renamed", file: "src/old.ts", count: 1 }, "FULL (deleted/renamed: src/old.ts)"],
    [{ reason: "head_changed" }, "FULL (HEAD moved)"],
    [{ reason: "empty_selection" }, "FULL (no related tests)"],
  ];
  for (const [fullReason, expected] of cases) {
    const events = [
      { type: "gate_start", phase: 2, fullReason, commands: ["npx vitest run"], at: "2026-12-25T10:03:00.000Z" },
    ];
    const model = renderGateModel(events);
    const line = runLineOf(model);
    const gate = buildGateEntries(events)[0];
    const row = gateRow(gate, model, "T2.1");

    assert.equal(line, `run:            GATE (orchestrator, no agent) · ${expected}`);
    assert.ok(row.note.startsWith(expected), `expected row.note to start with ${expected}, got: ${row.note}`);
  }
});

// 3. Running RELATED (11 files) — both with explicit label and derived from relatedGate
test("running RELATED (11 files) matches GATE row label", () => {
  for (const withLabel of [true, false]) {
    const events = [
      {
        type: "gate_start",
        phase: 2,
        ...(withLabel ? { label: "RELATED GATE (11 files) — full confirmation pending" } : {}),
        relatedGate: { fileCount: 11, files: Array.from({ length: 11 }, (_, i) => `src/f${i}.ts`) },
        commands: ["npx vitest related --run"],
        at: "2026-12-25T10:03:00.000Z",
      },
    ];
    const model = renderGateModel(events);
    const line = runLineOf(model);
    const gate = buildGateEntries(events)[0];
    const row = gateRow(gate, model, "T2.1");

    assert.equal(
      line,
      "run:            GATE (orchestrator, no agent) · RELATED GATE (11 files) — full confirmation pending"
    );
    assert.ok(
      row.note.startsWith("RELATED GATE (11 files) — full confirmation pending"),
      row.note
    );
  }
});

// 4. Running FULL CONFIRMATION
test("running FULL CONFIRMATION matches GATE row label", () => {
  for (const withLabel of [true, false]) {
    const events = [
      {
        type: "gate_start",
        phase: 2,
        ...(withLabel ? { label: "FULL CONFIRMATION" } : {}),
        fullConfirmation: true,
        commands: ["npx vitest run"],
        at: "2026-12-25T10:03:00.000Z",
      },
    ];
    const model = renderGateModel(events);
    const line = runLineOf(model);
    const gate = buildGateEntries(events)[0];
    const row = gateRow(gate, model, "T2.1");

    assert.equal(line, "run:            GATE (orchestrator, no agent) · FULL CONFIRMATION");
    assert.ok(row.note.startsWith("FULL CONFIRMATION"), row.note);
  }

  // Also check synthetic renderCurrentRun without explicit status field
  const cur = renderCurrentRun({
    stage: "IMPLEMENTATION",
    phaseNumber: 2,
    attempt: 1,
    phases: PHASES,
    current: { kind: "gate", fullConfirmation: true, command: "npx vitest run" },
  });
  assert.ok(cur.includes("run:            GATE (orchestrator, no agent) · FULL CONFIRMATION"), cur);
});

// 5. Reused gate (standalone and with prior original run)
test("reused gate matches GATE row REUSED label", () => {
  const standaloneEvents = [
    { type: "gate_start", phase: 2, reused: true, commands: ["npx vitest run"], at: "2026-12-25T10:03:00.000Z" },
  ];
  const m1 = renderGateModel(standaloneEvents);
  const g1 = buildGateEntries(standaloneEvents)[0];
  const r1 = gateRow(g1, m1, "T2.1");
  assert.equal(runLineOf(m1), "run:            GATE (orchestrator, no agent) · REUSED (resume — no run)");
  assert.ok(r1.note.startsWith("REUSED (resume — no run)"), r1.note);

  const withOrigEvents = [
    { type: "gate_start", phase: 2, at: "2026-12-25T04:07:00.000Z" },
    { type: "gate_result", phase: 2, ok: true, durationMs: 44 * 60000 + 10000, at: "2026-12-25T04:51:10.000Z" },
    {
      type: "gate_start",
      phase: 2,
      reused: true,
      fullReason: { reason: "too_many_reader_tests", count: 116, maxReaderTests: 60 },
      at: "2026-12-25T10:03:00.000Z",
    },
  ];
  const m2 = renderGateModel(withOrigEvents);
  const g2 = buildGateEntries(withOrigEvents)[1];
  const r2 = gateRow(g2, m2, "T2.1");
  const expectedLabel = gateRowLabel(g2);
  assert.ok(expectedLabel.startsWith("REUSED (resume — no run) — original run "), expectedLabel);
  assert.ok(expectedLabel.endsWith(" · FULL (reader tests 116 > 60)"), expectedLabel);
  assert.equal(runLineOf(m2), `run:            GATE (orchestrator, no agent) · ${expectedLabel}`);
  assert.ok(r2.note.startsWith(expectedLabel), r2.note);
});

// 6. Docs-only skip
test("docs-only skip running gate matches GATE row label", () => {
  const greenRef = "sha256:abcdef123456@1";
  const events = [
    {
      type: "gate_start",
      phase: 2,
      docsOnlySkip: true,
      greenRef,
      commands: ["node scripts/test-docs.mjs"],
      at: "2026-12-25T10:03:00.000Z",
    },
  ];
  const model = renderGateModel(events);
  const gate = buildGateEntries(events)[0];
  const row = gateRow(gate, model, "T2.1");
  const expectedLabel = gateRowLabel(gate);
  assert.equal(
    expectedLabel,
    `full suite skipped: docs-only change since last green run (green ref ${greenRef})`
  );
  assert.equal(runLineOf(model), `run:            GATE (orchestrator, no agent) · ${expectedLabel}`);
  assert.ok(row.note.startsWith(expectedLabel), row.note);
});

// 7. No label known yet -> GATE (orchestrator, no agent) only
test("no label known yet renders bare GATE (orchestrator, no agent)", () => {
  const events = [
    {
      type: "gate_start",
      phase: 2,
      commands: ["npx vitest run"],
      at: "2026-12-25T10:03:00.000Z",
    },
  ];
  const model = renderGateModel(events);
  const line = runLineOf(model);
  const gate = buildGateEntries(events)[0];
  assert.equal(gateRowLabel(gate), null);
  assert.equal(line, "run:            GATE (orchestrator, no agent)");
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
