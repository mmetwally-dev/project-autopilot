#!/usr/bin/env node
// Items #7 & #8: presentation-only watch-report compaction & WARN dedup tests.
// - Item #7: long RELATED GATE commands summarized via shortenGateCommand in
//   CURRENT RUN (gate/baseline/precheck) and LIVE PROGRESS (gate_start and
//   gate_progress fallback); short commands byte-identical; Events: header
//   compacted to latest 8 + (+N earlier) when > 8 rendered operator events.
// - Item #8: repeated identical WARN lines collapsed within a single run
//   with (×N) and latest timestamp BEFORE slicing to limit=10; distinct
//   warnings preserved; identical warnings across run boundaries NOT merged.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { shortenGateCommand } from "./gate-command-report.mjs";
import { progressTailForLiveProgress, renderWatchReport } from "./run-history.mjs";
import {
  buildReportModel,
  decodeLiveProgress,
  formatEventsLine,
  renderCurrentRun,
  renderPipelineState,
} from "./watch-report.mjs";

const manyFiles = Array.from(
  { length: 168 },
  (_, i) => `packages/module-${String(Math.floor(i / 10)).padStart(2, "0")}/src/features/service-${String(i).padStart(3, "0")}/handler-${i}.test.ts`
);
const longRelatedCmd = `npx vitest related --run ${manyFiles.join(" ")}`;
const shortCmd = "npx vitest run tests/unit/smoke.test.ts";
const expectedShortened = shortenGateCommand(longRelatedCmd);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("Item #7: long command sanity check (~15 KB -> compact summary)", () => {
  assert.ok(longRelatedCmd.length > 10_000, `expected >10KB command, got ${longRelatedCmd.length}`);
  assert.ok(expectedShortened.includes("168 files"), expectedShortened);
  assert.ok(expectedShortened.length < 500, expectedShortened);
  assert.equal(shortenGateCommand(shortCmd), shortCmd);
});

test("Item #7: renderCurrentRun summarizes long commands for gate, baseline, and precheck; keeps short commands identical", () => {
  for (const kind of ["gate", "baseline"]) {
    const longOut = renderCurrentRun({
      current: {
        kind,
        phase: 1,
        label: "RELATED GATE (168 files) — full confirmation pending",
        command: longRelatedCmd,
        pid: 1234,
        startedAt: "2026-12-29T10:00:00.000Z",
      },
      ownerAlive: true,
      now: "2026-12-29T10:01:00.000Z",
    });
    assert.match(longOut, new RegExp(`^command:\\s+${escapeRe(expectedShortened)}$`, "m"));
    assert.ok(!longOut.includes(manyFiles[167]), "full 168-file list must not leak into CURRENT RUN");

    const shortOut = renderCurrentRun({
      current: {
        kind,
        phase: 1,
        label: "GATE",
        command: shortCmd,
        pid: 1234,
        startedAt: "2026-12-29T10:00:00.000Z",
      },
      ownerAlive: true,
      now: "2026-12-29T10:01:00.000Z",
    });
    assert.match(shortOut, new RegExp(`^command:\\s+${escapeRe(shortCmd)}$`, "m"));
  }

  // precheck with long and short commands
  const longPrecheck = renderCurrentRun({
    current: {
      kind: "precheck",
      phase: 1,
      command: longRelatedCmd,
      commands: [longRelatedCmd],
      pid: 2345,
      startedAt: "2026-12-29T10:00:00.000Z",
    },
    ownerAlive: true,
    now: "2026-12-29T10:00:10.000Z",
  });
  assert.match(longPrecheck, new RegExp(`^command:\\s+${escapeRe(expectedShortened)}$`, "m"));
  assert.ok(longPrecheck.includes(`PRECHECK (orchestrator) · ${expectedShortened}`), longPrecheck);
  assert.ok(!longPrecheck.includes(manyFiles[167]), "full 168-file list must not leak into precheck CURRENT RUN");

  const shortPrecheck = renderCurrentRun({
    current: {
      kind: "precheck",
      phase: 1,
      command: shortCmd,
      commands: [shortCmd],
      pid: 2345,
      startedAt: "2026-12-29T10:00:00.000Z",
    },
    ownerAlive: true,
    now: "2026-12-29T10:00:10.000Z",
  });
  assert.match(shortPrecheck, new RegExp(`^command:\\s+${escapeRe(shortCmd)}$`, "m"));
  assert.ok(shortPrecheck.includes(`PRECHECK (orchestrator) · ${shortCmd}`), shortPrecheck);
});

