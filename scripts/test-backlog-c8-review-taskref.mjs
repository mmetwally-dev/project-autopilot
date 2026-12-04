#!/usr/bin/env node
import assert from "node:assert/strict";
import {
  stripTaskRoleSuffix,
  runRef,
  normalizeRunTaskRef,
  taskRange,
  detectCurrent,
  renderCurrentRun,
  decodeProgressEntry,
  decodeLiveProgress,
  buildReportModel,
  renderReport,
} from "./watch-report.mjs";

// Helper to extract the TASK column cell value for a given row in the rendered table
function getTaskCell(rendered, rowIdentifier) {
  const lines = rendered.split("\n");
  const header = lines.find((l) => l.trim().startsWith("ROLE") && l.includes("TASK") && l.includes("STATUS"));
  assert.ok(header, "Table header with ROLE, TASK, and STATUS must exist");
  const taskStart = header.indexOf("TASK");
  const statusStart = header.indexOf("STATUS");
  assert.ok(taskStart >= 0 && statusStart > taskStart, "Valid column offsets for TASK and STATUS");
  const line = lines.find((l) => l.includes(rowIdentifier));
  assert.ok(line, `Row containing ${rowIdentifier} must exist in rendered output`);
  return line.slice(taskStart, statusStart - 2).trim();
}

// 1. stripTaskRoleSuffix helper tests
assert.equal(stripTaskRoleSuffix("T001 > T008:code_reviewer"), "T001 > T008");
assert.equal(stripTaskRoleSuffix("T001 > T008:verifier"), "T001 > T008");
assert.equal(stripTaskRoleSuffix("T002"), "T002");
assert.equal(stripTaskRoleSuffix("scope:123"), "scope:123");
assert.equal(stripTaskRoleSuffix("speckit:P1:T2:abc"), "speckit:P1:T2:abc");
assert.equal(stripTaskRoleSuffix(""), "");
assert.equal(stripTaskRoleSuffix(null), null);

// 2. runRef helper tests
assert.equal(runRef({ role: "code_reviewer", taskRef: "T001 > T008:code_reviewer" }), "T001 > T008");
assert.equal(runRef({ role: "verifier", taskRef: "T001 > T008:verifier" }), "T001 > T008");
assert.equal(runRef({ role: "implementer", taskRef: "T002" }), "T002");
assert.equal(runRef({ role: "implementer", taskRef: "scope:123" }), "scope:123");

// 3. normalizeRunTaskRef & taskRange tests
const allPhaseRefs = ["T001", "T002", "T003", "T004", "T005", "T006", "T007", "T008"];
assert.equal(normalizeRunTaskRef("T001 > T008:code_reviewer", allPhaseRefs), "T001 > T008");
assert.equal(normalizeRunTaskRef("T001 > T008:verifier", allPhaseRefs), "T001 > T008");
assert.equal(normalizeRunTaskRef("T002", allPhaseRefs), "T002");
assert.equal(normalizeRunTaskRef("scope:123", allPhaseRefs), "scope:123");
assert.equal(taskRange(["T001", "T008:verifier"]), "T001 > T008");

