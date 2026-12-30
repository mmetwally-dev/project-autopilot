#!/usr/bin/env node
// Backlog #6 Part C — watch-summary offset catch-up, compact projection,
// render indexing, and prep write coalescing.
//
// Verifies:
//   1. Interleaved skipped (`step`) and rendered events (`operator`, `gate_start`):
//      zero missed rendered events, 0 summary writes on `step`, 0 full run-dir rebuilds.
//   2. Restart before flush: unflushed watch-events.jsonl tail caught up on
//      peekSummary / readSummary / updateSummary.
//   3. Concurrent append & refresh: events appended between summary updates
//      are caught up in exact order (including updateSummary({ appendEvents })!).
//   4. Malformed JSON line AND partial trailing line lacking `\n`:
//      malformed lines skipped safely; incomplete trailing line stays unconsumed
//      until completed with `\n`, then parsed cleanly (multi-byte UTF-8 safe).
//   5. Log truncation and file replacement (inode / prefix mismatch):
//      triggers clean rebuild, never serves stale/corrupt events.
//   6. Old (version: 8), missing, and corrupt watch-summary.json caches rebuild cleanly.
//   7. Incremental-vs-rebuild parity: exact deepStrictEqual between incrementally
//      updated summary and rebuildSummary().
//   8. Fixed-time renderWatchReport parity: byte-for-byte identical report output
//      for live, failed, reused, interrupted (orchestratorKilledText), and final
//      gates — INCLUDING missing gate log files on disk (pre-extracted counts &
//      failure excerpts from compacted tails, plus app_server failures and
//      large diff_stat compaction).
//   9. Prep write coalescing: rapid setRunPreparing / prepareRun / updateRunSnapshots
//      after initRun coalesce to 1 pending timer and flush cleanly on finalizeRun /
//      flushPendingSummaryUpdates.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AP_SUMMARY_DEBOUNCE_MS = "60000";

const {
  SUMMARY_VERSION,
  summaryPath,
  rebuildSummary,
  readSummary,
  peekSummary,
  updateSummary,
  projectSummaryEvent,
} = await import("./watch-summary.mjs");
const { appendWatchEvent } = await import("./watch-events.mjs");
const { renderWatchReport } = await import("./run-history.mjs");
const { gateCommandLines } = await import("./gate-command-report.mjs");
const { buildReportModel, renderReport, failureReasonText } = await import("./watch-report.mjs");
const obs = await import("./run-observability.mjs");

const failures = [];
const check = (name, cond, extra) => {
  if (cond) console.log(`PASS ${name}`);
  else {
    failures.push(name);
    console.error(`FAIL ${name}${extra !== undefined ? ` :: ${JSON.stringify(extra)}` : ""}`);
  }
};

function makeFixture(prefix) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const mission = "06c-mission";
  const missionDir = path.join(repo, ".autopilot", "missions", mission);
  const runsDir = path.join(missionDir, "runs");
  const gatesDir = path.join(missionDir, "gates");
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(gatesDir, { recursive: true });
  fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify({
    mission,
    phase: "implementing",
    step: "run",
    phaseIndex: 0,
    attempt: 1,
    currentPhase: { name: "Implementation" },
  }, null, 2));
  return {
    repo,
    mission,
    missionDir,
    runsDir,
    gatesDir,
    eventsFile: path.join(missionDir, "watch-events.jsonl"),
    sumFile: summaryPath(repo, mission),
    cleanup: () => fs.rmSync(repo, { recursive: true, force: true }),
  };
}

function writeRun(runsDir, name, status, result = null) {
  const dir = path.join(runsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify(status, null, 2));
  if (result) fs.writeFileSync(path.join(dir, "result.json"), JSON.stringify(result, null, 2));
  return dir;
}

function makeLargeDiffStat(fileCount = 300) {
  const lines = [];
  for (let i = 0; i < fileCount; i++) {
    lines.push(` src/features/module-${String(i % 20).padStart(2, "0")}/service-${String(i).padStart(3, "0")}.ts | 12 ++++++------`);
  }
  lines.push(` ${fileCount} files changed, ${fileCount * 6} insertions(+), ${fileCount * 6} deletions(-)`);
  return lines.join("\n");
}

function makeLargeVitestTail({ files = 120, failed = 0, errorLine = "AssertionError: expected 1 to equal 2" } = {}) {
  const lines = [];
  for (let i = 0; i < files; i++) {
    lines.push(` \u001b[32m✓\u001b[39m packages/app/src/feature-${i}.test.ts (5 tests) ${10 + (i % 40)}ms`);
    lines.push(`     ✓ handles case ${i} properly with sufficient padding text to enlarge tail output`);
  }
  if (failed > 0) {
    lines.push(`FAIL packages/app/src/broken.test.ts > breaks loudly`);
    lines.push(errorLine);
    lines.push(`Error: secondary failure detail`);
  }
  lines.push(` Test Files  ${failed ? `${failed} failed | ` : ""}${files - failed} passed (${files})`);
  lines.push(`      Tests  ${failed ? `${failed} failed | ` : ""}${files * 5 - failed} passed (${files * 5})`);
  return lines.join("\n");
}

function makeLargeAppServerTail() {
  const noise = Array.from({ length: 120 }, (_, i) => `INFO booting subsystem ${i} with verbose diagnostic output padding`).join("\n");
  return [
    "app_server: the start command exited with code 1",
    "--- last server output ---",
    noise,
    "Error: EADDRINUSE: address already in use :::3000",
    "FATAL server terminated unexpectedly",
  ].join("\n");
}

// ── 1. SUMMARY_VERSION bumped & projectSummaryEvent purity/compaction ───────
check("version: SUMMARY_VERSION is 10", SUMMARY_VERSION === 10, SUMMARY_VERSION);
check("project: drops step events", projectSummaryEvent({ type: "step", step: "git_guard", phase: 1, at: "2026-01-01T00:00:00Z" }) === null);
{
  const bigStat = makeLargeDiffStat(300);
  const raw = { type: "diff_stat", phase: 2, attempt: 3, taskRef: "T2.1", at: "2026-01-01T00:00:01Z", stat: bigStat };
  const proj = projectSummaryEvent(raw);
  check("project: large diff_stat compacted drastically", proj.stat.length < 120 && bigStat.length > 10_000, [bigStat.length, proj.stat.length]);
  check("project: diff_stat keeps metadata & summary line",
    proj.phase === 2 && proj.attempt === 3 && proj.taskRef === "T2.1" && proj.at === raw.at
    && proj.stat === "300 files changed, 1800 insertions(+), 1800 deletions(-)", proj);
  check("project: does not mutate input diff_stat", raw.stat === bigStat);
}
{
  const rawTail = makeLargeVitestTail({ files: 120, failed: 2 });
  const rawEvent = {
    type: "gate_result",
    phase: 1,
    ok: false,
    commands: ["npx vitest run", "npx tsc --noEmit"],
    results: [
      { command: "npx vitest run", ok: false, exitCode: 1, logFile: "/nonexistent/missing-gate.log", tail: rawTail },
    ],
    at: "2026-01-01T00:00:02Z",
  };
  const proj = projectSummaryEvent(rawEvent);
  const beforeLines = gateCommandLines(rawEvent.commands, rawEvent.results);
  const afterLines = gateCommandLines(proj.commands, proj.results);
  check("project: large failing gate tail dropped", rawTail.length > 8000 && proj.results[0].tail === undefined, [rawTail.length, proj.results[0].tail]);
  check("project: gateCommandLines identical with missing log file", JSON.stringify(beforeLines) === JSON.stringify(afterLines), [beforeLines, afterLines]);
  check("project: NOT RUN row preserved", afterLines[1] === "NOT RUN npx tsc --noEmit", afterLines);
  check("project: does not mutate input gate_result", rawEvent.results[0].tail === rawTail);
}
{
  const appTail = makeLargeAppServerTail();
  const rawEvent = {
    type: "gate_result",
    phase: 1,
    ok: false,
    commands: ["app_server.start_command"],
    results: [{ command: "app_server.start_command", ok: false, exitCode: 1, logFile: "/nonexistent/app.log", tail: appTail }],
    at: "2026-01-01T00:00:03Z",
  };
  const proj = projectSummaryEvent(rawEvent);
  check("project: app_server missing-log gateCommandLines identical",
    JSON.stringify(gateCommandLines(rawEvent.commands, rawEvent.results)) === JSON.stringify(gateCommandLines(proj.commands, proj.results)));
}

