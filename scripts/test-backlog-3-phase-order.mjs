#!/usr/bin/env node
// Backlog #3 (sample mission 012): TASKS.md phases are numbered by the planner but
// run in FILE order. A prerequisite inserted between existing phases ("Phase 9"
// between Phase 5 and Phase 6) must still be reported by its OWN number/title:
//
//   Phase 9 (6/9) — Prepare create-form component fixtures
//
// while its rows stay T9.x, and the Stage line / gate ranges / `next:` line use
// that same phase's task list. In-order files keep today's `Phase 6/9` text.
// The plan check also flags phases whose numbers are not in run order.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as standalone from "../adapters/standalone.mjs";
import {
  buildReportModel,
  renderImplementationStage,
  renderPipelineState,
} from "./watch-report.mjs";
import { phaseOrderFindings } from "./verify-denylist.mjs";

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    console.error(`FAIL ${name}: ${err?.message || err}`);
    process.exitCode = 1;
  }
}

const TITLES = {
  1: "Foundation",
  2: "Second",
  3: "Third",
  4: "Fourth",
  5: "Fifth",
  6: "Create form, seeds and fixtures",
  7: "Retire the legacy scalar",
  8: "Eighth",
  9: "Prepare create-form component fixtures",
};
const COUNTS = { 1: 2, 2: 2, 3: 2, 4: 2, 5: 2, 6: 14, 7: 2, 8: 2, 9: 5 };

function tasksText(outOfOrder) {
  const order = outOfOrder ? [1, 2, 3, 4, 5, 9, 6, 7, 8] : [1, 2, 3, 4, 5, 6, 7, 8, 9];
  let text = "# Tasks\n\n";
  for (const n of order) {
    text += `## Phase ${n}: ${TITLES[n]}\n\n`;
    for (let i = 1; i <= COUNTS[n]; i += 1) text += `- [ ] **${n}.${i}** Task ${n}.${i}\n`;
    text += "\n";
  }
  return text;
}

function fixtureRepo(outOfOrder) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ap-backlog-3-"));
  const dir = path.join(repo, ".autopilot", "missions", "m3");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "TASKS.md"), tasksText(outOfOrder));
  return { repo, phases: standalone.phases(repo, "m3") };
}

function modelFor({ phases, phaseIndex, taskRef, events = [] }) {
  const position = phaseIndex + 1;
  const runs = [
    {
      id: `run-${position}`,
      role: "implementer",
      phase: String(position),
      attempt: "1",
      taskRef,
      status: "running",
      started_at: "2026-12-12T10:05:00Z",
    },
  ];
  const state = {
    mission: "m3",
    phase: "implementing",
    step: "implement",
    phaseIndex,
    attempt: 1,
    planningDetection: { framework: "standalone" },
  };
  return buildReportModel({ state, runs, events, phases, now: "2026-12-12T10:06:00Z" });
}

function gateEvents(position) {
  return [
    { type: "precheck_start", phase: position, command: "npm run type-check", at: "2026-12-12T10:01:00Z" },
    { type: "precheck", phase: position, ok: true, command: "npm run type-check", durationMs: 1000, at: "2026-12-12T10:02:00Z" },
    { type: "gate_start", phase: position, at: "2026-12-12T10:03:00Z" },
    { type: "gate_result", phase: position, ok: true, durationMs: 1000, at: "2026-12-12T10:04:00Z" },
  ];
}

function lineWith(text, fragment) {
  return text.split("\n").find((line) => line.includes(fragment));
}

// ── Out-of-order TASKS.md: the run at position 6 is heading Phase 9 ────────
const outOfOrder = fixtureRepo(true);

