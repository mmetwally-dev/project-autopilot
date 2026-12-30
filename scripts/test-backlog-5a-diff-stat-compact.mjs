// Backlog Open #5 Part A: compact historical diff_stat._parsedDiffStat in
// watch-summary.json (v10), lazy model.changedFiles hydration from raw
// watch-events.jsonl, and mission-sized 760-run / 580-diff_stat benchmark
// proving writeWatchReportFile <= 833 ms.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

import {
  SUMMARY_VERSION,
  RAW_EVENTS_FILE,
  projectSummaryEvent,
  readSummary,
  rebuildSummary,
  peekSummary,
  updateSummary,
  summaryPath,
} from "./watch-summary.mjs";
import { buildReportModel, renderReport } from "./watch-report.mjs";
import { renderWatchReport, writeWatchReportFile } from "./run-history.mjs";

let failures = 0;
function check(name, ok, detail) {
  if (ok) {
    console.log(`PASS ${name}`);
  } else {
    failures++;
    console.error(`FAIL ${name}`, detail === undefined ? "" : detail);
  }
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function makeLargeDiffStat(fileCount = 300, seed = 0) {
  const lines = [];
  let ins = 0;
  let del = 0;
  for (let i = 0; i < fileCount; i++) {
    const plus = (i + seed) % 10 + 1;
    const minus = (i + seed + 3) % 7;
    ins += plus;
    del += minus;
    lines.push(` src/features/module-${String(i % 20).padStart(2, "0")}/file-${String(i).padStart(3, "0")}.ts | ${plus + minus} ${"+".repeat(plus)}${"-".repeat(minus)}`);
  }
  lines.push(` ${fileCount} files changed, ${ins} insertions(+), ${del} deletions(-)`);
  return lines.join("\n");
}

function makeFixture(prefix = "b5a-") {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const mission = "001-b5a-test";
  const missionDir = path.join(repo, ".autopilot", "missions", mission);
  const runsDir = path.join(missionDir, "runs");
  fs.mkdirSync(runsDir, { recursive: true });
  fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify({
    project: { planning_framework: "standalone" },
    policy: { continuation_allowance: 2 },
  }));
  fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify({
    mission,
    phase: "implementation",
    step: "running",
    phaseIndex: 0,
    attempt: 2,
    planningDetection: { framework: "standalone" },
    startedAt: "2026-01-01T00:00:00+00:00",
  }));
  const tasksMd = [
    "## Phase 1: Foundation",
    "- [x] T1.1 Setup",
    "- [ ] T1.2 Core",
    "## Phase 2: Polish",
    "- [ ] T2.1 Finish",
  ].join("\n") + "\n";
  fs.writeFileSync(path.join(missionDir, "TASKS.md"), tasksMd);
  const eventsFile = path.join(missionDir, "watch-events.jsonl");
  const sumFile = summaryPath(repo, mission);
  return {
    repo,
    mission,
    missionDir,
    runsDir,
    eventsFile,
    sumFile,
    cleanup() {
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

function writeRun(runsDir, dirName, meta) {
  const d = path.join(runsDir, dirName);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "status.json"), JSON.stringify(meta));
}

// ── 1. SUMMARY_VERSION === 10 & compact projection (no f/p per-file list) ───
check("version: SUMMARY_VERSION is 10", SUMMARY_VERSION === 10, SUMMARY_VERSION);

