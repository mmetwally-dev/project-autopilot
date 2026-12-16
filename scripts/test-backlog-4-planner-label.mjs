import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildReportModel, readBriefExtras, renderPlanningStage } from "./watch-report.mjs";

let passed = 0;
let failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log(`PASS ${name}`); }
  catch (err) { failed++; console.error(`FAIL ${name}: ${err.message}`); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "planner-label-"));
try {
  fs.writeFileSync(path.join(dir, "brief.txt"), "Write SPEC.md and CODEMAP.md. Do not write PLAN.md or TASKS.md in this stage.");
  check("forbidden artifacts are excluded", () => assert.equal(readBriefExtras(dir).briefArtifacts, "spec"));
  fs.writeFileSync(path.join(dir, "brief.txt"), "PLAN.md and TASKS.md: do not write these files. Write SPEC.md.");
  check("the entire forbidden sentence is excluded", () => assert.equal(readBriefExtras(dir).briefArtifacts, "spec"));
  const base = { status: "completed", briefArtifacts: "spec/plan/tasks" };
  const runs = [
    { ...base, id: "01-planner", role: "planner", taskRef: "standalone-spec-planner", planningStage: "spec/codemap", planRevision: 0 },
    { ...base, id: "02-reviewer", role: "plan_reviewer", taskRef: "standalone-spec-plan_reviewer", planningStage: "spec/codemap", decision: "FAIL" },
    { ...base, id: "03-planner", role: "planner", taskRef: "standalone-spec-planner", planningStage: "spec/codemap", planRevision: 1 },
    { ...base, id: "04-reviewer", role: "plan_reviewer", taskRef: "standalone-spec-plan_reviewer", planningStage: "spec/codemap", decision: "PASS" },
    { ...base, id: "05-planner", role: "planner", taskRef: "standalone-planning-planner", planRevision: 0 },
    { ...base, id: "06-reviewer", role: "plan_reviewer", taskRef: "standalone-planning-plan_reviewer", decision: "FAIL" },
    { ...base, id: "07-planner", role: "planner", taskRef: "standalone-planning-planner", planRevision: 1 },
  ];
  const model = buildReportModel({ state: { phase: "planning", workflow: { standalone_spec: true } }, runs, policy: { max_plan_revisions: 10 } });
  const rows = [];
  const output = renderPlanningStage(model, { collectRows: (batch) => rows.push(...batch) });
  check("initial spec planner label", () => assert.equal(rows[0].task, "spec/codemap"));
  check("revision spec planner label", () => assert.equal(rows[2].task, "spec/codemap"));
  check("initial plan planner label", () => assert.equal(rows[4].task, "plan/tasks"));
  check("revision plan planner label", () => assert.equal(rows[6].task, "plan/tasks"));
  check("spec revision header", () => assert.match(output, /Round 2 \(spec\/codemap revision 1 of 10\)/));
  check("plan revision header", () => assert.match(output, /Round 4 \(plan\/tasks revision 1 of 10\)/));
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log(`${passed} PASS, ${failed} FAIL`);
if (failed) process.exitCode = 1;
