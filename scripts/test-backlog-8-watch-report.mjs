#!/usr/bin/env node
// Backlog #8 (Phase 3): WATCH-REPORT.md fast-gate schedule, next: line,
// live-progress event decoding, and phase checkpoint visibility tests.
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  buildReportModel,
  decodeLiveProgress,
  nextStepsLine,
  renderImplementationStage,
  renderReport,
} from "./watch-report.mjs";
import { formatPlannedFullScheduleLine } from "./fast-gate.mjs";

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
  started_at: "2026-12-27T18:00:00.000Z",
  finished_at: "2026-12-27T18:02:00.000Z",
  duration_ms: 120000,
  usage: { priceWeighted: 100000 },
  ...overrides,
});

const threePhases = [
  { number: 1, name: "Phase 1 — Setup", done: false, tasks: [{ text: "T1.1 Init", done: false }, { text: "T1.2 Wire", done: false }] },
  { number: 2, name: "Phase 2 — Core", done: false, tasks: [{ text: "T2.1 Logic", done: false }] },
  { number: 3, name: "Phase 3 — Migrations", done: false, tasks: [{ text: "T3.1 Schema", done: false }, { text: "T3.2 Migrate", done: false }] },
];

const plannedSchedule = [
  { phaseIndex: 2, phaseNumber: 3, reasons: ["risk_path", "final_phase"], matchedGlobs: ["**/migrations/**"] },
];

test("failed gate followed by implementer restarts the review pipeline in the same attempt", () => {
  const phases = [{ number: 1, name: "Phase 1", tasks: [
    { text: "T1.1 First" }, { text: "T1.2 Second" }, { text: "T1.3 Third" },
  ] }];
  const runs = [
    makeRun({ id: "01-impl", dirName: "01-impl", started_at: "2026-12-27T18:00:00Z" }),
    makeRun({ id: "02-review", dirName: "02-review", role: "code_reviewer", verdict: "APPROVED", started_at: "2026-12-27T18:03:00Z" }),
    makeRun({ id: "03-impl", dirName: "03-impl", status: "running", started_at: "2026-12-27T18:06:00Z", finished_at: null }),
  ];
  const events = [
    { type: "gate_start", phase: 1, at: "2026-12-27T18:04:00Z" },
    { type: "gate_result", phase: 1, ok: false, at: "2026-12-27T18:05:00Z" },
  ];
  for (const [fastGate, gate] of [[undefined, "full test suite"], [{ cadence: "risk_or_final", plannedSchedule: [] }, "related gate"]]) {
    const state = { mission: "retry", phase: "implementing", phaseIndex: 0, attempt: 1, fastGate };
    const model = buildReportModel({ state, runs, events, phases, policy: {}, now: "2026-12-27T18:07:00Z" });
    const report = renderReport(model, { stamp: "2026-12-27T18:07:00Z" });
    assert.ok(report.includes(`next: T1.2 (+1 more task) → phase review → ${gate} → phase verify`), report);
  }
  const model = { stage: "IMPLEMENTATION", state: {}, current: { kind: "run", role: "code_reviewer" } };
  const attempt = { number: 1, runs: [...runs, makeRun({ role: "code_reviewer", started_at: "2026-12-27T18:08:00Z" })],
    gates: [{ status: "completed", ok: false, at: events[0].at, resultAt: events[1].at }] };
  assert.equal(nextStepsLine(model, phases[0], attempt), "next: full test suite → phase verify");
  attempt.gates.push({ status: "running", at: "2026-12-27T18:09:00Z" });
  model.current = { kind: "gate" };
  assert.equal(nextStepsLine(model, phases[0], attempt), "next: phase verify");
});

test("failed gate retry in fix round retains the affected task selection", () => {
  const phases = [{ number: 1, name: "Phase 1", tasks: Array.from({ length: 6 }, (_, i) => ({ ref: `T${i + 1}`, text: `Task ${i + 1}` })) }];
  const state = {
    mission: "retry", phase: "implementing", phaseIndex: 0, attempt: 2,
    reviewFindingTasks: { "standalone-phase:0": { allMapped: true, affected: ["T1", "T4", "T6"] } },
  };
  const runs = [
    makeRun({ id: "01-impl", dirName: "01-impl", attempt: "2", taskRef: "T1", started_at: "2026-12-27T18:00:00Z" }),
    makeRun({ id: "02-review", dirName: "02-review", attempt: "2", role: "code_reviewer", started_at: "2026-12-27T18:03:00Z" }),
    makeRun({ id: "03-impl", dirName: "03-impl", attempt: "2", taskRef: "T1", status: "running", started_at: "2026-12-27T18:06:00Z", finished_at: null }),
  ];
  const model = { stage: "IMPLEMENTATION", state, current: { kind: "run", role: "implementer", taskRef: "T1" } };
  const attempt = { number: 2, runs, gates: [{ status: "completed", ok: false, at: "2026-12-27T18:04:00Z", resultAt: "2026-12-27T18:05:00Z" }] };
  assert.equal(nextStepsLine(model, phases[0], attempt), "next: T4 (+1 more task) → phase review → full test suite → phase verify");
});

