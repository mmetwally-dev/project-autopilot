#!/usr/bin/env node
// Backlog Open #5: QUICK RE-CHECK visibility in WATCH-REPORT.md.
// Covers:
// 1. Chronological phase attempt timeline order:
//    512-implementer -> RECHECK (orchestrator) FAIL -> 513-implementer -> QUICK RE-CHECK PASS -> reviewer/gate.
// 2. Duration, selected/failed file counts, log path link, and "returned to implementer" on FAIL.
// 3. Clear distinction from required FULL/RELATED gate (never "FULL CONFIRMATION PASS" or "GATE PASS";
//    next: line keeps required gate pending after quick re-check PASS).
// 4. Live CURRENT RUN while gate_quick_recheck_start is in progress + LIVE PROGRESS entries + ownerAlive=false interruption.
// 5. Backward compatibility with legacy minimal gate_quick_recheck events ({ type, phase, ok, commands, failedCommands }).
// 6. Shared renderer parity for standalone and SpecKit missions via writeWatchReportFile.
// 7. Real runGateQuickRecheckForTests emits gate_quick_recheck_start + enriched gate_quick_recheck and flushes WATCH-REPORT.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildQuickRecheckEntries,
  buildReportModel,
  decodeLiveProgress,
  nextStepsLine,
  quickRecheckRow,
  renderCurrentRun,
  renderImplementationStage,
  renderLiveProgress,
  renderReport,
} from "./watch-report.mjs";
import { renderWatchReport, writeWatchReportFile } from "./run-history.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const tempDirs = new Set();
process.on("exit", () => {
  for (const d of tempDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

function makeRun(overrides = {}) {
  return {
    role: "implementer",
    phase: "1",
    attempt: "1",
    taskRef: "T1.1",
    status: "completed",
    resolvedModel: "gpt-5",
    started_at: "2026-12-28T10:00:00.000Z",
    finished_at: "2026-12-28T10:01:00.000Z",
    durationMs: 60000,
    usage: { priceWeighted: 50000 },
    ...overrides,
  };
}

// 1. Chronological timeline: 512-implementer -> QUICK RE-CHECK FAIL -> 513-implementer -> QUICK RE-CHECK PASS
test("1. timeline renders 512-implementer -> QUICK RE-CHECK FAIL -> 513-implementer -> QUICK RE-CHECK PASS with counts, duration, log link, and distinct status", () => {
  const events = [
    {
      type: "gate_quick_recheck_start",
      phase: 1,
      pid: 4242,
      commands: ["npx vitest run tests/a.test.ts tests/b.test.ts"],
      command: "npx vitest run tests/a.test.ts tests/b.test.ts",
      selectedFileCount: 19,
      logFile: ".autopilot/gates/quick-recheck-1735380000-0.log",
      at: "2026-12-28T10:01:10.000Z",
    },
    {
      type: "gate_quick_recheck",
      phase: 1,
      ok: false,
      commands: ["npx vitest run tests/a.test.ts tests/b.test.ts"],
      failedCommands: ["npx vitest run tests/a.test.ts tests/b.test.ts"],
      durationMs: 14000,
      selectedFileCount: 19,
      failedFileCount: 4,
      passedFileCount: 15,
      logFile: ".autopilot/gates/quick-recheck-1735380000-0.log",
      at: "2026-12-28T10:01:24.000Z",
    },
    {
      type: "gate_quick_recheck_start",
      phase: 1,
      pid: 4242,
      commands: ["npx vitest run tests/fail-1.test.ts"],
      command: "npx vitest run tests/fail-1.test.ts",
      selectedFileCount: 4,
      logFile: ".autopilot/gates/quick-recheck-1735380200-0.log",
      at: "2026-12-28T10:03:00.000Z",
    },
    {
      type: "gate_quick_recheck",
      phase: 1,
      ok: true,
      commands: ["npx vitest run tests/fail-1.test.ts"],
      durationMs: 8000,
      selectedFileCount: 4,
      failedFileCount: 0,
      passedFileCount: 4,
      logFile: ".autopilot/gates/quick-recheck-1735380200-0.log",
      at: "2026-12-28T10:03:08.000Z",
    },
  ];

  const runs = [
    makeRun({
      id: "512-implementer-aaaaaaaa",
      dirName: "512-implementer-aaaaaaaa",
      taskRef: "T1.1",
      started_at: "2026-12-28T10:00:00.000Z",
      finished_at: "2026-12-28T10:01:00.000Z",
    }),
    makeRun({
      id: "513-implementer-bbbbbbbb",
      dirName: "513-implementer-bbbbbbbb",
      taskRef: "T1.2",
      started_at: "2026-12-28T10:01:30.000Z",
      finished_at: "2026-12-28T10:02:50.000Z",
    }),
    makeRun({
      id: "514-code_reviewer-cccccccc",
      dirName: "514-code_reviewer-cccccccc",
      role: "code_reviewer",
      taskRef: null,
      decision: "PASS",
      started_at: "2026-12-28T10:03:15.000Z",
      finished_at: "2026-12-28T10:04:00.000Z",
    }),
  ];

  const model = buildReportModel({
    state: { mission: "017-test", phase: "implementing", step: "review", phaseIndex: 0, attempt: 1 },
    runs,
    phases: [{ number: 1, name: "Phase 1 — Core", done: false, tasks: [{ ref: "T1.1", text: "T1.1 Fix" }, { ref: "T1.2", text: "T1.2 Verify" }] }],
    events,
    policy: { continuation_allowance: 5 },
    now: "2026-12-28T10:04:10.000Z",
  });

  const impl = renderImplementationStage(model);
  const lines = impl.split("\n");
  const idx512 = lines.findIndex((l) => l.includes("512-implementer"));
  const idxFail = lines.findIndex((l) => l.includes("RECHECK (orchestrator)") && l.includes("FAIL"));
  const idx513 = lines.findIndex((l) => l.includes("513-implementer"));
  const idxPass = lines.findIndex((l) => l.includes("RECHECK (orchestrator)") && l.includes("PASS"));
  const idxRev = lines.findIndex((l) => l.includes("514-code_reviewer"));

  assert.ok(idx512 >= 0, impl);
  assert.ok(idxFail > idx512, `FAIL quick re-check must follow 512-implementer:\n${impl}`);
  assert.ok(idx513 > idxFail, `513-implementer must follow FAIL quick re-check:\n${impl}`);
  assert.ok(idxPass > idx513, `PASS quick re-check must follow 513-implementer:\n${impl}`);
  assert.ok(idxRev > idxPass, `code_reviewer must follow PASS quick re-check:\n${impl}`);

  const failLine = lines[idxFail];
  assert.ok(failLine.includes("00:00:14"), failLine);
  assert.ok(failLine.includes("4 failed / 15 passed (19 selected)"), failLine);
  assert.ok(failLine.includes("returned to implementer"), failLine);
  assert.ok(failLine.includes("[.autopilot/gates/quick-recheck-1735380000-0.log](.autopilot/gates/quick-recheck-1735380000-0.log)"), failLine);
  assert.ok(!/FULL CONFIRMATION|GATE PASS/.test(failLine), failLine);

  const passLine = lines[idxPass];
  assert.ok(passLine.includes("00:00:08"), passLine);
  assert.ok(passLine.includes("4 passed / 0 failed (4 selected)"), passLine);
  assert.ok(passLine.includes("subset check only"), passLine);
  assert.ok(passLine.includes("[.autopilot/gates/quick-recheck-1735380200-0.log](.autopilot/gates/quick-recheck-1735380200-0.log)"), passLine);
  assert.ok(!/FULL CONFIRMATION|GATE PASS/.test(passLine), passLine);

  // Quick re-check PASS does NOT satisfy the required phase gate in next: line
  const phase = model.phases[0];
  const attempt = phase.attempts[0];
  const runningModel = {
    ...model,
    stage: "IMPLEMENTATION",
    phaseNumber: 1,
    current: { kind: "run", role: "code_reviewer" },
  };
  const next = nextStepsLine(runningModel, phase, attempt);
  assert.ok(next && next.includes("full test suite"), `expected required gate still pending in next line, got: ${next}`);

  // LIVE PROGRESS entries include both start and result events clearly
  const live = decodeLiveProgress({ events, limit: 10 });
  const recheckLive = live.filter((e) => e.kind === "RECHECK");
  assert.equal(recheckLive.length, 4);
  assert.ok(recheckLive[0].text.includes("orchestrator started quick re-check (19 files)"), recheckLive[0].text);
  assert.ok(recheckLive[1].text.includes("QUICK RE-CHECK fail · 4 failed / 15 passed (19 selected) · 14s · returned to implementer"), recheckLive[1].text);
  assert.ok(recheckLive[1].text.includes(".autopilot/gates/quick-recheck-1735380000-0.log"), recheckLive[1].text);
  assert.ok(recheckLive[3].text.includes("QUICK RE-CHECK pass · 4/4 passed · 8s"), recheckLive[3].text);
  for (const item of recheckLive) {
    assert.ok(!/FULL CONFIRMATION|GATE PASS/.test(item.text), item.text);
  }
});

// 2. Live CURRENT RUN while quick re-check is running + interrupted when ownerAlive=false
test("2. CURRENT RUN renders running QUICK RE-CHECK and marks phase IN_PROGRESS", () => {
  const events = [
    {
      type: "gate_quick_recheck_start",
      phase: 1,
      pid: 99999,
      commands: ["npx vitest run tests/a.test.ts tests/b.test.ts"],
      command: "npx vitest run tests/a.test.ts tests/b.test.ts",
      selectedFileCount: 19,
      logFile: ".autopilot/gates/quick-recheck-1735380000-0.log",
      at: "2026-12-28T10:01:10.000Z",
    },
  ];
  const runs = [
    makeRun({
      id: "512-implementer-aaaaaaaa",
      dirName: "512-implementer-aaaaaaaa",
      taskRef: "T1.1",
      started_at: "2026-12-28T10:00:00.000Z",
      finished_at: "2026-12-28T10:01:00.000Z",
    }),
  ];
  const model = buildReportModel({
    state: { mission: "017-live", phase: "implementing", step: "implement", phaseIndex: 0, attempt: 1 },
    runs,
    phases: [{ number: 1, name: "Phase 1", done: false, tasks: [{ ref: "T1.1", text: "T1.1 Fix" }] }],
    events,
    ownerAlive: true,
    now: "2026-12-28T10:01:22.000Z",
  });

  assert.equal(model.status, "RUNNING");
  assert.equal(model.current?.kind, "quick_recheck");
  assert.equal(model.phases[0].status, "in_progress");

  const currentBlock = renderCurrentRun(model);
  assert.ok(currentBlock.includes("=== CURRENT RUN ==="), currentBlock);
  assert.ok(currentBlock.includes("QUICK RE-CHECK (orchestrator, no agent) (19 files) · RUNNING"), currentBlock);
  assert.ok(currentBlock.includes("command:"), currentBlock);
  assert.ok(currentBlock.includes("status:") && currentBlock.includes("RUNNING"), currentBlock);
  assert.ok(currentBlock.includes("elapsed 00:00:12"), currentBlock);
  assert.ok(currentBlock.includes(".autopilot/gates/quick-recheck-1735380000-0.log"), currentBlock);
  assert.ok(!/FULL CONFIRMATION|GATE PASS/.test(currentBlock), currentBlock);

  const liveBlock = renderLiveProgress(model);
  assert.ok(liveBlock.includes("RECHECK"), liveBlock);
  assert.ok(liveBlock.includes("orchestrator started quick re-check (19 files)"), liveBlock);

  const impl = renderImplementationStage(model);
  const runningRow = impl.split("\n").find((l) => l.includes("RECHECK (orchestrator)"));
  assert.ok(runningRow && runningRow.trimStart().startsWith("› RECHECK (orchestrator)"), impl);
  assert.ok(runningRow.includes("RUNNING"), runningRow);
  assert.ok(runningRow.includes("00:00:12"), runningRow);
  assert.ok(runningRow.includes("19 files selected"), runningRow);

  // When orchestrator dies during quick re-check, status flips to INTERRUPTED
  const deadModel = buildReportModel({
    state: { mission: "017-live", phase: "implementing", step: "implement", phaseIndex: 0, attempt: 1 },
    runs,
    phases: [{ number: 1, name: "Phase 1", done: false, tasks: [{ ref: "T1.1", text: "T1.1 Fix" }] }],
    events,
    ownerAlive: false,
    isAlive: () => false,
    now: "2026-12-28T10:01:22.000Z",
  });
  assert.equal(deadModel.status, "INTERRUPTED");
  assert.equal(deadModel.current, null);
  const deadImpl = renderImplementationStage(deadModel);
  assert.ok(deadImpl.includes("INTERRUPTED"), deadImpl);
});

// 3. Backward compatibility with legacy minimal gate_quick_recheck events
test("3. legacy minimal gate_quick_recheck events render cleanly without start/counts/duration/logFile", () => {
  const events = [
    {
      type: "gate_quick_recheck",
      phase: 1,
      ok: false,
      commands: ["npx vitest run tests/legacy.test.ts"],
      failedCommands: ["npx vitest run tests/legacy.test.ts"],
      at: "2026-12-28T10:01:15.000Z",
    },
    {
      type: "gate_quick_recheck",
      phase: 1,
      ok: true,
      commands: ["npx vitest run tests/legacy.test.ts"],
      at: "2026-12-28T10:03:05.000Z",
    },
  ];
  const entries = buildQuickRecheckEntries(events);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].ok, false);
  assert.equal(entries[1].ok, true);

  const runs = [
    makeRun({
      id: "512-implementer-aaaaaaaa",
      dirName: "512-implementer-aaaaaaaa",
      started_at: "2026-12-28T10:00:00.000Z",
      finished_at: "2026-12-28T10:01:00.000Z",
    }),
    makeRun({
      id: "513-implementer-bbbbbbbb",
      dirName: "513-implementer-bbbbbbbb",
      started_at: "2026-12-28T10:02:00.000Z",
      finished_at: "2026-12-28T10:03:00.000Z",
    }),
  ];

  const model = buildReportModel({
    state: { mission: "017-legacy", phase: "implementing", step: "implement", phaseIndex: 0, attempt: 1 },
    runs,
    phases: [{ number: 1, name: "Phase 1", done: false, tasks: [{ ref: "T1.1", text: "T1.1" }] }],
    events,
    now: "2026-12-28T10:03:10.000Z",
  });

  const report = renderReport(model);
  const rows = report.split("\n").filter((l) => l.includes("RECHECK (orchestrator)"));
  assert.equal(rows.length, 2, report);
  assert.ok(rows[0].includes("FAIL") && rows[0].includes("returned to implementer") && rows[0].includes("tests/legacy.test.ts"), rows[0]);
  assert.ok(rows[1].includes("PASS") && rows[1].includes("subset check only") && rows[1].includes("tests/legacy.test.ts"), rows[1]);
  assert.ok(!/FULL CONFIRMATION|GATE PASS/.test(rows[1]), rows[1]);

  const live = decodeLiveProgress({ events, limit: 10 });
  assert.equal(live.length, 2);
  assert.ok(live[0].text.includes("QUICK RE-CHECK fail") && live[0].text.includes("returned to implementer"), live[0].text);
  assert.ok(live[1].text.includes("QUICK RE-CHECK pass"), live[1].text);
});

// 4. Shared renderer parity across standalone and SpecKit missions via writeWatchReportFile
test("4. shared renderer writes QUICK RE-CHECK rows identically for standalone and SpecKit missions", () => {
  for (const framework of ["standalone", "speckit"]) {
    const repo = makeTempDir(`ap-b5-${framework}-`);
    const mission = `017-${framework}`;
    const missionDir = path.join(repo, ".autopilot", "missions", mission);
    const runsDir = path.join(missionDir, "runs");
    fs.mkdirSync(runsDir, { recursive: true });

    if (framework === "standalone") {
      fs.writeFileSync(path.join(missionDir, "TASKS.md"), "# Tasks\n\n## Phase 1: Core\n- [ ] **T1.1** Fix core\n");
      fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify({ project: { planning_framework: "standalone" } }));
    } else {
      const specDir = path.join(repo, "specs", mission);
      fs.mkdirSync(specDir, { recursive: true });
      fs.writeFileSync(path.join(specDir, "tasks.md"), "# Tasks\n\n## Phase 1: Core\n- [ ] T001 Fix core\n");
      fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify({ project: { planning_framework: "speckit" } }));
    }

    fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify({
      mission,
      framework,
      phase: "implementing",
      step: "implement",
      phaseIndex: 0,
      attempt: 1,
      planningDetection: { framework },
      ...(framework === "speckit" ? { speckitFeatureDir: mission } : {}),
    }));

    const r512 = path.join(runsDir, "512-implementer-aaaaaaaa");
    const r513 = path.join(runsDir, "513-implementer-bbbbbbbb");
    fs.mkdirSync(r512, { recursive: true });
    fs.mkdirSync(r513, { recursive: true });
    const taskRef = framework === "standalone" ? "T1.1" : "T001";
    fs.writeFileSync(path.join(r512, "status.json"), JSON.stringify({
      role: "implementer", phase: 1, attempt: 1, taskRef, status: "completed",
      started_at: "2026-12-28T10:00:00.000Z", finished_at: "2026-12-28T10:01:00.000Z", durationMs: 60000,
    }));
    fs.writeFileSync(path.join(r513, "status.json"), JSON.stringify({
      role: "implementer", phase: 1, attempt: 1, taskRef, status: "completed",
      started_at: "2026-12-28T10:02:00.000Z", finished_at: "2026-12-28T10:03:00.000Z", durationMs: 60000,
    }));

    const events = [
      {
        type: "gate_quick_recheck_start",
        phase: 1,
        commands: ["npx vitest run tests/a.test.ts"],
        selectedFileCount: 19,
        logFile: ".autopilot/gates/quick-recheck-1735380000-0.log",
        at: "2026-12-28T10:01:10.000Z",
      },
      {
        type: "gate_quick_recheck",
        phase: 1,
        ok: false,
        commands: ["npx vitest run tests/a.test.ts"],
        failedCommands: ["npx vitest run tests/a.test.ts"],
        durationMs: 12000,
        selectedFileCount: 19,
        failedFileCount: 4,
        passedFileCount: 15,
        logFile: ".autopilot/gates/quick-recheck-1735380000-0.log",
        at: "2026-12-28T10:01:22.000Z",
      },
      {
        type: "gate_start",
        phase: 1,
        label: "FULL CONFIRMATION",
        fullConfirmation: true,
        commands: ["npx vitest run"],
        at: "2026-12-28T10:03:10.000Z",
      },
      {
        type: "gate_result",
        phase: 1,
        ok: true,
        label: "FULL CONFIRMATION PASS",
        fullConfirmation: true,
        commands: ["npx vitest run"],
        results: [{ command: "npx vitest run", ok: true, exitCode: 0 }],
        durationMs: 30000,
        at: "2026-12-28T10:03:40.000Z",
      },
    ];
    fs.writeFileSync(path.join(missionDir, "watch-events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const reportPath = writeWatchReportFile(repo, mission, { ownerAlive: true, now: "2026-12-28T10:03:45.000Z" });
    const text = fs.readFileSync(reportPath, "utf8");
    const lines = text.split("\n");
    const idx512 = lines.findIndex((l) => l.includes("512-implementer"));
    const idxQuick = lines.findIndex((l) => l.includes("RECHECK (orchestrator)"));
    const idx513 = lines.findIndex((l) => l.includes("513-implementer"));
    const idxGate = lines.findIndex((l) => l.includes("GATE (orchestrator)"));

    assert.ok(idx512 >= 0, `${framework}:\n${text}`);
    assert.ok(idxQuick > idx512, `${framework}:\n${text}`);
    assert.ok(idx513 > idxQuick, `${framework}:\n${text}`);
    assert.ok(idxGate > idx513, `${framework}:\n${text}`);
    assert.ok(lines[idxQuick].includes("FAIL") && lines[idxQuick].includes("4 failed / 15 passed (19 selected)") && lines[idxQuick].includes("returned to implementer"), lines[idxQuick]);
    assert.ok(lines[idxGate].includes("FULL CONFIRMATION PASS"), lines[idxGate]);
    assert.ok(!lines[idxQuick].includes("FULL CONFIRMATION"), lines[idxQuick]);
  }
});