// ── 2. Interleaved step + rendered events: 0 summary writes on step, 0 full rebuilds ─
{
  const f = makeFixture("6c-interleaved-");
  try {
    for (let i = 0; i < 15; i++) {
      writeRun(f.runsDir, `${String(i + 1).padStart(2, "0")}-implementer-r${i}`, {
        status: "completed", run_id: `r${i}`, role: "implementer", phase: "1", attempt: 1,
        taskRef: `T1.${i + 1}`, started_at: `2026-01-01T00:00:${String(i).padStart(2, "0")}Z`,
      });
    }
    readSummary(f.repo, f.mission); // seed cache

    const origWrite = fs.writeFileSync;
    const origRename = fs.renameSync;
    const origRead = fs.readFileSync;
    let summaryWrites = 0;
    let otherRunReads = 0;
    fs.writeFileSync = function (p, ...args) {
      if (String(p).includes("watch-summary.json")) summaryWrites++;
      return origWrite.call(this, p, ...args);
    };
    fs.renameSync = function (a, b) {
      if (String(b).endsWith("watch-summary.json")) summaryWrites++;
      return origRename.call(this, a, b);
    };
    fs.readFileSync = function (p, ...args) {
      const s = String(p);
      if (s.includes("/runs/") && /(status|result)\.json$/.test(s)) otherRunReads++;
      return origRead.call(this, p, ...args);
    };

    try {
      appendWatchEvent(f.missionDir, { type: "step", step: "s1", phase: 1, at: "2026-01-01T00:01:00Z" });
      appendWatchEvent(f.missionDir, { type: "step", step: "s2", phase: 1, at: "2026-01-01T00:01:01Z" });
      const writesAfterSteps = summaryWrites;
      const readsAfterSteps = otherRunReads;
      check("interleaved: step events cause 0 summary writes", writesAfterSteps === 0, writesAfterSteps);
      check("interleaved: step events cause 0 run-dir rebuild reads", readsAfterSteps === 0, readsAfterSteps);

      appendWatchEvent(f.missionDir, { type: "operator", reason: "note", note: "mid-step", at: "2026-01-01T00:01:02Z" });
      appendWatchEvent(f.missionDir, { type: "step", step: "s3", phase: 1, at: "2026-01-01T00:01:03Z" });
      appendWatchEvent(f.missionDir, { type: "gate_start", phase: 1, commands: ["npm test"], at: "2026-01-01T00:01:04Z" });
      appendWatchEvent(f.missionDir, { type: "step", step: "s4", phase: 1, at: "2026-01-01T00:01:05Z" });

      check("interleaved: 2 rendered events caused 0 full run-dir rebuilds", otherRunReads === 0, otherRunReads);
      check("interleaved: raw watch-events.jsonl keeps all 6 events incl. 4 steps",
        fs.readFileSync(f.eventsFile, "utf8").trim().split("\n").length === 6);

      const peeked = peekSummary(f.repo, f.mission);
      const readsAfterPeek = otherRunReads;
      check("interleaved: incremental peek reads 0 run dirs", readsAfterPeek === 0, readsAfterPeek);
      const rebuilt = rebuildSummary(f.repo, f.mission);
      check("interleaved: peekSummary sees both rendered events and 0 steps",
        peeked.events.map((e) => e.type).join(",") === "operator,gate_start",
        peeked.events.map((e) => e.type));
      assert.deepStrictEqual(peeked.events, rebuilt.events);
      assert.deepStrictEqual(peeked.eventsIndex.consumedOffset, rebuilt.eventsIndex.consumedOffset);
      check("interleaved: incremental peek == rebuildSummary", true);
    } finally {
      fs.writeFileSync = origWrite;
      fs.renameSync = origRename;
      fs.readFileSync = origRead;
    }
  } finally {
    f.cleanup();
  }
}

// ── 3. Restart before flush + concurrent append & refresh + appendEvents catch-up ─
{
  const f = makeFixture("6c-restart-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "a", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01Z",
    });
    fs.writeFileSync(f.eventsFile, JSON.stringify({ type: "operator", reason: "note", note: "e0", at: "2026-01-01T00:00:01Z" }) + "\n");
    readSummary(f.repo, f.mission);

    // Simulate external writer / restart before flush (bypass updateSummary).
    fs.appendFileSync(f.eventsFile,
      JSON.stringify({ type: "step", step: "pre", phase: 1, at: "2026-01-01T00:00:02Z" }) + "\n"
      + JSON.stringify({ type: "operator", reason: "note", note: "unflushed-1", at: "2026-01-01T00:00:03Z" }) + "\n"
    );

    // Even updateSummary({ appendEvents }) MUST catch up earlier unconsumed lines first!
    const afterUpdate = updateSummary(f.repo, f.mission, {
      appendEvents: [{ type: "operator", reason: "note", note: "direct-append", at: "2026-01-01T00:00:04Z" }],
    });
    check("catch-up before appendEvents: zero missed events",
      afterUpdate.events.map((e) => e.note).join(",") === "e0,unflushed-1,direct-append",
      afterUpdate.events.map((e) => e.note));

    // Concurrent append already on disk with matching appendEvents must NOT duplicate!
    const dupEvent = { type: "operator", reason: "note", note: "on-disk-and-passed", at: "2026-01-01T00:00:05Z" };
    fs.appendFileSync(f.eventsFile, JSON.stringify(dupEvent) + "\n");
    const afterDedup = updateSummary(f.repo, f.mission, { appendEvents: [dupEvent] });
    check("catch-up before appendEvents: no duplicate when already on disk",
      afterDedup.events.filter((e) => e.note === "on-disk-and-passed").length === 1,
      afterDedup.events.map((e) => e.note));

    // readSummary catches up unflushed tail and persists it.
    fs.appendFileSync(f.eventsFile, JSON.stringify({ type: "operator", reason: "note", note: "after-restart", at: "2026-01-01T00:00:06Z" }) + "\n");
    const afterRead = readSummary(f.repo, f.mission);
    check("restart: readSummary catches up unflushed tail",
      afterRead.events.some((e) => e.note === "after-restart"));
    const persisted = JSON.parse(fs.readFileSync(f.sumFile, "utf8"));
    check("restart: readSummary persists caught-up tail",
      persisted.events.some((e) => e.note === "after-restart"));
  } finally {
    f.cleanup();
  }
}

// ── 4. Malformed JSON line + partial trailing line without `\n` (UTF-8 safe) ─
{
  const f = makeFixture("6c-partial-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "a", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01Z",
    });
    fs.writeFileSync(f.eventsFile, JSON.stringify({ type: "operator", reason: "note", note: "initial ✓", at: "2026-01-01T00:00:01Z" }) + "\n");
    const base = readSummary(f.repo, f.mission);

    // Append malformed complete line + incomplete trailing line (no `\n`, multi-byte UTF-8).
    const partialLine = JSON.stringify({ type: "operator", reason: "note", note: "completed-later 🚀", at: "2026-01-01T00:00:03Z" });
    const splitAt = Math.floor(partialLine.length / 2);
    const badChunk = "{not valid json\n" + partialLine.slice(0, splitAt);
    fs.appendFileSync(f.eventsFile, badChunk);

    const midPeek = peekSummary(f.repo, f.mission);
    check("partial: malformed line skipped without crashing", midPeek.events.length === 1 && midPeek.events[0].note === "initial ✓", midPeek.events);
    check("partial: consumedOffset did not pass incomplete line",
      midPeek.eventsIndex.consumedOffset === base.eventsIndex.consumedOffset + Buffer.byteLength("{not valid json\n", "utf8"),
      [midPeek.eventsIndex.consumedOffset, base.eventsIndex.consumedOffset]);

    // Persist mid-state via readSummary, then finish the trailing line.
    readSummary(f.repo, f.mission);
    fs.appendFileSync(f.eventsFile, partialLine.slice(splitAt) + "\n");
    const finalSum = readSummary(f.repo, f.mission);
    const rebuilt = rebuildSummary(f.repo, f.mission);
    check("partial: completed line parsed cleanly",
      finalSum.events.map((e) => e.note).join(",") === "initial ✓,completed-later 🚀",
      finalSum.events.map((e) => e.note));
    assert.deepStrictEqual(finalSum, rebuilt);
    check("partial: final summary equals rebuildSummary", true);
  } finally {
    f.cleanup();
  }
}

