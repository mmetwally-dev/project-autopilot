#!/usr/bin/env node
// Backlog Open #6: group FINAL REVIEW continuation sessions (CAPPED, INCOMPLETE,
// FAILED rate-limit/retry, INTERRUPTED, wrap-up) of the same review round under
// ONE `Round N` header in WATCH-REPORT.md, matching PLANNING STAGE (#622) while
// preserving #608 (no empty Round 1 before first reviewer) and #609
// (final_review_fix_rounds counter & limit labels).
import { buildReportModel, renderReport } from "./watch-report.mjs";

const failures = [];
let passed = 0;
const check = (name, cond, extra) => {
  if (cond) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failures.push(name);
    console.error(`FAIL ${name}${extra !== undefined ? ` :: ${JSON.stringify(extra)}` : ""}`);
  }
};

const at = (h, m, s = 0) => `2026-12-29T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}+03:00`;
const phases = [{ number: 1, name: "Phase 1 — Work", done: true, tasks: [{ text: "T1.1", done: true }] }];
const phaseRuns = [
  { id: "01-implementer", dirName: "01-implementer", role: "implementer", status: "completed", phase: "1", task: "T1.1", taskRef: "T1.1", attempt: 1, started_at: at(0, 10), duration_ms: 1000 },
  { id: "02-verifier", dirName: "02-verifier", role: "verifier", status: "completed", decision: "PASS", phase: "1", task: "T1.1", taskRef: "T1.1", attempt: 1, started_at: at(0, 15), duration_ms: 1000 },
];

const section = (text) => {
  const i = text.indexOf("=== FINAL REVIEW STAGE ===");
  return i < 0 ? "" : text.slice(i).split(/\n=== /)[0];
};
const roundHeaders = (sec) => sec.split("\n").filter((l) => /^\s+Round \d+/.test(l));

const render = (state, runs, events = [], { policy = { final_review_fix_rounds: 5 }, now = at(2, 0) } = {}) => {
  const model = buildReportModel({ state, runs, events, phases, policy, now });
  const text = renderReport(model, { stamp: "2026-12-29 02:00:00" });
  return { model, text, sec: section(text) };
};

const loops = [
  { name: "standalone", state: { mission: "017-standalone", phase: "final_review", step: "final_review", phaseIndex: 0, planningDetection: { framework: "standalone" } } },
  { name: "speckit", state: { mission: "017-speckit", phase: "final_review", step: "final_review", phaseIndex: 0, planningDetection: { framework: "speckit" } } },
];