// 5. Real runGateQuickRecheckForTests emits start + enriched result events and refreshes WATCH-REPORT.md live
test("5. runGateQuickRecheckForTests emits gate_quick_recheck_start and enriched gate_quick_recheck with live WATCH-REPORT flush", async () => {
  const autopilotUrl = pathToFileURL(path.join(here, "autopilot.mjs")).href;
  const repo = makeTempDir("ap-b5-e2e-");
  const mission = "017-live-recheck";
  const missionDir = path.join(repo, ".autopilot", "missions", mission);
  const runsDir = path.join(missionDir, "runs");
  const runDir = path.join(runsDir, "512-implementer-aaaaaaaa");
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(path.join(repo, "tests"), { recursive: true });

  fs.writeFileSync(path.join(missionDir, "TASKS.md"), "# Tasks\n\n## Phase 1: Test\n- [ ] **T1.1** Fix tests\n");
  fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify({ project: { planning_framework: "standalone" } }));
  fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify({
    mission,
    framework: "standalone",
    phase: "implementing",
    step: "implement",
    phaseIndex: 0,
    attempt: 1,
    planningDetection: { framework: "standalone" },
  }));
  fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
    role: "implementer", phase: 1, attempt: 1, taskRef: "T1.1", status: "completed",
    started_at: "2026-12-28T10:00:00.000Z", finished_at: "2026-12-28T10:01:00.000Z", durationMs: 60000,
  }));

  // Create a test script that captures WATCH-REPORT.md while quick re-check is running, then fails/passes based on flag file
  fs.writeFileSync(path.join(repo, "tests", "check.mjs"), [
    'import fs from "node:fs";',
    'import path from "node:path";',
    `const reportFile = ${JSON.stringify(path.join(missionDir, "WATCH-REPORT.md"))};`,
    `const captureFile = ${JSON.stringify(path.join(missionDir, "during-recheck.txt"))};`,
    'if (fs.existsSync(reportFile) && !fs.existsSync(captureFile)) {',
    '  fs.writeFileSync(captureFile, fs.readFileSync(reportFile, "utf8"));',
    '}',
    'if (fs.existsSync(path.join(process.cwd(), "pass.flag"))) {',
    '  console.log(" Test Files  2 passed (2)");',
    '  process.exit(0);',
    '}',
    'console.log(" FAIL  tests/a.test.ts > suite > check 1");',
    'console.log("AssertionError: boom");',
    'console.log(" Test Files  1 failed | 1 passed (2)");',
    'process.exit(1);',
  ].join("\n"));

  const childScript = `
    import fs from "node:fs";
    import path from "node:path";
    import { runGateQuickRecheckForTests } from ${JSON.stringify(autopilotUrl)};
    const s = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(repo, ".autopilot", "state.json"))}, "utf8"));
    const c = { gates: { network_isolation: false, env_allowlist: [], timeout_rerun_command: "node tests/check.mjs {files}" } };
    const failedGate = {
      failedCommands: ["npx vitest run"],
      failures: [{ file: "tests/a.test.ts" }, { file: "tests/b.test.ts" }],
    };
    const failRes = await runGateQuickRecheckForTests({ c, s, mission: ${JSON.stringify(mission)}, failedGate });
    fs.writeFileSync(path.join(process.cwd(), "pass.flag"), "1");
    const passRes = await runGateQuickRecheckForTests({ c, s, mission: ${JSON.stringify(mission)}, failedGate });
    console.log("E2E_RESULT:" + JSON.stringify({ failOk: failRes.ok, passOk: passRes.ok }));
  `;

  const proc = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(proc.status, 0, `child failed:\n${proc.stderr}\n${proc.stdout}`);
  const resLine = (proc.stdout || "").split("\n").find((l) => l.startsWith("E2E_RESULT:"));
  assert.ok(resLine, proc.stdout);
  const parsed = JSON.parse(resLine.slice("E2E_RESULT:".length));
  assert.equal(parsed.failOk, false);
  assert.equal(parsed.passOk, true);

  // Verify live WATCH-REPORT captured while quick re-check was executing
  const duringReport = fs.readFileSync(path.join(missionDir, "during-recheck.txt"), "utf8");
  assert.ok(duringReport.includes("=== CURRENT RUN ==="), duringReport);
  assert.ok(duringReport.includes("QUICK RE-CHECK (orchestrator, no agent) (2 files) · RUNNING"), duringReport);

  // Verify emitted watch events
  const events = fs.readFileSync(path.join(missionDir, "watch-events.jsonl"), "utf8")
    .trim().split("\n").map((l) => JSON.parse(l));
  const starts = events.filter((e) => e.type === "gate_quick_recheck_start");
  const results = events.filter((e) => e.type === "gate_quick_recheck");
  assert.equal(starts.length, 2, JSON.stringify(events));
  assert.equal(results.length, 2, JSON.stringify(events));

  assert.equal(starts[0].selectedFileCount, 2);
  assert.match(starts[0].logFile, /^\.autopilot\/gates\/quick-recheck-\d+-0\.log$/);

  assert.equal(results[0].ok, false);
  assert.equal(results[0].selectedFileCount, 2);
  assert.equal(results[0].failedFileCount, 1);
  assert.equal(results[0].passedFileCount, 1);
  assert.ok(Number.isFinite(results[0].durationMs) && results[0].durationMs >= 0);
  assert.match(results[0].logFile, /^\.autopilot\/gates\/quick-recheck-\d+-0\.log$/);

  assert.equal(results[1].ok, true);
  assert.equal(results[1].selectedFileCount, 2);
  assert.equal(results[1].failedFileCount, 0);
  assert.equal(results[1].passedFileCount, 2);
  assert.ok(Number.isFinite(results[1].durationMs) && results[1].durationMs >= 0);
  assert.match(results[1].logFile, /^\.autopilot\/gates\/quick-recheck-\d+-0\.log$/);

  // Verify final WATCH-REPORT.md contains both quick re-check rows cleanly
  const finalReport = fs.readFileSync(path.join(missionDir, "WATCH-REPORT.md"), "utf8");
  const qrRows = finalReport.split("\n").filter((l) => l.includes("RECHECK (orchestrator)"));
  assert.equal(qrRows.length, 2, finalReport);
  assert.ok(qrRows[0].includes("FAIL") && qrRows[0].includes("1 failed / 1 passed (2 selected)") && qrRows[0].includes("returned to implementer"), qrRows[0]);
  assert.ok(qrRows[1].includes("PASS") && qrRows[1].includes("2 passed / 0 failed (2 selected)") && qrRows[1].includes("subset check only"), qrRows[1]);
});

