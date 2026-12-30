#!/usr/bin/env node
// Backlog #7 - the orchestrator burned a full core: every WATCH-REPORT render
// re-read + re-parsed every gate log, the 18 MB watch-summary.json was rewritten
// ~2x/s, and the report refresh could run back-to-back. Asserts (synthetic large
// mission, never the real mission folder):
//   - gate-log parse cache: second pass is >= 3x faster, reads no gate log, and is
//     byte-identical to the uncached output;
//   - a changed (running) gate log is re-read; unchanged ones are not;
//   - WATCH-REPORT text is identical with a cold and a warm cache;
//   - observe() summary updates are debounced (<= 1 pending), flushed on run end;
//   - a stale (debounced) summary is patched in memory, not rebuilt;
//   - source wiring: evaluateCaps no longer rewrites the summary, the refresh
//     tick/stream path is the debounced single-flight scheduler.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.AP_SUMMARY_DEBOUNCE_MS = "60000";

const { gateCommandLines } = await import("./gate-command-report.mjs");
const { clearGateLogCache, gateLogCacheStats } = await import("./gate-log-cache.mjs");
const { writeWatchReportFile } = await import("./run-history.mjs");
const { updateSummary, peekSummary, summaryPath } = await import("./watch-summary.mjs");
const obs = await import("./run-observability.mjs");

const failures = [];
const check = (name, cond, extra) => {
  if (cond) console.log(`PASS ${name}`);
  else { failures.push(name); console.error(`FAIL ${name}${extra !== undefined ? ` :: ${JSON.stringify(extra)}` : ""}`); }
};

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "backlog7-"));
const mission = "007-synthetic-large";
const missionDir = path.join(repo, ".autopilot", "missions", mission);
const runsDir = path.join(missionDir, "runs");
const gatesDir = path.join(missionDir, "gates");
fs.mkdirSync(runsDir, { recursive: true });
fs.mkdirSync(gatesDir, { recursive: true });