{
  const bigStat = makeLargeDiffStat(300, 1);
  const raw = { type: "diff_stat", phase: 2, attempt: 3, taskRef: "T2.1", at: "2026-01-01T00:00:01Z", stat: bigStat };
  const proj = projectSummaryEvent(raw);
  const expectedHash = crypto.createHash("sha256").update(bigStat).digest("hex").slice(0, 16);
  check("project: drops per-file list (no f or p keys) and keeps numeric counts + stat hash",
    proj.stat.includes("300 files changed")
    && proj.stat.length < 120
    && proj._parsedDiffStat
    && !Object.hasOwn(proj._parsedDiffStat, "f")
    && !Object.hasOwn(proj._parsedDiffStat, "p")
    && proj._parsedDiffStat.c === 300
    && proj._parsedDiffStat.i > 0
    && proj._parsedDiffStat.d > 0
    && proj._parsedDiffStat.h === expectedHash,
    proj);
  check("project: preserves event identity",
    proj.type === "diff_stat" && proj.phase === 2 && proj.attempt === 3 && proj.taskRef === "T2.1" && proj.at === raw.at);
  check("project: does not mutate input event", raw.stat === bigStat && raw._parsedDiffStat === undefined);

  // Legacy v9 object with f/p gets stripped when projected
  const legacyV9 = {
    type: "diff_stat", phase: 1, attempt: 1, taskRef: "T1.1", at: "2026-01-01T00:00:02Z",
    stat: "2 files changed, 5 insertions(+), 1 deletion(-)",
    _parsedDiffStat: { p: "src/", f: "a.ts:3,1\nb.ts:2", c: 2, i: 5, d: 1 },
  };
  const stripped = projectSummaryEvent(legacyV9);
  check("project: strips f/p from legacy v9 _parsedDiffStat",
    stripped._parsedDiffStat.c === 2 && stripped._parsedDiffStat.i === 5 && stripped._parsedDiffStat.d === 1
    && !Object.hasOwn(stripped._parsedDiffStat, "f") && !Object.hasOwn(stripped._parsedDiffStat, "p"),
    stripped);
  check("project: does not mutate legacy v9 input", Object.hasOwn(legacyV9._parsedDiffStat, "f"));

  // Unparseable large diff_stat drops _parsedDiffStat cleanly
  const junk = { type: "diff_stat", phase: 1, attempt: 1, stat: "x".repeat(700), at: "2026-01-01T00:00:03Z", _parsedDiffStat: { f: "stale", c: 1, i: 1, d: 0 } };
  const projJunk = projectSummaryEvent(junk);
  check("project: unparseable large diff_stat clears _parsedDiffStat",
    projJunk.stat === "" && !Object.hasOwn(projJunk, "_parsedDiffStat"),
    projJunk);

  // Short diff_stat stays intact
  const shortEv = { type: "diff_stat", phase: 1, attempt: 1, stat: " a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)", at: "2026-01-01T00:00:04Z" };
  check("project: short diff_stat kept verbatim", projectSummaryEvent(shortEv) === shortEv);
}