// 6. Null count handling in quickRecheckRow & decodeLiveProgress + polish items
test("6. quickRecheckRow and decodeLiveProgress keep null counts distinct from 0, support command fallback, and render - for unknown standalone duration", () => {
  const passNullCounts = quickRecheckRow({
    kind: "quick_recheck",
    status: "completed",
    ok: true,
    selectedFileCount: 19,
    failedFileCount: null,
    passedFileCount: null,
    at: "2026-12-28T10:01:00.000Z",
    resultAt: "2026-12-28T10:01:00.000Z",
    startIndex: 0,
    resultIndex: 0,
  }, { now: "2026-12-28T10:02:00.000Z" }, "T1.1");
  assert.equal(passNullCounts.status, "PASS");
  assert.ok(passNullCounts.note.includes("19 passed / 0 failed (19 selected)"), passNullCounts.note);
  assert.ok(passNullCounts.note.includes("subset check only"), passNullCounts.note);
  assert.equal(passNullCounts.duration, "-");

  const failNullCounts = quickRecheckRow({
    kind: "quick_recheck",
    status: "completed",
    ok: false,
    selectedFileCount: 19,
    failedFileCount: null,
    passedFileCount: null,
    at: "2026-12-28T10:01:00.000Z",
    resultAt: "2026-12-28T10:01:00.000Z",
    startIndex: 1,
    resultIndex: 1,
  }, { now: "2026-12-28T10:02:00.000Z" }, "T1.1");
  assert.equal(failNullCounts.status, "FAIL");
  assert.ok(failNullCounts.note.includes("19 selected"), failNullCounts.note);
  assert.ok(failNullCounts.note.includes("returned to implementer"), failNullCounts.note);
  assert.ok(!failNullCounts.note.includes("0 failed"), failNullCounts.note);
  assert.ok(!failNullCounts.note.includes("passed"), failNullCounts.note);
  assert.equal(failNullCounts.duration, "-");

  const failPartialCounts = quickRecheckRow({
    kind: "quick_recheck",
    status: "completed",
    ok: false,
    selectedFileCount: 19,
    failedFileCount: 4,
    passedFileCount: null,
  }, { now: "2026-12-28T10:02:00.000Z" }, "T1.1");
  assert.equal(failPartialCounts.status, "FAIL");
  assert.ok(failPartialCounts.note.includes("4 failed / 15 passed (19 selected)"), failPartialCounts.note);
  assert.ok(failPartialCounts.note.includes("returned to implementer"), failPartialCounts.note);

  const live = decodeLiveProgress({
    events: [
      {
        type: "gate_quick_recheck",
        ok: false,
        selectedFileCount: 19,
        failedFileCount: null,
        passedFileCount: null,
        at: "2026-12-28T10:01:00.000Z",
      },
      {
        type: "gate_quick_recheck",
        ok: true,
        command: "npx vitest run tests/single.test.ts",
        at: "2026-12-28T10:02:00.000Z",
      },
    ],
    limit: 10,
  });
  assert.equal(live.length, 2);
  assert.ok(live[0].text.includes("QUICK RE-CHECK fail · 19 selected · returned to implementer"), live[0].text);
  assert.ok(!live[0].text.includes("0 failed"), live[0].text);
  assert.ok(live[1].text.includes("QUICK RE-CHECK pass ·") && live[1].text.includes("tests/single.test.ts"), live[1].text);
});

