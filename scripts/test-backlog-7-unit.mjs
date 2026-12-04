#!/usr/bin/env node
// Backlog #7 unit tests:
// - enforceReviewOrVerifierAttemptFailureForTests on non-escalating functional FAIL
// - enforceReviewOrVerifierAttemptFailureForTests on escalating verifier FAIL (standalone + speckit)
// - enforceReviewOrVerifierAttemptFailureForTests on escalating code_reviewer FAIL (standalone + speckit)
// - enforceReviewOrVerifierAttemptFailureForTests on escalating adapter/infrastructure failure (keeps same stage)
import {
  CHECKPOINT_STATE_KEY,
  createCheckpoint,
  deltaDigest,
  phaseTaskDigest,
} from "./phase-stage-checkpoint.mjs";
import {
  failure,
  verdictFailure,
} from "./failure-contract.mjs";
import {
  enforceReviewOrVerifierAttemptFailureForTests,
} from "./autopilot.mjs";

let ok = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) {
    ok += 1;
    console.log(`PASS ${name}`);
    return;
  }
  failed += 1;
  console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
}

const td = phaseTaskDigest({
  framework: "standalone",
  mission: "m1",
  phaseIndex: 0,
  phaseName: "Phase 1",
  tasks: [{ id: "1", text: "t1" }],
});
const dd = deltaDigest("diff-1");

function makeBaseCp({ framework = "standalone", nextStage = "verifier", revision = 1 } = {}) {
  return {
    ...createCheckpoint({
      framework,
      mission: "m1",
      phaseIndex: 0,
      phaseName: "Phase 1",
      phaseTaskDigest: td,
      baselineKey: "m1-phase-0",
      at: "2026-12-03T00:00:00.000Z",
    }),
    nextStage,
    runningStage: nextStage,
    revision,
    deltaDigest: dd,
    implementer: { runId: "r-impl" },
    codeReviewer: nextStage === "verifier" ? { runId: "r-cr", decision: "PASS", findings: [] } : null,
    verifier: null,
  };
}

function makeApply(cpRef) {
  return (transition) => {
    if (!transition.ok) throw new Error(`unexpected invalid transition: ${transition.code}: ${transition.reason}`);
    cpRef.value = {
      ...cpRef.value,
      nextStage: transition.nextStage,
      runningStage: null,
      revision: transition.revision,
      attempts: transition.attempts,
    };
    if (transition.clearApprovals) {
      cpRef.value.codeReviewer = null;
      cpRef.value.verifier = null;
    }
    return cpRef.value;
  };
}

// 1. Non-escalating functional verifier FAIL (1st of budget 1) -> returns nextCheckpoint at implementer, does not die
{
  const cpRef = { value: makeBaseCp({ nextStage: "verifier", revision: 1 }) };
  const s = {
    mission: "m1",
    phase: "implementing",
    step: "verify",
    [CHECKPOINT_STATE_KEY]: cpRef.value,
    failureBudgets: {},
  };
  const c = { policy: { failure_budgets: { verificationFailureBudget: 2 } } };
  let persisted = null;
  let died = false;
  const next = enforceReviewOrVerifierAttemptFailureForTests({
    c,
    s,
    taskScope: "standalone:phase-0",
    results: [{ role: "verifier", status: "completed", decision: "FAIL", failure: verdictFailure("verifier", { status: "available", decision: "FAIL", findings: ["missing test"] }) }],
    gate: { ok: true },
    checkpoint: cpRef.value,
    applyTransition: makeApply(cpRef),
    persistState: (st) => { persisted = JSON.parse(JSON.stringify(st)); },
    fail: () => { died = true; throw new Error("DIED"); },
  });
  check("non-escalating verifier FAIL: does not die and keeps phase=implementing",
    !died && persisted?.phase === "implementing",
    { died, phase: persisted?.phase });
  check("non-escalating verifier FAIL: transitions to implementer with revision+1 and cleared approvals",
    next?.nextStage === "implementer" && next?.revision === 2 && next?.codeReviewer === null,
    next);
}