// ── 5. Truncation and file replacement trigger clean rebuild ────────────────
{
  const f = makeFixture("6c-truncate-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "a", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01Z",
    });
    fs.writeFileSync(f.eventsFile,
      JSON.stringify({ type: "operator", reason: "note", note: "old-1", at: "2026-01-01T00:00:01Z" }) + "\n"
      + JSON.stringify({ type: "operator", reason: "note", note: "old-2", at: "2026-01-01T00:00:02Z" }) + "\n"
      + JSON.stringify({ type: "operator", reason: "note", note: "old-3", at: "2026-01-01T00:00:03Z" }) + "\n"
    );
    readSummary(f.repo, f.mission);

    // Truncate to a shorter file.
    fs.writeFileSync(f.eventsFile, JSON.stringify({ type: "operator", reason: "note", note: "trunc", at: "2026-01-01T00:00:04Z" }) + "\n");
    const afterTrunc = peekSummary(f.repo, f.mission);
    check("truncate: rebuilds cleanly without stale events",
      afterTrunc.events.length === 1 && afterTrunc.events[0].note === "trunc", afterTrunc.events);
    readSummary(f.repo, f.mission);

    // Replace file via atomic rename (new inode, longer content with different prefix).
    const tmp = f.eventsFile + ".new";
    fs.writeFileSync(tmp,
      JSON.stringify({ type: "operator", reason: "note", note: "replaced-1", at: "2026-01-01T00:00:10Z" }) + "\n"
      + JSON.stringify({ type: "operator", reason: "note", note: "replaced-2", at: "2026-01-01T00:00:11Z" }) + "\n"
    );
    fs.renameSync(tmp, f.eventsFile);
    const afterReplace = readSummary(f.repo, f.mission);
    check("replace: rebuilds cleanly on inode/prefix mismatch",
      afterReplace.events.map((e) => e.note).join(",") === "replaced-1,replaced-2",
      afterReplace.events.map((e) => e.note));
  } finally {
    f.cleanup();
  }
}

// ── 6. Old (version: 8), missing, and corrupt caches rebuild cleanly ────────
{
  const f = makeFixture("6c-cache-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "a", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01Z",
    });
    fs.writeFileSync(f.eventsFile, JSON.stringify({ type: "operator", reason: "note", note: "ok", at: "2026-01-01T00:00:01Z" }) + "\n");

    // Missing
    const fromMissing = readSummary(f.repo, f.mission);
    check("cache missing: rebuilds cleanly", fromMissing.version === SUMMARY_VERSION && fromMissing.events.length === 1);

    // Old version 8
    const v8 = { ...fromMissing, version: 8, events: [{ type: "operator", reason: "note", note: "stale-v8", at: "2026-01-01T00:00:00Z" }] };
    fs.writeFileSync(f.sumFile, JSON.stringify(v8));
    const fromV8 = readSummary(f.repo, f.mission);
    check("cache v8: rebuilds cleanly to v10", fromV8.version === SUMMARY_VERSION && fromV8.events[0].note === "ok", fromV8.events);

    // Old version 9
    const v9 = { ...fromMissing, version: 9, events: [{ type: "operator", reason: "note", note: "stale-v9", at: "2026-01-01T00:00:00Z" }] };
    fs.writeFileSync(f.sumFile, JSON.stringify(v9));
    const fromV9 = readSummary(f.repo, f.mission);
    check("cache v9: rebuilds cleanly to v10", fromV9.version === SUMMARY_VERSION && fromV9.events[0].note === "ok", fromV9.events);

    // Corrupt JSON
    fs.writeFileSync(f.sumFile, "{broken json!!!");
    const fromCorrupt = readSummary(f.repo, f.mission);
    check("cache corrupt: rebuilds cleanly", fromCorrupt.version === SUMMARY_VERSION && fromCorrupt.events[0].note === "ok");

    // Wrong events type (corrupt schema)
    fs.writeFileSync(f.sumFile, JSON.stringify({ version: SUMMARY_VERSION, runs: [], events: "not-an-array" }));
    const fromBadSchema = readSummary(f.repo, f.mission);
    check("cache corrupt schema: rebuilds cleanly", fromBadSchema.version === SUMMARY_VERSION && fromBadSchema.events.length === 1);
  } finally {
    f.cleanup();
  }
}

// ── 7. Fixed-time renderWatchReport parity (live, failed, reused, interrupted, final, missing logs) ─
{
  const f = makeFixture("6c-parity-");
  try {
    const fixedNow = "2026-01-02T12:00:00+00:00";
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "r1", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T10:00:00+00:00", finished_at: "2026-01-01T10:05:00+00:00",
    });
    writeRun(f.runsDir, "02-verifier-b", {
      status: "interrupted", run_id: "r2", role: "verifier", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T10:06:00+00:00", interrupted_at: "2026-01-01T10:08:00+00:00",
    });
    writeRun(f.runsDir, "03-verifier-c", {
      status: "completed", run_id: "r3", role: "verifier", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T10:10:00+00:00", finished_at: "2026-01-01T10:15:00+00:00", decision: "PASS",
    });
    writeRun(f.runsDir, "04-implementer-d", {
      status: "running", run_id: "r4", role: "implementer", phase: "2", attempt: 1,
      taskRef: "T2.1", started_at: "2026-01-01T11:00:00+00:00",
    });

    const missingFailLog = path.join(f.gatesDir, "missing-fail.log");
    const missingAppLog = path.join(f.gatesDir, "missing-app.log");
    const liveLog = path.join(f.gatesDir, "live-pass.log");
    fs.writeFileSync(liveLog, " Test Files  5 passed (5)\n      Tests  20 passed (20)\n");

    const rawEvents = [
      { type: "step", step: "prep", phase: 1, at: "2026-01-01T10:00:00+00:00" },
      { type: "diff_stat", phase: 1, attempt: 1, taskRef: "T1.1", stat: makeLargeDiffStat(250), at: "2026-01-01T10:04:00+00:00" },
      { type: "orchestrator_exit", at: "2026-01-01T10:07:00+00:00", reason: "SIGTERM" },
      { type: "gate_start", phase: 1, commands: ["npx vitest run", "npx tsc --noEmit"], at: "2026-01-01T10:11:00+00:00" },
      { type: "gate_progress", phase: 1, command: "npx vitest run", ok: false, exitCode: 1, logFile: missingFailLog, tail: makeLargeVitestTail({ files: 100, failed: 3 }), at: "2026-01-01T10:11:30+00:00" },
      { type: "gate_result", phase: 1, ok: false, durationMs: 30000, commands: ["npx vitest run", "npx tsc --noEmit"], results: [
        { command: "npx vitest run", ok: false, exitCode: 1, logFile: missingFailLog, tail: makeLargeVitestTail({ files: 100, failed: 3 }) },
      ], at: "2026-01-01T10:12:00+00:00" },
      { type: "gate_start", phase: 1, reused: true, commands: ["npx vitest run"], at: "2026-01-01T10:13:00+00:00" },
      { type: "gate_result", phase: 1, reused: true, ok: true, durationMs: 0, commands: ["npx vitest run"], results: [
        { command: "npx vitest run", ok: true, exitCode: 0, logFile: liveLog },
      ], at: "2026-01-01T10:13:01+00:00" },
      { type: "gate_start", phase: 2, label: "final gate", commands: ["app_server.start_command"], at: "2026-01-01T11:01:00+00:00" },
      { type: "gate_result", phase: 2, label: "final gate", ok: false, durationMs: 5000, commands: ["app_server.start_command"], results: [
        { command: "app_server.start_command", ok: false, exitCode: 1, logFile: missingAppLog, tail: makeLargeAppServerTail() },
      ], at: "2026-01-01T11:01:05+00:00" },
      { type: "step", step: "done", phase: 2, at: "2026-01-01T11:01:06+00:00" },
      { type: "fast_gate_checkpoint", phase: 1, fullConfirmed: true, reason: "risk-matched", matchedRiskGlobs: ["src/auth/**"], treeDigest: "abcdef1234567890", at: "2026-01-01T10:14:00+00:00" },
    ];
    fs.writeFileSync(f.eventsFile, rawEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const compactedSummary = readSummary(f.repo, f.mission);
    const renderedCompacted = renderWatchReport(f.repo, f.mission, { now: fixedNow, ownerAlive: false });
    const renderedRaw = renderWatchReport(f.repo, f.mission, { now: fixedNow, ownerAlive: false, events: rawEvents });

    check("parity: byte-for-byte identical report (raw vs compacted, incl. missing logs & orchestratorKilledText)",
      renderedCompacted === renderedRaw);
    check("parity: report contains orchestrator killed & retry",
      renderedCompacted.includes("orchestrator killed") && renderedCompacted.includes("retry"),
      renderedCompacted);
    check("parity: report contains missing-log failure counts & excerpt",
      renderedCompacted.includes("497/500 tests passed, 3 failed (97/100 files)")
      && renderedCompacted.includes("FAIL packages/app/src/broken.test.ts > breaks loudly")
      && renderedCompacted.includes("Error: secondary failure detail"),
      renderedCompacted);
    check("parity: report contains app_server missing-log excerpt",
      renderedCompacted.includes("EADDRINUSE"), renderedCompacted);
    check("parity: report contains NOT RUN row",
      renderedCompacted.includes("NOT RUN npx tsc --noEmit"), renderedCompacted);
    check("parity: compacted summary much smaller than raw jsonl",
      fs.statSync(f.sumFile).size < fs.statSync(f.eventsFile).size / 2,
      [fs.statSync(f.sumFile).size, fs.statSync(f.eventsFile).size]);
    // Also verify raw buildReportModel + renderReport directly matches
    const state = JSON.parse(fs.readFileSync(path.join(f.repo, ".autopilot", "state.json"), "utf8"));
    const mRaw = buildReportModel({ state, runs: compactedSummary.runs, events: rawEvents, now: fixedNow, ownerAlive: false });
    const mCmp = buildReportModel({ state, runs: compactedSummary.runs, events: compactedSummary.events, now: fixedNow, ownerAlive: false });
    check("parity: direct buildReportModel + renderReport identical",
      renderReport(mRaw) === renderReport(mCmp));
  } finally {
    f.cleanup();
  }
}