// ── 2. Byte-identical Markdown, lazy 0-hit render, full field parity ────────
{
  const f = makeFixture("b5a-parity-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "r1", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:01+00:00", finished_at: "2026-01-01T00:01:00+00:00",
    });
    // Denied review forces restoreGlobalFindingNumbers() to run on attempt 2!
    writeRun(f.runsDir, "02-code_reviewer-a", {
      status: "completed", run_id: "cr1", role: "code_reviewer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:01:10+00:00", finished_at: "2026-01-01T00:01:40+00:00",
      decision: "FAIL", findings: ["Missing null check in src/a.ts"],
    });
    writeRun(f.runsDir, "03-implementer-b", {
      status: "completed", run_id: "r2", role: "implementer", phase: "1", attempt: 2,
      taskRef: "T1.2", started_at: "2026-01-01T00:02:00+00:00", finished_at: "2026-01-01T00:03:00+00:00",
      reason: "re-run T1.2: review finding F1",
      taskFindingTexts: ["Missing null check in src/a.ts"],
    });
    writeRun(f.runsDir, "04-implementer-c", {
      status: "completed", run_id: "r3", role: "implementer", phase: "2", attempt: 1,
      taskRef: "T2.1", started_at: "2026-01-01T00:04:00+00:00", finished_at: "2026-01-01T00:05:00+00:00",
    });

    const dupDiff = {
      type: "diff_stat", phase: 1, attempt: 1, taskRef: "T1.1",
      stat: makeLargeDiffStat(120, 7),
      at: "2026-01-01T00:00:50+00:00",
    };
    const newFilesStat = [
      ...Array.from({ length: 20 }, (_, i) => ` src/new/item-${String(i).padStart(2, "0")}.ts +${i + 2} new`),
      ` src/changed/core.ts | 10 ${"+".repeat(6)}${"-".repeat(4)}`,
      ` src/bin/asset.png | 0`,
    ].join("\n");
    const rawLines = [
      JSON.stringify({ type: "step", step: "init", phase: 1, at: "2026-01-01T00:00:00+00:00" }),
      "{not-valid-json-line",
      JSON.stringify(dupDiff),
      JSON.stringify(dupDiff), // duplicate append
      JSON.stringify({ type: "step", step: "mid", phase: 1, at: "2026-01-01T00:01:00+00:00" }),
      JSON.stringify({ type: "diff_stat", phase: 1, attempt: 2, taskRef: "T1.2", stat: newFilesStat, at: "2026-01-01T00:02:50+00:00" }),
      JSON.stringify({ type: "diff_stat", phase: 2, attempt: 1, taskRef: "T2.1", stat: makeLargeDiffStat(80, 13), at: "2026-01-01T00:04:50+00:00" }),
    ];
    // Write initial prefix + partial trailing line (no newline)
    fs.writeFileSync(f.eventsFile, rawLines.slice(0, 4).join("\n") + "\n" + '{"type":"diff_stat","trunc');
    const hashInitial = sha256File(f.eventsFile);

    // Cold rebuild
    const cold = readSummary(f.repo, f.mission);
    check("cold rebuild: version 10 & 2 diff_stat events before partial line",
      cold.version === SUMMARY_VERSION && cold.events.filter((e) => e.type === "diff_stat").length === 2,
      cold.events);
    check("cold rebuild: watch-events.jsonl SHA-256 untouched", sha256File(f.eventsFile) === hashInitial);

    // Overwrite partial line cleanly by truncating to newline + appending rest
    fs.writeFileSync(f.eventsFile, rawLines.slice(0, 4).join("\n") + "\n");
    readSummary(f.repo, f.mission); // warm baseline at clean offset
    fs.appendFileSync(f.eventsFile, rawLines.slice(4).join("\n") + "\n");
    const hashFinal = sha256File(f.eventsFile);

    // Incremental catch-up
    const inc = readSummary(f.repo, f.mission);
    const reb = rebuildSummary(f.repo, f.mission);
    assert.deepStrictEqual(inc.events, reb.events);
    check("incremental catch-up matches rebuildSummary", true);
    check("incremental catch-up: watch-events.jsonl untouched", sha256File(f.eventsFile) === hashFinal);

    // Warm read
    const warm = peekSummary(f.repo, f.mission);
    assert.deepStrictEqual(warm.events, inc.events);
    check("warm peekSummary carries RAW_EVENTS_FILE symbol", warm.events[RAW_EVENTS_FILE] === f.eventsFile);

    // v9 -> v10 auto-upgrade
    const v9Cache = {
      ...inc,
      version: 9,
      events: [{ type: "operator", reason: "note", note: "stale-v9-marker", at: "2026-01-01T00:00:00Z" }],
    };
    fs.writeFileSync(f.sumFile, JSON.stringify(v9Cache));
    const upgraded = readSummary(f.repo, f.mission);
    check("v9 -> v10 cache upgrade rebuilds cleanly",
      upgraded.version === 10
      && upgraded.events.filter((e) => e.type === "diff_stat").length === 4
      && upgraded.events.every((e) => e.type !== "diff_stat" || !Object.hasOwn(e._parsedDiffStat || {}, "f")),
      upgraded.events.map((e) => e.type));

    // Verify no per-file arrays inside persisted watch-summary.json
    const persisted = fs.readFileSync(f.sumFile, "utf8");
    check("watch-summary.json contains zero per-file paths from diff_stat",
      !persisted.includes("src/features/module-00/file-000.ts")
      && !persisted.includes("src/new/item-00.ts"));

    // Parse raw events identically for comparison
    const rawEvents = [];
    for (const l of rawLines) {
      try { rawEvents.push(JSON.parse(l)); } catch { /* skip malformed */ }
    }
    const fixedNow = "2026-01-01T00:10:00+00:00";
    const state = JSON.parse(fs.readFileSync(path.join(f.repo, ".autopilot", "state.json"), "utf8"));

    // Byte-identical WATCH-REPORT.md
    const mdV10 = renderWatchReport(f.repo, f.mission, { now: fixedNow, ownerAlive: false });
    const mdRaw = renderWatchReport(f.repo, f.mission, { now: fixedNow, ownerAlive: false, events: rawEvents });
    check("WATCH-REPORT.md byte-identical (v10 vs raw watch-events.jsonl)", mdV10 === mdRaw);

    // 0 lazy getter hits during renderReport (even with denied attempt / restoreGlobalFindingNumbers!)
    const mV10 = buildReportModel({ state, runs: upgraded.runs, events: upgraded.events, now: fixedNow, ownerAlive: false });
    let getterHits = 0;
    for (const [obj, prop] of [
      [mV10, "changedFiles"],
      ...mV10.phases.map((p) => [p, "changedFiles"]),
      ...mV10.phases.map((p) => [p, "changedFilesText"]),
      ...mV10.phases.flatMap((p) => p.attempts.map((a) => [a, "changedFiles"])),
      ...mV10.phases.flatMap((p) => p.attempts.map((a) => [a, "changedFilesText"])),
    ]) {
      const desc = Object.getOwnPropertyDescriptor(obj, prop);
      Object.defineProperty(obj, prop, {
        ...desc,
        get() { getterHits++; return desc.get.call(this); },
      });
    }
    const mdDirect = renderReport(mV10, { stamp: "2026-01-01 00:10:00" });
    check("renderReport triggers 0 changedFiles/changedFilesText getter reads", getterHits === 0, getterHits);
    check("renderReport output non-empty", mdDirect.length > 0);

    // Field-for-field model.changedFiles / phase / attempt parity (triggers lazy hydration)
    const mRaw = buildReportModel({ state, runs: upgraded.runs, events: rawEvents, now: fixedNow, ownerAlive: false });
    assert.deepStrictEqual(mV10.changedFiles, mRaw.changedFiles);
    check("model.changedFiles field-for-field parity (dups, new files, malformed line, step indices)", true);
    assert.deepStrictEqual(mV10.phases[0].changedFiles, mRaw.phases[0].changedFiles);
    assert.equal(mV10.phases[0].changedFilesText, mRaw.phases[0].changedFilesText);
    assert.deepStrictEqual(mV10.phases[0].attempts[0].changedFiles, mRaw.phases[0].attempts[0].changedFiles);
    assert.equal(mV10.phases[0].attempts[0].changedFilesText, mRaw.phases[0].attempts[0].changedFilesText);
    assert.deepStrictEqual(mV10.phases[0].attempts[1].changedFiles, mRaw.phases[0].attempts[1].changedFiles);
    assert.equal(mV10.phases[0].attempts[1].changedFilesText, mRaw.phases[0].attempts[1].changedFilesText);
    assert.deepStrictEqual(mV10.phases[1].changedFiles, mRaw.phases[1].changedFiles);
    assert.equal(mV10.phases[1].changedFilesText, mRaw.phases[1].changedFilesText);
    check("phase & attempt changedFiles / changedFilesText parity", true);

    // Feed replacement / truncation guard: mismatched raw file degrades to summary counts, never wrong files
    const altFile = path.join(f.missionDir, "replaced-events.jsonl");
    fs.writeFileSync(altFile, JSON.stringify({
      type: "diff_stat", phase: 99, attempt: 99, taskRef: "WRONG",
      stat: makeLargeDiffStat(5, 99), at: "2099-01-01T00:00:00Z",
    }) + "\n");
    const mMismatch = buildReportModel({ state, runs: upgraded.runs, events: upgraded.events, eventsFile: altFile, now: fixedNow, ownerAlive: false });
    check("replaced/mismatched feed falls back to compact counts without leaking wrong files",
      mMismatch.changedFiles.length === 4
      && mMismatch.changedFiles[0].files.length === 0
      && mMismatch.changedFiles[0].fileCount === 120
      && mMismatch.changedFiles[0].text === null,
      mMismatch.changedFiles[0]);
    // Replacement feed with SAME raw index, SAME metadata, AND SAME totals (different file paths)
    // must refuse to hydrate replacement paths.
    const sameTotalsStat = makeLargeDiffStat(120, 7).replace(/src\/features\/module-/g, "src/replacement/evil-");
    const sameMetaAltFile = path.join(f.missionDir, "replaced-same-totals.jsonl");
    const replacedLines = rawLines.slice();
    const targetRawIdx = 1; // dupDiff (after skipped malformed line)
    let seenValid = 0;
    for (let i = 0; i < replacedLines.length; i++) {
      let parsed;
      try { parsed = JSON.parse(replacedLines[i]); } catch { continue; }
      if (seenValid === targetRawIdx) {
        replacedLines[i] = JSON.stringify({ ...parsed, stat: sameTotalsStat });
        break;
      }
      seenValid++;
    }
    fs.writeFileSync(sameMetaAltFile, replacedLines.join("\n") + "\n");
    const mSameTotals = buildReportModel({ state, runs: upgraded.runs, events: upgraded.events, eventsFile: sameMetaAltFile, now: fixedNow, ownerAlive: false });
    check("same-index/same-metadata/same-totals replacement refuses to return replacement paths",
      mSameTotals.changedFiles[0].files.length === 0
      && mSameTotals.changedFiles[0].fileCount === 120
      && mSameTotals.changedFiles[0].text === null
      && !JSON.stringify(mSameTotals.changedFiles[0]).includes("src/replacement/evil-"),
      mSameTotals.changedFiles[0]);

    check("feed replacement / truncation triggers clean rebuild on readSummary", (() => {
      fs.writeFileSync(f.eventsFile, JSON.stringify({
        type: "diff_stat", phase: 1, attempt: 1, taskRef: "T1.1",
        stat: makeLargeDiffStat(40, 2), at: "2026-01-02T00:00:00Z",
      }) + "\n");
      const replaced = readSummary(f.repo, f.mission);
      return replaced.events.length === 1 && replaced.events[0]._parsedDiffStat.c === 40;
    })());
  } finally {
    f.cleanup();
  }
}

