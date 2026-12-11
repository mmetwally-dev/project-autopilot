import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseGateCountsFromLog as parseGateCountsFromParser } from "./gate-log-parser.mjs";
import {
  buildReportModel,
  parseVitestGateLog,
  parseGateCountsFromLog,
  renderCurrentRun,
} from "./watch-report.mjs";
import { findPreviousGateExpected, renderWatchReport } from "./run-history.mjs";

const failures = [];
function check(name, cond, detail) {
  if (!cond) {
    failures.push(name);
    console.error(`FAIL: ${name}`, detail === undefined ? "" : detail);
  } else {
    console.log(`PASS: ${name}`);
  }
}

function row(text, prefix) {
  return text.split("\n").find((l) => l.trimStart().startsWith(prefix)) || "";
}

// ── (a) Resumed gate mid-run with realistic plain vitest log + .resume.json sidecar ──
{
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-gate-resume-mid-"));
  const missionDir = path.join(tmpRepo, ".autopilot", "missions", "001");
  const gatesDir = path.join(missionDir, "gates");
  fs.mkdirSync(gatesDir, { recursive: true });

  // Previous gate (phase 2) finished with 819 files
  const prevLog = [
    " ✓ packages/api/src/ok.test.ts (2 tests) 10ms",
    "Test Files  819 passed (819)",
    "Tests  5000 passed (5000)",
  ].join("\n");
  const prevFile = path.join(gatesDir, "phase-2-attempt-1.log");
  fs.writeFileSync(prevFile, prevLog, "utf8");
  const tOld = new Date("2026-12-08T09:00:00Z");
  fs.utimesSync(prevFile, tOld, tOld);

  // Live resumed gate log: plain vitest output ONLY (NO resume marker in the log)
  const plainVitestLiveLog = [
    " × packages/api/src/f1.test.ts (1 test | 1 failed) 120ms",
    " × packages/api/src/f2.test.ts (1 test | 1 failed) 110ms",
    " × packages/api/src/f3.test.ts (1 test | 1 failed) 105ms",
    " × packages/api/src/f4.test.ts (1 test | 1 failed) 95ms",
  ].join("\n");
  const liveFile = path.join(gatesDir, "phase-3-attempt-1.log");
  fs.writeFileSync(liveFile, plainVitestLiveLog, "utf8");
  fs.writeFileSync(
    `${liveFile}.resume.json`,
    JSON.stringify({ skipped: 197, total: 819, command: "npx vitest run" }),
    "utf8"
  );
  const tNew = new Date("2026-12-08T10:00:00Z");
  fs.utimesSync(liveFile, tNew, tNew);

  fs.writeFileSync(path.join(tmpRepo, ".autopilot", "state.json"), JSON.stringify({
    mission: "001",
    phase: "implementing",
    step: "gate",
    phaseIndex: 2,
    attempt: 1,
  }));
  fs.writeFileSync(
    path.join(missionDir, "watch-events.jsonl"),
    JSON.stringify({ type: "gate_start", phase: 3, command: "npx vitest run", at: "2026-12-08T10:00:00+00:00" }) + "\n"
  );

  const report = renderWatchReport(tmpRepo, "001", { now: "2026-12-08T10:05:00+00:00" });
  check(
    "resumed mid-run e2e (plain log + sidecar): exact progress line",
    row(report, "progress:") === "progress:       201/~819 test files · 197 passed · 4 failed · 0 skipped",
    row(report, "progress:")
  );
  check(
    "resumed mid-run e2e (plain log + sidecar): resumed gate note line",
    row(report, "(~819") === "                (~819 = total of this resumed gate)",
    row(report, "(~819")
  );
  check(
    "resumed mid-run e2e (plain log + sidecar): skipped note line",
    row(report, "(includes") === "                (includes 197 passed files skipped from the interrupted run)",
    row(report, "(includes")
  );

  // Without expectedGateTotal passed explicitly, total 819 comes from the sidecar
  const modelNoPrev = buildReportModel({
    state: { phase: "implementing", step: "gate", phaseIndex: 0, attempt: 1 },
    runs: [],
    phases: [{ number: 1, name: "Phase 1", done: false, tasks: [{ text: "T1.1" }] }],
    policy: {},
    events: [{ type: "gate_start", phase: 1, command: "npx vitest run", at: "2026-12-08T10:00:00+00:00" }],
    gateLog: plainVitestLiveLog,
    gateLogFile: liveFile,
    now: "2026-12-08T10:05:00+00:00",
  });
  const textNoPrev = renderCurrentRun(modelNoPrev);
  check(
    "resumed mid-run (sidecar, no prev total): exact progress line",
    row(textNoPrev, "progress:") === "progress:       201/~819 test files · 197 passed · 4 failed · 0 skipped",
    row(textNoPrev, "progress:")
  );
  check(
    "resumed mid-run (sidecar, no prev total): no false last-gate line",
    !textNoPrev.includes("total from the last gate"),
    textNoPrev
  );
  check(
    "resumed mid-run (sidecar, no prev total): skipped note line",
    row(textNoPrev, "(includes") === "                (includes 197 passed files skipped from the interrupted run)",
    row(textNoPrev, "(includes")
  );

  // Zero remaining files completed yet (empty live log + sidecar)
  const modelEarly = buildReportModel({
    state: { phase: "implementing", step: "gate", phaseIndex: 0, attempt: 1 },
    runs: [],
    phases: [{ number: 1, name: "Phase 1", done: false, tasks: [{ text: "T1.1" }] }],
    policy: {},
    events: [{ type: "gate_start", phase: 1, command: "npx vitest run", at: "2026-12-08T10:00:00+00:00" }],
    gateLog: "",
    gateLogFile: liveFile,
    now: "2026-12-08T10:01:00+00:00",
  });
  const textEarly = renderCurrentRun(modelEarly);
  check(
    "resumed early (0 remaining done, sidecar): exact progress line",
    row(textEarly, "progress:") === "progress:       197/~819 test files · 197 passed · 0 failed · 0 skipped",
    row(textEarly, "progress:")
  );
  check(
    "resumed early (0 remaining done, sidecar): skipped note line",
    row(textEarly, "(includes") === "                (includes 197 passed files skipped from the interrupted run)",
    row(textEarly, "(includes")
  );

  fs.rmSync(tmpRepo, { recursive: true, force: true });
}

