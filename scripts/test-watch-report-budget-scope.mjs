#!/usr/bin/env node
// Backlog #5: WATCH-REPORT retry-budget display for the current phase.
// Verifies SpecKit (`task:speckit:<phaseName>`) and standalone
// (`task:standalone:phase-<phaseIndex>`) scope matching in buildBudgetEntries,
// plus current-phase scoping of `(reset by operator)` in both the Retries
// header and attempt lines.
import {
  buildBudgetEntries,
  buildReportModel,
  renderReport,
  renderImplementationStage,
  renderPipelineState,
} from "./watch-report.mjs";
import { phaseTaskScope, phaseBudgetScope } from "./phase-budget-scope.mjs";

const failures = [];
const check = (name, cond, extra) => {
  if (cond) {
    console.log(`PASS ${name}`);
  } else {
    failures.push(name);
    console.error(`FAIL ${name}${extra !== undefined ? ` :: ${JSON.stringify(extra)}` : ""}`);
  }
};

const run = (o) => ({ status: "completed", decision: null, findings: [], ...o });
const row = (text, prefix) => text.split("\n").find((l) => l.startsWith(prefix)) || "";

// ── (a) SpecKit current phase scope & earlier phases sum ────────────────────
{
  const phases = [
    { number: 1, name: "Phase 1 — Setup", done: true, tasks: [{ text: "T1.1", done: true }] },
    { number: 2, name: "Phase 2 — Parser", done: true, tasks: [{ text: "T2.1", done: true }] },
    { number: 3, name: "Phase 3 — Report builder", done: false, tasks: [{ text: "T3.1", done: false }] },
  ];

  const runs = [
    run({ id: "01-impl", role: "implementer", phase: "3", attempt: "1", taskRef: "T3.1", started_at: "2026-12-10T10:00:00Z", duration: "00:01:00" }),
    run({ id: "02-verif", role: "verifier", phase: "3", attempt: "1", taskRef: "T3.1", decision: "FAIL", started_at: "2026-12-10T10:02:00Z", duration: "00:01:00" }),
    run({ id: "03-impl", role: "implementer", phase: "3", attempt: "2", taskRef: "T3.1", started_at: "2026-12-10T10:04:00Z", duration: "00:01:00" }),
    run({ id: "04-verif", role: "verifier", phase: "3", attempt: "2", taskRef: "T3.1", decision: "FAIL", started_at: "2026-12-10T10:06:00Z", duration: "00:01:00" }),
    run({ id: "05-impl", role: "implementer", phase: "3", attempt: "3", taskRef: "T3.1", status: "running", started_at: "2026-12-10T10:08:00Z" }),
  ];

  const state = {
    mission: "speckit-budget-scope",
    phase: "implementing",
    step: "implement",
    phaseIndex: 2,
    attempt: 3,
    planningDetection: { framework: "speckit" },
    failureBudgets: {
      "verificationFailureBudget:task:speckit:Phase 1 — Setup": 12,
      "verificationFailureBudget:task:speckit:Phase 2 — Parser": 18,
      "verificationFailureBudget:task:speckit:Phase 3 — Report builder": 2,
      "precheckFailureBudget:task:speckit:Phase 1 — Setup": 2,
      "precheckFailureBudget:task:speckit:Phase 3 — Report builder": 1,
      "implementationFailureBudget:task:speckit:Phase 1 — Setup": 4,
      "implementationFailureBudget:task:speckit:Phase 3 — Report builder:extra": 1,
    },
    lastFailureBudget: {
      budget: "verificationFailureBudget",
      used: 2,
      limit: 5,
      scope: "task:speckit:Phase 3 — Report builder",
    },
  };

  const policy = {
    failure_budgets: { implementationFailureBudget: 5, verificationFailureBudget: 5 },
  };

  const model = buildReportModel({ state, runs, events: [], phases, policy, now: "2026-12-10T10:10:00Z" });
  const report = renderReport(model, { stamp: "2026-12-10 10:10:00" });
  const impl = renderImplementationStage(model);

  const retriesLine = row(renderPipelineState(model), "Retries:");
  check("a: header shows precheck=1/3 (2 in earlier phases)", retriesLine.includes("precheck=1/3 (2 in earlier phases)"), retriesLine);
  check("a: header shows verification=2/5 (30 in earlier phases)", retriesLine.includes("verification=2/5 (30 in earlier phases)"), retriesLine);
  check("a: header shows implementation=1/5 (4 in earlier phases)", retriesLine.includes("implementation=1/5 (4 in earlier phases)"), retriesLine);

  const attempt3Line = impl.split("\n").find((l) => l.includes("Attempt 3"));
  check("a: attempt line says verification budget 2/5", Boolean(attempt3Line && attempt3Line.includes("● IN PROGRESS (after verifier DENIED · verification budget 2/5)")), attempt3Line);
  check("a: shared helper builds speckit scope", phaseBudgetScope({ framework: "speckit", phaseName: "Phase 3 — Report builder" }) === "task:speckit:Phase 3 — Report builder");
  check("a: exact prefix match ignores sibling name", !buildBudgetEntries({
    phaseIndex: 2,
    failureBudgets: {
      "verificationFailureBudget:task:speckit:Phase 3 — Report builder extra": 3,
      "verificationFailureBudget:task:speckit:Phase 1 — Setup": 1,
    },
  }, policy, null, { phaseName: "Phase 3 — Report builder" }).find((b) => b.domain === "verification").used);
  check("a: report renders cleanly", report.includes("verification=2/5 (30 in earlier phases)"), retriesLine);
}