// ── 2b. Empty feed preserves idle-time early return (no stopped attribution) ──
{
  const f = makeFixture("b5a-empty-idle-");
  try {
    writeRun(f.runsDir, "01-implementer-a", {
      status: "completed", run_id: "r1", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.1", started_at: "2026-01-01T00:00:00+00:00", ended_at: "2026-01-01T00:01:00+00:00",
      duration_ms: 60_000, duration: "1m",
    });
    writeRun(f.runsDir, "02-implementer-b", {
      status: "completed", run_id: "r2", role: "implementer", phase: "1", attempt: 1,
      taskRef: "T1.2", started_at: "2026-01-01T00:20:00+00:00", ended_at: "2026-01-01T00:21:00+00:00",
      duration_ms: 60_000, duration: "1m",
    });
    const state = JSON.parse(fs.readFileSync(path.join(f.repo, ".autopilot", "state.json"), "utf8"));
    const sum = readSummary(f.repo, f.mission);
    const model = buildReportModel({ state, runs: sum.runs, events: [], now: "2026-01-01T00:25:00+00:00", ownerAlive: false });
    const md = renderReport(model, { stamp: "2026-01-01 00:25:00" });
    check("empty feed: 2x1m runs with 19m gap render plain 21m (not stopped 19m)",
      md.includes("21m") && !md.includes("stopped 19m") && !md.includes("agents 2m · stopped 19m"),
      md.split("\n").filter((l) => l.includes("21m")));
  } finally {
    f.cleanup();
  }
}