// ── (a2) Finished resumed gate summary (.merged log) ─────────────────────────
{
  const alreadyMergedLog = [
    "# Gate resumed: reused 197 previously passed test file(s)",
    " ✓ a.test.ts (3 tests) 10ms",
    "Test Files  0 failed | 819 passed | 0 skipped (819)",
    "Tests  0 failed | 5000 passed | 0 skipped (5000)",
  ].join("\n");
  const parsedMerged = parseVitestGateLog(alreadyMergedLog);
  check("already-merged log: does not double-count total", parsedMerged?.summary?.files?.total === 819, parsedMerged?.summary);
  check("already-merged log: does not double-count passed", parsedMerged?.summary?.files?.passed === 819, parsedMerged?.summary);

  const modelMerged = buildReportModel({
    state: { phase: "implementing", step: "gate", phaseIndex: 2, attempt: 1 },
    runs: [],
    phases: [{ number: 3, name: "Phase 3", done: false, tasks: [{ text: "T3.1" }] }],
    policy: {},
    events: [{ type: "gate_start", phase: 3, command: "npx vitest run", at: "2026-12-08T10:00:00+00:00" }],
    gateLog: alreadyMergedLog,
    now: "2026-12-08T10:10:00+00:00",
  });
  const textMerged = renderCurrentRun(modelMerged);
  check(
    "finished .merged resumed summary: full 819/819 line",
    row(textMerged, "progress:") === "progress:       819/819 test files · 819 passed · 0 failed · 0 skipped",
    row(textMerged, "progress:")
  );
  check(
    "finished .merged resumed summary: skipped note line",
    row(textMerged, "(includes") === "                (includes 197 passed files skipped from the interrupted run)",
    row(textMerged, "(includes")
  );
}