// 1. per_phase mission: WATCH-REPORT.md does NOT render Fast gate: line and keeps existing format
test("1. per_phase mission omits Fast gate line and preserves existing next: format", () => {
  const runs = [
    makeRun({ id: "01-impl", dirName: "01-impl", phase: "1", attempt: "1", taskRef: "T1.1", status: "running" }),
  ];
  for (const fastGate of [undefined, { cadence: "per_phase", everyNPhases: 0, plannedSchedule: [] }]) {
    const state = {
      mission: "001-per-phase",
      phase: "implementing",
      phaseIndex: 0,
      attempt: 1,
      ...(fastGate ? { fastGate } : {}),
    };
    const model = buildReportModel({ state, runs, events: [], phases: threePhases, policy: {}, now: "2026-12-27T18:03:00.000Z" });
    const report = renderReport(model, { stamp: "2026-12-27T18:03:00.000Z" });
    assert.ok(!report.includes("Fast gate:"), `unexpected Fast gate line in per_phase report:\n${report}`);
    assert.ok(report.includes("next: T1.2 → phase review → full test suite → phase verify"), report);
  }
});

// 2. risk_or_final mission: renders Fast gate: ... Planned FULL: ... under === IMPLEMENTATION STAGE ===
test("2. risk_or_final mission renders Fast gate summary line under === IMPLEMENTATION STAGE ===", () => {
  const runs = [
    makeRun({ id: "01-impl", dirName: "01-impl", phase: "1", attempt: "1", taskRef: "T1.1", status: "running" }),
  ];
  const schedule = [
    { phaseIndex: 2, phaseNumber: 3, reasons: ["risk_path"], matchedGlobs: ["**/migrations/**"] },
    { phaseIndex: 10, phaseNumber: 11, reasons: ["risk_path"], matchedGlobs: ["**/clinic-access/**"] },
    { phaseIndex: 18, phaseNumber: 19, reasons: ["final_phase"], matchedGlobs: [] },
  ];
  const plannedScheduleLine = formatPlannedFullScheduleLine(schedule, { cadence: "risk_or_final", everyNPhases: 7 });
  const state = {
    mission: "002-fast-gate",
    phase: "implementing",
    phaseIndex: 0,
    attempt: 1,
    fastGate: {
      cadence: "risk_or_final",
      everyNPhases: 7,
      plannedSchedule: schedule,
      plannedScheduleLine,
    },
  };
  const model = buildReportModel({ state, runs, events: [], phases: threePhases, policy: {}, now: "2026-12-27T18:03:00.000Z" });
  const impl = renderImplementationStage(model);
  const lines = impl.split("\n");
  assert.equal(lines[0], "=== IMPLEMENTATION STAGE ===");
  assert.equal(
    lines[1],
    "  Fast gate:    risk_or_final (every 7 phases) · Planned FULL: P3 (migrations), P11 (clinic-access), P19 (final)"
  );

  // Also verify fallback computation when plannedScheduleLine is absent
  const modelFallback = buildReportModel({
    state: {
      ...state,
      fastGate: { cadence: "risk_or_final", everyNPhases: 7, plannedSchedule: schedule },
    },
    runs,
    events: [],
    phases: threePhases,
    policy: {},
    now: "2026-12-27T18:03:00.000Z",
  });
  const implFallback = renderImplementationStage(modelFallback);
  assert.equal(
    implFallback.split("\n")[1],
    "  Fast gate:    risk_or_final (every 7 phases) · Planned FULL: P3 (migrations), P11 (clinic-access), P19 (final)"
  );
});

