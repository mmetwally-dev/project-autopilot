#!/usr/bin/env node
// Backlog #5 (phase time): a phase/attempt header must show the wall time
// (first row start → last row end) with its split, gate and prechecks
// included — not just the summed agent durations. A 30-minute gate row
// must therefore appear in the header.
import assert from "node:assert/strict";
import { buildReportModel, renderImplementationStage } from "./watch-report.mjs";

let passed = 0;
function check(name, cond, extra) {
  assert.ok(cond, `${name}${extra !== undefined ? ` :: ${extra}` : ""}`);
  passed += 1;
  console.log(`PASS ${name}`);
}

const run = (o) => ({ status: "completed", decision: null, findings: [], ...o });
const usage = (priceWeighted) => ({ priceWeighted, turns: 2, peakContext: 1000 });
const lineWith = (report, frag) => report.split("\n").find((l) => l.includes(frag));

// ── Passed phase: agents + one precheck + a 30-minute gate ─────────────────
{
  const phases = [{ number: 1, name: "Phase 1 — Gate timing", tasks: [{ text: "T1.1" }, { text: "T1.2" }] }];
  const state = { mission: "backlog-5", phase: "implementing", step: "implement", phaseIndex: 0, attempt: 1, planningDetection: { framework: "standalone" } };
  const runs = [
    run({ id: "01-implementer", role: "implementer", phase: "1", attempt: "1", taskRef: "T1.1", duration_ms: 600000, started_at: "2026-12-12T10:00:00Z", usage: usage(25000) }),
    run({ id: "02-code_reviewer", role: "code_reviewer", phase: "1", attempt: "1", taskRef: "T1.1 > T1.2", decision: "PASS", duration_ms: 60000, started_at: "2026-12-12T10:11:00Z", usage: usage(25000) }),
    run({ id: "03-verifier", role: "verifier", phase: "1", attempt: "1", taskRef: "T1.1 > T1.2", decision: "PASS", duration_ms: 60000, started_at: "2026-12-12T10:42:00Z", usage: usage(25000) }),
  ];
  // A fourth run so the token total is a round 100K (4 × 25K).
  runs.push(run({ id: "04-implementer", role: "implementer", phase: "1", attempt: "1", taskRef: "T1.2", duration_ms: 0, started_at: "2026-12-12T10:02:00Z", usage: usage(25000) }));
  const events = [
    { type: "precheck_start", phase: 1, command: "npm run type-check", at: "2026-12-12T10:10:00Z" },
    { type: "precheck", phase: 1, ok: true, command: "npm run type-check", durationMs: 60000, at: "2026-12-12T10:11:00Z" },
    { type: "gate_start", phase: 1, at: "2026-12-12T10:12:00Z" },
    { type: "gate_result", phase: 1, ok: true, durationMs: 1800000, at: "2026-12-12T10:42:00Z" },
  ];
  const report = renderImplementationStage(buildReportModel({ state, runs, events, phases }));
  const header = lineWith(report, "Phase 1/1");
  // Wall 10:00 → 10:43 = 43m; agents 10m + 1m + 1m = 12m; precheck 1m; gate 30m.
  check("passed header shows wall time with gate/precheck split",
    header === "  Phase 1/1 — Gate timing  ✓ PASSED · 100K · 43m (agents 12m · precheck 1m · gate 30m)", header);
  check("passed header no longer shows the summed agent duration",
    !header.includes("00:12:00"), header);
}

