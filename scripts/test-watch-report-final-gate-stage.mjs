#!/usr/bin/env node
// Backlog #9: while the final gate runs (after the last phase passed), the
// final-gate row names the command actually running and the Stage line /
// CURRENT RUN stage read FINAL REVIEW (final gate), not IMPLEMENTATION.
import { buildReportModel, renderReport } from "./watch-report.mjs";

const failures = [];
const check = (name, cond, extra) => {
  if (cond) console.log(`PASS ${name}`);
  else { failures.push(name); console.error(`FAIL ${name}${extra !== undefined ? ` :: ${JSON.stringify(extra)}` : ""}`); }
};
const at = (m, s = 0) => `2026-12-23T23:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}+03:00`;
const full = ["npx vitest run", "npm run type-check", "npm run lint"];
const events = [
  { type: "gate_start", phase: 1, label: "FULL CONFIRMATION", fullConfirmation: true, commands: full, command: null, at: at(30) },
  ...full.map((command, i) => ({ type: "gate_progress", phase: 1, command, ok: true, exitCode: 0, durationMs: 1000, at: at(31 + i) })),
  { type: "gate_result", phase: 1, label: "FULL CONFIRMATION PASS", ok: true, commands: full, results: full.map((command) => ({ command, ok: true, exitCode: 0 })), at: at(35) },
  { type: "gate_start", phase: null, label: "final gate", commands: ["npm run build"], command: null, durationMs: null, ok: null, at: at(41, 4) },
];
const runs = [
  { id: "a", dirName: "1-implementer", role: "implementer", status: "completed", phase: "1", task: "T1.1", taskRef: "T1.1", attempt: 2, started_at: at(10), duration_ms: 1000 },
  { id: "v", dirName: "2-verifier", role: "verifier", status: "completed", decision: "PASS", phase: "1", task: "T1.1", taskRef: "T1.1", attempt: 2, started_at: at(36), duration_ms: 1000 },
];
const phases = [{ number: 1, name: "Phase 1 — Work", done: true, tasks: [{ text: "T1.1", done: true }] }];
const variants = {
  standalone: { state: { mission: "m", phase: "implementing", step: "implementing", phaseIndex: 0 } },
  speckit: { state: { mission: "m", phase: "implementing", step: "implementing", phaseIndex: 0, planningDetection: { framework: "speckit" } } },
};
for (const [name, { state }] of Object.entries(variants)) {
  const model = buildReportModel({ state, runs, events, phases, policy: {}, now: at(42) });
  const text = renderReport(model, { stamp: "2026-12-23T20:42:00.000Z" });
  const row = text.split("\n").find((l) => /final gate/.test(l) && /running/.test(l) && l.includes("GATE (orchestrator)")) || "";
  check(`${name}: final-gate row names npm run build`, /final gate \(npm run build\) · running/.test(row), row);
  check(`${name}: row does not name lint`, !/npm run lint/.test(row), row);
  check(`${name}: Stage line is FINAL REVIEW (final gate)`, /Stage:\s+FINAL REVIEW \(final gate\)/.test(text) && !/Stage:\s+IMPLEMENTATION/.test(text), text.match(/.*Stage:.*/)?.[0]);
  check(`${name}: CURRENT RUN stage is FINAL REVIEW (final gate)`, /stage:\s+FINAL REVIEW \(final gate\)/.test(text), text.match(/.*stage:.*/g));
  check(`${name}: CURRENT RUN command is npm run build`, /command:\s+npm run build/.test(text));
}
if (failures.length) { console.error(`${failures.length} failed`); process.exit(1); }
console.log("ALL PASS");
