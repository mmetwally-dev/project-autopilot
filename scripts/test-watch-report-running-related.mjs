#!/usr/bin/env node
// Backlog #8: running related gate & provisional approval labels/statuses in WATCH-REPORT.
import assert from "node:assert/strict";
import {
  buildReportModel,
  renderCurrentRun,
  renderImplementationStage,
  renderReport,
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
  phase: "1",
  attempt: "1",
  taskRef: "T1.1",
  status: "completed",
  resolvedModel: "gpt-5",
  started_at: "2026-12-20T21:00:00.000Z",
  finished_at: "2026-12-20T21:02:00.000Z",
  duration_ms: 120000,
  usage: { priceWeighted: 100000 },
  ...overrides,
});

const vitestLogLines = (count) => {
  const lines = [];
  for (let i = 1; i <= count; i++) {
    lines.push(` ✓ apps/web/src/f${i}.test.ts (3 tests) 50ms`);
  }
  return lines.join("\n");
};

const twoPhases = [
  { number: 1, name: "Phase 1 — Foundation", done: true, tasks: [{ text: "T1.1", done: true }] },
  { number: 2, name: "Phase 2 — Feature", done: false, tasks: [{ text: "T2.1", done: false }, { text: "T2.2", done: false }] },
];

// (1) running related gate -> run label with N files, no ~total
test("(1) running related gate shows related-gate run label with N files and no ~total", () => {
  const runs = [
    makeRun({ id: "01-impl", dirName: "01-impl", phase: "1", attempt: "1", taskRef: "T1.1" }),
    makeRun({ id: "02-ver", dirName: "02-ver", role: "verifier", phase: "1", attempt: "1", taskRef: "T1.1", decision: "PASS", started_at: "2026-12-20T21:03:00.000Z" }),
    makeRun({ id: "03-impl", dirName: "03-impl", phase: "2", attempt: "1", taskRef: "T2.1", started_at: "2026-12-20T21:10:00.000Z" }),
    makeRun({ id: "04-rev", dirName: "04-rev", role: "code_reviewer", phase: "2", attempt: "1", taskRef: "T2.1 > T2.2", decision: "PASS", started_at: "2026-12-20T21:12:00.000Z" }),
  ];
  const events = [
    {
      type: "gate_start",
      phase: 2,
      label: "RELATED GATE (6 files) — full confirmation pending",
      relatedGate: { fileCount: 6, files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"] },
      commands: ["npx vitest related --run a.ts b.ts c.ts d.ts e.ts f.ts"],
      at: "2026-12-20T21:42:00.000Z",
    },
  ];
  const model = buildReportModel({
    state: { mission: "016-feat", phase: "implementing", step: "verify", phaseIndex: 1, attempt: 1 },
    runs,
    phases: twoPhases,
    events,
    gateLog: vitestLogLines(10),
    expectedGateTotal: 1063,
    expectedGateLabel: "phase 1 attempt 1",
    ownerAlive: true,
    now: "2026-12-20T21:43:00.000Z",
  });

  const cur = renderCurrentRun(model);
  assert.ok(cur.includes("run:            GATE (orchestrator, no agent) · RELATED GATE (6 files) — full confirmation pending"), cur);
  assert.ok(!cur.includes("GATE (orchestrator full suite, no agent)"), cur);
  assert.ok(cur.includes("progress:       10 test files · 10 passed · 0 failed"), cur);
  assert.ok(!cur.includes("~1063"), cur);
  assert.ok(!cur.includes("total from the last gate"), cur);
  assert.ok(!cur.includes("(total unknown yet)"), cur);
});

// (2) running full confirmation -> FULL CONFIRMATION label
test("(2) running full confirmation gate shows FULL CONFIRMATION label", () => {
  const runs = [
    makeRun({ id: "01-impl", dirName: "01-impl", phase: "2", attempt: "1", taskRef: "T2.1" }),
    makeRun({ id: "02-rev", dirName: "02-rev", role: "code_reviewer", phase: "2", attempt: "1", taskRef: "T2.1 > T2.2", decision: "PASS", started_at: "2026-12-20T21:12:00.000Z" }),
    makeRun({ id: "03-ver", dirName: "03-ver", role: "verifier", phase: "2", attempt: "1", taskRef: "T2.1 > T2.2", decision: "PASS", started_at: "2026-12-20T21:16:00.000Z" }),
  ];
  const events = [
    {
      type: "gate_start",
      phase: 2,
      label: "RELATED GATE (6 files) — full confirmation pending",
      relatedGate: { fileCount: 6, files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"] },
      commands: ["npx vitest related --run a.ts b.ts c.ts d.ts e.ts f.ts"],
      at: "2026-12-20T21:13:00.000Z",
    },
    {
      type: "gate_result",
      phase: 2,
      ok: true,
      label: "RELATED GATE (6 files) — full confirmation pending",
      relatedGate: { fileCount: 6, files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"] },
      commands: ["npx vitest related --run a.ts b.ts c.ts d.ts e.ts f.ts"],
      results: [{ command: "npx vitest related --run a.ts b.ts c.ts d.ts e.ts f.ts", ok: true, exitCode: 0 }],
      durationMs: 60000,
      at: "2026-12-20T21:14:00.000Z",
    },
    {
      type: "gate_start",
      phase: 2,
      label: "FULL CONFIRMATION",
      fullConfirmation: true,
      commands: ["npx vitest run"],
      at: "2026-12-20T21:18:00.000Z",
    },
  ];
  const model = buildReportModel({
    state: { mission: "016-feat", phase: "verifying", step: "confirm_gate", phaseIndex: 1, attempt: 1 },
    runs,
    phases: twoPhases,
    events,
    gateLog: vitestLogLines(10),
    expectedGateTotal: 1063,
    expectedGateLabel: "phase 1 attempt 1",
    ownerAlive: true,
    now: "2026-12-20T21:20:00.000Z",
  });

  const cur = renderCurrentRun(model);
  assert.ok(cur.includes("run:            GATE (orchestrator, no agent) · FULL CONFIRMATION"), cur);
  assert.ok(cur.includes("progress:       10/~1063 test files · 10 passed · 0 failed · 0 skipped"), cur);
});

// (3) running full gate without a label -> bare GATE (orchestrator, no agent) label
test("(3) running full gate without a label keeps GATE (orchestrator, no agent) label", () => {
  const runs = [
    makeRun({ id: "01-impl", dirName: "01-impl", phase: "2", attempt: "1", taskRef: "T2.1" }),
    makeRun({ id: "02-rev", dirName: "02-rev", role: "code_reviewer", phase: "2", attempt: "1", taskRef: "T2.1 > T2.2", decision: "PASS", started_at: "2026-12-20T21:12:00.000Z" }),
  ];
  const events = [
    {
      type: "gate_start",
      phase: 2,
      commands: ["npx vitest run"],
      at: "2026-12-20T21:13:00.000Z",
    },
  ];
  const model = buildReportModel({
    state: { mission: "016-feat", phase: "implementing", step: "verify", phaseIndex: 1, attempt: 1 },
    runs,
    phases: twoPhases,
    events,
    gateLog: vitestLogLines(10),
    expectedGateTotal: 1063,
    expectedGateLabel: "phase 1 attempt 1",
    ownerAlive: true,
    now: "2026-12-20T21:15:00.000Z",
  });

  const cur = renderCurrentRun(model);
  assert.ok(cur.includes("run:            GATE (orchestrator, no agent)"), cur);
  assert.ok(!cur.includes("GATE (orchestrator, no agent) ·"), cur);
  assert.ok(cur.includes("progress:       10/~1063 test files · 10 passed · 0 failed · 0 skipped"), cur);
});

// (4) attempt with a running GATE row -> ● IN PROGRESS, never ✓ PASSED (even after code_reviewer PASS)
test("(4) attempt with running GATE row shows IN PROGRESS, never PASSED (both attempt and phase headers)", () => {
  const runs = [
    makeRun({ id: "01-impl-1", dirName: "01-impl-1", phase: "2", attempt: "1", taskRef: "T2.1", started_at: "2026-12-20T21:00:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "02-ver-1", dirName: "02-ver-1", role: "verifier", phase: "2", attempt: "1", taskRef: "T2.1", decision: "FAIL", findings: ["T2.2 missing"], started_at: "2026-12-20T21:05:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "03-impl-2", dirName: "03-impl-2", phase: "2", attempt: "2", taskRef: "T2.2", started_at: "2026-12-20T21:30:00.000Z", duration_ms: 300000, usage: { priceWeighted: 400000 } }),
    makeRun({ id: "04-rev-2", dirName: "04-rev-2", role: "code_reviewer", phase: "2", attempt: "2", taskRef: "T2.1 > T2.2", decision: "PASS", started_at: "2026-12-20T21:36:00.000Z", duration_ms: 300000, usage: { priceWeighted: 289600 } }),
  ];
  const events = [
    {
      type: "gate_start",
      phase: 2,
      label: "RELATED GATE (6 files) — full confirmation pending",
      relatedGate: { fileCount: 6, files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"] },
      commands: ["npx vitest related --run a.ts b.ts c.ts d.ts e.ts f.ts"],
      at: "2026-12-20T21:42:00.000Z",
    },
  ];
  // Also test with empty tasks descriptor (legacy/GSD shape) so phaseHasPassReview cannot falsely mark PASSED
  for (const phases of [twoPhases, [{ number: 1, name: "Phase 1", done: true, tasks: [] }, { number: 2, name: "Phase 2", done: false, tasks: [] }]]) {
    const model = buildReportModel({
      state: { mission: "016-feat", phase: "implementing", step: "verify", phaseIndex: 1, attempt: 2 },
      runs,
      phases,
      events,
      ownerAlive: true,
      now: "2026-12-20T21:43:00.000Z",
    });

    const impl = renderImplementationStage(model);
    const lines = impl.split("\n");
    const phase2Line = lines.find((l) => l.includes("Phase 2/2"));
    const attempt2Line = lines.find((l) => l.includes("Attempt 2"));
    const gateLine = lines.find((l) => l.includes("GATE (orchestrator)"));

    assert.ok(phase2Line && phase2Line.includes("● IN PROGRESS") && !phase2Line.includes("✓ PASSED"), phase2Line);
    assert.ok(attempt2Line && attempt2Line.includes("● IN PROGRESS") && !attempt2Line.includes("✓ PASSED"), attempt2Line);
    assert.ok(gateLine && gateLine.includes("RUNNING") && /^\s*›/.test(gateLine), gateLine);
    assert.equal(model.phases[1].status, "in_progress");
    assert.equal(model.phases[1].attempts[1].result, "IN_PROGRESS");
  }
});

// (5) related gate passed + verifier approved + confirmation running (and pending) -> IN PROGRESS
test("(5) related gate passed + verifier approved + confirmation pending/running shows IN PROGRESS", () => {
  const runs = [
    makeRun({ id: "01-impl-1", dirName: "01-impl-1", phase: "2", attempt: "1", taskRef: "T2.1", started_at: "2026-12-20T21:00:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "02-ver-1", dirName: "02-ver-1", role: "verifier", phase: "2", attempt: "1", taskRef: "T2.1", decision: "FAIL", findings: ["T2.2 missing"], started_at: "2026-12-20T21:05:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "03-impl-2", dirName: "03-impl-2", phase: "2", attempt: "2", taskRef: "T2.2", started_at: "2026-12-20T21:10:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "04-rev-2", dirName: "04-rev-2", role: "code_reviewer", phase: "2", attempt: "2", taskRef: "T2.1 > T2.2", decision: "PASS", started_at: "2026-12-20T21:12:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "05-ver-2", dirName: "05-ver-2", role: "verifier", phase: "2", attempt: "2", taskRef: "T2.1 > T2.2", decision: "PASS", started_at: "2026-12-20T21:16:00.000Z", duration_ms: 60000 }),
  ];
  const baseEvents = [
    {
      type: "gate_start",
      phase: 2,
      label: "RELATED GATE (6 files) — full confirmation pending",
      relatedGate: { fileCount: 6, files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"] },
      commands: ["npx vitest related --run a.ts b.ts c.ts d.ts e.ts f.ts"],
      at: "2026-12-20T21:13:00.000Z",
    },
    {
      type: "gate_result",
      phase: 2,
      ok: true,
      label: "RELATED GATE (6 files) — full confirmation pending",
      relatedGate: { fileCount: 6, files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"] },
      commands: ["npx vitest related --run a.ts b.ts c.ts d.ts e.ts f.ts"],
      results: [{ command: "npx vitest related --run a.ts b.ts c.ts d.ts e.ts f.ts", ok: true, exitCode: 0 }],
      durationMs: 60000,
      at: "2026-12-20T21:14:00.000Z",
    },
  ];

  // (5a) confirmation pending (not started yet)
  {
    const model = buildReportModel({
      state: { mission: "016-feat", phase: "verifying", step: "confirm_gate", phaseIndex: 1, attempt: 2 },
      runs,
      phases: twoPhases,
      events: baseEvents,
      ownerAlive: true,
      now: "2026-12-20T21:17:30.000Z",
    });
    const impl = renderImplementationStage(model);
    const lines = impl.split("\n");
    const phase2Line = lines.find((l) => l.includes("Phase 2/2"));
    const attempt2Line = lines.find((l) => l.includes("Attempt 2"));
    assert.ok(phase2Line && phase2Line.includes("● IN PROGRESS") && !phase2Line.includes("✓ PASSED"), phase2Line);
    assert.ok(attempt2Line && attempt2Line.includes("● IN PROGRESS") && !attempt2Line.includes("✓ PASSED"), attempt2Line);
  }

  // (5b) confirmation running
  {
    const events = [
      ...baseEvents,
      {
        type: "gate_start",
        phase: 2,
        label: "FULL CONFIRMATION",
        fullConfirmation: true,
        commands: ["npx vitest run"],
        at: "2026-12-20T21:18:00.000Z",
      },
    ];
    const model = buildReportModel({
      state: { mission: "016-feat", phase: "verifying", step: "confirm_gate", phaseIndex: 1, attempt: 2 },
      runs,
      phases: twoPhases,
      events,
      ownerAlive: true,
      now: "2026-12-20T21:20:00.000Z",
    });
    const impl = renderImplementationStage(model);
    const lines = impl.split("\n");
    const phase2Line = lines.find((l) => l.includes("Phase 2/2"));
    const attempt2Line = lines.find((l) => l.includes("Attempt 2"));
    assert.ok(phase2Line && phase2Line.includes("● IN PROGRESS") && !phase2Line.includes("✓ PASSED"), phase2Line);
    assert.ok(attempt2Line && attempt2Line.includes("● IN PROGRESS") && !attempt2Line.includes("✓ PASSED"), attempt2Line);
  }

  // (5c) confirmation failed -> never PASSED
  {
    const events = [
      ...baseEvents,
      {
        type: "gate_start",
        phase: 2,
        label: "FULL CONFIRMATION",
        fullConfirmation: true,
        commands: ["npx vitest run"],
        at: "2026-12-20T21:18:00.000Z",
      },
      {
        type: "gate_result",
        phase: 2,
        ok: false,
        label: "FULL CONFIRMATION FAIL",
        fullConfirmation: true,
        commands: ["npx vitest run"],
        results: [{ command: "npx vitest run", ok: false, exitCode: 1 }],
        durationMs: 120000,
        at: "2026-12-20T21:20:00.000Z",
      },
    ];
    const model = buildReportModel({
      state: { mission: "016-feat", phase: "implementing", step: "implement", phaseIndex: 1, attempt: 2 },
      runs,
      phases: twoPhases,
      events,
      ownerAlive: true,
      now: "2026-12-20T21:21:00.000Z",
    });
    const impl = renderImplementationStage(model);
    const lines = impl.split("\n");
    const phase2Line = lines.find((l) => l.includes("Phase 2/2"));
    const attempt2Line = lines.find((l) => l.includes("Attempt 2"));
    assert.ok(phase2Line && !phase2Line.includes("✓ PASSED"), phase2Line);
    assert.ok(attempt2Line && !attempt2Line.includes("✓ PASSED"), attempt2Line);
  }
});

// (6) confirmation passed + phase completed -> ✓ PASSED
test("(6) confirmation passed + phase completed shows ✓ PASSED on attempt and phase headers", () => {
  const runs = [
    makeRun({ id: "01-impl-1", dirName: "01-impl-1", phase: "2", attempt: "1", taskRef: "T2.1", started_at: "2026-12-20T21:00:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "02-ver-1", dirName: "02-ver-1", role: "verifier", phase: "2", attempt: "1", taskRef: "T2.1", decision: "FAIL", findings: ["T2.2 missing"], started_at: "2026-12-20T21:05:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "03-impl-2", dirName: "03-impl-2", phase: "2", attempt: "2", taskRef: "T2.2", started_at: "2026-12-20T21:10:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "04-rev-2", dirName: "04-rev-2", role: "code_reviewer", phase: "2", attempt: "2", taskRef: "T2.1 > T2.2", decision: "PASS", started_at: "2026-12-20T21:12:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "05-ver-2", dirName: "05-ver-2", role: "verifier", phase: "2", attempt: "2", taskRef: "T2.1 > T2.2", decision: "PASS", started_at: "2026-12-20T21:16:00.000Z", duration_ms: 60000 }),
  ];
  const events = [
    {
      type: "gate_start",
      phase: 2,
      label: "RELATED GATE (6 files) — full confirmation pending",
      relatedGate: { fileCount: 6, files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"] },
      commands: ["npx vitest related --run a.ts b.ts c.ts d.ts e.ts f.ts"],
      at: "2026-12-20T21:13:00.000Z",
    },
    {
      type: "gate_result",
      phase: 2,
      ok: true,
      label: "RELATED GATE (6 files) — full confirmation pending",
      relatedGate: { fileCount: 6, files: ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts", "f.ts"] },
      commands: ["npx vitest related --run a.ts b.ts c.ts d.ts e.ts f.ts"],
      results: [{ command: "npx vitest related --run a.ts b.ts c.ts d.ts e.ts f.ts", ok: true, exitCode: 0 }],
      durationMs: 60000,
      at: "2026-12-20T21:14:00.000Z",
    },
    {
      type: "gate_start",
      phase: 2,
      label: "FULL CONFIRMATION",
      fullConfirmation: true,
      commands: ["npx vitest run"],
      at: "2026-12-20T21:18:00.000Z",
    },
    {
      type: "gate_result",
      phase: 2,
      ok: true,
      label: "FULL CONFIRMATION PASS",
      fullConfirmation: true,
      commands: ["npx vitest run"],
      results: [{ command: "npx vitest run", ok: true, exitCode: 0 }],
      durationMs: 120000,
      at: "2026-12-20T21:20:00.000Z",
    },
    {
      type: "phase_complete",
      phase: 2,
      at: "2026-12-20T21:20:05.000Z",
    },
  ];
  const donePhases = [
    twoPhases[0],
    { number: 2, name: "Phase 2 — Feature", done: true, tasks: [{ text: "T2.1", done: true }, { text: "T2.2", done: true }] },
  ];
  const model = buildReportModel({
    state: { mission: "016-feat", phase: "implementing", step: "implement", phaseIndex: 1, attempt: 2 },
    runs,
    phases: donePhases,
    events,
    ownerAlive: true,
    now: "2026-12-20T21:21:00.000Z",
  });

  const impl = renderImplementationStage(model);
  const lines = impl.split("\n");
  const phase2Line = lines.find((l) => l.includes("Phase 2/2"));
  const attempt2Line = lines.find((l) => l.includes("Attempt 2"));

  assert.ok(phase2Line && phase2Line.includes("✓ PASSED"), phase2Line);
  assert.ok(attempt2Line && attempt2Line.includes("✓ PASSED"), attempt2Line);
  assert.equal(model.phases[1].status, "passed");
  assert.equal(model.phases[1].attempts[1].result, "PASS");
  // (6b) FULL CONFIRMATION PASS alone (even before mark_tasks ticks done:true) confirms the phase
  {
    const model = buildReportModel({
      state: { mission: "016-feat", phase: "verifying", step: "mark_tasks", phaseIndex: 1, attempt: 2 },
      runs,
      phases: twoPhases,
      events: events.filter((e) => e.type !== "phase_complete"),
      ownerAlive: true,
      now: "2026-12-20T21:21:00.000Z",
    });
    const impl = renderImplementationStage(model);
    const lines = impl.split("\n");
    const phase2Line = lines.find((l) => l.startsWith("  Phase 2/2"));
    const attempt2Line = lines.find((l) => l.startsWith("    Attempt 2"));
    assert.ok(phase2Line && phase2Line.includes("✓ PASSED"), phase2Line);
    assert.ok(attempt2Line && attempt2Line.includes("✓ PASSED"), attempt2Line);
    assert.equal(model.phases[1].status, "passed");
    assert.equal(model.phases[1].attempts[1].result, "PASS");
  }
});

// (7) old event logs without relatedGate render exactly as before
test("(7) old event logs without relatedGate render unchanged", () => {
  const runs = [
    makeRun({ id: "01-impl-1", dirName: "01-impl-1", phase: "1", attempt: "1", taskRef: "T1.1", started_at: "2026-11-10T10:00:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "02-ver-1", dirName: "02-ver-1", role: "verifier", phase: "1", attempt: "1", taskRef: "T1.1", decision: "FAIL", findings: ["T1.1 missing test"], started_at: "2026-11-10T10:03:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "03-impl-2", dirName: "03-impl-2", phase: "1", attempt: "2", taskRef: "T1.1", started_at: "2026-11-10T10:05:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "04-rev-2", dirName: "04-rev-2", role: "code_reviewer", phase: "1", attempt: "2", taskRef: "T1.1", decision: "PASS", started_at: "2026-11-10T10:07:00.000Z", duration_ms: 60000 }),
    makeRun({ id: "05-ver-2", dirName: "05-ver-2", role: "verifier", phase: "1", attempt: "2", taskRef: "T1.1", decision: "PASS", started_at: "2026-11-10T10:10:00.000Z", duration_ms: 60000 }),
  ];
  const events = [
    { type: "gate_start", phase: 1, command: "npx vitest run", at: "2026-11-10T10:01:00.000Z" },
    { type: "gate_result", phase: 1, ok: false, command: "npx vitest run", durationMs: 60000, at: "2026-11-10T10:02:00.000Z" },
    { type: "gate_start", phase: 1, command: "npx vitest run", at: "2026-11-10T10:08:00.000Z" },
    { type: "gate_result", phase: 1, ok: true, command: "npx vitest run", durationMs: 60000, at: "2026-11-10T10:09:00.000Z" },
  ];
  const phases = [{ number: 1, name: "Phase 1 — Core", done: false, tasks: [{ text: "T1.1", done: false }] }];
  const model = buildReportModel({
    state: { mission: "099-legacy", phase: "implementing", step: "mark_tasks", phaseIndex: 0, attempt: 2 },
    runs,
    phases,
    events,
    now: "2026-11-10T10:11:30.000Z",
  });
  const report = renderReport(model, { stamp: "2026-11-10 10:11:30" });
  const lines = report.split("\n");
  const phase1Line = lines.find((l) => l.startsWith("  Phase 1/1"));
  const attempt1Line = lines.find((l) => l.startsWith("    Attempt 1"));
  const attempt2Line = lines.find((l) => l.startsWith("    Attempt 2"));

  assert.ok(phase1Line && phase1Line.includes("✓ PASSED"), phase1Line);
  assert.ok(attempt1Line && attempt1Line.includes("✗ DENIED by verifier"), attempt1Line);
  assert.ok(attempt2Line && attempt2Line.includes("✓ PASSED"), attempt2Line);
  assert.ok(!report.includes("RELATED GATE"), report);
  assert.ok(!report.includes("FULL CONFIRMATION"), report);
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