// ── 2c. Pending diff_stat dedup/reconciliation preserves distinct same-total events ──
{
  const f = makeFixture("b5a-pending-hash-");
  try {
    fs.writeFileSync(f.eventsFile, "");
    readSummary(f.repo, f.mission);
    const baseStat = makeLargeDiffStat(100, 3);
    const statA = baseStat.replace(/src\/features\/module-/g, "src/alpha/mod-");
    const statB = baseStat.replace(/src\/features\/module-/g, "src/beta/mod-");
    const evA = { type: "diff_stat", phase: 1, attempt: 1, taskRef: "T1.1", at: "2026-01-01T00:05:00Z", stat: statA };
    const evB = { type: "diff_stat", phase: 1, attempt: 1, taskRef: "T1.1", at: "2026-01-01T00:05:00Z", stat: statB };
    const afterAppend = updateSummary(f.repo, f.mission, { appendEvents: [evA, evB, evA] });
    const diffEvents = afterAppend.events.filter((e) => e.type === "diff_stat");
    check("pending append: two distinct same-total diff_stat events both persist (and dup collapses)",
      diffEvents.length === 2
      && diffEvents[0]._parsedDiffStat.h !== diffEvents[1]._parsedDiffStat.h
      && afterAppend.eventsIndex.pendingAppendKeys.length === 2,
      { count: diffEvents.length, hashes: diffEvents.map((e) => e._parsedDiffStat?.h), pending: afterAppend.eventsIndex?.pendingAppendKeys });

    // Reconcile one by one as each lands on disk
    fs.appendFileSync(f.eventsFile, JSON.stringify(evA) + "\n");
    const afterDiskA = readSummary(f.repo, f.mission);
    check("pending reconcile: landing evA keeps evB pending",
      afterDiskA.events.filter((e) => e.type === "diff_stat").length === 2
      && (afterDiskA.eventsIndex.pendingAppendKeys || []).length === 1,
      afterDiskA.eventsIndex);

    fs.appendFileSync(f.eventsFile, JSON.stringify(evB) + "\n");
    const afterDiskB = readSummary(f.repo, f.mission);
    check("pending reconcile: landing evB clears pendingAppendKeys cleanly",
      afterDiskB.events.filter((e) => e.type === "diff_stat").length === 2
      && !(afterDiskB.eventsIndex.pendingAppendKeys || []).length,
      afterDiskB.eventsIndex);
  } finally {
    f.cleanup();
  }
}

