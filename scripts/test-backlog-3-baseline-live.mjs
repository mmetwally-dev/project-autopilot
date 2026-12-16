import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildReportModel, renderBaselineCheckStage, renderCurrentRun, gateRow, precheckRow } from "./watch-report.mjs";

let passed = 0;
let failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`PASS ${name}`); }
  catch (err) { failed++; console.error(`FAIL ${name}: ${err.message}`); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baseline-live-"));
try {
  const logFile = path.join(dir, "baseline.log");
  fs.writeFileSync(logFile, " ✓ tests/alpha.test.js (2 tests) 10ms\n × tests/beta.test.js (1 test | 1 failed) 20ms\n");
  const events = [
    { type: "baseline_start", at: "2026-01-01T10:00:00Z", pid: 1234, entries: [
      { index: 0, kind: "gate", command: "first" },
      { index: 1, kind: "extra", command: "npx vitest run" },
      { index: 2, kind: "final", command: "last" },
    ] },
    { type: "baseline_progress", index: 0, ok: true, durationMs: 10000, at: "2026-01-01T10:00:10Z" },
    { type: "baseline_progress", index: 1, status: "running", startedAt: "2026-01-01T10:01:00Z", logFile, at: "2026-01-01T10:01:00Z" },
  ];
  const input = { state: { phase: "baseline_check", step: "baseline_check" }, events, now: "2026-01-01T10:06:44Z" };
  const model = buildReportModel(input);
  const stage = renderBaselineCheckStage(model);
  const current = renderCurrentRun(model);
  check("active row has its own live duration", () => assert.match(stage, /npx vitest run\s+RUNNING\s+00:05:44…/));
  check("finished and waiting row durations remain distinct", () => { assert.match(stage, /first\s+PASSED\s+00:00:10/); assert.match(stage, /last\s+WAITING\s+-/); });
  check("model selects baseline", () => assert.equal(model.current?.kind, "baseline"));
  check("current run identifies the check", () => assert.match(current, /BASELINE \(orchestrator, no agent\) · check 2 of 3 · extra/));
  check("current run includes stage, command, pid and elapsed", () => {
    assert.match(current, /stage:\s+baseline check/); assert.match(current, /command:\s+npx vitest run/);
    assert.match(current, /pid 1234/); assert.match(current, /elapsed 00:05:44/);
  });
  check("current run reads test-file progress from the active log", () => {
    assert.match(current, /2 test files done · 1 passed · 1 failed · 0 skipped/);
    assert.match(current, /last: × tests\/beta\.test\.js/); assert.match(current, /failed: × tests\/beta\.test\.js/);
  });
  check("completed baseline is no longer current", () => {
    const complete = [...events, { type: "baseline_result", ok: true, results: [], at: "2026-01-01T10:06:45Z" }];
    assert.equal(buildReportModel({ ...input, events: complete }).current, null);
  });
  check("gate and precheck rows show live time", () => {
    const timing = { now: input.now };
    const active = { status: "running", at: "2026-01-01T10:01:00Z" };
    assert.equal(gateRow(active, timing, "-").duration, "00:05:44");
    assert.equal(precheckRow(active, timing, "-").duration, "00:05:44");
  });
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log(`${passed} PASS, ${failed} FAIL`);
if (failed) process.exitCode = 1;
