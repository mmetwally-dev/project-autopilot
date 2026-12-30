#!/usr/bin/env node
// Backlog #19: the phase/attempt header time split adds `wait` (network
// waits) and `stopped` (orchestrator not running until the next resume) so
// the parts add up to the wall time; a phase without either is unchanged.
import assert from "node:assert/strict";
import { buildReportModel, renderImplementationStage } from "./watch-report.mjs";

let passed = 0;
function check(name, cond, extra) {
  assert.ok(cond, `${name}${extra !== undefined ? ` :: ${extra}` : ""}`);
  passed += 1;
  console.log(`PASS ${name}`);
}

const run = (o) => ({ status: "completed", decision: null, findings: [], ...o });
const usage = { priceWeighted: 25000, turns: 2, peakContext: 1000 };
const lineWith = (report, frag) => report.split("\n").find((l) => l.includes(frag));
const minutes = (text) => {
  const h = /(\d+)h/.exec(text);
  const m = /(\d+)m/.exec(text);
  return (h ? Number(h[1]) * 60 : 0) + (m ? Number(m[1]) : 0);
};
const phases = [{ number: 1, name: "Phase 1 — Waits", tasks: [{ text: "T1.1" }] }];
const state = { mission: "backlog-19", phase: "implementing", step: "implement", phaseIndex: 0, attempt: 1, planningDetection: { framework: "standalone" } };

// ── Phase with network waits and an exit → resume gap ──────────────────────
{
  // 10:00-10:10 verifier #1 fails; waits 10:10-10:40 (30m, events every
  // 10m x 600s); verifier #2 10:40-10:50 fails; orchestrator exits 10:50 and
  // is resumed 12:50 (stopped 2h0m); gate 12:50-13:20; verifier 13:20-13:30.
  const runs = [
    run({ id: "01-verifier", role: "verifier", phase: "1", attempt: "1", taskRef: "T1.1", status: "failed", duration_ms: 600000, started_at: "2026-12-12T10:00:00Z", usage }),
    run({ id: "02-verifier", role: "verifier", phase: "1", attempt: "1", taskRef: "T1.1", status: "failed", duration_ms: 600000, started_at: "2026-12-12T10:40:00Z", usage }),
    run({ id: "03-verifier", role: "verifier", phase: "1", attempt: "1", taskRef: "T1.1", decision: "PASS", duration_ms: 600000, started_at: "2026-12-12T13:20:00Z", usage }),
  ];
  const wait = (at) => ({ type: "operator", reason: "network_wait", role: "verifier", waitSec: 600, at });
  const events = [
    wait("2026-12-12T10:10:00Z"), wait("2026-12-12T10:20:00Z"), wait("2026-12-12T10:30:00Z"),
    { type: "orchestrator_exit", signal: "SIGTERM", at: "2026-12-12T10:50:00Z" },
    { type: "gate_start", phase: 1, at: "2026-12-12T12:50:00Z" },
    { type: "gate_result", phase: 1, ok: true, durationMs: 1800000, at: "2026-12-12T13:20:00Z" },
  ];
  const report = renderImplementationStage(buildReportModel({ state, runs, events, phases }));
  const header = lineWith(report, "Phase 1/1");
  // Wall 10:00 → 13:30 = 3h30m; agents 30m · gate 30m · wait 30m · stopped 2h0m.
  check("header shows wait and stopped",
    header === "  Phase 1/1 — Waits  ✓ PASSED · 75K · 3h30m (agents 30m · gate 30m · wait 30m · stopped 2h0m)", header);
  const sum = minutes("30m") + minutes("30m") + minutes("30m") + minutes("2h0m");
  check("parts add up to the wall time within 1 min", Math.abs(sum - minutes("3h30m")) <= 1, `${sum}`);
}

// ── Phase without waits or stops: header unchanged ─────────────────────────
{
  const runs = [
    run({ id: "01-implementer", role: "implementer", phase: "1", attempt: "1", taskRef: "T1.1", duration_ms: 600000, started_at: "2026-12-12T10:00:00Z", usage }),
    run({ id: "02-verifier", role: "verifier", phase: "1", attempt: "1", taskRef: "T1.1", decision: "PASS", duration_ms: 600000, started_at: "2026-12-12T10:40:00Z", usage }),
  ];
  const events = [
    { type: "gate_start", phase: 1, at: "2026-12-12T10:10:00Z" },
    { type: "gate_result", phase: 1, ok: true, durationMs: 1800000, at: "2026-12-12T10:40:00Z" },
  ];
  const report = renderImplementationStage(buildReportModel({ state, runs, events, phases }));
  const header = lineWith(report, "Phase 1/1");
  check("phase with no waits or stops keeps the old split",
    header === "  Phase 1/1 — Waits  ✓ PASSED · 50K · 50m (agents 20m · gate 30m)", header);
}

console.log(`${passed} passed, 0 failed`);