// ── 2d. updateSummary rejects caller-supplied stale v9 summary ───────────────
{
  const f = makeFixture("b5a-stale-caller-");
  try {
    fs.writeFileSync(f.eventsFile, JSON.stringify({
      type: "diff_stat", phase: 1, attempt: 1, taskRef: "T1.1",
      stat: makeLargeDiffStat(50, 4), at: "2026-01-01T00:01:00Z",
    }) + "\n");
    const staleV9 = {
      version: 9,
      mission: f.mission,
      runsDir: f.runsDir,
      sourceMtimeMs: 0,
      sourceStamps: { events: 0, dirs: {} },
      runs: [],
      events: [{
        type: "diff_stat", phase: 1, attempt: 1, taskRef: "T1.1", at: "2026-01-01T00:00:01Z",
        stat: "1 file changed, 3 insertions(+), 1 deletion(-)",
        _parsedDiffStat: { p: "src/", f: "secret.ts:3,1", c: 1, i: 3, d: 1 },
      }],
    };
    const rebuilt = updateSummary(f.repo, f.mission, { summary: staleV9 });
    const persisted = fs.readFileSync(f.sumFile, "utf8");
    check("updateSummary: caller-supplied v9 summary rebuilt cleanly to v10 without .f/.p",
      rebuilt.version === SUMMARY_VERSION
      && rebuilt.events.length === 1
      && rebuilt.events[0]._parsedDiffStat.c === 50
      && !Object.hasOwn(rebuilt.events[0]._parsedDiffStat, "f")
      && !Object.hasOwn(rebuilt.events[0]._parsedDiffStat, "p")
      && !persisted.includes("secret.ts"),
      rebuilt.events);
  } finally {
    f.cleanup();
  }
}