// ── (b) Next full gate after a finished resumed gate ─────────────────────────
{
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-gate-resume-prev-"));
  const missionDir = path.join(tmpRepo, ".autopilot", "missions", "003");
  const gatesDir = path.join(missionDir, "gates");
  fs.mkdirSync(gatesDir, { recursive: true });

  // Previous finished resumed gate: .log has only the 622 remaining files, sidecar has total 819
  const prevResumedLog = [
    " ✓ packages/api/src/ok.test.ts (2 tests) 10ms",
    "Test Files  622 passed (622)",
    "Tests  4000 passed (4000)",
  ].join("\n");
  const prevFile = path.join(gatesDir, "phase-3-attempt-1.log");
  fs.writeFileSync(prevFile, prevResumedLog, "utf8");
  fs.writeFileSync(
    `${prevFile}.resume.json`,
    JSON.stringify({ skipped: 197, total: 819, command: "npx vitest run" }),
    "utf8"
  );
  const tOld = new Date("2026-12-08T09:00:00Z");
  fs.utimesSync(prevFile, tOld, tOld);

  const openFullLog = [
    " × packages/api/src/f1.test.ts (1 test | 1 failed) 120ms",
    " × packages/api/src/f2.test.ts (1 test | 1 failed) 110ms",
    " × packages/api/src/f3.test.ts (1 test | 1 failed) 105ms",
    " × packages/api/src/f4.test.ts (1 test | 1 failed) 95ms",
  ].join("\n");
  const openFile = path.join(gatesDir, "phase-4-attempt-1.log");
  fs.writeFileSync(openFile, openFullLog, "utf8");
  const tNew = new Date("2026-12-08T10:00:00Z");
  fs.utimesSync(openFile, tNew, tNew);

  const prevExpected = findPreviousGateExpected(tmpRepo, "003", 4);
  check("next gate lookup: expected total is 819 (not 622)", prevExpected?.total === 819, prevExpected);
  check("next gate lookup: label is phase 3 attempt 1", prevExpected?.label === "phase 3 attempt 1", prevExpected);

  fs.writeFileSync(path.join(tmpRepo, ".autopilot", "state.json"), JSON.stringify({
    mission: "003",
    phase: "implementing",
    step: "gate",
    phaseIndex: 3,
    attempt: 1,
  }));
  fs.writeFileSync(
    path.join(missionDir, "watch-events.jsonl"),
    JSON.stringify({ type: "gate_start", phase: 4, command: "npx vitest run", at: "2026-12-08T10:00:00+00:00" }) + "\n"
  );

  const report = renderWatchReport(tmpRepo, "003", { now: "2026-12-08T10:05:00+00:00" });
  check(
    "next full gate report: progress shows 4/~819",
    row(report, "progress:") === "progress:       4/~819 test files · 0 passed · 4 failed · 0 skipped",
    row(report, "progress:")
  );
  check(
    "next full gate report: note shows ~819 from phase 3 attempt 1",
    row(report, "(~819") === "                (~819 = total from the last gate, phase 3 attempt 1)",
    row(report, "(~819")
  );
  check(
    "next full gate report: no skipped-from-interrupted-run note",
    !report.includes("passed files skipped from the interrupted run"),
    report
  );

  fs.rmSync(tmpRepo, { recursive: true, force: true });
}

