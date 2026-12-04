#!/usr/bin/env node
// Backlog #4: one fixed width per column for the whole WATCH-REPORT, TASK
// fixed at 18 chars, longer TASK values cut with "…" and prepended to NOTE as
// "task: <full> · <usual note>", and known long names like
// "overlap-reverify-phase-<N>" shortened to "reverify ph<N>".
import { buildReportModel, renderReport } from "./watch-report.mjs";

const failures = [];
const check = (name, cond, extra) => {
  if (cond) console.log(`PASS ${name}`);
  else {
    failures.push(name);
    console.error(`FAIL ${name}${extra !== undefined ? ` :: ${JSON.stringify(extra)}` : ""}`);
  }
};

const run = (o) => ({ status: "completed", decision: null, findings: [], ...o });
const COLUMNS = ["ROLE", "MODEL", "TASK", "STATUS", "TURNS", "CONTEXT", "TOKENS", "DURATION", "STARTED", "NOTE"];

function headerOffsets(report) {
  const headers = report
    .split("\n")
    .filter((line) => line.trim().split(/\s+/)[0] === "ROLE" && line.includes("MODEL") && line.includes("TASK"));
  return {
    headers,
    offsets: headers.map((h) => Object.fromEntries(COLUMNS.map((col) => [col, h.indexOf(col)]))),
  };
}

function rowInfo(report, prefix) {
  const lines = report.split("\n");
  const idx = lines.findIndex((line) => line.includes(prefix));
  if (idx === -1) return null;
  let hdrIdx = idx - 1;
  while (hdrIdx >= 0 && !(lines[hdrIdx].trim().startsWith("ROLE") && lines[hdrIdx].includes("TASK"))) hdrIdx--;
  const hdr = lines[hdrIdx];
  const line = lines[idx];
  return {
    line,
    task: line.slice(hdr.indexOf("TASK"), hdr.indexOf("STATUS") - 2).trim(),
    note: line.slice(hdr.indexOf("NOTE")).trim(),
  };
}

const phases = [
  {
    number: 1,
    name: "Phase 1 — Core",
    done: true,
    tasks: [{ text: "T1.1", done: true }, { text: "T1.2", done: true }],
  },
  {
    number: 27,
    name: "Phase 27 — Reverify",
    done: false,
    tasks: [
      { text: "T146", done: true },
      { text: "T146a", done: true },
      { text: "T146f", done: true },
    ],
  },
];

const longTask25 = "task-name-twenty-five-chr"; // 25 chars
check("test fixture task is 25 chars", longTask25.length === 25, longTask25.length);

const runs = [
  run({
    id: "01-planner-aaaaaaaa", dirName: "01-planner-aaaaaaaa",
    role: "planner", phase: "1", attempt: "0", taskRef: "standalone-planning-planner",
    planRevision: 0, resolvedModel: "muse-spark-1.3", duration: "00:01:00",
    started_at: "2026-10-26T09:00:00+00:00",
  }),
  run({
    id: "02-plan_reviewer-bbbbbbbb", dirName: "02-plan_reviewer-bbbbbbbb",
    role: "plan_reviewer", phase: "1", attempt: "0", taskRef: "standalone-planning-plan_reviewer",
    planRevision: 0, decision: "PASS", resolvedModel: "opus-5.5", duration: "00:01:00",
    started_at: "2026-10-26T09:02:00+00:00",
  }),
  // 25-char task on implementer (no usual note)
  run({
    id: "03-implementer-cccccccc", dirName: "03-implementer-cccccccc",
    role: "implementer", phase: "1", attempt: "1", taskRef: longTask25,
    resolvedModel: "muse-spark-1.3", duration: "00:01:00",
    started_at: "2026-10-26T09:05:00+00:00",
  }),
  // 25-char task on code_reviewer (has usual note "phase review")
  run({
    id: "04-code_reviewer-dddddddd", dirName: "04-code_reviewer-dddddddd",
    role: "code_reviewer", phase: "1", attempt: "1", taskRef: longTask25,
    decision: "PASS", resolvedModel: "opus-5.5", duration: "00:01:00",
    started_at: "2026-10-26T09:08:00+00:00",
  }),
  // overlap-reverify-phase-27 -> reverify ph27
  run({
    id: "05-implementer-eeeeeeee", dirName: "05-implementer-eeeeeeee",
    role: "implementer", phase: "27", attempt: "1", taskRef: "overlap-reverify-phase-27",
    resolvedModel: "muse-spark-1.3", duration: "00:01:00",
    started_at: "2026-10-26T09:10:00+00:00",
  }),
  // T146 … +1 … T146f (17 chars) fits in 18
  run({
    id: "06-verifier-ffffffff", dirName: "06-verifier-ffffffff",
    role: "verifier", phase: "27", attempt: "1", taskRef: "T146, T146f",
    decision: "PASS", resolvedModel: "nemotron-3", duration: "00:01:00",
    started_at: "2026-10-26T09:12:00+00:00",
  }),
  // Final review table
  run({
    id: "07-code_reviewer-11111111", dirName: "07-code_reviewer-11111111",
    role: "code_reviewer", phase: "final", attempt: "1", taskRef: "final-review-standalone",
    decision: "PASS", resolvedModel: "opus-5.5", duration: "00:01:00",
    started_at: "2026-10-26T09:15:00+00:00",
  }),
];

