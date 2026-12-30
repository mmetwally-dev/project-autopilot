#!/usr/bin/env node
// Backlog #10: a failed FINAL gate before any final reviewer ran goes straight to
// a fix round. WATCH-REPORT must not show an empty "Round 1", must name the
// failed gate command on the fix round, and must keep gate -> fix -> gate in time
// order. A normal reviewer round still renders as before. Both loops.
import { buildReportModel, renderReport } from "./watch-report.mjs";

const failures = [];
const check = (name, cond, extra) => {
  if (cond) console.log(`PASS ${name}`);
  else { failures.push(name); console.error(`FAIL ${name}${extra !== undefined ? ` :: ${JSON.stringify(extra)}` : ""}`); }
};
const at = (m, s = 0) => `2026-12-23T23:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}+03:00`;
const phases = [{ number: 1, name: "Phase 1 — Work", done: true, tasks: [{ text: "T1.1", done: true }] }];
const phaseRuns = [
  { id: "a", dirName: "1-implementer", role: "implementer", status: "completed", phase: "1", task: "T1.1", taskRef: "T1.1", attempt: 1, started_at: at(10), duration_ms: 1000 },
  { id: "v", dirName: "2-verifier", role: "verifier", status: "completed", decision: "PASS", phase: "1", task: "T1.1", taskRef: "T1.1", attempt: 1, started_at: at(20), duration_ms: 1000 },
];
const fixRun = { id: "f", dirName: "3-implementer", role: "implementer", status: "completed", taskRef: "final-fix-1", started_at: at(49), duration_ms: 500000 };
const gateFail = [
  { type: "gate_start", phase: null, label: "final gate", commands: ["npm run build"], command: "npm run build", at: at(41) },
  { type: "gate_result", phase: null, label: "final gate", ok: false, commands: ["npm run build"], results: [{ command: "npm run build", ok: false, exitCode: 1 }], at: at(48) },
];
const gate2Running = { type: "gate_start", phase: null, label: "final gate", commands: ["npm run build"], command: "npm run build", at: at(58) };
const variants = {
  standalone: { mission: "m", phase: "implementing", step: "implementing", phaseIndex: 0 },
  speckit: { mission: "m", phase: "implementing", step: "implementing", phaseIndex: 0, planningDetection: { framework: "speckit" } },
};
const render = (state, runs, events) => renderReport(buildReportModel({ state, runs, events, phases, policy: { final_review_fix_rounds: 3 }, now: at(59) }), { stamp: "2026-12-23T20:59:00.000Z" });
const section = (text) => { const i = text.indexOf("=== FINAL REVIEW STAGE ==="); return i < 0 ? "" : text.slice(i).split(/\n=== /)[0]; };
const gateLines = (sec) => sec.split("\n").map((l, i) => ({ l, i })).filter((x) => x.l.includes("GATE (orchestrator)"));

for (const [name, state] of Object.entries(variants)) {
  const sec = section(render(state, [...phaseRuns, fixRun], [...gateFail, gate2Running]));
  check(`${name}: FINAL REVIEW STAGE rendered`, sec.length > 0, sec);
  check(`${name}: no review "Round 1" without runs`, !/^\s+Round \d+/m.test(sec), sec);
  const fixLine = sec.split("\n").findIndex((l) => /Fix round 1 of 3/.test(l));
  check(`${name}: fix round names the failed final gate command`, /Fix round 1 of 3 — final gate failed \(npm run build\)/.test(sec), sec.split("\n")[fixLine]);
  const gl = gateLines(sec);
  check(`${name}: two final-gate rows`, gl.length === 2, gl.length);
  check(`${name}: order is gate (fail) -> fix round -> gate (running)`,
    gl.length === 2 && gl[0].i < fixLine && fixLine < gl[1].i && /FAIL/.test(gl[0].l) && /running/.test(gl[1].l), { fixLine, gl: gl.map((x) => x.i) });
  check(`${name}: fix implementer row sits between the gates`, (() => { const k = sec.split("\n").findIndex((l) => l.includes("3-implementer") || /implementer/.test(l) && l.includes("final")); return gl.length === 2 && k > gl[0].i && k < gl[1].i; })(), sec);
}

// Normal flow: a reviewer ran (Round 1), findings fix round, label says review findings.
const reviewer = { id: "r", dirName: "4-code_reviewer", role: "code_reviewer", status: "completed", decision: "FAIL", taskRef: "final-review-1", started_at: at(42), duration_ms: 1000, findings: ["bad thing"] };
const fix2 = { ...fixRun, started_at: at(45) };
const gatePass = [{ type: "gate_start", phase: null, label: "final gate", commands: ["npm run build"], command: "npm run build", at: at(41) }, { type: "gate_result", phase: null, label: "final gate", ok: true, commands: ["npm run build"], results: [{ command: "npm run build", ok: true, exitCode: 0 }], at: at(41, 30) }];
for (const [name, state] of Object.entries(variants)) {
  const sec = section(render(state, [...phaseRuns, reviewer, fix2], gatePass));
  check(`${name}: reviewer round renders as Round 1`, /^\s+Round 1$/m.test(sec) && sec.includes("code_reviewer"), sec);
  check(`${name}: findings fix round labelled final review findings`, /Fix round 1 of 3 — final review findings/.test(sec), sec);
  check(`${name}: passed gate stays in the Final gate group above Round 1`, sec.indexOf("Final gate") >= 0 && sec.indexOf("Final gate") < sec.indexOf("Round 1"), sec);
}
if (failures.length) { console.error(`${failures.length} failed`); process.exit(1); }
console.log("ALL PASS");