// 3. next: line shows → FULL (<reason>) on planned FULL phase and (next planned FULL: P<M> · <reason>) on focused phase
test("3. next: line distinguishes planned FULL phases from focused phases", () => {
  const fgState = {
    mission: "003-next",
    phase: "implementing",
    phaseIndex: 0,
    attempt: 1,
    fastGate: {
      cadence: "risk_or_final",
      everyNPhases: 7,
      plannedSchedule: [
        { phaseIndex: 2, phaseNumber: 3, reasons: ["risk_path"], matchedGlobs: ["**/migrations/**"] },
        { phaseIndex: 4, phaseNumber: 5, reasons: ["final_phase"], matchedGlobs: [] },
      ],
    },
  };

  // Focused phase (Phase 1): implementer on T1.1
  assert.equal(
    nextStepsLine(
      { stage: "IMPLEMENTATION", state: fgState, phaseNumber: 1, current: { kind: "run", role: "implementer", taskRef: "T1.1" } },
      threePhases[0],
      { number: 1, runs: [], gates: [] }
    ),
    "next: T1.2 → phase review → related gate → phase verify (next planned FULL: P3 · migrations)"
  );

  // Focused phase (Phase 1): code_reviewer running
  assert.equal(
    nextStepsLine(
      { stage: "IMPLEMENTATION", state: fgState, phaseNumber: 1, current: { kind: "run", role: "code_reviewer", taskRef: "T1.1 > T1.2" } },
      threePhases[0],
      { number: 1, runs: [{ role: "code_reviewer" }], gates: [] }
    ),
    "next: related gate → phase verify (next planned FULL: P3 · migrations)"
  );

  // Focused phase (Phase 1): related gate running
  assert.equal(
    nextStepsLine(
      { stage: "IMPLEMENTATION", state: fgState, phaseNumber: 1, current: { kind: "gate", phase: 1, relatedGate: { fileCount: 2 } } },
      threePhases[0],
      { number: 1, runs: [{ role: "code_reviewer" }], gates: [{ status: "running", relatedGate: { fileCount: 2 } }] }
    ),
    "next: phase verify (next planned FULL: P3 · migrations)"
  );

  // Focused phase (Phase 1): verifier running -> nothing left in phase -> null
  assert.equal(
    nextStepsLine(
      { stage: "IMPLEMENTATION", state: fgState, phaseNumber: 1, current: { kind: "run", role: "verifier" } },
      threePhases[0],
      { number: 1, runs: [{ role: "code_reviewer" }, { role: "verifier" }], gates: [{ status: "completed", relatedGate: { fileCount: 2 } }] }
    ),
    null
  );

  // Planned FULL phase (Phase 3): implementer on T3.1
  assert.equal(
    nextStepsLine(
      { stage: "IMPLEMENTATION", state: fgState, phaseNumber: 3, current: { kind: "run", role: "implementer", taskRef: "T3.1" } },
      threePhases[2],
      { number: 1, runs: [], gates: [] }
    ),
    "next: T3.2 → phase review → related gate → phase verify → FULL (migrations)"
  );

  // Planned FULL phase (Phase 3): verifier running (FULL still pending) -> next: FULL (migrations)
  assert.equal(
    nextStepsLine(
      { stage: "IMPLEMENTATION", state: fgState, phaseNumber: 3, current: { kind: "run", role: "verifier" } },
      threePhases[2],
      { number: 1, runs: [{ role: "code_reviewer" }, { role: "verifier" }], gates: [{ status: "completed", relatedGate: { fileCount: 3 } }] }
    ),
    "next: FULL (migrations)"
  );

  // Planned FULL phase (Phase 3): FULL CONFIRMATION gate already running -> null
  assert.equal(
    nextStepsLine(
      { stage: "IMPLEMENTATION", state: fgState, phaseNumber: 3, current: { kind: "gate", phase: 3, fullConfirmation: true } },
      threePhases[2],
      { number: 1, runs: [{ role: "code_reviewer" }, { role: "verifier" }], gates: [{ status: "running", fullConfirmation: true }] }
    ),
    null
  );

  // End-to-end renderReport check on focused phase 1
  const model = buildReportModel({
    state: fgState,
    runs: [makeRun({ id: "01-impl", dirName: "01-impl", phase: "1", attempt: "1", taskRef: "T1.1", status: "running" })],
    events: [],
    phases: threePhases,
    policy: {},
    now: "2026-12-27T18:03:00.000Z",
  });
  const report = renderReport(model, { stamp: "2026-12-27T18:03:00.000Z" });
  assert.ok(
    report.includes("next: T1.2 → phase review → related gate → phase verify (next planned FULL: P3 · migrations)"),
    report
  );

  // Regression: when phase headings are offset (e.g., 2, 3, 4), phaseIndex takes precedence over phaseNumber
  // so position 2 (heading 3, phaseIndex 1) does NOT falsely match { phaseIndex: 0, phaseNumber: 2 }.
  const offsetPhases = [
    { number: 1, headingNumber: 2, name: "Phase 2 — Migrations", done: false, tasks: [{ text: "T2.1 Schema", done: false }] },
    { number: 2, headingNumber: 3, name: "Phase 3 — UI", done: false, tasks: [{ text: "T3.1 View", done: false }, { text: "T3.2 Style", done: false }] },
    { number: 3, headingNumber: 4, name: "Phase 4 — Final", done: false, tasks: [{ text: "T4.1 Wrap", done: false }] },
  ];
  const offsetState = {
    mission: "003-offset",
    phase: "implementing",
    phaseIndex: 1,
    attempt: 1,
    fastGate: {
      cadence: "risk_or_final",
      everyNPhases: 0,
      plannedSchedule: [
        { phaseIndex: 0, phaseNumber: 2, reasons: ["risk_path"], matchedGlobs: ["**/migrations/**"] },
        { phaseIndex: 2, phaseNumber: 4, reasons: ["final_phase"], matchedGlobs: [] },
      ],
    },
  };
  assert.equal(
    nextStepsLine(
      { stage: "IMPLEMENTATION", state: offsetState, phaseNumber: 2, current: { kind: "run", role: "implementer", taskRef: "T3.1" } },
      offsetPhases[1],
      { number: 1, runs: [], gates: [] }
    ),
    "next: T3.2 → phase review → related gate → phase verify (next planned FULL: P4 · final)"
  );
});