// 2. Escalating functional verifier FAIL (standalone + speckit) -> persists implementer checkpoint, then sets phase=escalated and dies
for (const [framework, taskScope] of [["standalone", "standalone:phase-0"], ["speckit", "speckit:Phase 1"]]) {
  const cpRef = { value: makeBaseCp({ framework, nextStage: "verifier", revision: 1 }) };
  const s = {
    mission: "m1",
    phase: "implementing",
    step: "verify",
    [CHECKPOINT_STATE_KEY]: cpRef.value,
    failureBudgets: {},
  };
  const c = { policy: { failure_budgets: { verificationFailureBudget: 2 } } };
  let persisted = null;
  let diedWith = null;
  // Attempt 1 (allowed): transitions to implementer
  enforceReviewOrVerifierAttemptFailureForTests({
    c,
    s,
    taskScope,
    results: [{ role: "verifier", status: "completed", decision: "FAIL", failure: verdictFailure("verifier", { status: "available", decision: "FAIL", findings: ["missing test"] }) }],
    gate: { ok: true },
    checkpoint: cpRef.value,
    applyTransition: makeApply(cpRef),
    persistState: (st) => { persisted = JSON.parse(JSON.stringify(st)); },
    fail: (msg) => { diedWith = msg; throw new Error("DIED"); },
  });
  // Attempt 2 (exhausted): checkpoint is back at verifier, now escalates
  cpRef.value = { ...cpRef.value, nextStage: "verifier", runningStage: "verifier", codeReviewer: { runId: "r-cr2", decision: "PASS", findings: [] } };
  try {
    enforceReviewOrVerifierAttemptFailureForTests({
      c,
      s,
      taskScope,
      results: [{ role: "verifier", status: "completed", decision: "FAIL", failure: verdictFailure("verifier", { status: "available", decision: "FAIL", findings: ["missing test"] }) }],
      gate: { ok: true },
      checkpoint: cpRef.value,
      applyTransition: makeApply(cpRef),
      persistState: (st) => { persisted = JSON.parse(JSON.stringify(st)); },
      fail: (msg) => { diedWith = msg; throw new Error("DIED"); },
    });
  } catch (e) {
    if (e.message !== "DIED") throw e;
  }
  check(`${framework} escalating verifier FAIL: sets phase=escalated and dies with VERIFICATION_REJECTED`,
    persisted?.phase === "escalated" && persisted?.step === "verificationFailureBudget_exhausted" && diedWith?.includes("verification/VERIFICATION_REJECTED"),
    { phase: persisted?.phase, step: persisted?.step, diedWith });
  check(`${framework} escalating verifier FAIL: persists nextStage=implementer, revision+1, cleared approvals`,
    persisted?.[CHECKPOINT_STATE_KEY]?.nextStage === "implementer"
      && persisted?.[CHECKPOINT_STATE_KEY]?.revision === 3
      && persisted?.[CHECKPOINT_STATE_KEY]?.codeReviewer === null
      && persisted?.[CHECKPOINT_STATE_KEY]?.verifier === null,
    persisted?.[CHECKPOINT_STATE_KEY]);
}

