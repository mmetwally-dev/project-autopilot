import assert from "node:assert/strict";
import { recordPlanReviewRound, planReviewerRoundLines, planReviewRepeatPrevious } from "./plan-review-rounds.mjs";
import { consecutiveNotFixedReports } from "./escalation-model.mjs";
import { planningNote } from "./watch-report.mjs";
import fs from "node:fs";

const state = {}, key = "plan";
const a = "TASKS.md 1.2: command omits quotes. Required correction: quote the path";
const b = "TASKS.md 1.2: missing regression test. Required correction: add a test";
recordPlanReviewRound(state, key, [a, b]);
for (let i = 0; i < 3; i++) recordPlanReviewRound(state, key, [a, "TASKS.md 2.1: new issue"]);
const history = state.planReviewHistory[key];
assert.equal(history[1].previous.filter(p => p.status === "not_fixed").length, 1);
assert.equal(consecutiveNotFixedReports(history[3].previous, history, a), 3);
assert.ok(!history[1].previous.some(p => p.finding === b));
const runs = [
  { id: 1, role: "plan_reviewer", planningStage: "plan", decision: "FAIL", findings: [a, b] },
  { id: 2, role: "plan_reviewer", planningStage: "plan", decision: "FAIL", findings: [a] },
];
assert.match(planningNote(runs[1], { runs }), /1 repeated/);
const src = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
assert.match(src, /Fix every finding; list each by number with the change made/);

const fileOld = "TASKS.md 4.4: BLOCKING: Unlisted apps/web/src/lib/admin/provisioning/workflow.matrix.test.ts:87 retains a legacy local workspace schema incompatible with new SQL or the static guard. Required correction: update it";
const fileNew = "TASKS.md 4.1; TASKS.md 4.2; TASKS.md 7.2: BLOCKING: apps/web/src/lib/admin/provisioning/workflow.matrix.test.ts:92 retains legacy workspace DDL incompatible with the new FK insert and final guard. Required correction: update it";
const taskOld = "TASKS.md 6.3: BLOCKING: Unquoted '(admin)' in the verify path causes a Bash syntax error before Vitest starts. Required correction: quote it";
const taskNew = "TASKS.md 6.3: BLOCKING: The verify command's unquoted parentheses cause a Bash syntax error, confirmed with bash -n. Required correction: quote it";
assert.deepEqual(planReviewRepeatPrevious([taskNew], [taskOld]), [{ finding: taskOld, status: "not_fixed" }]);
assert.deepEqual(planReviewRepeatPrevious([fileNew], [fileOld]), [{ finding: fileOld, status: "not_fixed" }]);
assert.equal(planReviewRepeatPrevious([fileNew.replace("workflow.matrix.test.ts", "other.test.ts")], [fileOld]).length, 0);
assert.equal(planReviewRepeatPrevious(["TASKS.md 6.3: missing database migration"], [taskOld]).length, 0);
assert.equal(planReviewRepeatPrevious([taskNew], [taskOld.replace("6.3", "6.4")]).length, 0);
const contradicted = {};
recordPlanReviewRound(contradicted, key, [taskOld]);
recordPlanReviewRound(contradicted, key, [taskNew], [{ finding: taskOld, status: "fixed" }]);
assert.equal(contradicted.planReviewHistory[key][1].reviewerPrevious[0].status, "fixed");
assert.equal(contradicted.planReviewHistory[key][1].previous[0].status, "not_fixed");

const scoped = {}, sk = "scope";
recordPlanReviewRound(scoped, sk, [fileOld, taskOld]);
recordPlanReviewRound(scoped, sk, [fileNew, taskNew], [{ finding: "unrelated earlier issue", status: "fixed" }]);
const scopedHistory = scoped.planReviewHistory[sk];
assert.deepEqual(scopedHistory[1].reviewerPrevious, [{ finding: "unrelated earlier issue", status: "fixed" }]);
assert.equal(scopedHistory[1].previous.filter(p => p.status === "not_fixed").length, 2);
recordPlanReviewRound(scoped, sk, [fileNew, taskNew]);
assert.deepEqual(scopedHistory[1].reviewerPrevious, [{ finding: "unrelated earlier issue", status: "fixed" }]);
assert.deepEqual(scoped.planReviewHistory[sk][2].reviewerPrevious, []);
assert.match(planReviewerRoundLines(scoped, sk)[1], /already verified in round 2/);
recordPlanReviewRound(scoped, sk, [fileOld, taskOld]);
const finalHistory = scoped.planReviewHistory[sk];
assert.equal(consecutiveNotFixedReports(finalHistory[3].previous, finalHistory, fileOld), 3);
assert.equal(consecutiveNotFixedReports(finalHistory[3].previous, finalHistory, taskOld), 3);
assert.equal(planReviewRepeatPrevious([fileNew], [fileOld, fileOld]).length, 1);
assert.equal(planReviewRepeatPrevious(["SPEC.md FR-004: unquoted parentheses cause bash syntax error"], ["SPEC.md FR-004: unquoted command causes bash syntax error"]).length, 1);
const rewordedRuns = [
  { id: 3, role: "plan_reviewer", planningStage: "plan", decision: "FAIL", findings: [fileOld, taskOld] },
  { id: 4, role: "plan_reviewer", planningStage: "plan", decision: "FAIL", findings: [fileNew, taskNew] },
];
assert.match(planningNote(rewordedRuns[1], { runs: rewordedRuns }), /2 repeated/);
console.log("PASS plan repeat regression assertions");