// ── (c) Normal non-resumed gate is unchanged + parseGateCountsFromLog parity ──
{
  const normalLog = [
    " ✓ packages/db/src/a.test.ts (10 tests) 100ms",
    " ✓ packages/db/src/b.test.ts (5 tests) 80ms",
    " × packages/api/src/bad.test.ts (1 test | 1 failed) 200ms",
  ].join("\n");

  const model = buildReportModel({
    state: { phase: "implementing", step: "gate", phaseIndex: 9, attempt: 1 },
    runs: [],
    phases: [{ number: 10, name: "Phase 10", done: false, tasks: [{ text: "T10.1" }] }],
    policy: {},
    events: [{ type: "gate_start", phase: 10, command: "npx vitest run", at: "2026-12-08T10:00:00+00:00" }],
    gateLog: normalLog,
    expectedGateTotal: 188,
    expectedGateLabel: "phase 10 attempt 14",
    now: "2026-12-08T10:05:00+00:00",
  });

  const text = renderCurrentRun(model);
  check(
    "normal gate: exact progress line unchanged",
    row(text, "progress:") === "progress:       3/~188 test files · 2 passed · 1 failed · 0 skipped",
    row(text, "progress:")
  );
  check(
    "normal gate: exact note line unchanged",
    row(text, "(~188") === "                (~188 = total from the last gate, phase 10 attempt 14)",
    row(text, "(~188")
  );
  check(
    "normal gate: no skipped-from-interrupted-run note",
    !text.includes("passed files skipped from the interrupted run"),
    text
  );

  const normalFinishedLog = [
    " ✓ packages/db/src/a.test.ts (10 tests) 100ms",
    "Test Files  183 passed | 5 skipped (188)",
    "Tests  1749 passed | 20 skipped (1769)",
  ].join("\n");
  check(
    "normal vitest log: parseGateCountsFromLog matches gate-log-parser.mjs",
    JSON.stringify(parseGateCountsFromLog(normalFinishedLog)) === JSON.stringify(parseGateCountsFromParser(normalFinishedLog))
  );
}

// ── (d) Merged last gate (raw 648 + merged 842, no sidecar) → next gate expected 842 ──
{
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-gate-merged-prev-"));
  const missionDir = path.join(tmpRepo, ".autopilot", "missions", "004");
  const gatesDir = path.join(missionDir, "gates");
  fs.mkdirSync(gatesDir, { recursive: true });

  const prevRawLog = [
    " ✓ packages/api/src/ok.test.ts (2 tests) 10ms",
    "Test Files  8 failed | 635 passed | 5 skipped (648)",
    "Tests  10 failed | 4000 passed | 20 skipped (4030)",
  ].join("\n");
  const prevMergedLog = [
    "# Gate resumed: reused 194 previously passed test file(s)",
    " ✓ packages/api/src/ok.test.ts (2 tests) 10ms",
    "Test Files  8 failed | 829 passed | 5 skipped (842)",
    "Tests  10 failed | 5200 passed | 20 skipped (5230)",
  ].join("\n");
  const prevClassifiedLog = [
    " ✓ packages/api/src/ok.test.ts (2 tests) 10ms",
    "Test Files  8 failed | 829 passed | 5 skipped (842)",
  ].join("\n");
  const prevFile = path.join(gatesDir, "phase-6-1700000000.log");
  fs.writeFileSync(prevFile, prevRawLog, "utf8");
  fs.writeFileSync(`${prevFile}.merged`, prevMergedLog, "utf8");
  fs.writeFileSync(`${prevFile}.classified`, prevClassifiedLog, "utf8");
  const tOld = new Date("2026-12-08T09:00:00Z");
  fs.utimesSync(prevFile, tOld, tOld);

  const openFile = path.join(gatesDir, "phase-7-1700001000.log");
  fs.writeFileSync(openFile, [
    " ✓ packages/api/src/a.test.ts (1 test) 10ms",
    " × packages/api/src/b.test.ts (1 test | 1 failed) 20ms",
  ].join("\n"), "utf8");
  const tNew = new Date("2026-12-08T10:00:00Z");
  fs.utimesSync(openFile, tNew, tNew);

  const prevExpected = findPreviousGateExpected(tmpRepo, "004", 7);
  check("merged last gate lookup: expected total is 842 (not 648)", prevExpected?.total === 842, prevExpected);
  check("merged last gate lookup: label is phase 6", prevExpected?.label === "phase 6", prevExpected);

  fs.writeFileSync(path.join(tmpRepo, ".autopilot", "state.json"), JSON.stringify({
    mission: "004",
    phase: "implementing",
    step: "gate",
    phaseIndex: 6,
    attempt: 1,
  }));
  fs.writeFileSync(
    path.join(missionDir, "watch-events.jsonl"),
    JSON.stringify({ type: "gate_start", phase: 7, command: "npx vitest run", at: "2026-12-08T10:00:00+00:00" }) + "\n"
  );

  const report = renderWatchReport(tmpRepo, "004", { now: "2026-12-08T10:05:00+00:00" });
  check(
    "next gate after merged last gate: exact progress line",
    row(report, "progress:") === "progress:       2/~842 test files · 1 passed · 1 failed · 0 skipped",
    row(report, "progress:")
  );
  check(
    "next gate after merged last gate: exact note line",
    row(report, "(~842") === "                (~842 = total from the last gate, phase 6)",
    row(report, "(~842")
  );

  fs.rmSync(tmpRepo, { recursive: true, force: true });
}