// 3. Escalating functional code_reviewer FAIL (standalone + speckit) -> persists implementer checkpoint, then sets phase=escalated and dies
for (const [framework, taskScope] of [["standalone", "standalone:phase-0"], ["speckit", "speckit:Phase 1"]]) {
  const cpRef = { value: makeBaseCp({ framework, nextStage: "code_reviewer", revision: 1 }) };
  const s = {
    mission: "m1",
    phase: "implementing",
    step: "review",
    [CHECKPOINT_STATE_KEY]: cpRef.value,
    failureBudgets: {},
  };
  const c = { policy: { failure_budgets: { implementationFailureBudget: 2 } } };
  let persisted = null;
  let diedWith = null;
  // Attempt 1 (allowed)
  enforceReviewOrVerifierAttemptFailureForTests({
    c,
    s,
    taskScope,
    results: [{ role: "code_reviewer", status: "completed", decision: "FAIL", failure: verdictFailure("code_reviewer", { status: "available", decision: "FAIL", findings: ["fix bug"] }) }],
    gate: { ok: true },
    checkpoint: cpRef.value,
    applyTransition: makeApply(cpRef),
    persistState: (st) => { persisted = JSON.parse(JSON.stringify(st)); },
    fail: (msg) => { diedWith = msg; throw new Error("DIED"); },
  });
  // Attempt 2 (exhausted)
  cpRef.value = { ...cpRef.value, nextStage: "code_reviewer", runningStage: "code_reviewer" };
  try {
    enforceReviewOrVerifierAttemptFailureForTests({
      c,
      s,
      taskScope,
      results: [{ role: "code_reviewer", status: "completed", decision: "FAIL", failure: verdictFailure("code_reviewer", { status: "available", decision: "FAIL", findings: ["fix bug"] }) }],
      gate: { ok: true },
      checkpoint: cpRef.value,
      applyTransition: makeApply(cpRef),
      persistState: (st) => { persisted = JSON.parse(JSON.stringify(st)); },
      fail: (msg) => { diedWith = msg; throw new Error("DIED"); },
    });
  } catch (e) {
    if (e.message !== "DIED") throw e;
  }
  check(`${framework} escalating code_reviewer FAIL: sets phase=escalated and dies with IMPLEMENTATION_REJECTED`,
    persisted?.phase === "escalated" && persisted?.step === "implementationFailureBudget_exhausted" && diedWith?.includes("implementation/IMPLEMENTATION_REJECTED"),
    { phase: persisted?.phase, step: persisted?.step, diedWith });
  check(`${framework} escalating code_reviewer FAIL: persists nextStage=implementer, revision+1, cleared approvals`,
    persisted?.[CHECKPOINT_STATE_KEY]?.nextStage === "implementer"
      && persisted?.[CHECKPOINT_STATE_KEY]?.revision === 3
      && persisted?.[CHECKPOINT_STATE_KEY]?.codeReviewer === null,
    persisted?.[CHECKPOINT_STATE_KEY]);
}

// 4. Negative: escalating adapter/infrastructure failure keeps checkpoint on the same stage
for (const stage of ["verifier", "code_reviewer"]) {
  const cpRef = { value: makeBaseCp({ nextStage: stage, revision: 1 }) };
  const s = {
    mission: "m1",
    phase: "implementing",
    step: stage === "verifier" ? "verify" : "review",
    [CHECKPOINT_STATE_KEY]: cpRef.value,
    failureBudgets: {},
  };
  const c = { policy: { failure_budgets: { adapterRetryBudget: 2 } } };
  let persisted = null;
  let diedWith = null;
  // Attempt 1 (allowed): retries same stage
  enforceReviewOrVerifierAttemptFailureForTests({
    c,
    s,
    taskScope: "standalone:phase-0",
    results: [{ role: stage, adapter: "cursor", status: "failed", failure: failure("PROCESS_EXIT_NONZERO", "adapter", true, [{ source: "test", message: "boom" }]) }],
    gate: { ok: true },
    checkpoint: cpRef.value,
    applyTransition: makeApply(cpRef),
    persistState: (st) => { persisted = JSON.parse(JSON.stringify(st)); },
    fail: (msg) => { diedWith = msg; throw new Error("DIED"); },
  });
  // Attempt 2 (exhausted): keeps same stage
  try {
    enforceReviewOrVerifierAttemptFailureForTests({
      c,
      s,
      taskScope: "standalone:phase-0",
      results: [{ role: stage, adapter: "cursor", status: "failed", failure: failure("PROCESS_EXIT_NONZERO", "adapter", true, [{ source: "test", message: "boom" }]) }],
      gate: { ok: true },
      checkpoint: cpRef.value,
      applyTransition: makeApply(cpRef),
      persistState: (st) => { persisted = JSON.parse(JSON.stringify(st)); },
      fail: (msg) => { diedWith = msg; throw new Error("DIED"); },
    });
  } catch (e) {
    if (e.message !== "DIED") throw e;
  }
  check(`negative adapter escalation at ${stage}: sets phase=escalated and dies`,
    persisted?.phase === "escalated" && diedWith?.includes("adapter/PROCESS_EXIT_NONZERO"),
    { phase: persisted?.phase, diedWith });
  check(`negative adapter escalation at ${stage}: keeps nextStage=${stage} and same revision=1`,
    persisted?.[CHECKPOINT_STATE_KEY]?.nextStage === stage && persisted?.[CHECKPOINT_STATE_KEY]?.revision === 1,
    persisted?.[CHECKPOINT_STATE_KEY]);
}