// 4. TASK cell rendering in report table:
//    - a run record with taskRef "T001 > T008:code_reviewer" -> TASK cell "T001 > T008"
//    - ":verifier" likewise -> TASK cell "T001 > T008"
//    - a plain "T002" unchanged -> TASK cell "T002"
//    - a ref that merely contains ":" elsewhere unchanged -> TASK cell "scope:123"
{
  const state = {
    mission: "010-feature",
    phase: "implementing",
    step: "code_review",
    phaseIndex: 0,
  };

  const runs = [
    {
      id: "run-rev",
      dirName: "01-code_reviewer",
      role: "code_reviewer",
      status: "completed",
      phase: "1",
      taskRef: "T001 > T008:code_reviewer",
      attempt: 1,
      started_at: "2026-11-28T10:00:00.000Z",
      duration_ms: 12000,
    },
    {
      id: "run-ver",
      dirName: "02-verifier",
      role: "verifier",
      status: "completed",
      phase: "1",
      taskRef: "T001 > T008:verifier",
      attempt: 1,
      started_at: "2026-11-28T10:01:00.000Z",
      duration_ms: 8000,
    },
    {
      id: "run-impl",
      dirName: "03-implementer",
      role: "implementer",
      status: "completed",
      phase: "1",
      taskRef: "T002",
      attempt: 1,
      started_at: "2026-11-28T10:02:00.000Z",
      duration_ms: 15000,
    },
    {
      id: "run-colon",
      dirName: "04-implementer",
      role: "implementer",
      status: "completed",
      phase: "1",
      taskRef: "scope:123",
      attempt: 1,
      started_at: "2026-11-28T10:03:00.000Z",
      duration_ms: 5000,
    },
  ];

  const phases = [
    {
      number: 1,
      name: "Phase 1",
      tasks: allPhaseRefs.map((ref) => ({ id: ref, text: `${ref} description` })),
      done: false,
    },
  ];

  const model = buildReportModel({ state, runs, events: [], phases, policy: {} });
  const rendered = renderReport(model);

  // Assert TASK cell values for each run
  assert.equal(getTaskCell(rendered, "01-code_reviewer"), "T001 > T008");
  assert.equal(getTaskCell(rendered, "02-verifier"), "T001 > T008");
  assert.equal(getTaskCell(rendered, "03-implementer"), "T002");
  assert.equal(getTaskCell(rendered, "04-implementer"), "scope:123");

  // Verify task grouping in the built model
  assert.ok(model.phases && model.phases.length > 0);
  const phase1 = model.phases[0];
  const attempt1 = phase1.attempts[0];
  assert.ok(attempt1.tasks.some((g) => g.taskRef === "T001 > T008"));
  assert.ok(!attempt1.tasks.some((g) => String(g.taskRef).includes(":code_reviewer")));
  assert.ok(!attempt1.tasks.some((g) => String(g.taskRef).includes(":verifier")));
}

// 5. CURRENT RUN "task" line rendering
{
  const runningReviewRun = {
    id: "run-active-rev",
    dirName: "05-code_reviewer",
    role: "code_reviewer",
    status: "running",
    phase: "1",
    taskRef: "T001 > T008:code_reviewer",
    attempt: 1,
    started_at: "2026-11-28T10:10:00.000Z",
  };

  const currentRev = detectCurrent({ runs: [runningReviewRun], status: "RUNNING" });
  assert.ok(currentRev !== null);
  assert.equal(currentRev.taskRef, "T001 > T008");

  const revText = renderCurrentRun({ current: currentRev, status: "RUNNING" });
  assert.ok(revText.includes("task T001 > T008"));
  assert.ok(!revText.includes(":code_reviewer"));

  const runningVerifyRun = {
    id: "run-active-ver",
    dirName: "06-verifier",
    role: "verifier",
    status: "running",
    phase: "1",
    taskRef: "T001 > T008:verifier",
    attempt: 1,
    started_at: "2026-11-28T10:12:00.000Z",
  };

  const currentVer = detectCurrent({ runs: [runningVerifyRun], status: "RUNNING" });
  assert.ok(currentVer !== null);
  assert.equal(currentVer.taskRef, "T001 > T008");

  const verText = renderCurrentRun({ current: currentVer, status: "RUNNING" });
  assert.ok(verText.includes("task T001 > T008"));
  assert.ok(!verText.includes(":verifier"));
}

// 6. Live-log START progress line and start/prep watch events strip role suffix
{
  const startEntry = decodeProgressEntry(
    "2026-11-28T10:15:00.000Z START | ROLE=verifier | PHASE=2 | TASK=T009 > T013:verifier | ATTEMPT=1 | PID=12345",
  );
  assert.ok(startEntry !== null);
  assert.equal(startEntry.kind, "START");
  assert.ok(startEntry.text.includes("TASK=T009 > T013"));
  assert.ok(!startEntry.text.includes(":verifier"));

  const live = decodeLiveProgress({
    events: [
      {
        at: "2026-11-28T10:16:00.000Z",
        type: "prep",
        role: "code_reviewer",
        phase: "2",
        taskRef: "T009 > T013:code_reviewer",
        attempt: 1,
      },
      {
        at: "2026-11-28T10:16:05.000Z",
        type: "start",
        role: "verifier",
        phase: "2",
        taskRef: "T009 > T013:verifier",
        attempt: 1,
        pid: 54321,
      },
    ],
  });
  assert.equal(live.length, 2);
  assert.equal(live[0].kind, "PREP");
  assert.ok(live[0].text.includes("TASK=T009 > T013"));
  assert.ok(!live[0].text.includes(":code_reviewer"));
  assert.equal(live[1].kind, "START");
  assert.ok(live[1].text.includes("TASK=T009 > T013"));
  assert.ok(!live[1].text.includes(":verifier"));
}

console.log("PASS test-backlog-c8-review-taskref");