// A lone explicitly scoped counter from a previous phase is not current.
{
  const state = {phase: "implementing", step: "implement", phaseIndex: 1,
    failureBudgets: {"precheckFailureBudget:task:standalone:phase-0": 2}};
  const model = buildReportModel({state, runs: [], events: [], phases: [], policy: {}, now: "2026-12-10T10:10:00Z"});
  const retriesLine = row(renderPipelineState(model), "Retries:");
  check("earlier-only precheck renders zero current usage", retriesLine.includes("precheck=0/3 (2 in earlier phases)"), retriesLine);
}

// ── (b) Standalone task:standalone:phase-2 still counted as current ─────────
{
  const state = {
    phase: "implementing",
    step: "implement",
    phaseIndex: 2,
    attempt: 1,
    failureBudgets: {
      "verificationFailureBudget:task:standalone:phase-0": 3,
      "verificationFailureBudget:task:standalone:phase-1": 2,
      "verificationFailureBudget:task:standalone:phase-2": 2,
      "implementationFailureBudget:task:standalone:phase-2": 1,
    },
  };
  const policy = {
    failure_budgets: { implementationFailureBudget: 5, verificationFailureBudget: 5 },
  };
  const entries = buildBudgetEntries(state, policy);
  const ver = entries.find((b) => b.domain === "verification");
  const imp = entries.find((b) => b.domain === "implementation");
  check("b: standalone verification used=2, earlier=5", ver?.used === 2 && ver?.earlier === 5, ver);
  check("b: standalone implementation used=1, earlier=0", imp?.used === 1 && imp?.earlier === 0, imp);
  check("b: shared helper builds standalone scope", phaseTaskScope({ framework: "standalone", phaseIndex: 2 }) === "standalone:phase-2");
}

// ── (c) Global operator reset before current phase started -> not shown ─────
{
  const phases = [
    { number: 1, name: "Phase 1 — Setup", done: true, tasks: [{ text: "T1.1", done: true }] },
    { number: 2, name: "Phase 2 — Active", done: false, tasks: [{ text: "T2.1", done: false }] },
  ];
  const runs = [
    run({ id: "01-impl", role: "implementer", phase: "2", attempt: "1", taskRef: "T2.1", started_at: "2026-12-10T10:00:00Z", duration: "00:01:00" }),
    run({ id: "02-verif", role: "verifier", phase: "2", attempt: "1", taskRef: "T2.1", decision: "FAIL", started_at: "2026-12-10T10:02:00Z", duration: "00:01:00" }),
    run({ id: "03-impl", role: "implementer", phase: "2", attempt: "2", taskRef: "T2.1", status: "running", started_at: "2026-12-10T10:04:00Z" }),
  ];
  const events = [
    // Global reset from planning / earlier phase (days before Phase 2 started)
    { type: "operator", reason: "reset", scope: "global", at: "2026-12-08T09:00:00Z" },
    // Targeted reset for Phase 1 (not current phase)
    { type: "operator", reason: "reset", scope: "failure-budget", key: "verificationFailureBudget:task:speckit:Phase 1 — Setup", at: "2026-12-10T10:03:00Z" },
  ];
  const state = {
    mission: "old-global-reset",
    phase: "implementing",
    step: "implement",
    phaseIndex: 1,
    attempt: 2,
    planningDetection: { framework: "speckit" },
    failureBudgets: {
      "verificationFailureBudget:task:speckit:Phase 2 — Active": 6,
    },
  };
  const policy = { failure_budgets: { verificationFailureBudget: 5 } };
  const model = buildReportModel({ state, runs, events, phases, policy, now: "2026-12-10T10:05:00Z" });
  const impl = renderImplementationStage(model);
  const retriesLine = row(renderPipelineState(model), "Retries:");
  const attempt2Line = impl.split("\n").find((l) => l.includes("Attempt 2"));

  check("c: attempt line has no (reset by operator)", Boolean(attempt2Line && attempt2Line.includes("verification budget 6/5") && !attempt2Line.includes("reset by operator")), attempt2Line);
  check("c: header has no (limit 5, reset by operator)", retriesLine.includes("verification=6/5") && !retriesLine.includes("reset by operator"), retriesLine);
}