// ── 8. Prep write coalescing (initRun immediate, prep debounced, finalize flushes) ─
{
  const f = makeFixture("6c-prep-");
  try {
    const origRename = fs.renameSync;
    let sumWrites = 0;
    fs.renameSync = function (a, b) {
      if (String(b).endsWith("watch-summary.json")) sumWrites++;
      return origRename.call(this, a, b);
    };
    try {
      const dir = path.join(f.runsDir, "01-implementer-prep");
      obs.initRun(dir, { pid: process.pid, role: "implementer", phase: 1, attempt: 1, taskRef: "T1.1", runId: "prep1", deferStart: true });
      const afterInit = sumWrites;
      check("prep: initRun flushes summary immediately", afterInit === 1, afterInit);

      obs.setRunPreparing(dir, "git-guard");
      const afterSetPrep1 = sumWrites;
      check("prep: setRunPreparing flushes blocking-step label immediately",
        afterSetPrep1 === afterInit + 1 && obs.pendingSummaryUpdateCount() === 0,
        [afterSetPrep1, afterInit, obs.pendingSummaryUpdateCount()]);
      const afterGitGuard = JSON.parse(fs.readFileSync(f.sumFile, "utf8")).runs.find((r) => r.id === "prep1");
      check("prep: flushed summary shows preparing: git-guard",
        afterGitGuard && afterGitGuard.last_action === "preparing: git-guard", afterGitGuard);

      obs.prepareRun(dir, { action: "git-guard", durationMs: 120 });
      obs.updateRunSnapshots(dir, { snapshotBeforeStartedAt: "2026-01-01T00:00:00Z", snapshotBeforeAt: "2026-01-01T00:00:01Z" });
      obs.prepareRun(dir, { action: "snapshot-before", detail: "fresh", durationMs: 1000 });
      check("prep: post-step/metadata prep calls coalesce (0 extra writes, 1 pending)",
        sumWrites === afterSetPrep1 && obs.pendingSummaryUpdateCount() === 1,
        [sumWrites, afterSetPrep1, obs.pendingSummaryUpdateCount()]);

      obs.setRunPreparing(dir, "snapshot-before");
      const afterSetPrep2 = sumWrites;
      check("prep: next setRunPreparing flushes immediately and clears pending timer",
        afterSetPrep2 === afterSetPrep1 + 1 && obs.pendingSummaryUpdateCount() === 0,
        [afterSetPrep2, afterSetPrep1, obs.pendingSummaryUpdateCount()]);
      const afterSnapLabel = JSON.parse(fs.readFileSync(f.sumFile, "utf8")).runs.find((r) => r.id === "prep1");
      check("prep: flushed summary shows preparing: snapshot-before and snapshotBeforeAt",
        afterSnapLabel && afterSnapLabel.last_action === "preparing: snapshot-before"
        && afterSnapLabel.snapshotBeforeAt === "2026-01-01T00:00:01Z", afterSnapLabel);

      obs.updateRunSnapshots(dir, { snapshotBeforeStartedAt: "2026-01-01T00:00:02Z", snapshotBeforeAt: "2026-01-01T00:00:03Z" });
      check("prep: updateRunSnapshots coalesces after setRunPreparing",
        sumWrites === afterSetPrep2 && obs.pendingSummaryUpdateCount() === 1,
        [sumWrites, afterSetPrep2, obs.pendingSummaryUpdateCount()]);
      obs.flushPendingSummaryUpdates(dir);
      check("prep: flushPendingSummaryUpdates flushes immediately",
        sumWrites === afterSetPrep2 + 1 && obs.pendingSummaryUpdateCount() === 0,
        [sumWrites, obs.pendingSummaryUpdateCount()]);
      const flushed = JSON.parse(fs.readFileSync(f.sumFile, "utf8"));
      const rec = flushed.runs.find((r) => r.id === "prep1");
      check("prep: flushed summary contains updated snapshotBeforeAt", rec && rec.snapshotBeforeAt === "2026-01-01T00:00:03Z", rec);

      obs.updateRunSnapshots(dir, { snapshotAfterStartedAt: "2026-01-01T00:01:00Z", snapshotAfterAt: "2026-01-01T00:01:01Z" });
      check("prep: snapshot-after also coalesces", obs.pendingSummaryUpdateCount() === 1);
      obs.finalizeRun(dir, { status: "completed", exitCode: 0, decision: "PASS", startedAt: "2026-01-01T00:00:00Z" });
      check("prep: finalizeRun flushes immediately (0 pending)", obs.pendingSummaryUpdateCount() === 0);
      const afterFinal = JSON.parse(fs.readFileSync(f.sumFile, "utf8")).runs.find((r) => r.id === "prep1");
      check("prep: finalized summary carries snapshotAfterAt and completed status",
        afterFinal.status === "completed" && afterFinal.snapshotAfterAt === "2026-01-01T00:01:01Z", afterFinal);
    } finally {
      fs.renameSync = origRename;
    }
  } finally {
    f.cleanup();
  }
}

// ── 9. Sol review regression tests (findings 1–6 & 8) ───────────────────────

// 9.1 (P1): Concurrent file creation during rebuild never stamps unread offset
{
  const f = makeFixture("6c-sol-r1-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "a", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01Z",
    });
    // Missing file rebuild records strictly zero/null metadata
    const emptyRebuild = rebuildSummary(f.repo, f.mission);
    check("sol-1: missing file rebuild records consumedOffset=0 and null meta",
      emptyRebuild.eventsIndex.consumedOffset === 0
      && emptyRebuild.eventsIndex.bytes === 0
      && emptyRebuild.eventsIndex.mtimeMs === null
      && emptyRebuild.eventsIndex.ino === null
      && emptyRebuild.eventsIndex.dev === null
      && emptyRebuild.eventsIndex.headBytes === 0
      && emptyRebuild.eventsIndex.headHash === null
      && emptyRebuild.eventsIndex.tailBytes === 0
      && emptyRebuild.eventsIndex.tailHash === null,
      emptyRebuild.eventsIndex);

    // Simulate concurrent file creation right when openSync throws ENOENT
    const origOpen = fs.openSync;
    let injected = false;
    fs.openSync = function (p, ...args) {
      if (!injected && String(p) === f.eventsFile) {
        injected = true;
        fs.writeFileSync(f.eventsFile, JSON.stringify({ type: "operator", reason: "note", note: "race-created", at: "2026-01-01T00:00:02Z" }) + "\n");
        const err = new Error("ENOENT simulated race");
        err.code = "ENOENT";
        throw err;
      }
      return origOpen.call(this, p, ...args);
    };
    let raced;
    try {
      raced = rebuildSummary(f.repo, f.mission, { persist: true });
    } finally {
      fs.openSync = origOpen;
    }
    check("sol-1: race rebuild stores 0 events and consumedOffset=0",
      raced.events.length === 0 && raced.eventsIndex.consumedOffset === 0 && raced.eventsIndex.mtimeMs === null,
      raced.eventsIndex);
    const afterRacePeek = peekSummary(f.repo, f.mission);
    const afterRaceRead = readSummary(f.repo, f.mission);
    check("sol-1: subsequent peek/read consumes concurrently created file in full",
      afterRacePeek.events.some((e) => e.note === "race-created")
      && afterRaceRead.events.some((e) => e.note === "race-created"),
      [afterRacePeek.events, afterRaceRead.events]);
  } finally {
    f.cleanup();
  }
}