const state = {
  mission: "004-fixed-columns", phase: "completed", step: "done", phaseIndex: 1, attempt: 1,
  planningStartedAt: "2026-10-26T08:55:00+00:00", planningDetection: { framework: "standalone" },
};
const model = buildReportModel({ state, runs, events: [], phases, policy: { max_plan_revisions: 8 }, now: "2026-10-26T09:20:00+00:00" });
const report = renderReport(model, { stamp: "2026-10-26 09:20:00" });

const { headers, offsets } = headerOffsets(report);
check("report has >= 4 tables (planning, phase 1, phase 27, final review)", headers.length >= 4, headers.length);
offsets.forEach((off, i) => {
  for (const col of COLUMNS) {
    check(`table ${i + 1}: ${col} at identical offset`, off[col] === offsets[0][col], { table: i + 1, col, got: off[col], expected: offsets[0][col] });
  }
});

const taskWidth = offsets[0].STATUS - offsets[0].TASK - 2;
check("TASK column width is exactly 18", taskWidth === 18, { taskWidth, header: headers[0] });

const impl25 = rowInfo(report, "03-implementer");
check("25-char TASK cut to 18 chars with ellipsis", impl25?.task.length === 18 && impl25.task === `${longTask25.slice(0, 17)}…`, impl25);
check("25-char TASK full text in NOTE (no usual note)", impl25?.note === `task: ${longTask25}`, impl25);

const rev25 = rowInfo(report, "04-code_reviewer");
check("25-char TASK on reviewer cut to 18 chars", rev25?.task === `${longTask25.slice(0, 17)}…`, rev25);
check("25-char TASK full text prepended to usual NOTE", rev25?.note === `task: ${longTask25} · phase review`, rev25);

const reverifyRow = rowInfo(report, "05-implementer");
check("overlap-reverify-phase-27 shortened to reverify ph27", reverifyRow?.task === "reverify ph27", reverifyRow);

// Short-only report keeps the same column widths (TASK = 18, ROLE >= 16, STATUS >= 11)
const shortRuns = [
  run({
    id: "01-planner-aaaaaaaa", dirName: "01-planner-aaaaaaaa",
    role: "planner", phase: "1", attempt: "0", taskRef: "standalone-planning-planner",
    planRevision: 0, resolvedModel: "muse-spark-1.3", duration: "00:01:00",
    started_at: "2026-10-26T09:00:00+00:00",
  }),
  run({
    id: "02-implementer-bbbbbbbb", dirName: "02-implementer-bbbbbbbb",
    role: "implementer", phase: "1", attempt: "1", taskRef: "T1",
    resolvedModel: "muse-spark-1.3", duration: "00:01:00",
    started_at: "2026-10-26T09:05:00+00:00",
  }),
];
const shortModel = buildReportModel({
  state: { ...state, phase: "implementing", phaseIndex: 0 },
  runs: shortRuns,
  events: [],
  phases: [phases[0]],
  policy: { max_plan_revisions: 8 },
  now: "2026-10-26T09:10:00+00:00",
});
const shortReport = renderReport(shortModel, { stamp: "2026-10-26 09:10:00" });
const shortOffsets = headerOffsets(shortReport).offsets;
check("short-only report has planning + implementation tables", shortOffsets.length === 2, shortOffsets.length);
check("short-only report keeps TASK width = 18", shortOffsets[0].STATUS - shortOffsets[0].TASK - 2 === 18, shortOffsets[0]);
for (const col of COLUMNS) {
  check(`short-only report ${col} offset matches long-task report`, shortOffsets[0][col] === offsets[0][col], {
    col,
    short: shortOffsets[0][col],
    long: offsets[0][col],
  });
}

if (failures.length) {
  console.error(`${failures.length} fixed-columns check(s) failed.`);
  process.exit(1);
}
console.log("All fixed-columns checks passed.");