// ── (d) Operator reset after current phase started -> shown ─────────────────
{
  const phases = [
    { number: 1, name: "Phase 1 — Setup", done: true, tasks: [{ text: "T1.1", done: true }] },
    { number: 2, name: "Phase 2 — Active", done: false, tasks: [{ text: "T2.1", done: false }] },
  ];
  const runs = [
    run({ id: "01-impl", role: "implementer", phase: "2", attempt: "1", taskRef: "T2.1", started_at: "2026-12-10T10:00:00Z", duration: "00:01:00" }),
    run({ id: "02-verif", role: "verifier", phase: "2", attempt: "1", taskRef: "T2.1", decision: "FAIL", started_at: "2026-12-10T10:02:00Z", duration: "00:01:00" }),
    run({ id: "03-impl", role: "implementer", phase: "2", attempt: "2", taskRef: "T2.1", status: "running", started_at: "2026-12-10T10:04:00Z" }),
  ];
  const events = [
    { type: "operator", reason: "reset", scope: "global", at: "2026-12-10T10:03:00Z" },
  ];
  const state = {
    mission: "current-global-reset",
    phase: "implementing",
    step: "implement",
    phaseIndex: 1,
    attempt: 2,
    planningDetection: { framework: "speckit" },
    failureBudgets: {
      "verificationFailureBudget:task:speckit:Phase 2 — Active": 6,
    },
  };
  const policy = { failure_budgets: { verificationFailureBudget: 5 } };
  const model = buildReportModel({ state, runs, events, phases, policy, now: "2026-12-10T10:05:00Z" });
  const impl = renderImplementationStage(model);
  const retriesLine = row(renderPipelineState(model), "Retries:");
  const attempt2Line = impl.split("\n").find((l) => l.includes("Attempt 2"));

  check("d: attempt line shows (reset by operator)", Boolean(attempt2Line && attempt2Line.includes("verification budget 6/5 (reset by operator)")), attempt2Line);
  check("d: header shows (limit 5, reset by operator)", retriesLine.includes("verification=6 (limit 5, reset by operator)"), retriesLine);
}

// ── (e) Phase name containing regex characters (, [, . still matches ────────
{
  const trickyName = "Phase 3 (v2.1) [beta] — Report.builder";
  const phases = [
    { number: 1, name: "Phase 1 — Setup", done: true, tasks: [{ text: "T1.1", done: true }] },
    { number: 2, name: "Phase 2 — Init", done: true, tasks: [{ text: "T2.1", done: true }] },
    { number: 3, name: trickyName, done: false, tasks: [{ text: "T3.1", done: false }] },
  ];
  const state = {
    mission: "regex-chars-phase-name",
    phase: "implementing",
    step: "implement",
    phaseIndex: 2,
    attempt: 1,
    planningDetection: { framework: "speckit" },
    failureBudgets: {
      [`verificationFailureBudget:task:speckit:${trickyName}`]: 2,
      "verificationFailureBudget:task:speckit:Phase 1 — Setup": 4,
    },
  };
  const policy = { failure_budgets: { verificationFailureBudget: 5 } };
  const model = buildReportModel({ state, runs: [], events: [], phases, policy });
  const retriesLine = row(renderPipelineState(model), "Retries:");
  check("e: regex metacharacters in phase name match", retriesLine.includes("verification=2/5 (4 in earlier phases)"), retriesLine);
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed: ${failures.join(", ")}`);
  process.exit(1);
} else {
  console.log("\nAll watch-report budget scope checks passed.");
}