// 9.2 (P1): Same-size in-place rewrite masked by newer run dir + truncate-and-regrow preserving first 256 bytes
{
  const f = makeFixture("6c-sol-r2-");
  try {
    const runStatus = path.join(writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "a", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01Z",
    }), "status.json");
    // Ensure a newer run dir masks mission-wide sourceMtimeMs
    const farFuture = new Date(Date.now() + 120_000);
    fs.utimesSync(runStatus, farFuture, farFuture);

    const pad = "x".repeat(300);
    const line1 = JSON.stringify({ type: "operator", reason: "note", note: "orig-A", pad, at: "2026-01-01T00:00:01Z" }) + "\n";
    const line2 = JSON.stringify({ type: "operator", reason: "note", note: "orig-B", pad, at: "2026-01-01T00:00:02Z" }) + "\n";
    fs.writeFileSync(f.eventsFile, line1 + line2);
    const base = readSummary(f.repo, f.mission);
    const origSize = fs.statSync(f.eventsFile).size;

    // (a) Same-size in-place rewrite in the middle, advancing events mtime while still < runStatus mtime
    const sameSizeLine2 = JSON.stringify({ type: "operator", reason: "note", note: "edit-B", pad, at: "2026-01-01T00:00:02Z" }) + "\n";
    assert.equal(Buffer.byteLength(line2), Buffer.byteLength(sameSizeLine2));
    const midTime = new Date(Date.now() + 10_000);
    fs.writeFileSync(f.eventsFile, line1 + sameSizeLine2);
    fs.utimesSync(f.eventsFile, midTime, midTime);
    check("sol-2a: same-size rewrite keeps file size unchanged & masked by run mtime",
      fs.statSync(f.eventsFile).size === origSize && fs.statSync(f.eventsFile).mtimeMs < farFuture.getTime());

    const afterRewritePeek = peekSummary(f.repo, f.mission);
    const afterRewriteRead = readSummary(f.repo, f.mission);
    check("sol-2a: peekSummary detects same-size in-place rewrite",
      afterRewritePeek.events.map((e) => e.note).join(",") === "orig-A,edit-B",
      afterRewritePeek.events.map((e) => e.note));
    check("sol-2a: readSummary detects same-size in-place rewrite",
      afterRewriteRead.events.map((e) => e.note).join(",") === "orig-A,edit-B",
      afterRewriteRead.events.map((e) => e.note));

    // (b) Truncate-and-regrow preserving exact first 256 bytes (same inode) and even forcing same mtimeMs
    const curStat = fs.statSync(f.eventsFile);
    const first256 = fs.readFileSync(f.eventsFile).subarray(0, 256);
    assert.equal(first256.length, 256);
    const regrownLine2 = JSON.stringify({ type: "operator", reason: "note", note: "regrow-2", pad, at: "2026-01-01T00:00:03Z" }) + "\n";
    const regrownLine3 = JSON.stringify({ type: "operator", reason: "note", note: "regrow-3", pad, at: "2026-01-01T00:00:04Z" }) + "\n";
    const fd = fs.openSync(f.eventsFile, "r+");
    try {
      fs.ftruncateSync(fd, 0);
      const buf = Buffer.from(line1 + regrownLine2 + regrownLine3, "utf8");
      assert.ok(buf.subarray(0, 256).equals(first256), "first 256 bytes preserved");
      fs.writeSync(fd, buf, 0, buf.length, 0);
      fs.futimesSync(fd, curStat.atime, curStat.mtime);
    } finally {
      fs.closeSync(fd);
    }
    const afterRegrowPeek = peekSummary(f.repo, f.mission);
    const afterRegrowRead = readSummary(f.repo, f.mission);
    check("sol-2b: tailHash detects truncate-and-regrow preserving first 256 bytes (peek)",
      afterRegrowPeek.events.map((e) => e.note).join(",") === "orig-A,regrow-2,regrow-3",
      afterRegrowPeek.events.map((e) => e.note));
    check("sol-2b: tailHash detects truncate-and-regrow preserving first 256 bytes (read)",
      afterRegrowRead.events.map((e) => e.note).join(",") === "orig-A,regrow-2,regrow-3",
      afterRegrowRead.events.map((e) => e.note));

    // (c) Same-size middle-of-file rewrite when log ends in an unconsumed partial trailing line
    //     (head 256 bytes AND consumed-end tail 256 bytes both unchanged, masked by newer run mtime).
    const line1c = JSON.stringify({ type: "operator", reason: "note", note: "head-1", pad, at: "2026-01-01T00:00:01Z" }) + "\n";
    const line2c = JSON.stringify({ type: "operator", reason: "note", note: "mid-OLD", pad, at: "2026-01-01T00:00:02Z" }) + "\n";
    const line3c = JSON.stringify({ type: "operator", reason: "note", note: "tail-3", pad, at: "2026-01-01T00:00:03Z" }) + "\n";
    const partialTail = '{"type":"operator","reason":"note","note":"partial-unflushed';
    fs.writeFileSync(f.eventsFile, line1c + line2c + line3c + partialTail);
    readSummary(f.repo, f.mission, { force: true });
    const origPartialSize = fs.statSync(f.eventsFile).size;
    const origPartialContent = fs.readFileSync(f.eventsFile);
    const consumedLen = Buffer.byteLength(line1c + line2c + line3c);
    assert.ok(origPartialSize > consumedLen, "file ends in unconsumed partial trailing line");

    const line2cNew = JSON.stringify({ type: "operator", reason: "note", note: "mid-NEW", pad, at: "2026-01-01T00:00:02Z" }) + "\n";
    assert.equal(Buffer.byteLength(line2c), Buffer.byteLength(line2cNew));
    const rewrittenBuf = Buffer.from(line1c + line2cNew + line3c + partialTail, "utf8");
    assert.equal(rewrittenBuf.length, origPartialSize);
    assert.ok(rewrittenBuf.subarray(0, 256).equals(origPartialContent.subarray(0, 256)), "head 256 unchanged");
    assert.ok(
      rewrittenBuf.subarray(consumedLen - 256, consumedLen).equals(origPartialContent.subarray(consumedLen - 256, consumedLen)),
      "consumed tail 256 unchanged"
    );
    const laterTime = new Date(Date.now() + 20_000);
    fs.writeFileSync(f.eventsFile, rewrittenBuf);
    fs.utimesSync(f.eventsFile, laterTime, laterTime);
    check("sol-2c: partial-tail same-size rewrite stays masked by run mtime",
      fs.statSync(f.eventsFile).size === origPartialSize && fs.statSync(f.eventsFile).mtimeMs < farFuture.getTime());
    const afterPartialRewritePeek = peekSummary(f.repo, f.mission);
    const afterPartialRewriteReb = rebuildSummary(f.repo, f.mission);
    check("sol-2c: peekSummary detects middle-of-file same-size rewrite with partial trailing line",
      afterPartialRewritePeek.events.map((e) => e.note).join(",") === "head-1,mid-NEW,tail-3"
      && JSON.stringify(afterPartialRewritePeek.events) === JSON.stringify(afterPartialRewriteReb.events),
      afterPartialRewritePeek.events.map((e) => e.note));
    const afterPartialRewriteRead = readSummary(f.repo, f.mission);
    check("sol-2c: readSummary detects middle-of-file same-size rewrite with partial trailing line",
      afterPartialRewriteRead.events.map((e) => e.note).join(",") === "head-1,mid-NEW,tail-3",
      afterPartialRewriteRead.events.map((e) => e.note));
    void base;
  } finally {
    f.cleanup();
  }
}

// 9.3 (P1): First appendWatchEvent after a crashed partial line (no trailing '\n')
{
  const f = makeFixture("6c-sol-r3-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "a", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01Z",
    });
    fs.writeFileSync(f.eventsFile,
      JSON.stringify({ type: "operator", reason: "note", note: "before-crash", at: "2026-01-01T00:00:01Z" }) + "\n"
      + '{"type":"operator","reason":"note","note":"truncated-frag'
    );
    readSummary(f.repo, f.mission);

    appendWatchEvent(f.missionDir, { type: "operator", reason: "note", note: "survived-after-partial", at: "2026-01-01T00:00:02Z" });
    const peeked = peekSummary(f.repo, f.mission);
    const read = readSummary(f.repo, f.mission);
    const report = renderWatchReport(f.repo, f.mission, { now: "2026-01-01T00:10:00Z", ownerAlive: false });
    check("sol-3: appendWatchEvent after partial line preserves new event in peekSummary",
      peeked.events.some((e) => e.note === "survived-after-partial"), peeked.events);
    check("sol-3: appendWatchEvent after partial line preserves new event in readSummary",
      read.events.some((e) => e.note === "survived-after-partial"), read.events);
    check("sol-3: appendWatchEvent after partial line appears in renderWatchReport",
      report.includes("survived-after-partial"), report);
  } finally {
    f.cleanup();
  }
}