test("Item #7: decodeLiveProgress summarizes long commands in gate_start and gate_progress fallback without mutating input", () => {
  const startEvent = {
    type: "gate_start",
    label: "RELATED GATE (168 files)",
    command: longRelatedCmd,
    at: "2026-12-29T10:00:00.000Z",
  };
  const progressEventCmdFallback = {
    type: "gate_progress",
    command: longRelatedCmd,
    at: "2026-12-29T10:00:05.000Z",
  };
  const progressEventGateCmdFallback = {
    type: "gate_progress",
    at: "2026-12-29T10:00:10.000Z",
  };

  const live = decodeLiveProgress({
    events: [startEvent, progressEventCmdFallback, progressEventGateCmdFallback],
    gateCommand: longRelatedCmd,
    limit: 10,
  });

  assert.equal(live.length, 3);
  assert.ok(live[0].text.includes(expectedShortened), live[0].text);
  assert.ok(!live[0].text.includes(manyFiles[167]), live[0].text);
  assert.ok(live[1].text.includes(expectedShortened), live[1].text);
  assert.ok(!live[1].text.includes(manyFiles[167]), live[1].text);
  assert.ok(live[2].text.includes(expectedShortened), live[2].text);
  assert.ok(!live[2].text.includes(manyFiles[167]), live[2].text);

  // Short commands stay identical
  const shortLive = decodeLiveProgress({
    events: [
      { type: "gate_start", label: "GATE", command: shortCmd, at: "2026-12-29T10:00:00.000Z" },
      { type: "gate_progress", command: shortCmd, at: "2026-12-29T10:00:05.000Z" },
    ],
    limit: 10,
  });
  assert.ok(shortLive[0].text.endsWith(shortCmd), shortLive[0].text);
  assert.ok(shortLive[1].text.endsWith(shortCmd), shortLive[1].text);

  // gate_start shortens a long commands[0] when command is null
  const commandsOnlyStart = {
    type: "gate_start",
    label: "RELATED GATE (168 files)",
    command: null,
    commands: [longRelatedCmd],
    at: "2026-12-29T10:00:15.000Z",
  };
  const commandsOnlyLive = decodeLiveProgress({
    events: [commandsOnlyStart],
    limit: 10,
  });
  assert.equal(commandsOnlyLive.length, 1);
  assert.ok(commandsOnlyLive[0].text.includes(expectedShortened), commandsOnlyLive[0].text);
  assert.ok(!commandsOnlyLive[0].text.includes(manyFiles[167]), commandsOnlyLive[0].text);
  assert.equal(commandsOnlyStart.commands[0], longRelatedCmd);

  // Original event objects are never mutated
  assert.equal(startEvent.command, longRelatedCmd);
  assert.equal(progressEventCmdFallback.command, longRelatedCmd);
});

test("Item #7: Events: header keeps <=8 events unchanged and compacts >8 to latest 8 + (+N earlier)", () => {
  assert.equal(formatEventsLine([]), null);

  const makeOpEvents = (count) =>
    Array.from({ length: count }, (_, i) => ({
      type: "operator",
      reason: "note",
      note: `event-${i + 1}`,
      at: `2026-12-29T10:${String(i).padStart(2, "0")}:00.000Z`,
    }));

  // 8 events: unchanged, no (+N earlier)
  const model8 = buildReportModel({
    state: { mission: "m-events-8", phase: "implementing", phaseIndex: 0, attempt: 1 },
    events: makeOpEvents(8),
    runs: [],
    phases: [],
    policy: {},
  });
  assert.equal(model8.operatorEvents.length, 8);
  assert.ok(!model8.eventsLine.includes("earlier"), model8.eventsLine);
  assert.ok(model8.eventsLine.startsWith("operator decision — event-1"), model8.eventsLine);
  assert.ok(model8.eventsLine.endsWith("operator decision — event-8"), model8.eventsLine);

  // 12 events: latest 8 + (+4 earlier), full operatorEvents preserved
  const model12 = buildReportModel({
    state: { mission: "m-events-12", phase: "implementing", phaseIndex: 0, attempt: 1 },
    events: makeOpEvents(12),
    runs: [],
    phases: [],
    policy: {},
  });
  assert.equal(model12.operatorEvents.length, 12);
  const parts12 = model12.eventsLine.replace(/ \(\+4 earlier\)$/, "").split(" → ");
  assert.equal(parts12.length, 8, model12.eventsLine);
  assert.equal(parts12[0], "operator decision — event-5");
  assert.equal(parts12[7], "operator decision — event-12");
  assert.ok(model12.eventsLine.endsWith("(+4 earlier)"), model12.eventsLine);

  const rendered = renderPipelineState(model12);
  assert.match(rendered, new RegExp(`^Events:\\s+${escapeRe(model12.eventsLine)}$`, "m"));
});

