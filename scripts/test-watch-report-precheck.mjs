#!/usr/bin/env node
// Part 2 (#12): PRECHECK in WATCH-REPORT (CURRENT RUN + LIVE PROGRESS) and
// implementer re-run reason builder + START progress line rendering.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildReportModel,
  renderCurrentRun,
  renderImplementationStage,
  decodeLiveProgress,
  decodeProgressEntry,
} from "./watch-report.mjs";
import { initRun } from "./run-observability.mjs";
import { buildImplementerRerunReason } from "./finding-task-locality.mjs";

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name}: ${err?.message || err}`);
    failed += 1;
  }
}

const baseState = {
  mission: "m-precheck",
  phase: "implementing",
  step: "implement",
  phaseIndex: 0,
  attempt: 1,
};

// 1. CURRENT RUN shows running PRECHECK block like GATE
check("CURRENT RUN: running precheck_start renders PRECHECK (orchestrator) · <cmd> · RUNNING", () => {
  const model = buildReportModel({
    state: baseState,
    runs: [],
    phases: [{ number: 1, name: "Phase 1", tasks: [] }],
    policy: {},
    events: [
      {
        type: "precheck_start",
        phase: 1,
        commands: ["npm run type-check"],
        command: "npm run type-check",
        at: "2026-12-09T10:00:00Z",
      },
    ],
    now: "2026-12-09T10:00:15Z",
  });
  assert.equal(model.current?.kind, "precheck");
  const block = renderCurrentRun(model);
  assert.ok(block.includes("=== CURRENT RUN ==="), block);
  assert.ok(block.includes("PRECHECK (orchestrator) · npm run type-check · RUNNING"), block);
  assert.ok(block.includes("command:"), block);
  assert.ok(block.includes("npm run type-check"), block);
  assert.ok(block.includes("status:") && block.includes("RUNNING"), block);
});

// 2. CURRENT RUN clears once precheck finishes
check("CURRENT RUN: completed precheck is no longer current", () => {
  const model = buildReportModel({
    state: baseState,
    runs: [],
    phases: [{ number: 1, name: "Phase 1", tasks: [] }],
    policy: {},
    events: [
      { type: "precheck_start", phase: 1, commands: ["npm run type-check"], command: "npm run type-check", at: "2026-12-09T10:00:00Z" },
      { type: "precheck", phase: 1, ok: true, command: null, durationMs: 4200, at: "2026-12-09T10:00:04Z" },
    ],
    now: "2026-12-09T10:00:15Z",
  });
  assert.equal(model.current, null);
});

// 3. LIVE PROGRESS failure line combines precheck + precheck_dispatch
check("LIVE PROGRESS: PRECHECK fail merges file/error counts and dispatch targets", () => {
  const entries = decodeLiveProgress({
    events: [
      {
        type: "precheck",
        phase: 1,
        ok: false,
        command: "npm run type-check",
        durationMs: 5300,
        files: [
          { file: "apps/web/src/app/[locale]/(admin)/admin/AttentionOperationsPreview.test.tsx", errors: 3 },
          { file: "src/x.ts", errors: 2 },
        ],
        at: "2026-12-09T10:01:00Z",
      },
      {
        type: "precheck_dispatch",
        phase: 1,
        perFile: [
          {
            file: "apps/web/src/app/[locale]/(admin)/admin/AttentionOperationsPreview.test.tsx",
            taskIds: ["T103"],
            kind: "task",
          },
          {
            file: "src/x.ts",
            taskIds: [],
            kind: "unlinked",
          },
        ],
        wholePhasePass: true,
        at: "2026-12-09T10:01:01Z",
      },
    ],
    limit: 10,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].kind, "PRECHECK");
  assert.equal(
    entries[0].text,
    "PRECHECK fail · npm run type-check · 2 files, 5 errors → re-run T103 (AttentionOperationsPreview.test.tsx); unlinked → 1 whole-phase run (src/x.ts)",
  );
});

// 4. LIVE PROGRESS pass line includes duration when present
check("LIVE PROGRESS: PRECHECK pass includes duration when present and stays plain without it", () => {
  const withDur = decodeLiveProgress({
    events: [{ type: "precheck", phase: 1, ok: true, durationMs: 4200, at: "2026-12-09T10:02:00Z" }],
  });
  assert.equal(withDur[0].text, "PRECHECK pass · 4.2s");

  const withoutDur = decodeLiveProgress({
    events: [{ type: "precheck", phase: 1, ok: true, at: "2026-12-09T10:02:00Z" }],
  });
  assert.equal(withoutDur[0].text, "PRECHECK pass");
});

// 5. initRun + decodeProgressEntry propagate reason into START line
check("START progress line includes reason when provided and omits it when absent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-start-reason-"));
  try {
    initRun(dir, {
      role: "implementer",
      runId: "run-1",
      phase: "1",
      taskRef: "T103",
      attempt: "2",
      pid: 12345,
      reason: "re-run T103: precheck error in apps/web/…/AttentionOperationsPreview.test.tsx",
    });
    const status = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"));
    assert.equal(status.reason, "re-run T103: precheck error in apps/web/…/AttentionOperationsPreview.test.tsx");
    const progressLines = fs.readFileSync(path.join(dir, "progress.log"), "utf8").trim().split(/\r?\n/);
    const decoded = decodeProgressEntry(progressLines[0]);
    assert.equal(decoded.kind, "START");
    assert.ok(
      decoded.text.includes("re-run T103: precheck error in apps/web/…/AttentionOperationsPreview.test.tsx"),
      decoded.text,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const plain = decodeProgressEntry("2026-12-09T10:00:00Z START | ROLE=implementer | PHASE=1 | TASK=T103 | ATTEMPT=1 | PID=999");
  assert.equal(plain.text, "role=implementer · phase=1 · TASK=T103 · attempt=1 · pid=999");
});

// 6. Unit tests for buildImplementerRerunReason
check("reason builder: precheck error with long workspace path", () => {
  const reason = buildImplementerRerunReason({
    taskRef: "T103",
    taskId: "speckit:P1:T2:abc",
    findingRecord: {
      origin: "precheck",
      entries: [{ source: "file", taskIds: ["speckit:P1:T2:abc"] }],
    },
    findings: [
      {
        location: "apps/web/src/app/[locale]/(admin)/admin/AttentionOperationsPreview.test.tsx",
        problem: "Pre-check npm run type-check failed:\nerror TS2322",
      },
    ],
  });
  assert.equal(reason, "re-run T103: precheck error in apps/web/…/AttentionOperationsPreview.test.tsx");
});

check("reason builder: review finding F2", () => {
  const reason = buildImplementerRerunReason({
    taskRef: "T085",
    taskId: "speckit:P1:T1:def",
    findingRecord: {
      origin: "review",
      entries: [
        { source: "declared", taskIds: ["speckit:P1:T0:aaa"] },
        { source: "declared", taskIds: ["speckit:P1:T1:def"] },
      ],
    },
    findings: [
      { problem: "First issue" },
      { problem: "Second issue" },
    ],
  });
  assert.equal(reason, "re-run T085: review finding F2");
});

check("reason builder: verifier finding", () => {
  const reason = buildImplementerRerunReason({
    taskRef: "T101",
    taskId: "speckit:P1:T0:vvv",
    findingRecord: {
      origin: "verifier",
      entries: [{ source: "file", taskIds: ["speckit:P1:T0:vvv"] }],
    },
    findings: [{ location: "src/foo.ts", problem: "Runtime assertion failed" }],
  });
  assert.equal(reason, "re-run T101: verifier finding");
});

check("reason builder: whole-phase unlinked findings", () => {
  const reason = buildImplementerRerunReason({
    wholePhasePass: true,
    unlinkedCount: 2,
  });
  assert.equal(reason, "whole-phase run: 2 unlinked findings");
});

check("reason builder: overlap and initial pass (null)", () => {
  const overlap = buildImplementerRerunReason({
    taskRef: "T104",
    taskId: "id-4",
    carried: { reason: "overlap", overlap: { taskIds: ["id-3"], files: ["src/a.ts"] } },
    phaseTaskIds: ["id-3", "id-4"],
    phaseTasks: [{ id: "T103", text: "T103 fix" }, { id: "T104", text: "T104 check" }],
  });
  assert.equal(overlap, "re-run T104: overlap with T103");

  const initial = buildImplementerRerunReason({
    taskRef: "T101",
    taskId: "id-1",
    findingRecord: null,
    findings: [],
    hasRetryFeedback: false,
  });
  assert.equal(initial, null);
});

// 7. IMPLEMENTATION STAGE run table: implementers -> PRECHECK FAIL (2 files, 2 tasks) -> 2 re-run implementers -> PRECHECK PASS -> code_reviewer
check("IMPLEMENTATION STAGE: PRECHECK FAIL/PASS rows, errors sub-list, and re-run NOTE reasons", () => {
  const model = buildReportModel({
    state: {
      mission: "m-precheck-table",
      phase: "implementing",
      step: "review",
      phaseIndex: 0,
      attempt: 2,
    },
    policy: {
      continuation_allowance: 5,
    },
    phases: [
      {
        number: 1,
        name: "Phase 1",
        tasks: [
          { ref: "T100", text: "T100 dashboard links" },
          { ref: "T103", text: "T103 attention preview" },
        ],
      },
    ],
    runs: [
      {
        dirName: "01-implementer",
        role: "implementer",
        phase: 1,
        attempt: 1,
        taskRef: "T100",
        status: "completed",
        model: "gpt-5",
        sessionNumber: 1,
        started_at: "2026-12-09T10:00:00Z",
        finished_at: "2026-12-09T10:01:00Z",
        duration_ms: 60000,
      },
      {
        dirName: "02-implementer",
        role: "implementer",
        phase: 1,
        attempt: 1,
        taskRef: "T103",
        status: "completed",
        model: "gpt-5",
        sessionNumber: 1,
        started_at: "2026-12-09T10:01:05Z",
        finished_at: "2026-12-09T10:02:00Z",
        duration_ms: 55000,
      },
      {
        dirName: "03-implementer",
        role: "implementer",
        phase: 1,
        attempt: 2,
        taskRef: "T100",
        status: "completed",
        model: "gpt-5",
        sessionNumber: 1,
        reason: "re-run T100: precheck error in dashboard-links.test.ts",
        started_at: "2026-12-09T10:02:15Z",
        finished_at: "2026-12-09T10:03:00Z",
        duration_ms: 45000,
      },
      {
        dirName: "04-implementer",
        role: "implementer",
        phase: 1,
        attempt: 2,
        taskRef: "T103",
        status: "completed",
        model: "gpt-5",
        sessionNumber: 1,
        reason: "re-run T103: precheck error in apps/web/…/AttentionOperationsPreview.test.tsx",
        started_at: "2026-12-09T10:03:05Z",
        finished_at: "2026-12-09T10:04:00Z",
        duration_ms: 55000,
      },
      {
        dirName: "05-code_reviewer",
        role: "code_reviewer",
        phase: 1,
        attempt: 2,
        status: "completed",
        decision: "PASS",
        model: "gpt-5",
        started_at: "2026-12-09T10:04:15Z",
        finished_at: "2026-12-09T10:05:00Z",
        duration_ms: 45000,
      },
    ],
    events: [
      {
        type: "precheck_start",
        phase: 1,
        commands: ["npm run type-check"],
        command: "npm run type-check",
        at: "2026-12-09T10:02:05Z",
      },
      {
        type: "precheck",
        phase: 1,
        ok: false,
        command: "npm run type-check",
        durationMs: 5300,
        files: [
          {
            file: "apps/web/src/app/[locale]/dashboard-links.test.ts",
            line: 42,
            code: "TS2322",
            message: "Type 'string' is not assignable to type 'number'",
            errors: 3,
          },
          {
            file: "apps/web/src/app/[locale]/(admin)/admin/AttentionOperationsPreview.test.tsx",
            line: 17,
            code: "TS2339",
            message: "Property 'foo' does not exist",
            errors: 2,
          },
        ],
        at: "2026-12-09T10:02:10Z",
      },
      {
        type: "precheck_dispatch",
        phase: 1,
        perFile: [
          { file: "apps/web/src/app/[locale]/dashboard-links.test.ts", taskIds: ["T100"], kind: "task" },
          { file: "apps/web/src/app/[locale]/(admin)/admin/AttentionOperationsPreview.test.tsx", taskIds: ["T103"], kind: "task" },
        ],
        wholePhasePass: false,
        at: "2026-12-09T10:02:11Z",
      },
      {
        type: "precheck_start",
        phase: 1,
        commands: ["npm run type-check"],
        command: "npm run type-check",
        at: "2026-12-09T10:04:05Z",
      },
      {
        type: "precheck",
        phase: 1,
        ok: true,
        command: null,
        durationMs: 4100,
        at: "2026-12-09T10:04:09Z",
      },
    ],
    now: "2026-12-09T10:05:10Z",
  });

  const out = renderImplementationStage(model);
  const lines = out.split("\n");

  const idxImpl1 = lines.findIndex((l) => l.includes("01-implementer"));
  const idxImpl2 = lines.findIndex((l) => l.includes("02-implementer"));
  const idxPreFail = lines.findIndex((l) => l.includes("PRECHECK (orchestrator)") && l.includes("FAIL"));
  const idxErr1 = lines.findIndex((l) => l.includes("errors → 1."));
  const idxErr2 = lines.findIndex((l) => l.includes("2. apps/web/…/AttentionOperationsPreview.test.tsx:17"));
  const idxRerun1 = lines.findIndex((l) => l.includes("03-implementer"));
  const idxRerun2 = lines.findIndex((l) => l.includes("04-implementer"));
  const idxPrePass = lines.findIndex((l) => l.includes("PRECHECK (orchestrator)") && l.includes("PASS"));
  const idxReviewer = lines.findIndex((l) => l.includes("05-code_reviewer"));

  assert.ok(idxImpl1 >= 0, out);
  assert.ok(idxImpl2 > idxImpl1, out);
  assert.ok(idxPreFail > idxImpl2, out);
  assert.equal(idxErr1, idxPreFail + 1, out);
  assert.equal(idxErr2, idxErr1 + 1, out);
  assert.ok(idxRerun1 > idxErr2, out);
  assert.ok(idxRerun2 > idxRerun1, out);
  assert.ok(idxPrePass > idxRerun2, out);
  assert.ok(idxReviewer > idxPrePass, out);

  // PRECHECK FAIL row assertions
  const preFailLine = lines[idxPreFail];
  assert.ok(preFailLine.includes("T100 > T103"), preFailLine);
  assert.ok(preFailLine.includes("FAIL"), preFailLine);
  assert.ok(preFailLine.includes("00:00:05"), preFailLine);
  assert.ok(preFailLine.includes("type-check · 2 files, 5 errors → re-run T100, T103"), preFailLine);

  // errors sub-list assertions
  assert.ok(
    lines[idxErr1].includes("errors → 1. apps/web/…/dashboard-links.test.ts:42 TS2322 Type 'string' is not assignable to type 'number' (3 errors) → T100"),
    lines[idxErr1],
  );
  assert.ok(
    lines[idxErr2].includes("2. apps/web/…/AttentionOperationsPreview.test.tsx:17 TS2339 Property 'foo' does not exist (2 errors) → T103"),
    lines[idxErr2],
  );

  // Re-run implementer rows show re-run reason before session text
  assert.ok(
    lines[idxRerun1].includes("re-run: precheck error in dashboard-links.test.ts · session 1 of 6"),
    lines[idxRerun1],
  );
  assert.ok(
    lines[idxRerun2].includes("re-run: precheck error in apps/web/…/AttentionOperationsPreview.test.tsx · session 1 of 6"),
    lines[idxRerun2],
  );
  // Initial implementer rows keep plain session text
  assert.ok(!lines[idxImpl1].includes("re-run:"), lines[idxImpl1]);
  assert.ok(lines[idxImpl1].includes("session 1 of 6"), lines[idxImpl1]);

  // PRECHECK PASS row assertions
  const prePassLine = lines[idxPrePass];
  assert.ok(prePassLine.includes("T100 > T103"), prePassLine);
  assert.ok(prePassLine.includes("PASS"), prePassLine);
  assert.ok(prePassLine.includes("00:00:04"), prePassLine);
  assert.ok(prePassLine.trimEnd().endsWith("type-check"), prePassLine);
});

// 8. Running PRECHECK row shows STATUS RUNNING
check("IMPLEMENTATION STAGE: running precheck_start renders PRECHECK (orchestrator) with STATUS RUNNING", () => {
  const model = buildReportModel({
    state: baseState,
    phases: [{ number: 1, name: "Phase 1", tasks: [{ ref: "T100", text: "T100 a" }, { ref: "T103", text: "T103 b" }] }],
    runs: [
      {
        dirName: "01-implementer",
        role: "implementer",
        phase: 1,
        attempt: 1,
        taskRef: "T100",
        status: "completed",
        model: "gpt-5",
        started_at: "2026-12-09T10:00:00Z",
        finished_at: "2026-12-09T10:01:00Z",
        duration_ms: 60000,
      },
    ],
    events: [
      {
        type: "precheck_start",
        phase: 1,
        commands: ["npm run type-check"],
        command: "npm run type-check",
        at: "2026-12-09T10:01:05Z",
      },
    ],
    now: "2026-12-09T10:01:20Z",
  });
  const out = renderImplementationStage(model);
  const preLine = out.split("\n").find((l) => l.includes("PRECHECK (orchestrator)"));
  assert.ok(preLine, out);
  assert.ok(preLine.trimStart().startsWith("› PRECHECK (orchestrator)"), preLine);
  assert.ok(preLine.includes("RUNNING"), preLine);
  assert.ok(preLine.includes("T100 > T103"), preLine);
  assert.ok(preLine.includes("00:00:15"), preLine);
  assert.ok(preLine.includes("type-check · running"), preLine);
});

// 9. Unlinked precheck failure + >3 error files cap (+N more) + start->result duration fallback
check("IMPLEMENTATION STAGE: unlinked precheck shows 1 whole-phase run and caps errors sub-list at 3 + N more", () => {
  const model = buildReportModel({
    state: baseState,
    phases: [{ number: 1, name: "Phase 1", tasks: [{ ref: "T100", text: "T100 a" }] }],
    runs: [
      {
        dirName: "01-implementer",
        role: "implementer",
        phase: 1,
        attempt: 1,
        taskRef: "T100",
        status: "completed",
        model: "gpt-5",
        started_at: "2026-12-09T10:00:00Z",
        finished_at: "2026-12-09T10:01:00Z",
        duration_ms: 60000,
      },
    ],
    events: [
      { type: "precheck_start", phase: 1, command: "npm run type-check", at: "2026-12-09T10:01:05Z" },
      {
        type: "precheck",
        phase: 1,
        ok: false,
        command: "npm run type-check",
        files: [
          { file: "src/a.ts", errors: 2 },
          { file: "src/b.ts", errors: 2 },
          { file: "src/c.ts", errors: 1 },
          { file: "src/d.ts", errors: 1 },
        ],
        at: "2026-12-09T10:01:12Z",
      },
      {
        type: "precheck_dispatch",
        phase: 1,
        perFile: [
          { file: "src/a.ts", taskIds: [], kind: "unlinked" },
          { file: "src/b.ts", taskIds: [], kind: "unlinked" },
          { file: "src/c.ts", taskIds: [], kind: "unlinked" },
          { file: "src/d.ts", taskIds: [], kind: "unlinked" },
        ],
        wholePhasePass: true,
        at: "2026-12-09T10:01:13Z",
      },
    ],
    now: "2026-12-09T10:01:20Z",
  });
  const out = renderImplementationStage(model);
  const lines = out.split("\n");
  const preLine = lines.find((l) => l.includes("PRECHECK (orchestrator)"));
  assert.ok(preLine, out);
  assert.ok(preLine.includes("00:00:07"), preLine);
  assert.ok(preLine.includes("type-check · 4 files, 6 errors → 1 whole-phase run"), preLine);
  assert.ok(lines.some((l) => l.includes("errors → 1. src/a.ts (2 errors) → unlinked")), out);
  assert.ok(lines.some((l) => l.includes("2. src/b.ts (2 errors) → unlinked")), out);
  assert.ok(lines.some((l) => l.includes("3. src/c.ts (1 error) → unlinked")), out);
  assert.ok(lines.some((l) => l.trim() === "+1 more"), out);
  assert.ok(!out.includes("src/d.ts"), out);
});

// 10. Re-run reason loaded from status.json on disk via readRunExtras
check("IMPLEMENTATION STAGE: re-run reason is read from run status.json on disk", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-rerun-status-"));
  try {
    initRun(dir, {
      role: "implementer",
      runId: "02-implementer",
      phase: "1",
      taskRef: "T103",
      attempt: "2",
      pid: 12345,
      reason: "re-run T103: precheck error in dashboard-links.test.ts",
    });
    const model = buildReportModel({
      state: baseState,
      policy: { continuation_allowance: 5 },
      phases: [{ number: 1, name: "Phase 1", tasks: [{ ref: "T103", text: "T103 fix" }] }],
      runs: [
        {
          dir,
          dirName: "02-implementer",
          role: "implementer",
          phase: 1,
          attempt: 2,
          taskRef: "T103",
          status: "completed",
          model: "gpt-5",
          sessionNumber: 1,
          started_at: "2026-12-09T10:02:15Z",
          finished_at: "2026-12-09T10:03:00Z",
          duration_ms: 45000,
        },
      ],
      events: [],
      now: "2026-12-09T10:03:10Z",
    });
    const out = renderImplementationStage(model);
    assert.ok(out.includes("re-run: precheck error in dashboard-links.test.ts · session 1 of 6"), out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