// 7. Unparseable crash failure in runGateQuickRecheckForTests omits failedFileCount and passedFileCount
test("7. runGateQuickRecheckForTests omits failedFileCount and passedFileCount on unparseable crash failure", async () => {
  const autopilotUrl = pathToFileURL(path.join(here, "autopilot.mjs")).href;
  const repo = makeTempDir("ap-b5-crash-");
  const mission = "017-crash-recheck";
  const missionDir = path.join(repo, ".autopilot", "missions", mission);
  const runsDir = path.join(missionDir, "runs");
  const runDir = path.join(runsDir, "512-implementer-aaaaaaaa");
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(path.join(repo, "tests"), { recursive: true });

  fs.writeFileSync(path.join(missionDir, "TASKS.md"), "# Tasks\n\n## Phase 1: Test\n- [ ] **T1.1** Fix tests\n");
  fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify({ project: { planning_framework: "standalone" } }));
  fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify({
    mission,
    framework: "standalone",
    phase: "implementing",
    step: "implement",
    phaseIndex: 0,
    attempt: 1,
    planningDetection: { framework: "standalone" },
  }));
  fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
    role: "implementer", phase: 1, attempt: 1, taskRef: "T1.1", status: "completed",
    started_at: "2026-12-28T10:00:00.000Z", finished_at: "2026-12-28T10:01:00.000Z", durationMs: 60000,
  }));

  fs.writeFileSync(path.join(repo, "tests", "crash.mjs"), [
    'console.error("FATAL ERROR: worker crashed unexpectedly");',
    'process.exit(1);',
  ].join("\n"));

  const childScript = `
    import fs from "node:fs";
    import { runGateQuickRecheckForTests } from ${JSON.stringify(autopilotUrl)};
    const s = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(repo, ".autopilot", "state.json"))}, "utf8"));
    const c = { gates: { network_isolation: false, env_allowlist: [], timeout_rerun_command: "node tests/crash.mjs {files}" } };
    const failedGate = {
      failedCommands: ["npx vitest run"],
      failures: [{ file: "tests/a.test.ts" }, { file: "tests/b.test.ts" }],
    };
    const res = await runGateQuickRecheckForTests({ c, s, mission: ${JSON.stringify(mission)}, failedGate });
    console.log("CRASH_RESULT:" + JSON.stringify({ ok: res.ok, reason: res.reason }));
  `;

  const proc = spawnSync(process.execPath, ["--input-type=module", "-e", childScript], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.equal(proc.status, 0, `child failed:\n${proc.stderr}\n${proc.stdout}`);
  const resLine = (proc.stdout || "").split("\n").find((l) => l.startsWith("CRASH_RESULT:"));
  assert.ok(resLine, proc.stdout);
  const parsed = JSON.parse(resLine.slice("CRASH_RESULT:".length));
  assert.equal(parsed.ok, false);

  const events = fs.readFileSync(path.join(missionDir, "watch-events.jsonl"), "utf8")
    .trim().split("\n").map((l) => JSON.parse(l));
  const resultEvent = events.find((e) => e.type === "gate_quick_recheck");
  assert.ok(resultEvent, JSON.stringify(events));
  assert.equal(resultEvent.ok, false);
  assert.equal(resultEvent.selectedFileCount, 2);
  assert.equal("failedFileCount" in resultEvent, false, JSON.stringify(resultEvent));
  assert.equal("passedFileCount" in resultEvent, false, JSON.stringify(resultEvent));

  const finalReport = fs.readFileSync(path.join(missionDir, "WATCH-REPORT.md"), "utf8");
  const qrRow = finalReport.split("\n").find((l) => l.includes("RECHECK (orchestrator)"));
  assert.ok(qrRow, finalReport);
  assert.ok(qrRow.includes("FAIL") && qrRow.includes("2 selected") && qrRow.includes("returned to implementer"), qrRow);
  assert.ok(!qrRow.includes("0 failed") && !qrRow.includes("passed"), qrRow);
});