// 5. BLOCKING red-gate failure (gate {ok:false}, results []) on the last allowed verification attempt
// persists nextStage="implementer" before setting phase=escalated and dying.
{
  const cpRef = { value: makeBaseCp({ framework: "standalone", nextStage: "verifier", revision: 1 }) };
  const s = {
    mission: "m1",
    phase: "implementing",
    step: "verify",
    [CHECKPOINT_STATE_KEY]: cpRef.value,
    failureBudgets: {},
  };
  const c = { policy: { failure_budgets: { verificationFailureBudget: 2 } } };
  let persisted = null;
  let diedWith = null;
  // Attempt 1 (allowed): transitions to implementer
  enforceReviewOrVerifierAttemptFailureForTests({
    c,
    s,
    taskScope: "standalone:phase-0",
    results: [],
    gate: { ok: false, command: "npm test", output: "test failed" },
    checkpoint: cpRef.value,
    applyTransition: makeApply(cpRef),
    persistState: (st) => { persisted = JSON.parse(JSON.stringify(st)); },
    fail: (msg) => { diedWith = msg; throw new Error("DIED"); },
  });
  // Attempt 2 (last allowed verification attempt -> exhausted): checkpoint is back at verifier, now escalates
  cpRef.value = { ...cpRef.value, nextStage: "verifier", runningStage: "verifier", codeReviewer: { runId: "r-cr2", decision: "PASS", findings: [] } };
  try {
    enforceReviewOrVerifierAttemptFailureForTests({
      c,
      s,
      taskScope: "standalone:phase-0",
      results: [],
      gate: { ok: false, command: "npm test", output: "test failed" },
      checkpoint: cpRef.value,
      applyTransition: makeApply(cpRef),
      persistState: (st) => { persisted = JSON.parse(JSON.stringify(st)); },
      fail: (msg) => { diedWith = msg; throw new Error("DIED"); },
    });
  } catch (e) {
    if (e.message !== "DIED") throw e;
  }
  check("BLOCKING gate failure on last allowed verification attempt: sets phase=escalated and dies",
    persisted?.phase === "escalated" && persisted?.step === "verificationFailureBudget_exhausted" && typeof diedWith === "string" && diedWith.includes("verification/"),
    { phase: persisted?.phase, step: persisted?.step, diedWith });
  check("BLOCKING gate failure on last allowed verification attempt: persists nextStage=implementer, revision+1, cleared approvals",
    persisted?.[CHECKPOINT_STATE_KEY]?.nextStage === "implementer"
      && persisted?.[CHECKPOINT_STATE_KEY]?.revision === 3
      && persisted?.[CHECKPOINT_STATE_KEY]?.codeReviewer === null
      && persisted?.[CHECKPOINT_STATE_KEY]?.verifier === null,
    persisted?.[CHECKPOINT_STATE_KEY]);
}

console.log(`\ntest-backlog-7-unit: ${ok} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