// ── (e) Current resumed gate with sidecar 842 and stale last gate 648 → ~842 + resumed label ──
{
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-gate-sidecar-wins-"));
  const missionDir = path.join(tmpRepo, ".autopilot", "missions", "005");
  const gatesDir = path.join(missionDir, "gates");
  fs.mkdirSync(gatesDir, { recursive: true });

  // Stale last gate raw log (648) with no merged/sidecar
  const prevFile = path.join(gatesDir, "phase-6-1700000000.log");
  fs.writeFileSync(prevFile, "Test Files  8 failed | 635 passed | 5 skipped (648)\n", "utf8");
  const tOld = new Date("2026-12-08T09:00:00Z");
  fs.utimesSync(prevFile, tOld, tOld);

  // Current resumed gate (phase 7) with sidecar total 842, skipped 191, and 641 files done in live log (832 total done)
  const liveLines = [];
  for (let i = 0; i < 627; i++) liveLines.push(` ✓ packages/api/src/p${i}.test.ts (1 test) 5ms`);
  for (let i = 0; i < 9; i++) liveLines.push(` × packages/api/src/f${i}.test.ts (1 test | 1 failed) 5ms`);
  for (let i = 0; i < 5; i++) liveLines.push(` ↓ packages/api/src/s${i}.test.ts (1 test)`);
  const liveFile = path.join(gatesDir, "phase-7-1700001000.log");
  fs.writeFileSync(liveFile, liveLines.join("\n"), "utf8");
  fs.writeFileSync(
    `${liveFile}.resume.json`,
    JSON.stringify({ skipped: 191, total: 842, command: "npx vitest run" }),
    "utf8"
  );
  const tNew = new Date("2026-12-08T10:00:00Z");
  fs.utimesSync(liveFile, tNew, tNew);

  fs.writeFileSync(path.join(tmpRepo, ".autopilot", "state.json"), JSON.stringify({
    mission: "005",
    phase: "implementing",
    step: "gate",
    phaseIndex: 6,
    attempt: 1,
  }));
  fs.writeFileSync(
    path.join(missionDir, "watch-events.jsonl"),
    JSON.stringify({ type: "gate_start", phase: 7, command: "npx vitest run", at: "2026-12-08T10:00:00+00:00" }) + "\n"
  );

  const report = renderWatchReport(tmpRepo, "005", { now: "2026-12-08T10:05:00+00:00" });
  check(
    "current resumed gate (sidecar 842 vs stale last gate 648): exact progress line",
    row(report, "progress:") === "progress:       832/~842 test files · 818 passed · 9 failed · 5 skipped",
    row(report, "progress:")
  );
  check(
    "current resumed gate (sidecar 842): exact resumed-gate note line",
    row(report, "(~842") === "                (~842 = total of this resumed gate)",
    row(report, "(~842")
  );
  check(
    "current resumed gate (sidecar 842): no stale last-gate label",
    !report.includes("total from the last gate"),
    report
  );
  check(
    "current resumed gate (sidecar 842): exact skipped note line",
    row(report, "(includes") === "                (includes 191 passed files skipped from the interrupted run)",
    row(report, "(includes")
  );

  fs.rmSync(tmpRepo, { recursive: true, force: true });
}