// 4. decodeLiveProgress renders fast_gate_checkpoint, fast_gate_final, and fast_gate_corrupt_manifest
test("4. decodeLiveProgress decodes fast_gate_checkpoint, fast_gate_final, and fast_gate_corrupt_manifest", () => {
  const fullDigest = "a1b2c3d4e5f678901234567890abcdef1234567890abcdef1234567890abcdef";
  const events = [
    {
      type: "fast_gate_checkpoint",
      phase: 1,
      fullConfirmed: false,
      reason: "focused_phase_pass",
      treeDigest: fullDigest,
      phasesSinceLastFull: 1,
      at: "2026-12-27T18:05:00.000Z",
    },
    {
      type: "fast_gate_checkpoint",
      phase: 3,
      fullConfirmed: true,
      reason: "risk_path",
      matchedRiskGlobs: ["**/migrations/**"],
      treeDigest: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
      phasesSinceLastFull: 0,
      at: "2026-12-27T18:10:00.000Z",
    },
    {
      type: "fast_gate_final",
      required: false,
      ok: true,
      reason: "unchanged_tree_reuse",
      treeDigest: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
      postFinalReview: false,
      at: "2026-12-27T18:12:00.000Z",
    },
    {
      type: "fast_gate_final",
      required: true,
      ok: true,
      reason: "tree_changed_since_full",
      repairedRounds: 1,
      treeDigest: "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff",
      postFinalReview: true,
      at: "2026-12-27T18:15:00.000Z",
    },
    {
      type: "fast_gate_corrupt_manifest",
      phase: 2,
      site: "final_gate",
      corrupt: [{ file: "phase-9.json", reason: "invalid_json: Unexpected token" }],
      warning: "WARNING: Corrupt phase checkpoint manifest(s) detected in checkpoints/: phase-9.json (invalid_json: Unexpected token). Late-failure phase attribution may be incomplete.",
      at: "2026-12-27T18:16:00.000Z",
    },
  ];

  const live = decodeLiveProgress({ events, limit: 10 });
  assert.equal(live.length, 5);

  // Skipped FULL checkpoint
  assert.equal(live[0].kind, "GATE");
  assert.ok(live[0].text.includes("Phase 1"), live[0].text);
  assert.ok(live[0].text.includes("fast-gate checkpoint (skipped FULL)"), live[0].text);
  assert.ok(live[0].text.includes("focused_phase_pass"), live[0].text);
  assert.ok(live[0].text.includes("treeDigest=a1b2c3d4e5f6"), live[0].text);

  // Risk-triggered FULL checkpoint
  assert.equal(live[1].kind, "GATE");
  assert.ok(live[1].text.includes("Phase 3"), live[1].text);
  assert.ok(live[1].text.includes("fast-gate checkpoint (FULL confirmed)"), live[1].text);
  assert.ok(live[1].text.includes("risk_path"), live[1].text);
  assert.ok(live[1].text.includes("**/migrations/**"), live[1].text);
  assert.ok(live[1].text.includes("treeDigest=fedcba987654"), live[1].text);

  // Final skipped
  assert.equal(live[2].kind, "GATE");
  assert.ok(live[2].text.includes("mission-final FULL skipped (unchanged_tree_reuse)"), live[2].text);
  assert.ok(live[2].text.includes("treeDigest=fedcba987654"), live[2].text);

  // Post-final-review FULL passed
  assert.equal(live[3].kind, "GATE");
  assert.ok(live[3].text.includes("post-final-review FULL passed (repaired in 1 round)"), live[3].text);
  assert.ok(live[3].text.includes("tree_changed_since_full"), live[3].text);
  assert.ok(live[3].text.includes("treeDigest=112233445566"), live[3].text);

  // Corrupt manifest warning surfaced loudly
  assert.equal(live[4].kind, "WARN");
  assert.ok(live[4].text.includes("⚠"), live[4].text);
  assert.ok(live[4].text.includes("phase-9.json"), live[4].text);
  assert.ok(live[4].text.includes("Corrupt phase checkpoint manifest"), live[4].text);
});