test("Item #8: decodeLiveProgress collapses repeated identical WARN lines within a run before limit=10", () => {
  const repeatedWarn = "Loaded only 32768 of 59676 bytes from AGENTS.md";
  const progress = [
    "2026-12-29T10:00:00Z START | ROLE=implementer | PHASE=1 | TASK=T1.1 | ATTEMPT=1 | PID=111",
    "2026-12-29T10:00:01Z ACTION | TOOL=read | src/index.ts",
    "2026-12-29T10:00:02Z ACTION | TOOL=edit | src/service.ts",
    "2026-12-29T10:00:03Z ACTION | TOOL=bash | npm test",
    ...Array.from({ length: 12 }, (_, i) =>
      `2026-12-29T10:00:${String(10 + i).padStart(2, "0")}Z WARN ${repeatedWarn}`
    ),
  ];

  const live = decodeLiveProgress({ progress, limit: 10 });
  const actions = live.filter((e) => e.kind === "read" || e.kind === "edit" || e.kind === "bash");
  assert.equal(actions.length, 3, `expected all 3 real actions preserved, got: ${JSON.stringify(live)}`);

  const warns = live.filter((e) => e.kind === "WARN");
  assert.equal(warns.length, 1, `expected 1 collapsed WARN, got: ${JSON.stringify(warns)}`);
  assert.equal(warns[0].text, `${repeatedWarn} (×12)`);
  assert.equal(warns[0].at, "2026-12-29T10:00:21Z");

  // Original progress array is never mutated
  assert.equal(progress.length, 16);
});

test("Item #8: distinct warnings stay verbatim and single warning has no count suffix", () => {
  const progress = [
    "2026-12-29T10:00:00Z START | ROLE=implementer | PHASE=1 | TASK=T1.1 | ATTEMPT=1 | PID=111",
    "2026-12-29T10:00:01Z WARN first distinct warning",
    "2026-12-29T10:00:02Z WARN second distinct warning",
    "2026-12-29T10:00:03Z WARN first distinct warning",
  ];
  const live = decodeLiveProgress({ progress, limit: 10 });
  const warns = live.filter((e) => e.kind === "WARN");
  assert.equal(warns.length, 2, JSON.stringify(warns));
  assert.deepEqual(warns[0], { at: "2026-12-29T10:00:02Z", kind: "WARN", text: "second distinct warning" });
  assert.deepEqual(warns[1], { at: "2026-12-29T10:00:03Z", kind: "WARN", text: "first distinct warning (×2)" });
});

test("Item #8: identical WARN lines across separate runs (START / PREP / GATE boundaries) are NOT merged", () => {
  const msg = "Loaded only 32768 of 59676 bytes from AGENTS.md";
  const progress = [
    "2026-12-29T10:00:00Z START | ROLE=implementer | PHASE=1 | TASK=T1.1 | ATTEMPT=1 | PID=111",
    `2026-12-29T10:00:01Z WARN ${msg}`,
    `2026-12-29T10:00:02Z WARN ${msg}`,
    "2026-12-29T10:01:00Z START | ROLE=implementer | PHASE=1 | TASK=T1.2 | ATTEMPT=1 | PID=222",
    `2026-12-29T10:01:01Z WARN ${msg}`,
    `2026-12-29T10:01:02Z WARN ${msg}`,
    `2026-12-29T10:01:03Z WARN ${msg}`,
    "2026-12-29T10:02:00Z PREP pre-run snapshot started",
    `2026-12-29T10:02:01Z WARN ${msg}`,
  ];
  const events = [
    { type: "gate_start", label: "GATE", command: shortCmd, at: "2026-12-29T10:03:00Z" },
    { type: "warn", text: msg, at: "2026-12-29T10:03:05Z" },
  ];

  const live = decodeLiveProgress({ progress, events, limit: 20 });
  const warns = live.filter((e) => e.kind === "WARN");
  assert.equal(warns.length, 4, `expected 4 separate WARN entries across 4 run scopes, got: ${JSON.stringify(warns)}`);
  assert.equal(warns[0].text, `${msg} (×2)`);
  assert.equal(warns[0].at, "2026-12-29T10:00:02Z");
  assert.equal(warns[1].text, `${msg} (×3)`);
  assert.equal(warns[1].at, "2026-12-29T10:01:03Z");
  assert.equal(warns[2].text, msg);
  assert.equal(warns[2].at, "2026-12-29T10:02:01Z");
  assert.equal(warns[3].text, msg);
  assert.equal(warns[3].at, "2026-12-29T10:03:05Z");
});

