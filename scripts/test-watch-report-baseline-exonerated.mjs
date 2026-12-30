#!/usr/bin/env node
import assert from "node:assert/strict";
import { buildReportModel, renderImplementationStage } from "./watch-report.mjs";

const makeModel = ({ classification, reason }) => {
  const watchEvents = [
    {
      type: "gate_start",
      phase: 1,
      label: "Phase 1 test gate",
      command: "npm test",
      commands: ["npm test"],
      at: "2026-12-06T21:05:00.000Z",
    },
    {
      type: "gate_result",
      phase: 1,
      ok: false,
      durationMs: 12000,
      total: 1,
      passed: 0,
      failed: 1,
      at: "2026-12-06T21:05:12.000Z",
    },
    {
      type: "gate_classification",
      phase: 1,
      classification,
      reason,
      at: "2026-12-06T21:05:13.000Z",
    },
  ];
  return buildReportModel({
    state: { phase: "implementing", phaseIndex: 0 },
    runs: [
      {
        id: "01-implementer-111111",
        role: "implementer",
        phase: "1",
        attempt: "1",
        taskRef: "T001",
        status: "completed",
        started_at: "2026-12-06T21:00:00.000Z",
        finished_at: "2026-12-06T21:04:50.000Z",
        durationMs: 290000,
      },
    ],
    phases: [{ number: 1, name: "Phase 1", done: false, tasks: [{ text: "T001" }] }],
    events: watchEvents,
    policy: { continuation_allowance: 5 },
  });
};

// 1. BASELINE_EXONERATED renders STATUS PASS with pre-existing baseline failures note
{
  const model = makeModel({ classification: "BASELINE_EXONERATED", reason: "pre-existing-only" });
  const rendered = renderImplementationStage(model, 0);
  const gateLine = rendered.split("\n").find((l) => l.includes("GATE (orchestrator)"));
  assert.ok(gateLine, `Expected GATE (orchestrator) row in rendered output:\n${rendered}`);
  assert.ok(/\bPASS\b/.test(gateLine), `Expected STATUS PASS on BASELINE_EXONERATED gate row:\n${gateLine}`);
  assert.ok(!/\bFAIL\b/.test(gateLine.split("PASS")[0] + "PASS"), `Expected no FAIL status before PASS:\n${gateLine}`);
  assert.ok(
    rendered.includes("PASS (pre-existing baseline failures only)"),
    `Expected BASELINE_EXONERATED label in rendered output:\n${rendered}`,
  );
  assert.ok(
    !rendered.includes("GATE FAIL"),
    `BASELINE_EXONERATED must not say GATE FAIL:\n${rendered}`,
  );
  assert.ok(
    !rendered.includes("verification skipped"),
    `BASELINE_EXONERATED must not say verification skipped:\n${rendered}`,
  );
  assert.ok(
    !rendered.includes("blocking:"),
    `BASELINE_EXONERATED must not say blocking:\n${rendered}`,
  );
  console.log("PASS 1: BASELINE_EXONERATED gate renders STATUS PASS and PASS (pre-existing baseline failures only)");
}

// 2. BLOCKING renders unchanged
{
  const model = makeModel({ classification: "BLOCKING", reason: "too-many-checks" });
  const rendered = renderImplementationStage(model, 0);
  assert.ok(
    rendered.includes("GATE FAIL — verification skipped (blocking: too-many-checks)"),
    `Expected BLOCKING label unchanged in rendered output:\n${rendered}`,
  );
  console.log("PASS 2: BLOCKING gate renders verification skipped (blocking: too-many-checks)");
}

// 3. ISOLATED renders unchanged
{
  const model = makeModel({ classification: "ISOLATED", reason: "isolated" });
  const rendered = renderImplementationStage(model, 0);
  assert.ok(
    rendered.includes("GATE FAIL — verification continued (isolated)"),
    `Expected ISOLATED label unchanged in rendered output:\n${rendered}`,
  );
  console.log("PASS 3: ISOLATED gate renders verification continued (isolated)");
}

console.log("test-watch-report-baseline-exonerated: ALL CHECKS PASSED");