// 5. Phase checkpoint risk globs, treeDigest, and corruptManifestWarnings are visible in WATCH-REPORT.md & REPORT.md wiring
test("5. Checkpoint risk globs, treeDigest, and corrupt warnings render in IMPLEMENTATION STAGE and autopilot REPORT.md", () => {
  const runs = [
    makeRun({ id: "01-impl", dirName: "01-impl", phase: "1", attempt: "1", taskRef: "T1.1" }),
    makeRun({ id: "02-ver", dirName: "02-ver", role: "verifier", phase: "1", attempt: "1", taskRef: "T1.1 > T1.2", decision: "PASS", started_at: "2026-12-27T18:03:00.000Z" }),
    makeRun({ id: "03-impl", dirName: "03-impl", phase: "3", attempt: "1", taskRef: "T3.1" }),
    makeRun({ id: "04-ver", dirName: "04-ver", role: "verifier", phase: "3", attempt: "1", taskRef: "T3.1 > T3.2", decision: "PASS", started_at: "2026-12-27T18:08:00.000Z" }),
  ];
  const events = [
    {
      type: "fast_gate_checkpoint",
      phase: 1,
      fullConfirmed: false,
      reason: "focused_phase_pass",
      treeDigest: "1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff",
      phasesSinceLastFull: 1,
      at: "2026-12-27T18:04:00.000Z",
    },
    {
      type: "fast_gate_checkpoint",
      phase: 3,
      fullConfirmed: true,
      reason: "risk_path",
      matchedRiskGlobs: ["**/migrations/**"],
      treeDigest: "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789",
      phasesSinceLastFull: 0,
      at: "2026-12-27T18:09:00.000Z",
    },
  ];
  const phases = [
    { ...threePhases[0], done: true, tasks: threePhases[0].tasks.map((t) => ({ ...t, done: true })) },
    { ...threePhases[1], done: true, tasks: threePhases[1].tasks.map((t) => ({ ...t, done: true })) },
    { ...threePhases[2], done: true, tasks: threePhases[2].tasks.map((t) => ({ ...t, done: true })) },
  ];
  const state = {
    mission: "005-report",
    phase: "complete",
    phaseIndex: 2,
    attempt: 1,
    fastGate: {
      cadence: "risk_or_final",
      everyNPhases: 0,
      plannedSchedule,
      plannedScheduleLine: formatPlannedFullScheduleLine(plannedSchedule, { cadence: "risk_or_final" }),
      corruptManifestWarnings: [{ file: "phase-9.json", reason: "invalid_json" }],
    },
  };
  const model = buildReportModel({ state, runs, events, phases, policy: {} });
  const report = renderReport(model, { stamp: "2026-12-27T18:10:00.000Z" });
  assert.ok(report.includes("⚠ Corrupt checkpoint manifest(s): phase-9.json (invalid_json)"), report);
  assert.ok(report.includes("fast-gate → skipped FULL (focused_phase_pass · treeDigest=111122223333)"), report);
  assert.ok(report.includes("fast-gate → FULL confirmed (risk_path · risk=**/migrations/** · treeDigest=abcdef012345)"), report);

  // Verify autopilot.mjs writes Fast-gate checkpoint risk globs and treeDigest to REPORT.md
  const autopilotSrc = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
  assert.ok(autopilotSrc.includes("Fast-gate checkpoint P${phaseNumber}"), "autopilot.mjs must log fast-gate checkpoints to REPORT.md");
  assert.ok(autopilotSrc.includes("treeDigest=${resolvedDigest}"), "autopilot.mjs must include treeDigest in REPORT.md");
  assert.ok(autopilotSrc.includes("risk=${matchedRiskGlobs.join"), "autopilot.mjs must include matchedRiskGlobs in REPORT.md");
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