test("Item #8: gate_progress does NOT split warnings within a single gate", () => {
  const msg = "flaky network timeout";
  const events = [
    { type: "gate_start", label: "GATE", command: shortCmd, at: "2026-12-29T10:00:00Z" },
    { type: "warn", text: msg, at: "2026-12-29T10:00:05Z" },
    { type: "gate_progress", passed: 1, total: 4, failed: 0, at: "2026-12-29T10:00:10Z" },
    { type: "warn", text: msg, at: "2026-12-29T10:00:15Z" },
    { type: "gate_result", ok: true, label: "GATE", at: "2026-12-29T10:00:20Z" },
  ];
  const live = decodeLiveProgress({ events, limit: 10 });
  const warns = live.filter((e) => e.kind === "WARN");
  assert.equal(warns.length, 1, `expected warnings in one gate to collapse across gate_progress, got: ${JSON.stringify(warns)}`);
  assert.equal(warns[0].text, `${msg} (×2)`);
  assert.equal(warns[0].at, "2026-12-29T10:00:15Z");
});

test("Item #8: warnings across two baseline runs (baseline_start / baseline_result) do NOT merge", () => {
  const msg = "Loaded only 32768 of 59676 bytes from AGENTS.md";
  const events = [
    { type: "baseline_start", pid: 101, at: "2026-12-29T10:00:00Z" },
    { type: "warn", text: msg, at: "2026-12-29T10:00:05Z" },
    { type: "baseline_result", ok: true, at: "2026-12-29T10:00:10Z" },
    { type: "baseline_start", pid: 102, at: "2026-12-29T10:01:00Z" },
    { type: "warn", text: msg, at: "2026-12-29T10:01:05Z" },
    { type: "baseline_result", ok: true, at: "2026-12-29T10:01:10Z" },
  ];
  const live = decodeLiveProgress({ events, limit: 10 });
  const warns = live.filter((e) => e.kind === "WARN");
  assert.equal(warns.length, 2, `expected 2 separate WARN entries across 2 baseline runs, got: ${JSON.stringify(warns)}`);
  assert.equal(warns[0].text, msg);
  assert.equal(warns[0].at, "2026-12-29T10:00:05Z");
  assert.equal(warns[1].text, msg);
  assert.equal(warns[1].at, "2026-12-29T10:01:05Z");
});

test("Item #8: same-second mixed-source start boundary separates warnings from adjacent runs", () => {
  const t1 = "2026-12-29T10:00:01Z";
  const t2 = "2026-12-29T10:00:02Z";
  const live = decodeLiveProgress({
    progress: [`${t1} WARN same`, `${t2} WARN same`],
    events: [{ type: "start", at: t2, text: "run 2" }],
    limit: 10,
  });
  const warns = live.filter((e) => e.kind === "WARN");
  assert.equal(warns.length, 2, `expected 2 separate WARN entries, got: ${JSON.stringify(live)}`);
  assert.equal(warns[0].text, "same");
  assert.equal(warns[0].at, t1);
  assert.equal(warns[1].text, "same");
  assert.equal(warns[1].at, t2);
  const startIdx = live.findIndex((e) => e.kind === "START");
  assert.ok(startIdx > live.indexOf(warns[0]) && startIdx < live.indexOf(warns[1]), JSON.stringify(live));
});

test("Item #8: identical warnings interleaved with tool actions appear at the latest warning timestamp", () => {
  const msg = "repeated warning";
  const progress = [
    "2026-12-29T10:00:00Z START | ROLE=implementer | PHASE=1 | TASK=T1.1 | ATTEMPT=1 | PID=111",
    `2026-12-29T10:00:01Z WARN ${msg}`,
    "2026-12-29T10:00:02Z ACTION | TOOL=read | src/a.ts",
    `2026-12-29T10:00:03Z WARN ${msg}`,
    "2026-12-29T10:00:04Z ACTION | TOOL=edit | src/b.ts",
    `2026-12-29T10:00:05Z WARN ${msg}`,
  ];
  const live = decodeLiveProgress({ progress, limit: 10 });
  const warns = live.filter((e) => e.kind === "WARN");
  assert.equal(warns.length, 1, JSON.stringify(live));
  assert.equal(warns[0].text, `${msg} (×3)`);
  assert.equal(warns[0].at, "2026-12-29T10:00:05Z");
  assert.equal(live[live.length - 1].kind, "WARN", JSON.stringify(live));
  assert.equal(live[live.length - 1].at, "2026-12-29T10:00:05Z");
});

