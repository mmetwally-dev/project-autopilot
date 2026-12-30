#!/usr/bin/env node
// Backlog #10: PLANNING STAGE groups planner and plan_reviewer continuation
// sessions under one round ("session N of M"), numbers revisions correctly,
// and counts only real reviewer rounds in the header.
import assert from "node:assert/strict";
import { buildReportModel, renderPlanningStage } from "./watch-report.mjs";

const run = (o) => ({ status: "completed", decision: null, findings: [], ...o });

const layout = {
  caps: {
    planner: { max_turns: 30, max_tokens: 200000, extra_sessions: 2 },
    plan_reviewer: { max_turns: 30, max_tokens: 250000, extra_sessions: 4 },
  },
  retries: { plan_revisions: 10, spec_revisions: 3 },
};

// 1. Planner hits cap twice before any plan_reviewer runs -> 1 round, 0 review rounds, "session N of 3"
{
  const runs = [
    run({ id: "01-planner-aaaaaaaa", role: "planner", taskRef: "standalone-planning-planner", status: "capped", sessionNumber: 1, planRevision: 0, started_at: "2026-12-24T10:00:00Z" }),
    run({ id: "02-planner-bbbbbbbb", role: "planner", taskRef: "standalone-planning-planner", status: "capped", sessionNumber: 2, planRevision: 0, started_at: "2026-12-24T10:05:00Z" }),
    run({ id: "03-planner-cccccccc", role: "planner", taskRef: "standalone-planning-planner", status: "completed", sessionNumber: 3, planRevision: 0, started_at: "2026-12-24T10:10:00Z" }),
  ];
  const model = buildReportModel({
    state: { mission: "017-test", phase: "planning", step: "plan", planningDetection: { framework: "standalone" } },
    runs,
    phases: [],
    layout,
  });
  assert.equal(model.planning.rounds.length, 1, "three planner continuations collapse into 1 round");
  const out = renderPlanningStage(model);
  const head = out.split("\n")[0];
  assert.ok(head.includes("0 review rounds, 0 revisions of 10"), `expected 0 review rounds before any reviewer:\n${head}`);
  assert.ok(out.includes("  Round 1\n"), out);
  assert.ok(!out.includes("  Round 2"), out);
  assert.ok(out.includes("session 1 of 3"), out);
  assert.ok(out.includes("session 2 of 3"), out);
  assert.ok(out.includes("session 3 of 3"), out);
  console.log("PASS 1: planner continuation sessions grouped under Round 1 with 0 review rounds");
}

// 2. After DENIED review, 3 revision sessions (even with null planRevision on continuations)
//    group under Round 2 (revision 1 of 10) and header says "1 review round, 1 revision of 10"
{
  const runs = [
    run({ id: "01-planner-aaaaaaaa", role: "planner", taskRef: "standalone-planning-planner", status: "capped", sessionNumber: 1, planRevision: 0, started_at: "2026-12-24T10:00:00Z" }),
    run({ id: "02-planner-bbbbbbbb", role: "planner", taskRef: "standalone-planning-planner", status: "capped", sessionNumber: 2, planRevision: 0, started_at: "2026-12-24T10:05:00Z" }),
    run({ id: "03-planner-cccccccc", role: "planner", taskRef: "standalone-planning-planner", status: "completed", sessionNumber: 3, planRevision: 0, started_at: "2026-12-24T10:10:00Z" }),
    run({ id: "04-plan_reviewer-dddddddd", role: "plan_reviewer", taskRef: "standalone-planning-plan_reviewer", status: "completed", decision: "FAIL", findings: ["TASKS 1.1: missing verify"], started_at: "2026-12-24T10:15:00Z" }),
    // Revision 1 sessions (simulate missing sessionNumber & missing planRevision on continuation)
    run({ id: "05-planner-eeeeeeee", role: "planner", taskRef: "standalone-planning-planner", status: "capped", planRevision: 1, started_at: "2026-12-24T10:20:00Z" }),
    run({ id: "06-planner-ffffffff", role: "planner", taskRef: "standalone-planning-planner", status: "capped", planRevision: null, started_at: "2026-12-24T10:25:00Z" }),
    run({ id: "07-planner-11111111", role: "planner", taskRef: "standalone-planning-planner", status: "completed", planRevision: 1, started_at: "2026-12-24T10:30:00Z" }),
  ];
  const model = buildReportModel({
    state: {
      mission: "017-test",
      phase: "planning",
      step: "plan",
      planningDetection: { framework: "standalone" },
      standalonePlanReview: { revision: 1, findings: ["TASKS 1.1: missing verify"] },
    },
    runs,
    phases: [],
    layout,
  });
  assert.equal(model.planning.rounds.length, 2, "initial + revision 1 = 2 rounds");
  assert.equal(model.planning.rounds[1].revision, 1);
  const out = renderPlanningStage(model);
  const head = out.split("\n")[0];
  assert.ok(head.includes("1 review round, 1 revision of 10"), `expected 1 review round, 1 revision of 10:\n${head}`);
  assert.ok(out.includes("  Round 2 (revision 1 of 10)"), out);
  assert.ok(!out.includes("revision 4"), out);
  assert.ok(!out.includes("  Round 3"), out);
  assert.ok(out.includes("session 2 of 3"), "session N of 3 derived for revision continuations");
  console.log("PASS 2: revision continuations grouped under Round 2 (revision 1 of 10), header 1 review round, 1 revision of 10");
}