// ── In-progress phase and its attempt headers carry the same split ─────────
{
  const phases = [{ number: 1, name: "Phase 1 — Two attempts", tasks: [{ text: "T1.1" }, { text: "T1.2" }] }];
  const state = { mission: "backlog-5b", phase: "implementing", step: "implement", phaseIndex: 0, attempt: 2, planningDetection: { framework: "standalone" } };
  const runs = [
    run({ id: "01-implementer", role: "implementer", phase: "1", attempt: "1", taskRef: "T1.1", duration_ms: 300000, started_at: "2026-12-12T10:00:00Z", usage: usage(10000) }),
    run({ id: "02-code_reviewer", role: "code_reviewer", phase: "1", attempt: "1", taskRef: "T1.1 > T1.2", decision: "PASS", duration_ms: 60000, started_at: "2026-12-12T10:05:00Z", usage: usage(10000) }),
    run({ id: "03-verifier", role: "verifier", phase: "1", attempt: "1", taskRef: "T1.1 > T1.2", decision: "FAIL", findings: ["src/x.mjs:1: verifier problem"], duration_ms: 60000, started_at: "2026-12-12T10:36:00Z", usage: usage(10000) }),
    run({ id: "04-implementer", role: "implementer", phase: "1", attempt: "2", taskRef: "T1.1", reason: "re-run T1.1: verifier finding", duration_ms: 120000, started_at: "2026-12-12T10:37:00Z", usage: usage(10000) }),
  ];
  const events = [
    { type: "gate_start", phase: 1, at: "2026-12-12T10:06:00Z" },
    { type: "gate_result", phase: 1, ok: true, durationMs: 1800000, at: "2026-12-12T10:36:00Z" },
    { type: "precheck_start", phase: 1, command: "npm run type-check", at: "2026-12-12T10:39:00Z" },
    { type: "precheck", phase: 1, ok: true, command: "npm run type-check", durationMs: 60000, at: "2026-12-12T10:40:00Z" },
  ];
  const report = renderImplementationStage(buildReportModel({ state, runs, events, phases, now: "2026-12-12T10:40:00Z" }));
  const phaseHeader = lineWith(report, "Phase 1/1");
  // Wall 10:00 → 10:40 = 40m; agents 5m+1m+1m+2m = 9m; precheck 1m; gate 30m.
  check("in-progress phase header includes the gate in wall time and split",
    phaseHeader && phaseHeader.includes("● IN PROGRESS") && phaseHeader.includes("· 40m (agents 9m · precheck 1m · gate 30m) so far"), phaseHeader);
  const attempt1 = lineWith(report, "Attempt 1");
  // Attempt 1 wall 10:00 → 10:37 = 37m; agents 7m; gate 30m.
  check("denied attempt header includes its gate",
    attempt1 === "    Attempt 1  ✗ DENIED by verifier · 30K · 37m (agents 7m · gate 30m)", attempt1);
  const attempt2 = lineWith(report, "Attempt 2");
  // Attempt 2 wall 10:37 → 10:40 = 3m; agents 2m; precheck 1m.
  check("in-progress attempt header includes its precheck",
    attempt2 && attempt2.includes("● IN PROGRESS (after verifier DENIED") && attempt2.includes("· 3m (agents 2m · precheck 1m) so far"), attempt2);
}

// ── Agent-only phase: wall span (with the gap between runs), no split ──────
{
  const phases = [{ number: 1, name: "Phase 1 — Gap", tasks: [{ text: "T1.1" }] }];
  const state = { mission: "backlog-5c", phase: "implementing", step: "implement", phaseIndex: 0, attempt: 1, planningDetection: { framework: "standalone" } };
  const runs = [
    run({ id: "01-implementer", role: "implementer", phase: "1", attempt: "1", taskRef: "T1.1", duration_ms: 600000, started_at: "2026-12-12T10:00:00Z", usage: usage(10000) }),
    run({ id: "02-verifier", role: "verifier", phase: "1", attempt: "1", taskRef: "T1.1", decision: "PASS", duration_ms: 120000, started_at: "2026-12-12T10:20:00Z", usage: usage(10000) }),
  ];
  const report = renderImplementationStage(buildReportModel({ state, runs, events: [], phases }));
  const header = lineWith(report, "Phase 1/1");
  // Wall 10:00 → 10:22 = 22m (agents alone sum to 12m); single kind, no split.
  check("agent-only header shows the wall span including the gap between runs",
    header === "  Phase 1/1 — Gap  ✓ PASSED · 20K · 22m", header);
}

console.log(`${passed} passed, 0 failed`);