// 9.4 (P2): appendEvents deduplication when non-trailing or already consumed by competing refresh
{
  const f = makeFixture("6c-sol-r4-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "a", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01Z",
    });
    const evA = { type: "operator", reason: "note", note: "A", at: "2026-01-01T00:00:01Z" };
    const evB = { type: "operator", reason: "note", note: "B", at: "2026-01-01T00:00:02Z" };
    fs.writeFileSync(f.eventsFile, JSON.stringify(evA) + "\n");
    readSummary(f.repo, f.mission);

    // Append A? No: A already on disk, B appended; updateSummary({ appendEvents: [A] })
    fs.appendFileSync(f.eventsFile, JSON.stringify(evB) + "\n");
    const afterNonTrailing = updateSummary(f.repo, f.mission, { appendEvents: [evA] });
    check("sol-4: A, B on disk + appendEvents:[A] does not duplicate A",
      afterNonTrailing.events.map((e) => e.note).join(",") === "A,B",
      afterNonTrailing.events.map((e) => e.note));

    // Competing refresh already consumed C before updateSummary({ appendEvents: [C] })
    const evC = { type: "operator", reason: "note", note: "C", at: "2026-01-01T00:00:03Z" };
    fs.appendFileSync(f.eventsFile, JSON.stringify(evC) + "\n");
    readSummary(f.repo, f.mission); // competing refresh consumes C
    const afterCompeting = updateSummary(f.repo, f.mission, { appendEvents: [{ at: evC.at, note: evC.note, reason: evC.reason, type: evC.type }] });
    check("sol-4: competing refresh consumed C + appendEvents:[C] (different key order) does not duplicate C",
      afterCompeting.events.map((e) => e.note).join(",") === "A,B,C",
      afterCompeting.events.map((e) => e.note));

    // Pending appendEvents supplied BEFORE JSONL record arrives on disk -> reconciled to 1 copy in exact JSONL order
    const evD = { type: "operator", reason: "note", note: "D", at: "2026-01-01T00:00:04Z" };
    const evE = { type: "operator", reason: "note", note: "E", at: "2026-01-01T00:00:05Z" };
    const beforeDisk = updateSummary(f.repo, f.mission, { appendEvents: [evE] });
    check("sol-4b: pending appendEvents visible before disk write",
      beforeDisk.events.map((e) => e.note).join(",") === "A,B,C,E"
      && Array.isArray(beforeDisk.eventsIndex.pendingAppendKeys)
      && beforeDisk.eventsIndex.pendingAppendKeys.length === 1,
      beforeDisk.eventsIndex);
    // D lands on disk BEFORE E, then E lands on disk
    fs.appendFileSync(f.eventsFile, JSON.stringify(evD) + "\n" + JSON.stringify(evE) + "\n");
    const rebDE = rebuildSummary(f.repo, f.mission);
    const peekDE = peekSummary(f.repo, f.mission);
    const readDE = readSummary(f.repo, f.mission);
    const updDE = updateSummary(f.repo, f.mission, {});
    check("sol-4b: pending E reconciled with disk [D,E] -> single copy in exact JSONL order (peek)",
      peekDE.events.map((e) => e.note).join(",") === "A,B,C,D,E"
      && JSON.stringify(peekDE.events) === JSON.stringify(rebDE.events)
      && !peekDE.eventsIndex.pendingAppendKeys,
      [peekDE.events.map((e) => e.note), peekDE.eventsIndex.pendingAppendKeys]);
    check("sol-4b: pending E reconciled with disk [D,E] -> single copy in exact JSONL order (read/update)",
      readDE.events.map((e) => e.note).join(",") === "A,B,C,D,E"
      && updDE.events.map((e) => e.note).join(",") === "A,B,C,D,E"
      && !readDE.eventsIndex.pendingAppendKeys,
      [readDE.events.map((e) => e.note), updDE.events.map((e) => e.note)]);

    // Genuine duplicate [F, F] on disk after pending appendEvents:[F] -> preserves 2 copies
    const evF = { type: "operator", reason: "note", note: "F", at: "2026-01-01T00:00:06Z" };
    updateSummary(f.repo, f.mission, { appendEvents: [evF] });
    fs.appendFileSync(f.eventsFile, JSON.stringify(evF) + "\n" + JSON.stringify(evF) + "\n");
    const rebFF = rebuildSummary(f.repo, f.mission);
    const peekFF = peekSummary(f.repo, f.mission);
    const readFF = readSummary(f.repo, f.mission);
    check("sol-4c: genuine duplicate [F,F] on disk after pending appendEvents:[F] preserves 2 copies",
      peekFF.events.map((e) => e.note).join(",") === "A,B,C,D,E,F,F"
      && readFF.events.map((e) => e.note).join(",") === "A,B,C,D,E,F,F"
      && JSON.stringify(readFF.events) === JSON.stringify(rebFF.events)
      && !readFF.eventsIndex.pendingAppendKeys,
      [peekFF.events.map((e) => e.note), readFF.events.map((e) => e.note)]);

    // P2 #1a: [start A on disk, start B pending, result A arrives on disk]
    // -> [start A, result A, start B] (gate A completed, gate B NOT completed)
    const startA = { type: "gate_start", phase: 1, label: "gate-A", commands: ["npm test"], at: "2026-01-01T00:01:00+00:00" };
    const startB = { type: "gate_start", phase: 2, label: "gate-B", commands: ["npm run build"], at: "2026-01-01T00:01:01+00:00" };
    const resultA = { type: "gate_result", phase: 1, label: "gate-A", ok: true, durationMs: 1000, commands: ["npm test"], results: [{ command: "npm test", ok: true, exitCode: 0 }], at: "2026-01-01T00:01:02+00:00" };
    fs.appendFileSync(f.eventsFile, JSON.stringify(startA) + "\n");
    readSummary(f.repo, f.mission);
    updateSummary(f.repo, f.mission, { appendEvents: [startB] });
    fs.appendFileSync(f.eventsFile, JSON.stringify(resultA) + "\n");

    const peekOrder = peekSummary(f.repo, f.mission);
    const readOrder = readSummary(f.repo, f.mission);
    const orderTypes = (sum) => sum.events.slice(-3).map((e) => `${e.type}:${e.label}`);
    check("sol-4d: pending startB stays AFTER newly arrived disk resultA (peek/read)",
      orderTypes(peekOrder).join(",") === "gate_start:gate-A,gate_result:gate-A,gate_start:gate-B"
      && orderTypes(readOrder).join(",") === "gate_start:gate-A,gate_result:gate-A,gate_start:gate-B"
      && Array.isArray(readOrder.eventsIndex.pendingAppendKeys)
      && readOrder.eventsIndex.pendingAppendKeys.length === 1,
      [orderTypes(peekOrder), orderTypes(readOrder), readOrder.eventsIndex.pendingAppendKeys]);
    const state4d = JSON.parse(fs.readFileSync(path.join(f.repo, ".autopilot", "state.json"), "utf8"));
    const mOrder = buildReportModel({ state: state4d, runs: readOrder.runs, events: readOrder.events, now: "2026-01-01T00:05:00+00:00", ownerAlive: false });
    const gA = mOrder.gates.find((g) => g.label === "gate-A");
    const gB = mOrder.gates.find((g) => g.label === "gate-B");
    check("sol-4d: gate A is completed (ok:true) and gate B is NOT completed",
      gA && gA.status === "completed" && gA.ok === true
      && gB && gB.status !== "completed",
      [gA, gB]);
  } finally {
    f.cleanup();
  }
}

// 9.4e (P2 #1b): pending event preserved across same-size rewrite fallback rebuild
{
  const f = makeFixture("6c-sol-r4e-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "a", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01Z",
    });
    const pad4e = "p".repeat(120);
    const rewriteSrc = { type: "operator", reason: "note", note: "OLD1", pad: pad4e, at: "2026-01-01T00:02:00+00:00" };
    const pending4e = { type: "operator", reason: "note", note: "still-pending", at: "2026-01-01T00:02:05+00:00" };
    const origContent = JSON.stringify(rewriteSrc) + "\n";
    fs.writeFileSync(f.eventsFile, origContent);
    readSummary(f.repo, f.mission);
    updateSummary(f.repo, f.mission, { appendEvents: [pending4e] });

    const rewrittenContent = origContent.replace('"note":"OLD1"', '"note":"NEW1"');
    assert.equal(Buffer.byteLength(origContent), Buffer.byteLength(rewrittenContent));
    const later4e = new Date(Date.now() + 30_000);
    fs.writeFileSync(f.eventsFile, rewrittenContent);
    fs.utimesSync(f.eventsFile, later4e, later4e);

    const peekFallback = peekSummary(f.repo, f.mission);
    const updFallback = updateSummary(f.repo, f.mission, {});
    const readFallback = readSummary(f.repo, f.mission);
    const notesOf = (s) => s.events.map((e) => e.note).join(",");
    check("sol-4e: pending event preserved across same-size rewrite fallback rebuild (peek/update/read)",
      notesOf(peekFallback) === "NEW1,still-pending"
      && notesOf(updFallback) === "NEW1,still-pending"
      && notesOf(readFallback) === "NEW1,still-pending"
      && Array.isArray(peekFallback.eventsIndex.pendingAppendKeys)
      && peekFallback.eventsIndex.pendingAppendKeys.length === 1
      && Array.isArray(updFallback.eventsIndex.pendingAppendKeys)
      && updFallback.eventsIndex.pendingAppendKeys.length === 1
      && Array.isArray(readFallback.eventsIndex.pendingAppendKeys)
      && readFallback.eventsIndex.pendingAppendKeys.length === 1,
      [notesOf(peekFallback), notesOf(updFallback), notesOf(readFallback), readFallback.eventsIndex.pendingAppendKeys]);
  } finally {
    f.cleanup();
  }
}