// 3. Reviewer continuation sessions (SpecKit) group under the same round with "session N of 5"
{
  const runs = [
    run({ id: "01-planner-aaaaaaaa", role: "planner", taskRef: "speckit-planning-planner", planningStage: "tasks", status: "completed", started_at: "2026-12-24T11:00:00Z" }),
    run({ id: "02-plan_reviewer-bbbbbbbb", role: "plan_reviewer", taskRef: "speckit-planning-plan_reviewer", planningStage: "tasks", status: "capped", sessionNumber: 1, started_at: "2026-12-24T11:05:00Z" }),
    run({ id: "03-plan_reviewer-cccccccc", role: "plan_reviewer", taskRef: "speckit-planning-plan_reviewer", planningStage: "tasks", status: "completed", sessionNumber: 2, decision: "FAIL", findings: ["T001: split task"], started_at: "2026-12-24T11:10:00Z" }),
    run({ id: "04-planner-dddddddd", role: "planner", taskRef: "speckit-planning-planner", planningStage: "tasks", status: "capped", sessionNumber: 1, planRevision: 1, started_at: "2026-12-24T11:15:00Z" }),
    run({ id: "05-planner-eeeeeeee", role: "planner", taskRef: "speckit-planning-planner", planningStage: "tasks", status: "running", sessionNumber: 2, planRevision: 1, started_at: "2026-12-24T11:20:00Z" }),
  ];
  const model = buildReportModel({
    state: {
      mission: "017-speckit",
      phase: "planning",
      step: "tasks",
      planningDetection: { framework: "speckit" },
      planReviewRevisions: { "speckit-stage:tasks": 1 },
    },
    runs,
    phases: [],
    layout,
  });
  assert.equal(model.planning.rounds.length, 2);
  const out = renderPlanningStage(model);
  const head = out.split("\n")[0];
  assert.ok(head.includes("1 review round, 1 revision of 10"), head);
  assert.ok(out.includes("session 1 of 5"), out);
  assert.ok(out.includes("session 2 of 5"), out);
  assert.ok(out.includes("  Round 2 (tasks revision 1 of 10)"), out);
  console.log("PASS 3: SpecKit reviewer continuations show session N of 5 and 1 review round");
}

// 4. Standalone spec-only revision before plan starts reports spec revision count in header
{
  const runs = [
    run({ id: "01-planner-aaaaaaaa", role: "planner", taskRef: "standalone-spec-planner", status: "completed", planRevision: 0, started_at: "2026-12-24T12:00:00Z" }),
    run({ id: "02-plan_reviewer-bbbbbbbb", role: "plan_reviewer", taskRef: "standalone-spec-plan_reviewer", status: "completed", decision: "FAIL", findings: ["SPEC FR-1: ambiguous"], started_at: "2026-12-24T12:05:00Z" }),
    run({ id: "03-planner-cccccccc", role: "planner", taskRef: "standalone-spec-planner", status: "capped", sessionNumber: 1, planRevision: 1, started_at: "2026-12-24T12:10:00Z" }),
    run({ id: "04-planner-dddddddd", role: "planner", taskRef: "standalone-spec-planner", status: "completed", sessionNumber: 2, planRevision: 1, started_at: "2026-12-24T12:15:00Z" }),
  ];
  const model = buildReportModel({
    state: { mission: "017-spec", phase: "planning", step: "spec", planningDetection: { framework: "standalone" }, standaloneSpecReview: { revision: 1 } },
    runs,
    phases: [],
    layout,
  });
  const out = renderPlanningStage(model);
  const head = out.split("\n")[0];
  assert.ok(head.includes("1 review round, 1 revision of 3"), head);
  assert.ok(out.includes("  Round 2 (spec/codemap revision 1 of 3)"), out);
  console.log("PASS 4: standalone spec revision header counts 1 review round, 1 revision of 3");
}