try {
  check("out-of-order fixture: position 6 parses as Phase 9, position 7 as Phase 6", () => {
    assert.equal(outOfOrder.phases[5].number, 9);
    assert.match(outOfOrder.phases[5].name, /Prepare create-form component fixtures/);
    assert.equal(outOfOrder.phases[6].number, 6);
    assert.match(outOfOrder.phases[6].name, /Create form, seeds and fixtures/);
  });

  check("out-of-order: report header and Stage quote Phase 9 (6/9) with its own title", () => {
    const model = modelFor({ phases: outOfOrder.phases, phaseIndex: 5, taskRef: "T9.2", events: gateEvents(6) });
    const report = renderImplementationStage(model);
    const header = lineWith(report, "— Prepare create-form component fixtures");
    assert.ok(header, report);
    assert.ok(header.startsWith("  Phase 9 (6/9) — Prepare create-form component fixtures"), header);
    const stage = lineWith(renderPipelineState(model), "Stage:");
    assert.ok(stage.includes('Phase 9 (6/9) "Prepare create-form component fixtures"'), stage);
  });

  check("out-of-order: PRECHECK and GATE rows use the Phase 9 task range T9.1 > T9.5", () => {
    const model = modelFor({ phases: outOfOrder.phases, phaseIndex: 5, taskRef: "T9.2", events: gateEvents(6) });
    const report = renderImplementationStage(model);
    const precheck = lineWith(report, "PRECHECK (orchestrator)");
    const gate = lineWith(report, "GATE (orchestrator)");
    assert.ok(precheck.includes("T9.1 > T9.5"), precheck);
    assert.ok(gate.includes("T9.1 > T9.5"), gate);
  });

  check("out-of-order: next: line looks up T9.2 in Phase 9 and names T9.3 (+2 more tasks)", () => {
    const model = modelFor({ phases: outOfOrder.phases, phaseIndex: 5, taskRef: "T9.2", events: gateEvents(6) });
    const report = renderImplementationStage(model);
    const next = lineWith(report, "next:");
    assert.equal(next.trim(), "next: T9.3 (+2 more tasks) → phase review → phase verify");
  });

  check("out-of-order: the Phase 6 heading at position 7 is Phase 6 (7/9) and next: T6.2 (+12 more tasks)", () => {
    const model = modelFor({ phases: outOfOrder.phases, phaseIndex: 6, taskRef: "T6.1" });
    const report = renderImplementationStage(model);
    const header = lineWith(report, "— Create form, seeds and fixtures");
    assert.ok(header.startsWith("  Phase 6 (7/9) — Create form, seeds and fixtures"), header);
    const next = lineWith(report, "next:");
    assert.equal(next.trim(), "next: T6.2 (+12 more tasks) → phase review → full test suite → phase verify");
  });
} finally {
  fs.rmSync(outOfOrder.repo, { recursive: true, force: true });
}

// ── In-order TASKS.md: today's text is unchanged ──────────────────────────
const inOrder = fixtureRepo(false);

try {
  check("in-order: header, Stage and gate range keep today's Phase 6/9 text", () => {
    const model = modelFor({ phases: inOrder.phases, phaseIndex: 5, taskRef: "T6.1", events: gateEvents(6) });
    const report = renderImplementationStage(model);
    const header = lineWith(report, "— Create form, seeds and fixtures");
    assert.ok(header.startsWith("  Phase 6/9 — Create form, seeds and fixtures"), header);
    assert.ok(!report.includes("Phase 6 (6/9)"), report);
    const stage = lineWith(renderPipelineState(model), "Stage:");
    assert.ok(stage.includes('Phase 6/9 "Create form, seeds and fixtures"'), stage);
    const gate = lineWith(report, "GATE (orchestrator)");
    assert.ok(gate.includes("T6.1 > T6.14"), gate);
    const next = lineWith(report, "next:");
    assert.equal(next.trim(), "next: T6.2 (+12 more tasks) → phase review → phase verify");
  });
} finally {
  fs.rmSync(inOrder.repo, { recursive: true, force: true });
}

// ── Plan check: phase numbers must increase in run order ──────────────────
check("plan check: out-of-order phase numbers are flagged", () => {
  const findings = phaseOrderFindings(tasksText(true));
  assert.equal(findings.length, 1);
  assert.equal(findings[0].location, "TASKS.md Phase 9");
  assert.equal(findings[0].problem, "Phase 9 appears before Phase 6: number phases in run order");
  assert.match(findings[0].correction, /renumber/i);
});

check("plan check: in-order phase numbers produce no finding", () => {
  assert.deepEqual(phaseOrderFindings(tasksText(false)), []);
});

check("plan check: wired into the standalone TASKS.md review gate", () => {
  const src = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("...phaseOrderFindings(standaloneTasksText)"), "phaseOrderFindings missing from standalone denied findings");
});

check("plan check: a duplicate phase number is flagged", () => {
  const text = "## Phase 1: A\n- [ ] **1.1** a\n\n## Phase 2: B\n- [ ] **2.1** b\n\n## Phase 2: C\n- [ ] **2.2** c\n";
  const findings = phaseOrderFindings(text);
  assert.equal(findings.length, 1);
  assert.match(findings[0].problem, /Phase 2 appears more than once/);
});

console.log(`\n${passed} backlog #3 phase-order checks passed`);