// ── 2e. Summary-only patch.events & pending appendEvents preserve file details ─
{
  const f = makeFixture("b5a-summary-only-");
  try {
    const largeStat = makeLargeDiffStat(20, 5);
    const largeDiffStat = {
      type: "diff_stat", phase: 1, attempt: 1, taskRef: "T1.1",
      at: "2026-01-01T00:02:00Z", stat: largeStat,
    };

    // (1) appendEvents before JSONL write preserves file details; landing on disk compacts summary while lazy hydration preserves details
    fs.writeFileSync(f.eventsFile, "");
    readSummary(f.repo, f.mission);
    updateSummary(f.repo, f.mission, { appendEvents: [largeDiffStat] });
    const pendingSum = readSummary(f.repo, f.mission);
    const pendingModel = buildReportModel({ events: pendingSum.events });
    check("pending appendEvents: changedFiles[0] preserves all 20 files before JSONL write",
      pendingModel.changedFiles.length === 1
      && pendingModel.changedFiles[0].fileCount === 20
      && pendingModel.changedFiles[0].files.length === 20
      && typeof pendingModel.changedFiles[0].text === "string"
      && pendingModel.changedFiles[0].text.includes("file-000.ts"),
      pendingModel.changedFiles[0]);

    // Matching raw JSONL line lands on disk and catches up incrementally
    fs.appendFileSync(f.eventsFile, JSON.stringify(largeDiffStat) + "\n");
    const reconciledSum = readSummary(f.repo, f.mission);
    const persistedAfterReconcile = fs.readFileSync(f.sumFile, "utf8");
    const reconciledModel = buildReportModel({ events: reconciledSum.events });
    check("pending appendEvents: after JSONL lands, watch-summary.json compacts away per-file list",
      reconciledSum.events.length === 1
      && reconciledSum.events[0]._parsedDiffStat
      && !Object.hasOwn(reconciledSum.events[0]._parsedDiffStat, "f")
      && !Object.hasOwn(reconciledSum.events[0]._parsedDiffStat, "p")
      && !(reconciledSum.eventsIndex.pendingAppendKeys || []).length
      && !persistedAfterReconcile.includes("file-000.ts"),
      { event: reconciledSum.events[0], index: reconciledSum.eventsIndex });
    check("pending appendEvents: after JSONL lands, changedFiles[0] still has 20 files via lazy hydration",
      reconciledModel.changedFiles.length === 1
      && reconciledModel.changedFiles[0].fileCount === 20
      && reconciledModel.changedFiles[0].files.length === 20
      && typeof reconciledModel.changedFiles[0].text === "string"
      && reconciledModel.changedFiles[0].text.includes("file-000.ts"),
      reconciledModel.changedFiles[0]);
  } finally {
    f.cleanup();
  }
}

{
  const f = makeFixture("b5a-replace-events-");
  try {
    const largeDiffStat = {
      type: "diff_stat", phase: 1, attempt: 1, taskRef: "T1.1",
      at: "2026-01-01T00:03:00Z", stat: makeLargeDiffStat(20, 9),
    };

    // (2) patch.events replacement without any JSONL file preserves all 20 files
    updateSummary(f.repo, f.mission, { events: [largeDiffStat] });
    const replacedSum = readSummary(f.repo, f.mission);
    const replacedModel = buildReportModel({ events: replacedSum.events });
    check("patch.events replacement without JSONL: changedFiles[0] preserves all 20 files",
      !fs.existsSync(f.eventsFile)
      && replacedModel.changedFiles.length === 1
      && replacedModel.changedFiles[0].fileCount === 20
      && replacedModel.changedFiles[0].files.length === 20
      && typeof replacedModel.changedFiles[0].text === "string"
      && replacedModel.changedFiles[0].text.includes("file-000.ts"),
      replacedModel.changedFiles[0]);
  } finally {
    f.cleanup();
  }
}