test("Item #8: renderWatchReport preserves action behind 41+ identical WARN lines and shows exact (×41) count", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-watch-item8-"));
  try {
    const mission = "m-warn-burst";
    const runDir = path.join(tmp, ".autopilot", "missions", mission, "runs", "001-implementer");
    fs.mkdirSync(runDir, { recursive: true });
    const repeatedWarn = "Loaded only 32768 of 59676 bytes from AGENTS.md";
    const lines = [
      "2026-12-29T10:00:00Z START | ROLE=implementer | PHASE=1 | TASK=T1.1 | ATTEMPT=1 | PID=111",
      "2026-12-29T10:00:01Z ACTION | TOOL=read | src/important.ts",
      ...Array.from({ length: 41 }, (_, i) =>
        `2026-12-29T10:${String(1 + Math.floor(i / 60)).padStart(2, "0")}:${String(2 + (i % 60)).padStart(2, "0")}Z WARN ${repeatedWarn}`
      ),
    ];
    const progressFile = path.join(runDir, "progress.log");
    const originalContent = lines.join("\n") + "\n";
    fs.writeFileSync(progressFile, originalContent, "utf8");
    fs.writeFileSync(
      path.join(runDir, "meta.json"),
      JSON.stringify({
        role: "implementer",
        status: "running",
        phase: 1,
        taskRef: "T1.1",
        attempt: 1,
        pid: process.pid,
        started_at: "2026-12-29T10:00:00Z",
        updated_at: "2026-12-29T10:01:42Z",
      }),
      "utf8"
    );

    fs.writeFileSync(
      path.join(tmp, ".autopilot", "state.json"),
      JSON.stringify({ mission, phase: "implementing", phaseIndex: 0, attempt: 1, missionStartedAt: "2026-12-29T10:00:00Z" }),
      "utf8"
    );
    const report = renderWatchReport(tmp, mission, {
      ownerAlive: true,
      tail: 40,
    });
    assert.ok(report.includes("src/important.ts"), `expected action before 41 warnings to survive in report:\n${report}`);
    assert.ok(report.includes(`${repeatedWarn} (×41)`), `expected exact (×41) count in report:\n${report}`);
    assert.equal(fs.readFileSync(progressFile, "utf8"), originalContent, "progress.log on disk must not be modified");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Item #7: formatEventsLine selects latest 8 events by timestamp when an older synthesized reset is appended", () => {
  const events = Array.from({ length: 9 }, (_, i) => ({
    type: "operator",
    reason: "note",
    note: `ev-${i + 1}`,
    at: `2026-12-29T10:${String(10 + i).padStart(2, "0")}:00.000Z`,
  }));
  // Append an older synthesized reset (earlier than ev-1).
  events.push({
    type: "operator",
    reason: "reset",
    scope: "global",
    at: "2026-12-29T10:00:00.000Z",
  });

  const model = buildReportModel({
    state: { mission: "m-events-ooo", phase: "implementing", phaseIndex: 0, attempt: 1 },
    events,
    runs: [],
    phases: [],
    policy: {},
  });
  assert.equal(model.operatorEvents.length, 10, "model.operatorEvents must retain all 10 events");
  const parts = model.eventsLine.replace(/ \(\+2 earlier\)$/, "").split(" → ");
  assert.equal(parts.length, 8, model.eventsLine);
  assert.equal(parts[0], "operator decision — ev-2");
  assert.equal(parts[7], "operator decision — ev-9");
  assert.ok(!model.eventsLine.includes("reset"), `older appended reset should not displace newer events: ${model.eventsLine}`);
  assert.ok(model.eventsLine.endsWith("(+2 earlier)"), model.eventsLine);
});