// ── (f) Non-resumed gate where done > stale expectedTotal never shows done > shownTotal ──
{
  const lines = [];
  for (let i = 0; i < 660; i++) lines.push(` ✓ packages/api/src/p${i}.test.ts (1 test) 5ms`);
  const model = buildReportModel({
    state: { phase: "implementing", step: "gate", phaseIndex: 6, attempt: 1 },
    runs: [],
    phases: [{ number: 7, name: "Phase 7", done: false, tasks: [{ text: "T7.1" }] }],
    policy: {},
    events: [{ type: "gate_start", phase: 7, command: "npx vitest run", at: "2026-12-08T10:00:00+00:00" }],
    gateLog: lines.join("\n"),
    expectedGateTotal: 648,
    expectedGateLabel: "phase 6",
    now: "2026-12-08T10:05:00+00:00",
  });
  const text = renderCurrentRun(model);
  check(
    "done > stale expectedTotal: clamps shown total to done (660/~660, not 660/~648)",
    row(text, "progress:") === "progress:       660/~660 test files · 660 passed · 0 failed · 0 skipped",
    row(text, "progress:")
  );
}

// ── (g) Backlog #7(b): CURRENT RUN shows the first command of the latest gate_start with no gate_progress yet ──
{
  const events = [
    // Previous gate completed with npm run lint
    { type: "gate_start", phase: 7, commands: ["npm run lint", "npm run type-check", "npx vitest run"], command: null, at: "2026-12-08T09:00:00+00:00" },
    { type: "gate_progress", phase: 7, command: "npm run lint", ok: true, exitCode: 0, at: "2026-12-08T09:01:00+00:00" },
    { type: "gate_result", phase: 7, ok: false, at: "2026-12-08T09:02:00+00:00" },
    // New gate started: lint + type-check done, vitest currently running
    { type: "gate_start", phase: 8, commands: ["npm run lint", "npm run type-check", "npx vitest run"], command: null, at: "2026-12-08T10:00:00+00:00" },
    { type: "gate_progress", phase: 8, command: "npm run lint", ok: true, exitCode: 0, at: "2026-12-08T10:00:30+00:00" },
    { type: "gate_progress", phase: 8, command: "npm run type-check", ok: true, exitCode: 0, at: "2026-12-08T10:01:00+00:00" },
  ];
  const model = buildReportModel({
    state: { phase: "implementing", step: "gate", phaseIndex: 7, attempt: 1 },
    runs: [],
    phases: [{ number: 8, name: "Phase 8", done: false, tasks: [{ text: "T8.1" }] }],
    policy: {},
    events,
    gateLog: " ✓ src/a.test.ts (2 tests) 10ms\n",
    now: "2026-12-08T10:05:00+00:00",
  });
  const text = renderCurrentRun(model);
  check(
    "running multi-command gate shows first command without gate_progress (npx vitest run, not npm run lint/type-check)",
    row(text, "command:") === "command:        npx vitest run",
    row(text, "command:")
  );

  // Immediately after gate_start with zero gate_progress: shows first command (npm run lint)
  const modelFirst = buildReportModel({
    state: { phase: "implementing", step: "gate", phaseIndex: 7, attempt: 1 },
    runs: [],
    phases: [{ number: 8, name: "Phase 8", done: false, tasks: [{ text: "T8.1" }] }],
    policy: {},
    events: [
      { type: "gate_start", phase: 8, commands: ["npm run lint", "npm run type-check", "npx vitest run"], command: null, at: "2026-12-08T10:00:00+00:00" },
    ],
    now: "2026-12-08T10:00:10+00:00",
  });
  const textFirst = renderCurrentRun(modelFirst);
  check(
    "running gate with zero gate_progress shows commands[0] (npm run lint)",
    row(textFirst, "command:") === "command:        npm run lint",
    row(textFirst, "command:")
  );
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
} else {
  console.log("\nAll gate-resume progress watch-report checks passed.");
}