// 8. renderWatchReport resolves interruptedReason when an open gate_quick_recheck_start PID is dead and ownerAlive is omitted
test("8. renderWatchReport resolves interruptedReason when open gate_quick_recheck_start PID is dead and ownerAlive is omitted", () => {
  const repo = makeTempDir("ap-b5-dead-recheck-");
  const mission = "017-dead-recheck";
  const missionDir = path.join(repo, ".autopilot", "missions", mission);
  const runsDir = path.join(missionDir, "runs");
  const runDir = path.join(runsDir, "512-implementer-aaaaaaaa");
  fs.mkdirSync(runDir, { recursive: true });

  fs.writeFileSync(path.join(missionDir, "TASKS.md"), "# Tasks\n\n## Phase 1: Core\n- [ ] **T1.1** Fix core\n");
  fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify({ project: { planning_framework: "standalone" } }));
  fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify({
    mission,
    framework: "standalone",
    phase: "implementing",
    step: "implement",
    phaseIndex: 0,
    attempt: 1,
    detachedUnit: "ap-test-recheck.service",
    planningDetection: { framework: "standalone" },
  }));
  fs.writeFileSync(path.join(runDir, "status.json"), JSON.stringify({
    role: "implementer", phase: 1, attempt: 1, taskRef: "T1.1", status: "completed",
    started_at: "2026-12-28T10:00:00.000Z", finished_at: "2026-12-28T10:01:00.000Z", durationMs: 60000,
  }));
  fs.writeFileSync(path.join(missionDir, "watch-events.jsonl"), JSON.stringify({
    type: "gate_quick_recheck_start",
    phase: 1,
    pid: 987654,
    commands: ["npx vitest run tests/a.test.ts"],
    selectedFileCount: 3,
    logFile: ".autopilot/gates/quick-recheck-1735380000-0.log",
    at: "2026-12-28T10:01:10.000Z",
  }) + "\n");

  const report = renderWatchReport(repo, mission, {
    isAlive: (pid) => (pid === 987654 ? false : false),
    readUnitResult: (unit) => (unit === "ap-test-recheck.service" ? "oom-kill" : null),
    now: "2026-12-28T10:02:00.000Z",
  });

  assert.ok(report.includes("INTERRUPTED (oom-kill)"), report);
  const qrRow = report.split("\n").find((l) => l.includes("RECHECK (orchestrator)"));
  assert.ok(qrRow && qrRow.includes("INTERRUPTED"), report);
});