test("Item #8 (P1): renderWatchReport preserves action behind 41 identical ACTIVITY provider warning lines and shows (×41)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-watch-item8-p1-"));
  try {
    const mission = "m-activity-warn-burst";
    const runDir = path.join(tmp, ".autopilot", "missions", mission, "runs", "001-implementer");
    fs.mkdirSync(runDir, { recursive: true });
    const warnMsg = "upstream rate limit";
    const lines = [
      "2026-12-29T10:00:00Z START | ROLE=implementer | PHASE=1 | TASK=T1.1 | ATTEMPT=1 | PID=111",
      "2026-12-29T10:00:01Z ACTION | TOOL=read | src/important.ts",
      ...Array.from({ length: 41 }, (_, i) => {
        const ts = `2026-12-29T10:${String(1 + Math.floor(i / 60)).padStart(2, "0")}:${String(2 + (i % 60)).padStart(2, "0")}Z`;
        return `${ts} ACTIVITY | STREAM=stdout | LAST={"type":"error","message":"${warnMsg}"}`;
      }),
    ];
    fs.writeFileSync(path.join(runDir, "progress.log"), lines.join("\n") + "\n", "utf8");
    fs.writeFileSync(
      path.join(runDir, "meta.json"),
      JSON.stringify({
        role: "implementer",
        status: "running",
        phase: 1,
        taskRef: "T1.1",
        attempt: 1,
        pid: process.pid,
        started_at: "2026-12-29T10:00:00Z",
        updated_at: "2026-12-29T10:01:42Z",
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmp, ".autopilot", "state.json"),
      JSON.stringify({ mission, phase: "implementing", phaseIndex: 0, attempt: 1, missionStartedAt: "2026-12-29T10:00:00Z" }),
      "utf8"
    );
    const report = renderWatchReport(tmp, mission, { ownerAlive: true, tail: 40 });
    assert.ok(report.includes("src/important.ts"), `expected action before 41 ACTIVITY warnings to survive:\n${report}`);
    assert.ok(report.includes(`⚠ ${warnMsg} (×41)`), `expected exact (×41) count for ACTIVITY warning:\n${report}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Item #8 (P2): renderWatchReport retains earlier identical WARN across 40 intervening actions and renders same (×2)", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-watch-item8-p2-scan-"));
  try {
    const mission = "m-warn-span";
    const runDir = path.join(tmp, ".autopilot", "missions", mission, "runs", "001-implementer");
    fs.mkdirSync(runDir, { recursive: true });
    const lines = [
      "2026-12-29T10:00:00Z START | ROLE=implementer | PHASE=1 | TASK=T1.1 | ATTEMPT=1 | PID=111",
      "2026-12-29T10:00:01Z WARN same",
      ...Array.from({ length: 40 }, (_, i) => {
        const ts = `2026-12-29T10:${String(Math.floor((i + 2) / 60)).padStart(2, "0")}:${String((i + 2) % 60).padStart(2, "0")}Z`;
        return `${ts} ACTION | TOOL=read | src/file-${String(i + 1).padStart(2, "0")}.ts`;
      }),
      "2026-12-29T10:01:00Z WARN same",
    ];
    fs.writeFileSync(path.join(runDir, "progress.log"), lines.join("\n") + "\n", "utf8");
    fs.writeFileSync(
      path.join(runDir, "meta.json"),
      JSON.stringify({
        role: "implementer",
        status: "running",
        phase: 1,
        taskRef: "T1.1",
        attempt: 1,
        pid: process.pid,
        started_at: "2026-12-29T10:00:00Z",
        updated_at: "2026-12-29T10:01:00Z",
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmp, ".autopilot", "state.json"),
      JSON.stringify({ mission, phase: "implementing", phaseIndex: 0, attempt: 1, missionStartedAt: "2026-12-29T10:00:00Z" }),
      "utf8"
    );
    const report = renderWatchReport(tmp, mission, { ownerAlive: true, tail: 40 });
    assert.ok(report.includes("same (×2)"), `expected earlier WARN same to be retained and counted as (×2):\n${report}`);
    assert.ok(report.includes("src/file-40.ts"), `expected latest action to survive:\n${report}`);
    assert.ok(report.includes("src/file-32.ts"), `expected recent actions to survive:\n${report}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Item #8 (P2): two same-second baseline_start -> warn -> baseline_result sequences in events stay separate", () => {
  const t = "2026-12-29T10:00:05Z";
  const events = [
    { type: "baseline_start", pid: 201, at: t },
    { type: "warn", text: "same baseline warning", at: t },
    { type: "baseline_result", ok: true, at: t },
    { type: "baseline_start", pid: 202, at: t },
    { type: "warn", text: "same baseline warning", at: t },
    { type: "baseline_result", ok: true, at: t },
  ];
  const live = decodeLiveProgress({ events, limit: 10 });
  const warns = live.filter((e) => e.kind === "WARN");
  assert.equal(warns.length, 2, `expected 2 separate WARN entries for same-second baseline runs, got: ${JSON.stringify(live)}`);
  assert.equal(warns[0].text, "same baseline warning");
  assert.equal(warns[1].text, "same baseline warning");
});

test("Item #7 (P3): formatEventsLine handles maxVisible: 0 without returning all events", () => {
  const events = [
    { text: "op-1", at: "2026-12-29T10:00:00Z" },
    { text: "op-2", at: "2026-12-29T10:01:00Z" },
    { text: "op-3", at: "2026-12-29T10:02:00Z" },
  ];
  assert.equal(formatEventsLine(events, { maxVisible: 0 }), "(+3 earlier)");
  assert.equal(formatEventsLine([], { maxVisible: 0 }), null);
});

test("Item #8 (P2): object-valued error in ACTIVITY at line 41+ from end does not discard progress feed", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-watch-item8-p2-obj-err-"));
  try {
    const mission = "m-activity-obj-error";
    const runDir = path.join(tmp, ".autopilot", "missions", mission, "runs", "001-implementer");
    fs.mkdirSync(runDir, { recursive: true });
    const lines = [
      "2026-12-29T10:00:00Z START | ROLE=implementer | PHASE=1 | TASK=T1.1 | ATTEMPT=1 | PID=111",
      '2026-12-29T10:00:01Z ACTIVITY | STREAM=stdout | LAST={"type":"error","error":{"message":"boom"}}',
      ...Array.from({ length: 5 }, (_, i) =>
        `2026-12-29T10:00:${String(2 + i).padStart(2, "0")}Z ACTION | TOOL=read | src/file-${String(i + 1).padStart(2, "0")}.ts`
      ),
      ...Array.from({ length: 36 }, (_, i) =>
        `2026-12-29T10:01:${String(i).padStart(2, "0")}Z WARN repeated notice`
      ),
    ];
    fs.writeFileSync(path.join(runDir, "progress.log"), lines.join("\n") + "\n", "utf8");
    fs.writeFileSync(
      path.join(runDir, "meta.json"),
      JSON.stringify({
        role: "implementer",
        status: "running",
        phase: 1,
        taskRef: "T1.1",
        attempt: 1,
        pid: process.pid,
        started_at: "2026-12-29T10:00:00Z",
        updated_at: "2026-12-29T10:01:35Z",
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmp, ".autopilot", "state.json"),
      JSON.stringify({ mission, phase: "implementing", phaseIndex: 0, attempt: 1, missionStartedAt: "2026-12-29T10:00:00Z" }),
      "utf8"
    );
    const report = renderWatchReport(tmp, mission, { ownerAlive: true, tail: 40 });
    assert.ok(report.includes("⚠ boom"), `expected object-valued error warning to render cleanly:\n${report}`);
    assert.ok(report.includes("src/file-05.ts"), `expected action to survive:\n${report}`);
    assert.ok(report.includes("repeated notice (×36)"), `expected collapsed warning to survive:\n${report}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Item #8 (P2): mixed-source equal-timestamp event before START separates adjacent same warnings", () => {
  const t1 = "2026-12-29T10:00:01Z";
  const t2 = "2026-12-29T10:00:02Z";
  const live = decodeLiveProgress({
    progress: [`${t1} WARN same`, `${t2} WARN same`],
    events: [
      { type: "warn", at: t2, text: "unrelated" },
      { type: "start", at: t2, text: "run 2" },
    ],
    limit: 10,
  });
  const unrelatedIdx = live.findIndex((e) => e.kind === "WARN" && e.text === "unrelated");
  const startIdx = live.findIndex((e) => e.kind === "START" && e.text === "run 2");
  const sameWarns = live.filter((e) => e.kind === "WARN" && e.text === "same");
  assert.equal(sameWarns.length, 2, `expected both same warnings separate (not same (×2)), got: ${JSON.stringify(live)}`);
  assert.ok(!live.some((e) => e.text.includes("same (×2)")), `must not collapse across START: ${JSON.stringify(live)}`);
  assert.ok(unrelatedIdx >= 0 && startIdx > unrelatedIdx, `expected unrelated before run 2 START, got: ${JSON.stringify(live)}`);
  assert.ok(startIdx > live.indexOf(sameWarns[0]) && startIdx < live.indexOf(sameWarns[1]), JSON.stringify(live));
});

test("Item #8 (P2): malformed ACTIVITY payload LAST={\"type\":{\"toString\":null}} is ignored without crashing buildReportModel or renderWatchReport", () => {
  const progress = [
    "2026-12-29T10:00:00Z START | ROLE=implementer | PHASE=1 | TASK=T1.1 | ATTEMPT=1 | PID=111",
    "2026-12-29T10:00:01Z ACTION | TOOL=read | src/before.ts",
    '2026-12-29T10:00:02Z ACTIVITY | STREAM=stdout | LAST={"type":{"toString":null}}',
    "2026-12-29T10:00:03Z ACTION | TOOL=edit | src/after.ts",
  ];

  // Short-tail buildReportModel path (bypasses progressTailForLiveProgress loop)
  const model = buildReportModel({
    state: { mission: "m-malformed-activity", phase: "implementing", phaseIndex: 0, attempt: 1 },
    events: [],
    runs: [],
    phases: [],
    policy: {},
    progress,
  });
  assert.ok(model.liveProgress.some((e) => e.text === "src/before.ts"), JSON.stringify(model.liveProgress));
  assert.ok(model.liveProgress.some((e) => e.text === "src/after.ts"), JSON.stringify(model.liveProgress));

  // renderWatchReport path
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-watch-item8-p2-malformed-"));
  try {
    const mission = "m-malformed-activity";
    const runDir = path.join(tmp, ".autopilot", "missions", mission, "runs", "001-implementer");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "progress.log"), progress.join("\n") + "\n", "utf8");
    fs.writeFileSync(
      path.join(runDir, "meta.json"),
      JSON.stringify({
        role: "implementer",
        status: "running",
        phase: 1,
        taskRef: "T1.1",
        attempt: 1,
        pid: process.pid,
        started_at: "2026-12-29T10:00:00Z",
        updated_at: "2026-12-29T10:00:03Z",
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmp, ".autopilot", "state.json"),
      JSON.stringify({ mission, phase: "implementing", phaseIndex: 0, attempt: 1, missionStartedAt: "2026-12-29T10:00:00Z" }),
      "utf8"
    );
    const report = renderWatchReport(tmp, mission, { ownerAlive: true, tail: 40 });
    assert.ok(report.includes("src/before.ts"), `expected action before malformed ACTIVITY to render:\n${report}`);
    assert.ok(report.includes("src/after.ts"), `expected action after malformed ACTIVITY to render:\n${report}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Item #8 (P2): dropped/malformed ACTIVITY rows do not consume a tail slot in progressTailForLiveProgress", () => {
  const progress = [
    "2026-12-29T10:00:01Z ACTION | TOOL=read | src/before.ts",
    '2026-12-29T10:00:02Z ACTIVITY | STREAM=stdout | LAST={"type":{"toString":null}}',
    "2026-12-29T10:00:03Z WARN repeated",
    "2026-12-29T10:00:04Z WARN repeated",
    "2026-12-29T10:00:05Z ACTION | TOOL=edit | src/after.ts",
  ];

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-watch-item8-p2-drop-slot-"));
  try {
    const mission = "m-malformed-slot";
    const runDir = path.join(tmp, ".autopilot", "missions", mission, "runs", "001-implementer");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "progress.log"), progress.join("\n") + "\n", "utf8");
    fs.writeFileSync(
      path.join(runDir, "meta.json"),
      JSON.stringify({
        role: "implementer",
        status: "running",
        phase: 1,
        taskRef: "T1.1",
        attempt: 1,
        pid: process.pid,
        started_at: "2026-12-29T10:00:01Z",
        updated_at: "2026-12-29T10:00:05Z",
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmp, ".autopilot", "state.json"),
      JSON.stringify({ mission, phase: "implementing", phaseIndex: 0, attempt: 1, missionStartedAt: "2026-12-29T10:00:01Z" }),
      "utf8"
    );

    const tailLines = progressTailForLiveProgress(runDir, 3);
    const live = decodeLiveProgress({ progress: tailLines, limit: 10 });
    assert.ok(live.some((e) => e.text === "src/before.ts"), `expected src/before.ts preserved: ${JSON.stringify(live)}`);
    assert.ok(live.some((e) => e.kind === "WARN" && e.text === "repeated (×2)"), `expected repeated (×2) preserved: ${JSON.stringify(live)}`);
    assert.ok(live.some((e) => e.text === "src/after.ts"), `expected src/after.ts preserved: ${JSON.stringify(live)}`);

    const report = renderWatchReport(tmp, mission, { ownerAlive: true, tail: 3 });
    assert.ok(report.includes("src/before.ts"), `expected src/before.ts in report:\n${report}`);
    assert.ok(report.includes("repeated (×2)"), `expected repeated (×2) in report:\n${report}`);
    assert.ok(report.includes("src/after.ts"), `expected src/after.ts in report:\n${report}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