// ── 3. Mission-sized 760-run / 580-diff_stat benchmark (<= 833 ms) ──────────
{
  const f = makeFixture("b5a-bench-");
  try {
    const TOTAL_PHASES = 19;
    const RUNS_PER_PHASE = 40; // 760 runs
    const DIFF_STATS = 580;

    const taskLines = [];
    for (let ph = 1; ph <= TOTAL_PHASES; ph++) {
      taskLines.push(`## Phase ${ph}: Module ${ph}`);
      for (let t = 1; t <= 10; t++) taskLines.push(`- [${ph < TOTAL_PHASES ? "x" : " "}] T${ph}.${t} Work item ${t}`);
    }
    fs.writeFileSync(path.join(f.missionDir, "TASKS.md"), taskLines.join("\n") + "\n");

    let runIdx = 0;
    const evLines = [];
    const baseMs = Date.parse("2026-12-20T00:00:00Z");
    let diffCount = 0;
    for (let ph = 1; ph <= TOTAL_PHASES; ph++) {
      for (let r = 0; r < RUNS_PER_PHASE; r++) {
        runIdx++;
        const attempt = Math.floor(r / 10) + 1;
        const isRev = r % 10 === 9;
        const role = isRev ? "code_reviewer" : "implementer";
        const startIso = new Date(baseMs + runIdx * 30_000).toISOString();
        const endIso = new Date(baseMs + runIdx * 30_000 + 20_000).toISOString();
        const meta = {
          status: "completed",
          run_id: `run-${runIdx}`,
          role,
          phase: String(ph),
          attempt,
          taskRef: `T${ph}.${(r % 10) + 1}`,
          started_at: startIso,
          finished_at: endIso,
          ...(isRev && attempt < 4 ? { decision: "FAIL", findings: [`Fix issue in src/m${ph}.ts`] } : {}),
          ...(isRev && attempt === 4 ? { decision: "PASS" } : {}),
          ...(!isRev && attempt > 1 ? { reason: `re-run T${ph}.${(r % 10) + 1}: review finding F1`, taskFindingTexts: [`Fix issue in src/m${ph}.ts`] } : {}),
          usage: { input_tokens: 12000, output_tokens: 2000, total_tokens: 14000, contextWindow: 200000 },
        };
        writeRun(f.runsDir, `${String(runIdx).padStart(3, "0")}-${role}-${runIdx}`, meta);
        if (!isRev && diffCount < DIFF_STATS) {
          diffCount++;
          evLines.push(JSON.stringify({
            type: "diff_stat",
            phase: ph,
            attempt,
            taskRef: meta.taskRef,
            stat: makeLargeDiffStat(300, diffCount),
            at: endIso,
          }));
        }
      }
      evLines.push(JSON.stringify({ type: "gate_start", phase: ph, commands: ["npm test"], at: new Date(baseMs + (runIdx + 1) * 30_000).toISOString() }));
      evLines.push(JSON.stringify({ type: "gate_result", phase: ph, ok: true, durationMs: 45_000, commands: ["npm test"], results: [{ command: "npm test", ok: true, exitCode: 0 }], at: new Date(baseMs + (runIdx + 1) * 30_000 + 45_000).toISOString() }));
    }
    fs.writeFileSync(f.eventsFile, evLines.join("\n") + "\n");
    const rawHashBefore = sha256File(f.eventsFile);
    const rawEventsBytes = fs.statSync(f.eventsFile).size;

    const coldT0 = performance.now();
    const sum = readSummary(f.repo, f.mission);
    const coldMs = performance.now() - coldT0;
    const v10Bytes = fs.statSync(f.sumFile).size;

    const fixedNow = "2026-12-21T00:00:00Z";
    // Warm up once
    writeWatchReportFile(f.repo, f.mission, { now: fixedNow, ownerAlive: false });

    const times = [];
    for (let i = 0; i < 5; i++) {
      const a = performance.now();
      writeWatchReportFile(f.repo, f.mission, { now: fixedNow, ownerAlive: false });
      times.push(performance.now() - a);
    }
    const sorted = [...times].sort((a, b) => a - b);
    const medianMs = sorted[2];
    const minMs = sorted[0];
    const maxMs = sorted[4];

    console.log(
      `BENCH 760-run / ${diffCount}-diff_stat: `
      + `watch-events.jsonl=${(rawEventsBytes / 1e6).toFixed(2)} MB, `
      + `watch-summary.json(v10)=${(v10Bytes / 1e6).toFixed(2)} MB (${((1 - v10Bytes / rawEventsBytes) * 100).toFixed(1)}% smaller), `
      + `coldRebuild=${coldMs.toFixed(1)} ms, `
      + `writeWatchReportFile min=${minMs.toFixed(1)} ms median=${medianMs.toFixed(1)} ms max=${maxMs.toFixed(1)} ms`,
    );

    check("bench: watch-summary.json dramatically smaller than watch-events.jsonl",
      v10Bytes < rawEventsBytes / 5, [v10Bytes, rawEventsBytes]);
    check("bench: zero _parsedDiffStat.f entries stored in summary",
      sum.events.every((e) => e.type !== "diff_stat" || !Object.hasOwn(e._parsedDiffStat || {}, "f")));
    check("bench: watch-events.jsonl SHA-256 unchanged", sha256File(f.eventsFile) === rawHashBefore);
    check("bench: writeWatchReportFile median latency <= 833 ms", medianMs <= 833, { minMs, medianMs, maxMs });
  } finally {
    f.cleanup();
  }
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll Backlog Open #5 Part A checks passed.");