const RUNS = 400;
const GATES = 250;
const BLOCK = (i) => `\u001b[32m ✓\u001b[39m tests/unit/file-${i}.test.ts \u001b[2m(12 tests)\u001b[22m\u001b[33m 1${i % 90}ms\u001b[39m\n     \u001b[32m✓\u001b[39m does the thing number ${i}\n`;
function logText(files, failed = 0) {
  let t = "";
  for (let i = 0; i < files; i++) t += BLOCK(i);
  t += `\n\u001b[2m Test Files \u001b[22m ${failed ? `\u001b[31m${failed} failed\u001b[39m | ` : ""}\u001b[32m${files - failed} passed\u001b[39m\u001b[90m (${files})\u001b[39m\n`;
  t += `\u001b[2m      Tests \u001b[22m \u001b[32m${(files - failed) * 12} passed\u001b[39m\u001b[90m (${files * 12})\u001b[39m\n`;
  return t;
}
for (let i = 0; i < RUNS; i++) {
  const dir = path.join(runsDir, `${String(i + 1).padStart(3, "0")}-implementer-${String(i).padStart(8, "0")}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({
    status: "completed", run_id: `run-${i}`, role: "implementer", phase: String(1 + (i % 20)), attempt: 1,
    taskRef: `T${1 + (i % 20)}.1`, started_at: `2026-01-01T${String(i % 24).padStart(2, "0")}:00:00Z`, finished_at: `2026-01-01T${String(i % 24).padStart(2, "0")}:10:00Z`,
  }));
}
const events = [];
const results = [];
for (let g = 0; g < GATES; g++) {
  const logFile = path.join(gatesDir, `phase-${g}.log`);
  fs.writeFileSync(logFile, logText(700 + (g % 50), g % 7 === 0 ? 2 : 0)); // ~100 KB each
  const command = `npx vitest run tests/unit/group-${g}`;
  const ok = g % 7 !== 0;
  results.push({ command, ok, exitCode: ok ? 0 : 1, logFile });
  events.push({ type: "gate_start", phase: 1 + (g % 20), commands: [command], at: `2026-01-01T0${g % 10}:00:00+00:00` });
  events.push({ type: "gate_result", phase: 1 + (g % 20), ok, durationMs: 1000, logFile, results: [results.at(-1)], at: `2026-01-01T0${g % 10}:00:30+00:00` });
}
fs.writeFileSync(path.join(missionDir, "watch-events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
const commands = results.map((r) => r.command);

// ── 1. gate-log parse cache ────────────────────────────────────────────────
const realRead = fs.readFileSync;
let logReads = 0;
fs.readFileSync = function (p, ...rest) { if (typeof p === "string" && p.endsWith(".log")) logReads++; return realRead.call(this, p, ...rest); };
const time = (fn) => { const t = process.hrtime.bigint(); const v = fn(); return [Number(process.hrtime.bigint() - t) / 1e6, v]; };
try {
  clearGateLogCache();
  logReads = 0;
  const [cold, coldOut] = time(() => gateCommandLines(commands, results));
  const coldReads = logReads;
  logReads = 0;
  const [warm, warmOut] = time(() => gateCommandLines(commands, results));
  const warmReads = logReads;
  check("cold pass reads every gate log once", coldReads === GATES, coldReads);
  check("warm pass reads no gate log", warmReads === 0, warmReads);
  check("warm output is byte-identical to cold", JSON.stringify(warmOut) === JSON.stringify(coldOut));
  check(`warm pass >= 3x faster (cold ${cold.toFixed(0)} ms, warm ${warm.toFixed(0)} ms)`, cold >= 3 * warm, { cold, warm });
  check("counts and failures still rendered", coldOut[0].includes("FAIL") && coldOut[1].includes("tests passed"), coldOut.slice(0, 2));

  // ── 2. a changed (running) log is re-parsed, others are not ────────────────
  const changed = results[1].logFile;
  fs.appendFileSync(changed, logText(10));
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(changed, future, future);
  logReads = 0;
  const afterOut = gateCommandLines(commands, results);
  check("only the changed log is re-read", logReads === 1, logReads);
  check("changed log's line reflects the new content", afterOut[1] !== coldOut[1], afterOut[1]);
  check("unchanged lines identical", afterOut[0] === coldOut[0] && afterOut[2] === coldOut[2]);
  // uncached reference: clear and recompute must equal the cached answer
  clearGateLogCache();
  const refOut = gateCommandLines(commands, results);
  check("cached output equals a fresh uncached computation", JSON.stringify(refOut) === JSON.stringify(afterOut));
  check("stats track reads", gateLogCacheStats.reads === GATES, gateLogCacheStats);

  // ── 3. full WATCH-REPORT: identical cold vs warm, warm faster ──────────────
  updateSummary(repo, mission, { rebuild: true });
  const out1 = path.join(repo, "r1.md");
  const out2 = path.join(repo, "r2.md");
  const opts = { ownerAlive: false, now: "2026-01-02T00:00:00Z" };
  clearGateLogCache();
  const [renderCold] = time(() => writeWatchReportFile(repo, mission, { ...opts, outFile: out1 }));
  const [renderWarm] = time(() => writeWatchReportFile(repo, mission, { ...opts, outFile: out2 }));
  check("WATCH-REPORT identical with cold and warm gate-log cache", fs.readFileSync(out1, "utf8") === fs.readFileSync(out2, "utf8"));
  check(`warm render faster than cold (cold ${renderCold.toFixed(0)} ms, warm ${renderWarm.toFixed(0)} ms)`, renderWarm < renderCold, { renderCold, renderWarm });
  check("report names the gates", fs.readFileSync(out2, "utf8").includes("npx vitest run tests/unit/group-0"));
} finally {
  fs.readFileSync = realRead;
}

// ── 4. summary debounce: <= 1 pending, flushed on run end ───────────────────
const liveDir = path.join(runsDir, "999-implementer-live0000");
obs.initRun(liveDir, { pid: process.pid, role: "implementer", runId: "run-live", phase: 1, attempt: 1, taskRef: "T1.1" });
const sumFile = summaryPath(repo, mission);
const flush0 = obs.flushPendingSummaryUpdates(liveDir);
void flush0;
const m0 = fs.statSync(sumFile).mtimeMs;
await new Promise((r) => setTimeout(r, 30));
for (let i = 0; i < 5; i++) obs.observe(liveDir, { stream: "stdout", bytes: 10 + i, minIntervalMs: 0, last: `chunk ${i}` });
check("observe() leaves at most one pending summary update", obs.pendingSummaryUpdateCount() <= 1, obs.pendingSummaryUpdateCount());
const m1 = fs.statSync(sumFile).mtimeMs;
const wrote = (m1 - m0) !== 0;
check("observe() burst rewrote the summary at most once (debounced)", obs.pendingSummaryUpdateCount() === 1 || !wrote, { pending: obs.pendingSummaryUpdateCount(), wrote });
const stale = peekSummary(repo, mission);
const liveRec = stale.runs.find((r) => String(r.dir || "").endsWith("999-implementer-live0000"));
check("stale (debounced) summary is patched in memory with the live run", Boolean(liveRec), stale.runs.length);
check("stale summary keeps all other runs", stale.runs.length === RUNS + 1, stale.runs.length);
obs.finalizeRun(liveDir, { status: "completed", exitCode: 0, decision: null, startedAt: new Date(Date.now() - 1000).toISOString() });
check("finalizeRun flushes: nothing left pending", obs.pendingSummaryUpdateCount() === 0);
const persisted = JSON.parse(fs.readFileSync(sumFile, "utf8"));
const persistedLive = persisted.runs.find((r) => String(r.dir || "").endsWith("999-implementer-live0000"));
check("run end persisted the final status into the summary", persistedLive && persistedLive.status === "completed", persistedLive && persistedLive.status);

// pending update is also flushed on demand (exit / signal paths)
const liveDir2 = path.join(runsDir, "998-implementer-live0001");
obs.initRun(liveDir2, { pid: process.pid, role: "implementer", runId: "run-live2", phase: 1, attempt: 1, taskRef: "T1.2" });
for (let i = 0; i < 3; i++) obs.observe(liveDir2, { stream: "stdout", bytes: 5, minIntervalMs: 0, last: `c${i}` });
fs.writeFileSync(path.join(liveDir2, "status.json"), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(liveDir2, "status.json"), "utf8")), last_action: "marker-after-pending" }));
const flushed = obs.flushPendingSummaryUpdates();
check("flushPendingSummaryUpdates flushes the pending update", flushed >= 1 && obs.pendingSummaryUpdateCount() === 0, flushed);
const persisted2 = JSON.parse(fs.readFileSync(sumFile, "utf8"));
check("flushed summary carries the latest run state", JSON.stringify(persisted2.runs).includes("marker-after-pending"));

// ── 5. source wiring ────────────────────────────────────────────────────────
const src = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
const caps = src.slice(src.indexOf("const evaluateCaps=()=>{"), src.indexOf("const evaluateCaps=()=>{") + 1500);
check("evaluateCaps no longer rewrites the summary every tick", !/updateSummaryForRunDir\(dir\)/.test(caps));
check("5 s tick uses the debounced single-flight scheduler", /watchRefreshTrace\("tick"\);\s*scheduledWatchRefresh\(/.test(src));
check("stream refresh path goes through the scheduler", /function throttledWatchRefresh[\s\S]{0,400}scheduledWatchRefresh\(s, opts\)/.test(src));
check("signal path flushes pending summary updates", /flushPendingSummaryUpdates\(\)/.test(src));

fs.rmSync(repo, { recursive: true, force: true });
if (failures.length) { console.error(`\n${failures.length} FAILED`); process.exit(1); }
console.log("\nAll checks passed");