// 9.5 (P2): Legacy gate_result omitting commands/command preserves app_server FATAL line
{
  const f = makeFixture("6c-sol-r5-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "a", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01Z",
    });
    const appTail = makeLargeAppServerTail();
    const rawEvents = [
      { type: "gate_start", phase: 1, commands: ["app_server.start_command"], at: "2026-01-01T00:01:00+00:00" },
      // Legacy gate_result: omits BOTH `commands` and `results[0].command`!
      {
        type: "gate_result",
        phase: 1,
        ok: false,
        durationMs: 4000,
        results: [{ ok: false, exitCode: 1, logFile: "/nonexistent/legacy-app.log", tail: appTail }],
        at: "2026-01-01T00:01:04+00:00",
      },
    ];
    fs.writeFileSync(f.eventsFile, rawEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const fixedNow = "2026-01-01T00:05:00+00:00";
    const renderedCompacted = renderWatchReport(f.repo, f.mission, { now: fixedNow, ownerAlive: false });
    const renderedRaw = renderWatchReport(f.repo, f.mission, { now: fixedNow, ownerAlive: false, events: rawEvents });
    check("sol-5: legacy missing-command app_server gate_result preserves FATAL line",
      renderedCompacted.includes("FATAL server terminated unexpectedly"), renderedCompacted);
    check("sol-5: legacy missing-command app_server gate_result matches raw report byte-for-byte",
      renderedCompacted === renderedRaw);

    // Positional mismatch: gate_start.commands names app_server.start_command
    // while gate_result.results[0].command says "npm run dev".
    const mismatchEvents = [
      { type: "gate_start", phase: 1, commands: ["app_server.start_command"], at: "2026-01-01T00:02:00+00:00" },
      {
        type: "gate_result",
        phase: 1,
        ok: false,
        durationMs: 4000,
        results: [{ command: "npm run dev", ok: false, exitCode: 1, logFile: "/nonexistent/mismatch-app.log", tail: appTail }],
        at: "2026-01-01T00:02:04+00:00",
      },
    ];
    fs.writeFileSync(f.eventsFile, mismatchEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const mismatchSum = readSummary(f.repo, f.mission, { force: true });
    const compactedRow = mismatchSum.events[1].results[0];
    const renderedMismatchCmp = renderWatchReport(f.repo, f.mission, { now: fixedNow, ownerAlive: false });
    const renderedMismatchRaw = renderWatchReport(f.repo, f.mission, { now: fixedNow, ownerAlive: false, events: mismatchEvents });
    check("sol-5b: mismatched command gate_result saves BOTH generic and app-server failure lines",
      Array.isArray(compactedRow._summaryFailureLines)
      && Array.isArray(compactedRow._summaryAppServerFailureLines)
      && compactedRow.tail === undefined,
      compactedRow);
    check("sol-5b: mismatched command preserves app-server verdict and FATAL line",
      renderedMismatchCmp.includes("FATAL server terminated unexpectedly")
      && renderedMismatchCmp === renderedMismatchRaw,
      renderedMismatchCmp);
  } finally {
    f.cleanup();
  }
}

// 9.6 (P2): Mutated caller runs array is never stale in failureReasonText
{
  const run1 = {
    id: "r1",
    role: "implementer",
    phase: 1,
    taskRef: "T1.1",
    status: "failed",
    failureClass: "RATE_LIMIT",
    model: "model-alpha",
    started_at: "2026-01-01T00:00:01Z",
  };
  const runs = [run1];
  const beforePush = failureReasonText(run1, runs);
  runs.push({
    id: "r2",
    role: "implementer",
    phase: 1,
    taskRef: "T1.1",
    status: "completed",
    model: "model-beta",
    started_at: "2026-01-01T00:00:05Z",
  });
  const afterPush = failureReasonText(run1, runs);
  check("sol-6: failureReasonText reflects mutated runs array immediately",
    beforePush === "rate limit" && afterPush === "rate limit → model-beta",
    [beforePush, afterPush]);
}

// 9.8: model.changedFiles / changedFilesText parity while compacting historical diff_stat events
{
  const f = makeFixture("6c-sol-r8-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "r1", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01+00:00",
    });
    writeRun(f.runsDir, "02-verifier-a", {
      status: "completed", run_id: "v1", role: "verifier", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:02:01+00:00", decision: "FAIL",
    });
    writeRun(f.runsDir, "03-implementer-b", {
      status: "completed", run_id: "r2", role: "implementer", phase: "1", attempt: 2,
      taskRef: "T1.1", started_at: "2026-01-01T00:05:01+00:00",
    });
    const rawEvents = [];
    // 10 large historical diff_stat events on phase 1 attempt 1
    for (let i = 1; i <= 10; i++) {
      rawEvents.push({
        type: "diff_stat", phase: 1, attempt: 1, taskRef: "T1.1",
        stat: makeLargeDiffStat(100 + i),
        at: `2026-01-01T00:00:${String(10 + i).padStart(2, "0")}+00:00`,
      });
    }
    // 2 large diff_stat events on phase 1 attempt 2 (latest for attempt 2 AND phase 1)
    for (let i = 1; i <= 2; i++) {
      rawEvents.push({
        type: "diff_stat", phase: 1, attempt: 2, taskRef: "T1.2",
        stat: makeLargeDiffStat(120 + i),
        at: `2026-01-01T00:05:${String(10 + i).padStart(2, "0")}+00:00`,
      });
    }
    // Include edge-case diff_stat shapes (new files, summary-only, missing summary line)
    rawEvents.splice(5, 0, {
      type: "diff_stat", phase: 1, attempt: 1, taskRef: "T1.1",
      stat: [
        ...Array.from({ length: 15 }, (_, k) => ` src/new/file-${String(k).padStart(2, "0")}.ts +${k + 1} new`),
        ` src/mod/changed.ts | 100 ${"+".repeat(30)}${"-".repeat(20)}`,
        ` src/bin/empty.bin | 0`,
      ].join("\n"),
      at: "2026-01-01T00:00:15+00:00",
    });
    // Interleave step events before and between diff_stat events to verify _sourceIndex parity
    rawEvents.splice(0, 0, { type: "step", step: "before-all", phase: 1, at: "2026-01-01T00:00:09+00:00" });
    rawEvents.splice(4, 0, { type: "step", step: "mid-a", phase: 1, at: "2026-01-01T00:00:12+00:00" });
    rawEvents.splice(9, 0, { type: "step", step: "mid-b", phase: 1, at: "2026-01-01T00:00:16+00:00" });
    rawEvents.splice(13, 0, { type: "step", step: "mid-c", phase: 1, at: "2026-01-01T00:05:09+00:00" });
    fs.writeFileSync(f.eventsFile, rawEvents.slice(0, 8).map((e) => JSON.stringify(e)).join("\n") + "\n");
    readSummary(f.repo, f.mission);
    fs.appendFileSync(f.eventsFile, rawEvents.slice(8).map((e) => JSON.stringify(e)).join("\n") + "\n");
    const inc = readSummary(f.repo, f.mission);
    const reb = rebuildSummary(f.repo, f.mission);
    assert.deepStrictEqual(inc.events, reb.events);

    const state = JSON.parse(fs.readFileSync(path.join(f.repo, ".autopilot", "state.json"), "utf8"));
    const mRaw = buildReportModel({ state, runs: inc.runs, events: rawEvents, now: "2026-01-01T00:10:00+00:00", ownerAlive: false });
    const mCmp = buildReportModel({ state, runs: inc.runs, events: inc.events, now: "2026-01-01T00:10:00+00:00", ownerAlive: false });

    const diffEvs = inc.events.filter((e) => e.type === "diff_stat");
    check("sol-8: diff_stat events compacted with summary counts only (no f/p arrays)",
      diffEvs[0].stat.length < 120 && diffEvs[10].stat.length < 120
      && diffEvs[0]._parsedDiffStat && diffEvs[11]._parsedDiffStat
      && !Object.hasOwn(diffEvs[0]._parsedDiffStat, "f")
      && !Object.hasOwn(diffEvs[0]._parsedDiffStat, "p")
      && diffEvs[0]._parsedDiffStat.c > 0,
      [diffEvs[0].stat.length, diffEvs[0]._parsedDiffStat, diffEvs[10].stat.length]);
    check("sol-8: _sourceIndex preserves raw index past dropped step events",
      diffEvs[0]._sourceIndex === 1 && mCmp.changedFiles[0].index === 1 && mRaw.changedFiles[0].index === 1,
      [diffEvs[0]._sourceIndex, mCmp.changedFiles[0].index, mRaw.changedFiles[0].index]);
    check("sol-8: phase.changedFilesText exact parity",
      mCmp.phases[0].changedFilesText === mRaw.phases[0].changedFilesText
      && mCmp.phases[0].changedFilesText !== null);
    check("sol-8: attempt 1 & 2 changedFilesText exact parity",
      mCmp.phases[0].attempts[0].changedFilesText === mRaw.phases[0].attempts[0].changedFilesText
      && mCmp.phases[0].attempts[1].changedFilesText === mRaw.phases[0].attempts[1].changedFilesText
      && mCmp.phases[0].attempts[0].changedFilesText !== null);
    assert.deepStrictEqual(mCmp.changedFiles, mRaw.changedFiles);
    check("sol-8: full-array model.changedFiles deepEqual parity", true);
    check("sol-8: summary size much smaller than raw jsonl",
      fs.statSync(f.sumFile).size < fs.statSync(f.eventsFile).size / 2,
      [fs.statSync(f.sumFile).size, fs.statSync(f.eventsFile).size]);
    check("sol-8: incremental catch-up equals rebuildSummary", true);
  } finally {
    f.cleanup();
  }
}