for (const { name, state } of loops) {
  const reviewRef = `final-review-${name}`;
  const fixRef = `final-fix-${name}-round-1`;

  // 1. CAPPED -> INCOMPLETE -> FAILED (rate limited) -> CAPPED (wrap-up) -> DENIED -> Fix round 1 -> APPROVED
  {
    const runs = [
      ...phaseRuns,
      { id: "776-code_reviewer", dirName: "776-code_reviewer", role: "code_reviewer", status: "capped", taskRef: reviewRef, started_at: at(1, 0), duration_ms: 60000 },
      { id: "777-code_reviewer", dirName: "777-code_reviewer", role: "code_reviewer", status: "incomplete", taskRef: reviewRef, started_at: at(1, 2), duration_ms: 60000 },
      { id: "778-code_reviewer", dirName: "778-code_reviewer", role: "code_reviewer", status: "failed", note: "rate limited", taskRef: reviewRef, started_at: at(1, 4), duration_ms: 15000 },
      { id: "779-code_reviewer", dirName: "779-code_reviewer", role: "code_reviewer", status: "capped", note: "wrap-up", taskRef: reviewRef, started_at: at(1, 6), duration_ms: 60000 },
      { id: "780-code_reviewer", dirName: "780-code_reviewer", role: "code_reviewer", status: "completed", decision: "FAIL", taskRef: reviewRef, started_at: at(1, 8), duration_ms: 60000, findings: ["fix edge case"] },
      { id: "781-implementer", dirName: "781-implementer", role: "implementer", status: "completed", taskRef: fixRef, started_at: at(1, 12), duration_ms: 60000 },
      { id: "782-code_reviewer", dirName: "782-code_reviewer", role: "code_reviewer", status: "completed", decision: "PASS", taskRef: reviewRef, started_at: at(1, 15), duration_ms: 60000 },
    ];
    const { model, sec } = render({ ...state, phase: "complete" }, runs);
    const headers = roundHeaders(sec);
    check(`${name}: full sequence has exactly 2 rounds in model`, model.finalReview.rounds.length === 2, model.finalReview.rounds.length);
    check(`${name}: full sequence counts 1 fix round`, model.finalReview.fixRoundsUsed === 1, model.finalReview.fixRoundsUsed);
    check(`${name}: full sequence renders only Round 1 and Round 2`,
      headers.length === 2 && headers[0].trim() === "Round 1" && headers[1].trim() === "Round 2", headers);
    const r1Idx = sec.indexOf("  Round 1");
    const fixIdx = sec.indexOf("  Fix round 1 of 5 — final review findings");
    const r2Idx = sec.indexOf("  Round 2");
    check(`${name}: runs 776-780 all sit between Round 1 and Fix round 1`,
      r1Idx >= 0 && fixIdx > r1Idx && r2Idx > fixIdx
      && ["776-code_reviewer", "777-code_reviewer", "778-code_reviewer", "779-code_reviewer", "780-code_reviewer"]
        .every((id) => { const idx = sec.indexOf(id); return idx > r1Idx && idx < fixIdx; }),
      sec);
    check(`${name}: fix run 781 sits between Fix round 1 and Round 2`,
      sec.indexOf("781-implementer") > fixIdx && sec.indexOf("781-implementer") < r2Idx, sec);
    check(`${name}: post-fix APPROVED run 782 sits under Round 2`,
      sec.indexOf("782-code_reviewer") > r2Idx, sec);
    check(`${name}: PASSED header shows (fix rounds 1 of 5)`,
      sec.includes("(fix rounds 1 of 5)"), sec.split("\n")[0]);
  }

  // 2. Still-running continuation (CAPPED -> RUNNING (wrap-up)) stays under Round 1
  {
    const runs = [
      ...phaseRuns,
      { id: "781-code_reviewer", dirName: "781-code_reviewer", role: "code_reviewer", status: "capped", taskRef: reviewRef, started_at: at(1, 0), duration_ms: 60000 },
      { id: "782-code_reviewer", dirName: "782-code_reviewer", role: "code_reviewer", status: "running", note: "wrap-up", taskRef: reviewRef, started_at: at(1, 2) },
    ];
    const { model, sec } = render(state, runs, [], { now: at(1, 3) });
    const headers = roundHeaders(sec);
    check(`${name}: CAPPED -> RUNNING (wrap-up) has 1 round in model`, model.finalReview.rounds.length === 1, model.finalReview.rounds.length);
    check(`${name}: CAPPED -> RUNNING (wrap-up) counts 0 fix rounds`, model.finalReview.fixRoundsUsed === 0, model.finalReview.fixRoundsUsed);
    check(`${name}: CAPPED -> RUNNING (wrap-up) renders only Round 1`,
      headers.length === 1 && headers[0].trim() === "Round 1", headers);
    check(`${name}: both 781 and 782 render under Round 1`,
      sec.indexOf("781-code_reviewer") > sec.indexOf("  Round 1")
      && sec.indexOf("782-code_reviewer") > sec.indexOf("  Round 1"), sec);
  }

  // 3. INTERRUPTED + FAILED retry stay under Round 1
  {
    const runs = [
      ...phaseRuns,
      { id: "790-code_reviewer", dirName: "790-code_reviewer", role: "code_reviewer", status: "interrupted", taskRef: reviewRef, started_at: at(1, 0), duration_ms: 30000 },
      { id: "791-code_reviewer", dirName: "791-code_reviewer", role: "code_reviewer", status: "failed", note: "rate limited", taskRef: reviewRef, started_at: at(1, 2), duration_ms: 5000 },
      { id: "792-code_reviewer", dirName: "792-code_reviewer", role: "code_reviewer", status: "completed", decision: "PASS", taskRef: reviewRef, started_at: at(1, 4), duration_ms: 40000 },
    ];
    const { model, sec } = render({ ...state, phase: "complete" }, runs);
    const headers = roundHeaders(sec);
    check(`${name}: INTERRUPTED -> FAILED -> PASS stays under single Round 1`,
      model.finalReview.rounds.length === 1 && headers.length === 1 && headers[0].trim() === "Round 1", headers);
  }

  // 4. Pre-review final gate fail + fix round + first reviewer run (#608) + continuation + fix + APPROVED (#609)
  {
    const events = [
      { type: "gate_start", phase: null, label: "final gate", commands: ["npm run build"], command: "npm run build", at: at(0, 41) },
      { type: "gate_result", phase: null, label: "final gate", ok: false, commands: ["npm run build"], results: [{ command: "npm run build", ok: false, exitCode: 1 }], at: at(0, 45) },
      { type: "gate_start", phase: null, label: "final gate", commands: ["npm run build"], command: "npm run build", at: at(0, 52) },
      { type: "gate_result", phase: null, label: "final gate", ok: true, commands: ["npm run build"], results: [{ command: "npm run build", ok: true, exitCode: 0 }], at: at(0, 54) },
    ];
    const runs = [
      ...phaseRuns,
      { id: "800-implementer", dirName: "800-implementer", role: "implementer", status: "completed", taskRef: fixRef, started_at: at(0, 47), duration_ms: 60000 },
      { id: "801-code_reviewer", dirName: "801-code_reviewer", role: "code_reviewer", status: "capped", taskRef: reviewRef, started_at: at(0, 55), duration_ms: 60000 },
      { id: "802-code_reviewer", dirName: "802-code_reviewer", role: "code_reviewer", status: "completed", decision: "FAIL", taskRef: reviewRef, started_at: at(0, 57), duration_ms: 60000, findings: ["issue 1"] },
      { id: "803-implementer", dirName: "803-implementer", role: "implementer", status: "completed", taskRef: fixRef, started_at: at(1, 0), duration_ms: 60000 },
      { id: "804-code_reviewer", dirName: "804-code_reviewer", role: "code_reviewer", status: "completed", decision: "PASS", taskRef: reviewRef, started_at: at(1, 3), duration_ms: 60000 },
    ];
    const { model, sec } = render({ ...state, phase: "complete" }, runs, events, { policy: { final_review_fix_rounds: 3 } });
    const headers = roundHeaders(sec);
    const gateFixIdx = sec.indexOf("  Fix round 1 of 3 — final gate failed (npm run build)");
    const r1Idx = sec.indexOf("  Round 1");
    const reviewFixIdx = sec.indexOf("  Fix round 1 of 3 — final review findings");
    const r2Idx = sec.indexOf("  Round 2");
    check(`${name}: #608 gate fix appears before Round 1 with no empty Round 1`,
      gateFixIdx >= 0 && r1Idx > gateFixIdx && headers.length === 2, { gateFixIdx, r1Idx, headers });
    check(`${name}: #608/#609 continuation stays in Round 1 and fixRoundsUsed excludes gate fix`,
      model.finalReview.fixRoundsUsed === 1
      && sec.indexOf("801-code_reviewer") > r1Idx && sec.indexOf("801-code_reviewer") < reviewFixIdx
      && sec.indexOf("802-code_reviewer") > r1Idx && sec.indexOf("802-code_reviewer") < reviewFixIdx
      && sec.indexOf("804-code_reviewer") > r2Idx,
      { fixRoundsUsed: model.finalReview.fixRoundsUsed, sec });
  }
}

if (failures.length) {
  console.error(`\n${failures.length} failed`);
  process.exit(1);
}
console.log(`\nALL PASS (${passed} checks)`);