// 9.9 (P2): _hadTail preserves per-command PASS rendering when long tail is stripped
{
  const f = makeFixture("6c-sol-r9-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "r1", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01+00:00",
    });
    const longLintTail = Array.from({ length: 120 }, (_, i) => `linting src/module-${i}.ts ... clean`).join("\n");
    assert.ok(longLintTail.length > 4096);
    const rawEvents = [
      { type: "gate_start", phase: 1, at: "2026-01-01T00:01:00+00:00" },
      {
        type: "gate_result",
        phase: 1,
        ok: true,
        durationMs: 1200,
        results: [{ command: "npm run lint", ok: true, tail: longLintTail }],
        at: "2026-01-01T00:01:02+00:00",
      },
    ];
    fs.writeFileSync(f.eventsFile, rawEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const fixedNow = "2026-01-01T00:05:00+00:00";
    const sum = readSummary(f.repo, f.mission);
    const row = sum.events[1].results[0];
    const renderedCmp = renderWatchReport(f.repo, f.mission, { now: fixedNow, ownerAlive: false });
    const renderedRaw = renderWatchReport(f.repo, f.mission, { now: fixedNow, ownerAlive: false, events: rawEvents });
    check("sol-9: compacted passing gate row sets _hadTail:true and drops tail",
      row.tail === undefined && row._hadTail === true, row);
    const gateLine = renderedCmp.split("\n").find((l) => l.includes("GATE (orchestrator)")) || "";
    check("sol-9: passing gate with stripped long tail still renders PASS npm run lint",
      gateLine.includes("PASS npm run lint")
      && !gateLine.includes("full test suite")
      && renderedCmp === renderedRaw,
      [gateLine, renderedCmp]);
  } finally {
    f.cleanup();
  }
}

// 9.10 (P2): Deduplicate identical _summaryAppServerFailureLines for large error lines
{
  const noise = Array.from({ length: 20 }, (_, i) => `INFO running test shard ${i} with diagnostic output`).join("\n");
  const hugeErr = `${noise}\nError: ${"Z".repeat(12 * 1024)}`;
  const rawEvent = {
    type: "gate_result",
    phase: 1,
    ok: false,
    commands: ["npx vitest run"],
    results: [{ command: "npx vitest run", ok: false, exitCode: 1, logFile: "/nonexistent/huge.log", tail: hugeErr }],
    at: "2026-01-01T00:03:00+00:00",
  };
  const proj = projectSummaryEvent(rawEvent);
  const row = proj.results[0];
  check("sol-10: identical _summaryAppServerFailureLines omitted",
    Array.isArray(row._summaryFailureLines)
    && row._summaryAppServerFailureLines === undefined
    && row.tail === undefined
    && row._hadTail === true,
    Object.keys(row));
  const rawSize = Buffer.byteLength(JSON.stringify(rawEvent));
  const projSize = Buffer.byteLength(JSON.stringify(proj));
  check("sol-10: serialized compacted event stays smaller than raw event",
    projSize < rawSize, [projSize, rawSize]);
  const rawLines = gateCommandLines(rawEvent.commands, rawEvent.results);
  const projLines = gateCommandLines(proj.commands, proj.results);
  check("sol-10: gateCommandLines identical for both generic and app_server commands",
    JSON.stringify(rawLines) === JSON.stringify(projLines)
    && JSON.stringify(gateCommandLines(["app_server.start_command"], rawEvent.results))
       === JSON.stringify(gateCommandLines(["app_server.start_command"], proj.results)),
    [rawLines, projLines]);
}

// 9.11 (P2): Pending appendEvents get monotonic _sourceIndex past dropped disk events
{
  const f = makeFixture("6c-sol-r11-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "r1", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01+00:00", finished_at: "2026-01-01T00:00:30+00:00",
    });
    const diskEvents = [];
    for (let i = 0; i < 10; i++) {
      diskEvents.push({ type: "step", step: `s${i}`, phase: 1 });
    }
    diskEvents.push(
      { type: "gate_start", phase: 1, relatedGate: true, scope: "related", commands: ["npm test -- related"] },
      { type: "gate_result", phase: 1, relatedGate: true, scope: "related", ok: true, durationMs: 500, commands: ["npm test -- related"], results: [{ command: "npm test -- related", ok: true, exitCode: 0 }] },
      { type: "verifier_skipped", phase: 1, reason: "fast-gate" },
    );
    fs.writeFileSync(f.eventsFile, diskEvents.map((e) => JSON.stringify(e)).join("\n") + "\n");
    readSummary(f.repo, f.mission);

    const confirmStart = { type: "gate_start", phase: 1, fullConfirmation: true, scope: "full", label: "confirmation gate", commands: ["npm test"] };
    const confirmResult = { type: "gate_result", phase: 1, fullConfirmation: true, scope: "full", label: "confirmation gate", ok: true, durationMs: 800, commands: ["npm test"], results: [{ command: "npm test", ok: true, exitCode: 0 }] };
    const afterPending = updateSummary(f.repo, f.mission, { appendEvents: [confirmStart, confirmResult] });
    const pendingGateIndices = afterPending.events
      .filter((e) => e.label === "confirmation gate")
      .map((e) => e._sourceIndex);
    const relatedGateIndices = afterPending.events
      .filter((e) => e.scope === "related")
      .map((e) => e._sourceIndex);
    check("sol-11: pending confirmation gate gets _sourceIndex [13, 14] > related [10, 11]",
      JSON.stringify(relatedGateIndices) === JSON.stringify([10, 11])
      && JSON.stringify(pendingGateIndices) === JSON.stringify([13, 14]),
      { relatedGateIndices, pendingGateIndices });

    const state = JSON.parse(fs.readFileSync(path.join(f.repo, ".autopilot", "state.json"), "utf8"));
    const mBefore = buildReportModel({ state, runs: afterPending.runs, events: afterPending.events, now: "2026-01-01T00:05:00+00:00", ownerAlive: false });
    check("sol-11: buildReportModel sees confirmation gate after related gate and phase passed",
      mBefore.phases[0]?.status === "passed",
      mBefore.phases[0]?.status);

    // Append 2 more dropped `step` events before confirmation lands on disk.
    fs.appendFileSync(f.eventsFile,
      JSON.stringify({ type: "step", step: "s10", phase: 1 }) + "\n"
      + JSON.stringify({ type: "step", step: "s11", phase: 1 }) + "\n"
    );
    const afterSteps = readSummary(f.repo, f.mission);
    const recomputedConfirmIndices = afterSteps.events
      .filter((e) => e.label === "confirmation gate")
      .map((e) => e._sourceIndex);
    check("sol-11: pending confirmation _sourceIndex shifts to [15, 16] after 2 more step events",
      JSON.stringify(recomputedConfirmIndices) === JSON.stringify([15, 16]),
      recomputedConfirmIndices);
  } finally {
    f.cleanup();
  }
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll Backlog #6 Part C checks passed.");
