#!/usr/bin/env node
// Backlog #5: comprehensive resolver + real subprocess behavioral coverage for
// planning-review capped/interrupted/incomplete retry & continuation paths.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {spawn} from "node:child_process";
import {
  resolvePlanningReviewAttempt,
  isCappedPlanningOutcome,
  isIncompletePlanningOutcome,
} from "./planning-review-wiring.mjs";
import {classifyTimeCutContinuation} from "./time-cut.mjs";
import {failure} from "./failure-contract.mjs";
import {__networkWaitHooks} from "./network-wait.mjs";
import {
  artifactDigest,
  createStandaloneCheckpoint,
} from "./planning-review-checkpoint.mjs";
import {
  makeFixtureRepo,
  makeFixtureBin,
  makeSpecKitPhaseFixture,
  setScenario,
  writeConfig,
  runAutopilot,
  readObservedEvents,
  withoutOuterGitGuard,
  cleanup,
  skillRoot,
} from "./test-fixtures/workflow-order-harness.mjs";

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS ${name}`);
    return;
  }
  failures += 1;
  console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
}

function makeIo() {
  const calls = {saveState: 0, readResetRequests: 0, consumeResetRequest: [], refreshWatchReport: 0, appendWatchEvent: 0};
  return {
    calls,
    fatal: (m) => { throw new Error(`FATAL:${m}`); },
    saveState: () => { calls.saveState += 1; },
    readResetRequests: () => { calls.readResetRequests += 1; return []; },
    consumeResetRequest: (key) => { calls.consumeResetRequest.push(key); },
    getConfiguredBudget: () => undefined,
    now: () => "2026-12-30T00:00:00.000Z",
    refreshWatchReport: () => { calls.refreshWatchReport += 1; },
    appendWatchEvent: () => { calls.appendWatchEvent += 1; },
  };
}

function baseOpts(io, extra = {}) {
  return {
    policyMessage: "Plan reviewer violated relay policy.",
    escalatePrefix: "Plan review",
    fatal: io.fatal,
    saveState: io.saveState,
    readResetRequests: io.readResetRequests,
    consumeResetRequest: io.consumeResetRequest,
    getConfiguredBudget: io.getConfiguredBudget,
    now: io.now,
    refreshWatchReport: io.refreshWatchReport,
    appendWatchEvent: io.appendWatchEvent,
    ...extra,
  };
}

function baseConfig(overrides = {}) {
  return {
    policy: {
      retry_delay_ms: 0,
      failure_budgets: {adapterRetryBudget: 3, infrastructureRetryBudget: 3},
      ...(overrides.policy || {}),
    },
    ...(overrides.advanced ? {advanced: overrides.advanced} : {}),
  };
}

function initialRetryableAdapterFailure(role = "plan_reviewer") {
  return {
    status: "failed",
    role,
    adapter: "test-adapter",
    failure: failure("PROCESS_EXIT_NONZERO", "adapter", true, [{source: "process", exitCode: 1}]),
  };
}

// =========================================================================
// PART A: Resolver & predicate unit/contract cases
// =========================================================================

// A0. Shared predicates isCappedPlanningOutcome and isIncompletePlanningOutcome
//     enforce metadata object / non-capped status + no failure + no policyViolation.
{
  assert.equal(isCappedPlanningOutcome({status: "capped", capped: {type: "turns", used: 30, limit: 30}, failure: null}), true);
  assert.equal(isCappedPlanningOutcome({status: "failed", capped: {type: "tokens", used: 150000, limit: 150000}, failure: null}), true);
  assert.equal(isCappedPlanningOutcome({status: "capped", capped: null, failure: null}), false);
  assert.equal(isCappedPlanningOutcome({status: "capped", capped: true, failure: null}), false);
  assert.equal(isCappedPlanningOutcome({status: "capped", capped: {}, failure: null}), false);
  assert.equal(isCappedPlanningOutcome({status: "capped", capped: [], failure: null}), false);
  assert.equal(isCappedPlanningOutcome({status: "capped", capped: {type: "turns"}, failure: null}), false);
  assert.equal(isCappedPlanningOutcome({status: "capped", capped: {type: "turns", used: null, limit: "30"}, failure: null}), false);
  assert.equal(isCappedPlanningOutcome({status: "capped", capped: {type: "turns", used: "10", limit: 30}, failure: null}), false);
  assert.equal(isCappedPlanningOutcome({status: "capped", capped: {type: "turns", used: 30, limit: 30}, failure: failure("PERMISSION_DENIED", "adapter", false)}), false);
  assert.equal(isCappedPlanningOutcome({status: "capped", capped: {type: "turns", used: 30, limit: 30}, policyViolation: {code: "git_commit_detected"}, failure: null}), false);

  assert.equal(isIncompletePlanningOutcome({status: "completed", failure: null, review: {decision: "INCOMPLETE"}}), true);
  assert.equal(isIncompletePlanningOutcome({status: "capped", capped: null, failure: null, review: {decision: "INCOMPLETE"}}), false);
  assert.equal(isIncompletePlanningOutcome({status: "capped", capped: {type: "turns", used: 30, limit: 30}, failure: null, review: {decision: "INCOMPLETE"}}), false);
  assert.equal(isIncompletePlanningOutcome({status: "completed", failure: failure("PERMISSION_DENIED", "adapter", false), review: {decision: "INCOMPLETE"}}), false);
  assert.equal(isIncompletePlanningOutcome({status: "completed", policyViolation: {code: "git_commit_detected"}, failure: null, review: {decision: "INCOMPLETE"}}), false);
  check("resolver: isCappedPlanningOutcome and isIncompletePlanningOutcome enforce cap/incomplete/failure/policy guards", true);
}

// A1. Retryable adapter failure -> capped retry (failure: null, capped: {...})
//     returns untouched, no INTERNAL_CONTRACT_ERROR, no second budget hit, state not escalated.
for (const scope of ["standalone-plan-review", "standalone-spec-review", "existing-planning-review", "speckit-gate-review"]) {
  for (const [label, retryResult] of [
    ["status-capped", {status: "capped", role: "plan_reviewer", adapter: "test-adapter", capped: {type: "turns", used: 30, limit: 30}, failure: null}],
    ["failed-with-capped-marker", {status: "failed", role: "plan_reviewer", adapter: "test-adapter", capped: {type: "tokens", used: 150000, limit: 150000}, failure: null}],
  ]) {
    const io = makeIo();
    const state = {phase: "planning", step: scope};
    let reruns = 0;
    const out = await resolvePlanningReviewAttempt(
      baseConfig(),
      state,
      scope,
      initialRetryableAdapterFailure(),
      async () => { reruns += 1; return retryResult; },
      baseOpts(io)
    );
    assert.equal(out, retryResult, `${scope}/${label}: must return capped retry outcome untouched`);
    assert.equal(reruns, 1, `${scope}/${label}: must re-invoke reviewer once`);
    assert.equal(state.phase, "planning", `${scope}/${label}: must not escalate`);
    assert.equal(state.failureBudgets["adapterRetryBudget:adapter:test-adapter:plan_reviewer"], 1, `${scope}/${label}: only initial failure recorded`);
    assert.equal(state.lastFailure.class, "PROCESS_EXIT_NONZERO", `${scope}/${label}: must not fabricate INTERNAL_CONTRACT_ERROR`);
  }
}
check("resolver: retryable failure -> clean capped retry passes through untouched across all 4 scopes", true);

// A2. Capped retry (and initial capped) carrying real failure is NOT swallowed.
{
  // (a) Capped + PERMISSION_DENIED -> escalates immediately, never swallowed.
  for (const when of ["initial", "retry"]) {
    const io = makeIo();
    const state = {phase: "planning", step: "standalone-plan"};
    const cappedDenied = {
      status: "failed",
      role: "plan_reviewer",
      adapter: "test-adapter",
      capped: {type: "turns", used: 30, limit: 30},
      failure: failure("PERMISSION_DENIED", "adapter", false, [{source: "tool", command: "rm -rf /"}]),
    };
    let fatalMsg = null;
    await assert.rejects(
      () => resolvePlanningReviewAttempt(
        baseConfig(),
        state,
        "standalone-plan-review",
        when === "initial" ? cappedDenied : initialRetryableAdapterFailure(),
        async () => cappedDenied,
        baseOpts(io, {fatal: (m) => { fatalMsg = String(m); throw new Error(`FATAL:${m}`); }})
      ),
      /FATAL:.*PERMISSION_DENIED\/adapter/,
      `${when}: capped with PERMISSION_DENIED must escalate, not pass through`
    );
    assert.equal(state.phase, "escalated");
    assert.equal(state.lastFailure.class, "PERMISSION_DENIED");
    assert.ok(fatalMsg.includes("PERMISSION_DENIED/adapter"));
  }

  // (b) Capped + PROCESS_EXIT_NONZERO -> NOT swallowed; retries when budget allows, escalates when exhausted.
  {
    const io = makeIo();
    const state = {phase: "planning", step: "speckit-gate"};
    const cappedExit = {
      status: "failed",
      role: "plan_reviewer",
      adapter: "test-adapter",
      capped: {type: "turns", used: 30, limit: 30},
      failure: failure("PROCESS_EXIT_NONZERO", "adapter", true, [{source: "process", exitCode: 1}]),
    };
    const pass = {status: "completed", role: "plan_reviewer", adapter: "test-adapter", review: {decision: "PASS", findings: []}};
    const responses = [cappedExit, pass];
    let idx = 0;
    const out = await resolvePlanningReviewAttempt(
      baseConfig(),
      state,
      "speckit-gate-review",
      initialRetryableAdapterFailure(),
      async () => responses[idx++],
      baseOpts(io)
    );
    assert.equal(out, pass, "capped with PROCESS_EXIT_NONZERO must retry rather than swallow");
    assert.equal(idx, 2, "must run retry after capped PROCESS_EXIT_NONZERO");
    assert.equal(state.failureBudgets["adapterRetryBudget:adapter:test-adapter:plan_reviewer"], 2, "both failures recorded");
  }

  // (c) Capped + RATE_LIMITED -> escalates immediately, not swallowed as capped.
  {
    const io = makeIo();
    const state = {phase: "planning", step: "standalone-plan"};
    const cappedRateLimited = {
      status: "failed",
      role: "plan_reviewer",
      adapter: "test-adapter",
      capped: {type: "turns", used: 30, limit: 30},
      failure: failure("RATE_LIMITED", "infrastructure", false, [{source: "relay", api_error_status: 429}]),
    };
    await assert.rejects(
      () => resolvePlanningReviewAttempt(
        baseConfig(),
        state,
        "standalone-plan-review",
        initialRetryableAdapterFailure(),
        async () => cappedRateLimited,
        baseOpts(io)
      ),
      /FATAL:.*RATE_LIMITED\/infrastructure/
    );
    assert.equal(state.phase, "escalated");
    assert.equal(state.step, "rate_limited_escalation");
  }
  check("resolver: capped with real failure (PERMISSION_DENIED / PROCESS_EXIT_NONZERO / RATE_LIMITED) is not swallowed", true);
}

// A3. Incomplete retry with real failure is NOT swallowed; clean incomplete passes through.
{
  // Incomplete with PERMISSION_DENIED -> escalates.
  const io1 = makeIo();
  const state1 = {phase: "planning", step: "standalone-plan"};
  const incompleteDenied = {
    status: "failed",
    role: "plan_reviewer",
    adapter: "test-adapter",
    review: {decision: "INCOMPLETE", findings: []},
    failure: failure("PERMISSION_DENIED", "adapter", false, [{source: "tool"}]),
  };
  await assert.rejects(
    () => resolvePlanningReviewAttempt(
      baseConfig(),
      state1,
      "standalone-plan-review",
      initialRetryableAdapterFailure(),
      async () => incompleteDenied,
      baseOpts(io1)
    ),
    /FATAL:.*PERMISSION_DENIED\/adapter/
  );
  assert.equal(state1.phase, "escalated");

  // Incomplete handoffNote with PROCESS_EXIT_NONZERO -> retries, not swallowed.
  const io2 = makeIo();
  const state2 = {phase: "planning", step: "standalone-plan"};
  const incompleteNonzero = {
    status: "failed",
    role: "plan_reviewer",
    adapter: "test-adapter",
    handoffNote: "## Found\n- partial\n## Next (left to check)\n- PLAN.md:1-10 — check\n",
    failure: failure("PROCESS_EXIT_NONZERO", "adapter", true, [{source: "process", exitCode: 1}]),
  };
  const pass = {status: "completed", role: "plan_reviewer", adapter: "test-adapter", review: {decision: "PASS", findings: []}};
  let calls = 0;
  const out = await resolvePlanningReviewAttempt(
    baseConfig(),
    state2,
    "standalone-plan-review",
    initialRetryableAdapterFailure(),
    async () => { calls += 1; return calls === 1 ? incompleteNonzero : pass; },
    baseOpts(io2)
  );
  assert.equal(out, pass);
  assert.equal(calls, 2);
  assert.equal(state2.failureBudgets["adapterRetryBudget:adapter:test-adapter:plan_reviewer"], 2);

  // Clean incomplete (failure: null) passes through untouched.
  for (const [label, cleanIncomplete] of [
    ["decision-INCOMPLETE", {status: "completed", role: "plan_reviewer", adapter: "test-adapter", review: {decision: "INCOMPLETE", findings: []}, failure: null}],
    ["handoff-next-items", {status: "completed", role: "plan_reviewer", adapter: "test-adapter", handoffNote: "## Found\n- ok\n## Next (left to check)\n- PLAN.md:10-20 — verify section\n", failure: null}],
  ]) {
    const io3 = makeIo();
    const state3 = {phase: "planning", step: "standalone-plan"};
    const res = await resolvePlanningReviewAttempt(
      baseConfig(),
      state3,
      "standalone-plan-review",
      initialRetryableAdapterFailure(),
      async () => cleanIncomplete,
      baseOpts(io3)
    );
    assert.equal(res, cleanIncomplete, `${label}: clean incomplete must pass through`);
    assert.equal(state3.phase, "planning");
    assert.equal(state3.failureBudgets["adapterRetryBudget:adapter:test-adapter:plan_reviewer"], 1);
  }
  check("resolver: incomplete with real failure is not swallowed; clean incomplete passes through", true);
}

// A4. Status-only { status: "capped", capped: null, failure: null } (including
//     malformed cap + INCOMPLETE review) is NOT passed through and escalates
//     explicitly with INTERNAL_CONTRACT_ERROR/orchestrator.
{
  for (const when of ["initial", "retry"]) {
    for (const [badLabel, badCapped, badReview] of [
      ["null-no-review", null, null],
      ["undefined-no-review", undefined, null],
      ["bool-no-review", true, null],
      ["empty-object-no-review", {}, null],
      ["array-no-review", [], null],
      ["missing-used-limit-no-review", {type: "turns"}, null],
      ["null-used-string-limit-no-review", {type: "turns", used: null, limit: "30"}, null],
      ["string-used-number-limit-no-review", {type: "turns", used: "10", limit: 30}, null],
      ["null-with-incomplete-review", null, {decision: "INCOMPLETE", findings: []}],
    ]) {
      const io = makeIo();
      const state = {phase: "planning", step: "speckit-gate"};
      const statusOnlyCapped = {
        status: "capped",
        role: "plan_reviewer",
        adapter: "test-adapter",
        capped: badCapped,
        failure: null,
        review: badReview,
      };
      let fatalMsg = null;
      await assert.rejects(
        () => resolvePlanningReviewAttempt(
          baseConfig(),
          state,
          "speckit-gate-review",
          when === "initial" ? statusOnlyCapped : initialRetryableAdapterFailure(),
          async () => statusOnlyCapped,
          baseOpts(io, {fatal: (m) => { fatalMsg = String(m); throw new Error(`FATAL:${m}`); }})
        ),
        /FATAL:.*INTERNAL_CONTRACT_ERROR\/orchestrator/,
        `${when}/${badLabel}: status-only capped must fail explicitly with INTERNAL_CONTRACT_ERROR/orchestrator`
      );
      assert.equal(state.phase, "escalated");
      assert.equal(state.lastFailure.class, "INTERNAL_CONTRACT_ERROR");
      assert.equal(state.lastFailure.domain, "orchestrator");
      assert.ok(fatalMsg.includes("INTERNAL_CONTRACT_ERROR/orchestrator"));
    }
  }
  check("resolver: status-only capped (including malformed cap + INCOMPLETE) escalates with INTERNAL_CONTRACT_ERROR", true);
}

// A5. Interrupted retry (and initial) carrying retained RATE_LIMITED or
//     NETWORK_UNAVAILABLE failure returns immediately without escalating or
//     re-entering network wait.
{
  const savedNetHooks = {...__networkWaitHooks};
  let sleepCalls = 0;
  let probeCalls = 0;
  __networkWaitHooks.sleep = async () => { sleepCalls += 1; };
  __networkWaitHooks.probe = async () => { probeCalls += 1; return false; };
  try {
    for (const when of ["initial", "retry"]) {
      for (const [label, interruptedRes] of [
        ["retained-RATE_LIMITED", {status: "interrupted", role: "plan_reviewer", adapter: "test-adapter", failure: failure("RATE_LIMITED", "infrastructure", false, [{source: "relay", api_error_status: 429}])} ],
        ["retained-NETWORK_UNAVAILABLE", {status: "failed", interrupted: true, role: "plan_reviewer", adapter: "test-adapter", failure: failure("NETWORK_UNAVAILABLE", "infrastructure", false, [{source: "relay", reason: "EAI_AGAIN"}])} ],
      ]) {
        const io = makeIo();
        const state = {phase: "planning", step: "standalone-plan"};
        let reruns = 0;
        const out = await resolvePlanningReviewAttempt(
          baseConfig({advanced: {network_wait_minutes: 60}}),
          state,
          "standalone-plan-review",
          when === "initial" ? interruptedRes : initialRetryableAdapterFailure(),
          async () => { reruns += 1; return interruptedRes; },
          baseOpts(io)
        );
        assert.equal(out, interruptedRes, `${when}/${label}: must return interrupted result immediately`);
        assert.equal(reruns, when === "initial" ? 0 : 1, `${when}/${label}: unexpected reruns`);
        assert.equal(state.phase, "planning", `${when}/${label}: must not escalate`);
        assert.equal(io.calls.refreshWatchReport, 0, `${when}/${label}: must not enter network wait`);
        assert.equal(io.calls.appendWatchEvent, 0, `${when}/${label}: must not log network wait event`);
      }
    }
    assert.equal(sleepCalls, 0, "interrupted NETWORK_UNAVAILABLE must never sleep");
    assert.equal(probeCalls, 0, "interrupted NETWORK_UNAVAILABLE must never probe");

    // Also: waitForNetworkRecovery returning interrupted on stopped state returns interrupted immediately.
    const io = makeIo();
    const state = {phase: "stopped", step: "standalone-plan"};
    const netUnavailable = {
      status: "failed",
      role: "plan_reviewer",
      adapter: "test-adapter",
      failure: failure("NETWORK_UNAVAILABLE", "infrastructure", false, [{source: "relay", reason: "EAI_AGAIN"}]),
    };
    const out = await resolvePlanningReviewAttempt(
      baseConfig({advanced: {network_wait_minutes: 60}}),
      state,
      "standalone-plan-review",
      netUnavailable,
      async () => { throw new Error("must not rerun when interrupted"); },
      baseOpts(io)
    );
    assert.equal(out.status, "interrupted");
    assert.equal(out.interrupted, true);
    assert.equal(state.phase, "stopped", "stopped phase preserved, not escalated");
  } finally {
    Object.assign(__networkWaitHooks, savedNetHooks);
  }
  check("resolver: interrupted with retained RATE_LIMITED or NETWORK_UNAVAILABLE returns immediately without escalating or re-waiting", true);
}

// A6. STRUCTURED_OUTPUT_MISSING / STRUCTURED_OUTPUT_INVALID with clean exitCode: 0 vs nonzero exit.
{
  for (const cls of ["STRUCTURED_OUTPUT_MISSING", "STRUCTURED_OUTPUT_INVALID"]) {
    // Clean exitCode: 0 (even with capped marker) passes through untouched with 0 budget hit.
    const ioClean = makeIo();
    const stateClean = {phase: "planning", step: "standalone-plan"};
    const cleanRes = {
      status: "completed",
      role: "plan_reviewer",
      adapter: "test-adapter",
      process: {exitCode: 0},
      capped: {type: "turns", used: 30, limit: 30},
      failure: failure(cls, "adapter", true, [{source: "contract"}]),
    };
    let cleanReruns = 0;
    const outClean = await resolvePlanningReviewAttempt(
      baseConfig(),
      stateClean,
      "standalone-plan-review",
      cleanRes,
      async () => { cleanReruns += 1; return cleanRes; },
      baseOpts(ioClean)
    );
    assert.equal(outClean, cleanRes, `${cls} exitCode 0 must pass through`);
    assert.equal(cleanReruns, 0, `${cls} exitCode 0 must not retry`);
    assert.equal(stateClean.failureBudgets, undefined, `${cls} exitCode 0 must record nothing`);

    // Nonzero exitCode: 1 (including when capped is set!) is NOT swallowed: records + retries, and escalates when budget exhausted.
    const ioNz = makeIo();
    const stateNz = {phase: "planning", step: "standalone-plan"};
    const nzCappedRes = {
      status: "failed",
      role: "plan_reviewer",
      adapter: "test-adapter",
      process: {exitCode: 1},
      capped: {type: "turns", used: 30, limit: 30},
      failure: failure(cls, "adapter", true, [{source: "contract"}]),
    };
    const pass = {status: "completed", role: "plan_reviewer", adapter: "test-adapter", review: {decision: "PASS", findings: []}};
    let nzReruns = 0;
    const outNz = await resolvePlanningReviewAttempt(
      baseConfig(),
      stateNz,
      "standalone-plan-review",
      nzCappedRes,
      async () => { nzReruns += 1; return pass; },
      baseOpts(ioNz)
    );
    assert.equal(outNz, pass, `${cls} nonzero exit must retry, not swallow`);
    assert.equal(nzReruns, 1);
    assert.equal(stateNz.failureBudgets["adapterRetryBudget:adapter:test-adapter:plan_reviewer"], 1);

    // Exhausted budget on nonzero STRUCTURED_OUTPUT_* escalates.
    const ioEx = makeIo();
    const stateEx = {phase: "planning", step: "standalone-plan", failureBudgets: {"adapterRetryBudget:adapter:test-adapter:plan_reviewer": 2}};
    await assert.rejects(
      () => resolvePlanningReviewAttempt(
        baseConfig({policy: {retry_delay_ms: 0, failure_budgets: {adapterRetryBudget: 2, infrastructureRetryBudget: 2}}}),
        stateEx,
        "standalone-plan-review",
        nzCappedRes,
        async () => nzCappedRes,
        baseOpts(ioEx)
      ),
      new RegExp(`FATAL:.*${cls}/adapter`)
    );
    assert.equal(stateEx.phase, "escalated");
  }
  check("resolver: STRUCTURED_OUTPUT_MISSING/INVALID clean exitCode:0 passthrough vs nonzero retry/escalate", true);
}

// A7. policyViolation on a capped run (initial OR retry) STILL calls fatal(policyMessage).
{
  for (const when of ["initial", "retry"]) {
    const io = makeIo();
    const state = {phase: "planning", step: "standalone-plan"};
    const cappedPolicy = {
      status: "capped",
      role: "plan_reviewer",
      adapter: "test-adapter",
      capped: {type: "turns", used: 30, limit: 30},
      policyViolation: {code: "git_commit_detected"},
      failure: null,
    };
    let fatalMsg = null;
    await assert.rejects(
      () => resolvePlanningReviewAttempt(
        baseConfig(),
        state,
        "standalone-plan-review",
        when === "initial" ? cappedPolicy : initialRetryableAdapterFailure(),
        async () => cappedPolicy,
        baseOpts(io, {
          policyMessage: "Standalone plan reviewer violated relay policy.",
          fatal: (m) => { fatalMsg = String(m); throw new Error(`FATAL:${m}`); },
        })
      ),
      /FATAL:Standalone plan reviewer violated relay policy\./
    );
    assert.equal(fatalMsg, "Standalone plan reviewer violated relay policy.");
  }
  check("resolver: policyViolation on capped run still calls fatal(policyMessage)", true);
}

// A8. classifyTimeCutContinuation with adapter: "antigravity", timedOut: false,
//     elapsedMs >= limitMs - 1000, and real classified failure (RATE_LIMITED)
//     returns null and preserves result.failure.
{
  const rateLimitedFailure = failure("RATE_LIMITED", "infrastructure", false, [{source: "relay", api_error_status: 429}]);
  const res = {status: "failed", failure: rateLimitedFailure};
  const capped = classifyTimeCutContinuation(res, {
    timedOut: false,
    adapter: "antigravity",
    elapsedMs: 2699500,
    limitMs: 2700000,
    failed: true,
  });
  assert.equal(capped, null, "RATE_LIMITED near deadline without timedOut must return null");
  assert.equal(res.failure, rateLimitedFailure, "result.failure reference must be preserved");
  assert.equal(res.failure?.class, "RATE_LIMITED", "result.failure.class must remain RATE_LIMITED");
  assert.equal(res.processStatus, undefined, "processStatus must not be overwritten to capped");
  check("time-cut: antigravity near-deadline !timedOut with RATE_LIMITED returns null and preserves failure", true);
}

// =========================================================================
// PART B: Real subprocess behavioral E2E fixture tests
// =========================================================================

// Self-contained opencode-shaped fixture adapter for real subprocess runs.
// Runs inside the read-only bubblewrap sandbox for plan_reviewer and reads
// `.autopilot/.autopilot-test-scenario` + existing `result.json` files to drive
// deterministic multi-attempt sequences without external state files.
const ADAPTER_SOURCE = `
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write("fake-backlog5-adapter 1.0.0\\n"); process.exit(0); }
if (args.includes("--help")) {
  process.stdout.write("Usage: opencode [command]\\n  run [message..]\\n    -m, --model <model>\\n    --variant <level>\\n");
  process.exit(0);
}
if (args[0] === "models") { process.stdout.write("opencode/fake-b5-model\\n"); process.exit(0); }

const prompt = await new Promise((resolve) => {
  let data = "";
  try {
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { data += c; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  } catch { resolve(data); }
});

function readScenario() {
  for (const p of [".autopilot/.autopilot-test-scenario", ".autopilot-test-scenario"]) {
    try {
      const t = fs.readFileSync(p, "utf8").trim();
      if (t) return t;
    } catch {}
  }
  return "pass";
}

function countRoleResults(role) {
  let count = 0;
  (function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "result.json") {
        try {
          const stFile = path.join(dir, "status.json");
          if (fs.existsSync(stFile)) {
            const st = JSON.parse(fs.readFileSync(stFile, "utf8"));
            if (st.note === "wrap-up") continue;
          }
          const r = JSON.parse(fs.readFileSync(full, "utf8"));
          if (r.role === role) count += 1;
        } catch {}
      }
    }
  })(".autopilot");
  return count;
}

const emit = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tiny = {input: 10, output: 5, reasoning: 0, cache: {read: 0, write: 0}};
const backstopTokens = {input: 500, output: 100, reasoning: 0, cache: {read: 0, write: 0}};

const sc = readScenario();
const isReview = prompt.includes("Review the feature specification")
  || prompt.includes("Review the standalone Autopilot plan")
  || prompt.includes("Validate the existing")
  || prompt.includes("SpecKit gate");

if (!isReview) {
  // Planner: write valid artifacts for whichever planning stage invoked us.
  const specMatch = /Write the feature specification(?: for this request)? to exactly: (\\S+)/.exec(prompt);
  const codeMatch = /Write the code(?:base)? map to exactly: (\\S+)/.exec(prompt);
  if (specMatch) {
    const p = specMatch[1].replace(/[.,;:]+$/, "");
    fs.mkdirSync(path.dirname(p), {recursive: true});
    fs.writeFileSync(p, "# Spec\\n\\n## Requirements\\n- **FR-001**: System MUST complete the fixture task.\\n");
  }
  if (codeMatch) {
    const p = codeMatch[1].replace(/[.,;:]+$/, "");
    fs.mkdirSync(path.dirname(p), {recursive: true});
    fs.writeFileSync(p, "# Codemap\\n\\n- README.md\\n");
  }
  const planMatch = /Write the narrative plan to exactly: (\\S+)/.exec(prompt);
  const tasksMatch = /Write the phased checklist to exactly: (\\S+)/.exec(prompt);
  if (planMatch) {
    const p = planMatch[1].replace(/[.,;:]+$/, "");
    fs.mkdirSync(path.dirname(p), {recursive: true});
    fs.writeFileSync(p, "# Plan\\n\\nObjective: backlog #5 fixture plan.\\n");
  }
  if (tasksMatch) {
    const p = tasksMatch[1].replace(/[.,;:]+$/, "");
    fs.mkdirSync(path.dirname(p), {recursive: true});
    fs.writeFileSync(p, "## Phase 1: General\\n\\n- [ ] Do the fixture task (FR-001) — accept: done ; verify: none\\n");
  }
  const skStage = /Planning phase: (specify|plan|tasks)\\./.exec(prompt)?.[1];
  if (skStage) {
    const dir = "specs/001-fixture-feature";
    fs.mkdirSync(".specify", {recursive: true});
    fs.mkdirSync(dir, {recursive: true});
    if (skStage === "specify") {
      fs.writeFileSync(".specify/feature.json", JSON.stringify({feature_directory: dir}));
      fs.writeFileSync(dir + "/spec.md", "# Spec\\n\\n## Requirements\\n- **FR-001**: Fixture spec requirement.\\n");
    } else if (skStage === "plan") {
      fs.writeFileSync(dir + "/plan.md", "# Plan\\n\\nFixture plan.\\n");
    } else if (skStage === "tasks") {
      fs.writeFileSync(dir + "/tasks.md", "## Phase 1: General\\n\\n- [ ] Do the fixture task (FR-001) — accept: done ; verify: none\\n");
    }
  }
  emit({type: "step_start", part: {type: "step-start"}});
  emit({type: "step_finish", part: {type: "step-finish", tokens: tiny}});
  emit({type: "text", part: {type: "text", text: "planner ok"}});
  process.exit(0);
}

// Reviewer dispatch
const idx = countRoleResults("plan_reviewer");
const emitPass = () => {
  emit({type: "step_start", part: {type: "step-start"}});
  emit({type: "step_finish", part: {type: "step-finish", tokens: tiny}});
  emit({type: "text", part: {type: "text", text: 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}'}});
  process.exit(0);
};
const emitFail = (msg = "add missing detail") => {
  emit({type: "step_start", part: {type: "step-start"}});
  emit({type: "step_finish", part: {type: "step-finish", tokens: tiny}});
  emit({type: "text", part: {type: "text", text: 'AUTOPILOT_REVIEW={"decision":"FAIL","findings":["' + msg + '"]}'}});
  process.exit(0);
};
const spinCap = async (tok, count = 6) => {
  emit({type: "step_start", part: {type: "step-start"}});
  for (let i = 0; i < count; i += 1) {
    emit({type: "step_finish", part: {type: "step-finish", tokens: tok}});
    await sleep(300);
  }
  await sleep(3000);
  process.exit(0);
};

if (sc === "pass") {
  emitPass();
} else if (sc === "quota_wait_interrupt") {
  emit({type: "error", error: {name: "APIError", data: {message: "rate limit exceeded", statusCode: 429, retryAfterMs: 120000}}});
  process.stderr.write("level=ERROR cause=rate_limit_exceeded\\n");
  process.exit(1);
} else if (sc === "retry_then_cap_then_fail_then_pass") {
  if (prompt.includes("Prior findings to re-check") || prompt.includes("Re-review the SpecKit gate") || prompt.includes("confirmation full review")) {
    emitPass();
  }
  if (prompt.includes("SpecKit gate") && !prompt.includes('SpecKit gate "review-spec"')) {
    emitPass();
  }
  if (idx === 0) {
    process.stderr.write("adapter transport exploded: unexpected EOF from backend\\n");
    process.exit(1);
  }
  if (idx === 1) {
    await spinCap(tiny);
  }
  emitFail("fixture review gap: add detail");
} else if (sc === "retry_then_backstop_then_pass") {
  if (prompt.includes("Review the standalone Autopilot plan")) {
    // Only the spec review uses retry->backstop->PASS in the spec+plan test;
    // when plan-review itself runs under this scenario it uses idx directly.
    if (fs.existsSync(".autopilot") && prompt.includes("Spec")) { /* unused */ }
  }
  if (idx === 0) {
    process.stderr.write("adapter transport exploded: unexpected EOF from backend\\n");
    process.exit(1);
  }
  if (idx === 1) {
    await spinCap(backstopTokens, 5);
  }
  emitPass();
} else if (sc === "spec_retry_then_backstop_then_pass") {
  if (!prompt.includes("Review the feature specification")) {
    emitPass();
  }
  if (idx === 0) {
    process.stderr.write("adapter transport exploded: unexpected EOF from backend\\n");
    process.exit(1);
  }
  if (idx === 1) {
    await spinCap(backstopTokens, 5);
  }
  emitPass();
} else if (sc === "retry_then_cap_exhaust") {
  if (idx === 0) {
    process.stderr.write("adapter transport exploded: unexpected EOF from backend\\n");
    process.exit(1);
  }
  await spinCap(tiny);
} else {
  emitPass();
}
`;

function installAdapterBin(prefix) {
  const binDir = makeFixtureBin(prefix);
  const b64 = Buffer.from(ADAPTER_SOURCE, "utf8").toString("base64");
  if (process.platform === "win32") {
    const runner = `await import("data:text/javascript;base64,"+process.env.FIXTURE_B64)`;
    fs.writeFileSync(path.join(binDir, "opencode.cmd"),
      `@echo off\r\nset "FIXTURE_B64=${b64}"\r\n"${process.execPath}" --input-type=module -e "${runner}" opencode %*\r\nexit /b %errorlevel%\r\n`);
  } else {
    const runner = `await import("data:text/javascript;base64,"+process.env.FIXTURE_B64)`;
    const shim = path.join(binDir, "opencode");
    fs.writeFileSync(shim, `#!/bin/sh\nFIXTURE_B64='${b64}'\nexport FIXTURE_B64\nexec "${process.execPath}" --input-type=module -e '${runner}' opencode "$@"\n`);
    fs.chmodSync(shim, 0o755);
  }
  return binDir;
}

function readState(repo) {
  return JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
}
function writeState(repo, state) {
  fs.mkdirSync(path.join(repo, ".autopilot"), {recursive: true});
  fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify(state, null, 2));
}
function readRunResults(repo, role) {
  const out = [];
  (function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "result.json") {
        try {
          const stFile = path.join(dir, "status.json");
          if (fs.existsSync(stFile) && JSON.parse(fs.readFileSync(stFile, "utf8")).note === "wrap-up") continue;
          const r = JSON.parse(fs.readFileSync(full, "utf8"));
          if (!role || r.role === role) out.push(r);
        } catch {}
      }
    }
  })(path.join(repo, ".autopilot"));
  out.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || Date.parse(a.finishedAt) - Date.parse(b.finishedAt));
  return out;
}

function configureOpencodePlanning(repo, {framework, caps, maxPlanRevisions = 2, standaloneSpec = false, extraPolicy = {}} = {}) {
  writeConfig(repo, {planningFramework: framework, maxPlanRevisions});
  const cfgPath = path.join(repo, ".autopilot", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.roles.planner.adapter = "opencode";
  cfg.roles.plan_reviewer.adapter = "opencode";
  cfg.workflow.implementationReview = false;
  cfg.workflow.finalReview = false;
  cfg.workflow.plan_review_convergence = false;
  if (standaloneSpec) {
    cfg.workflow.standalone_spec = true;
    cfg.workflow.standaloneSpec = true;
  }
  cfg.policy = {
    ...cfg.policy,
    retry_delay_ms: 0,
    per_task_timeout_ms: 60000,
    caps: {
      plan_reviewer: caps,
    },
    ...extraPolicy,
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}

function seedReviewerCheckpoint(repo, mission, request) {
  const missionDir = path.join(repo, ".autopilot", "missions", mission);
  fs.mkdirSync(missionDir, {recursive: true});
  const planContent = "# Plan\n\nObjective: backlog #5 fixture plan.\n";
  const tasksContent = "## Phase 1: General\n\n- [ ] Do the fixture task — accept: done ; verify: none\n";
  fs.writeFileSync(path.join(missionDir, "PLAN.md"), planContent);
  fs.writeFileSync(path.join(missionDir, "TASKS.md"), tasksContent);
  const planRel = path.relative(repo, path.join(missionDir, "PLAN.md"));
  const tasksRel = path.relative(repo, path.join(missionDir, "TASKS.md"));
  const digest = artifactDigest({artifacts: [{path: planRel, content: planContent}, {path: tasksRel, content: tasksContent}]});
  writeState(repo, {
    version: 1,
    phase: "planning",
    step: "standalone-plan",
    mission,
    missionSeq: "001",
    planningRequest: request,
    standalonePlanningReviewCheckpoint: createStandaloneCheckpoint({
      framework: "standalone",
      mission,
      position: "reviewer-pending",
      artifacts: [planRel, tasksRel],
      artifactDigest: digest,
      at: new Date().toISOString(),
    }),
  });
}

function runAutopilotAsync(repo, binDir, {request = "fixture request", stage = "planning", timeoutMs = 120000} = {}) {
  return new Promise((resolve) => {
    const delimiter = process.platform === "win32" ? ";" : ":";
    const base = withoutOuterGitGuard(process.env);
    const env = {...base, PATH: `${binDir}${delimiter}${base.PATH || ""}`};
    const args = [path.join(skillRoot, "scripts", "autopilot.mjs"), "run"];
    if (stage != null) args.push("--stage", stage);
    args.push(request, "--repo", repo);
    const child = spawn(process.execPath, args, {
      cwd: repo, env, stdio: ["ignore", "pipe", "pipe"], shell: false,
    });
    let stdout = "", stderr = "", timedOut = false, settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch {}
    }, timeoutMs);
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status, signal) => finish({status, signal, timedOut, stdout, stderr}));
    child.on("error", (err) => finish({status: null, signal: null, timedOut, stdout, stderr, error: String(err)}));
  });
}

// B1. Standalone plan-review: retryable failure -> capped -> reviewer-only
//     continuation -> FAIL verdict -> planner revision -> PASS.
async function runB1() {
  const repo = makeFixtureRepo("b5-standalone-plan-cap");
  const binDir = installAdapterBin("b5-standalone-plan-cap");
  try {
    const request = "b5 standalone plan retry cap fail pass";
    const mission = "001-b5-standalone-plan";
    configureOpencodePlanning(repo, {
      framework: "standalone",
      caps: {max_turns: 2, max_tokens: 150000, extra_sessions: 1},
    });
    seedReviewerCheckpoint(repo, mission, request);
    setScenario(repo, "retry_then_cap_then_fail_then_pass");

    const run = await runAutopilotAsync(repo, binDir, {request, stage: "planning"});
    const output = `${run.stdout}\n${run.stderr}`;
    const state = readState(repo);
    const events = readObservedEvents(repo).filter((e) => !e.wrapUp);
    const reviewerRuns = readRunResults(repo, "plan_reviewer");

    check("B1 (standalone-plan-review): completes planning with exit 0 and tasks_ready",
      run.status === 0 && state.phase === "tasks_ready", {status: run.status, phase: state.phase, tail: output.slice(-700)});
    check("B1: reviewer ran failed -> capped(failure:null) -> FAIL -> PASS without planner re-invoked before FAIL",
      reviewerRuns.length === 4
      && reviewerRuns[0].failure?.class === "PROCESS_EXIT_NONZERO"
      && reviewerRuns[1].processStatus === "capped" && reviewerRuns[1].failure === null
      && reviewerRuns[2].verdict?.decision === "FAIL"
      && reviewerRuns[3].verdict?.decision === "PASS",
      reviewerRuns.map((r) => ({status: r.status, proc: r.processStatus, fail: r.failure?.class ?? null, dec: r.verdict?.decision ?? null})));
    const firstPlannerIdx = events.findIndex((e) => e.role === "planner");
    const firstFailIdx = events.findIndex((e) => e.role === "plan_reviewer" && e.decision === "FAIL");
    check("B1: planner only invoked AFTER reviewer FAIL verdict (not during retry or cap continuation)",
      firstFailIdx !== -1 && firstPlannerIdx > firstFailIdx && events.filter((e) => e.role === "planner").length === 1,
      events.map((e) => ({role: e.role, status: e.status, decision: e.decision})));
    check("B1: no INTERNAL_CONTRACT_ERROR", !output.includes("INTERNAL_CONTRACT_ERROR"));
  } finally {
    cleanup(repo, binDir);
  }
}

// B2. Standalone plan-review: retryable failure -> backstop -> reviewer-only
//     continuation (skipPlannerFirst=true in post-retry backstop!) -> PASS.
async function runB2() {
  const repo = makeFixtureRepo("b5-standalone-plan-backstop");
  const binDir = installAdapterBin("b5-standalone-plan-backstop");
  try {
    const request = "b5 standalone plan retry backstop pass";
    const mission = "001-b5-standalone-backstop";
    configureOpencodePlanning(repo, {
      framework: "standalone",
      caps: {max_turns: 100, max_tokens: 500000, backstop_raw_tokens: 1000, extra_sessions: 0},
    });
    seedReviewerCheckpoint(repo, mission, request);
    setScenario(repo, "retry_then_backstop_then_pass");

    const run = await runAutopilotAsync(repo, binDir, {request, stage: "planning"});
    const output = `${run.stdout}\n${run.stderr}`;
    const state = readState(repo);
    const events = readObservedEvents(repo).filter((e) => !e.wrapUp);
    const reviewerRuns = readRunResults(repo, "plan_reviewer");

    check("B2 (standalone-plan-review backstop): completes planning with exit 0 and tasks_ready",
      run.status === 0 && state.phase === "tasks_ready", {status: run.status, phase: state.phase, tail: output.slice(-700)});
    check("B2: planner invoked ZERO times after retry->backstop",
      events.filter((e) => e.role === "planner").length === 0,
      events.map((e) => ({role: e.role, status: e.status, decision: e.decision})));
    check("B2: reviewer sequence is failed -> backstop(capped) -> PASS",
      reviewerRuns.length === 3
      && reviewerRuns[0].failure?.class === "PROCESS_EXIT_NONZERO"
      && reviewerRuns[1].processStatus === "capped" && reviewerRuns[1].failure === null
      && reviewerRuns[2].verdict?.decision === "PASS",
      reviewerRuns.map((r) => ({status: r.status, proc: r.processStatus, fail: r.failure?.class ?? null, dec: r.verdict?.decision ?? null})));
  } finally {
    cleanup(repo, binDir);
  }
}

// B3. Standalone spec-review: retryable failure -> backstop -> reviewer-only
//     continuation (position="reviewer") -> PASS.
async function runB3() {
  const repo = makeFixtureRepo("b5-standalone-spec-backstop");
  const binDir = installAdapterBin("b5-standalone-spec-backstop");
  try {
    const request = "b5 standalone spec retry backstop pass";
    configureOpencodePlanning(repo, {
      framework: "standalone",
      standaloneSpec: true,
      caps: {max_turns: 100, max_tokens: 500000, backstop_raw_tokens: 1000, extra_sessions: 0},
    });
    setScenario(repo, "spec_retry_then_backstop_then_pass");

    const run = await runAutopilotAsync(repo, binDir, {request, stage: "planning"});
    const output = `${run.stdout}\n${run.stderr}`;
    const state = readState(repo);
    const events = readObservedEvents(repo).filter((e) => !e.wrapUp);
    const plannerRuns = events.filter((e) => e.role === "planner");
    const reviewerRuns = readRunResults(repo, "plan_reviewer");

    check("B3 (standalone-spec-review backstop): completes planning with exit 0 and tasks_ready",
      run.status === 0 && state.phase === "tasks_ready", {status: run.status, phase: state.phase, tail: output.slice(-700)});
    check("B3: spec stage approved and planner ran exactly twice (once for spec, once for plan — never re-invoked on spec backstop)",
      state.standaloneSpecReview?.approved === true && plannerRuns.length === 2,
      {approved: state.standaloneSpecReview?.approved, plannerCount: plannerRuns.length, events: events.map((e) => e.role)});
    check("B3: spec reviewer ran failed -> backstop -> PASS before plan stage",
      reviewerRuns.length === 4
      && reviewerRuns[0].failure?.class === "PROCESS_EXIT_NONZERO"
      && reviewerRuns[1].processStatus === "capped" && reviewerRuns[1].failure === null
      && reviewerRuns[2].verdict?.decision === "PASS"
      && reviewerRuns[3].verdict?.decision === "PASS",
      reviewerRuns.map((r) => ({proc: r.processStatus, fail: r.failure?.class ?? null, dec: r.verdict?.decision ?? null})));
  } finally {
    cleanup(repo, binDir);
  }
}

// B4. Existing-planning-review: retryable failure -> capped -> reviewer-only continuation -> PASS.
async function runB4() {
  const repo = makeFixtureRepo("b5-existing-planning-cap");
  const binDir = installAdapterBin("b5-existing-planning-cap");
  try {
    const request = "b5 existing planning retry cap pass";
    const mission = "001-b5-existing-complete";
    configureOpencodePlanning(repo, {
      framework: "standalone",
      caps: {max_turns: 2, max_tokens: 150000, extra_sessions: 1},
    });
    const missionDir = path.join(repo, ".autopilot", "missions", mission);
    fs.mkdirSync(missionDir, {recursive: true});
    fs.writeFileSync(path.join(missionDir, "PLAN.md"), "# Plan\n\nObjective: already complete.\n");
    fs.writeFileSync(path.join(missionDir, "TASKS.md"), "## Phase 1: General\n\n- [x] Done task — accept: done ; verify: none <!-- autopilot-requires: nothing -->\n");
    writeState(repo, {version: 1, phase: "planning", step: "standalone-plan", mission});
    setScenario(repo, "retry_then_backstop_then_pass");
    // Use turns cap here too so existing-planning-review takes the normal continuation branch.
    const cfgPath = path.join(repo, ".autopilot", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    cfg.policy.caps.plan_reviewer = {max_turns: 2, max_tokens: 150000, extra_sessions: 1};
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));

    const run = await runAutopilotAsync(repo, binDir, {request: "", stage: "planning"});
    const output = `${run.stdout}\n${run.stderr}`;
    const state = readState(repo);
    const events = readObservedEvents(repo).filter((e) => !e.wrapUp);
    const reviewerRuns = readRunResults(repo, "plan_reviewer");

    check("B4 (existing-planning-review): completes with exit 0 and planningStateReview passed",
      run.status === 0 && state.planningStateReview?.status === "passed",
      {status: run.status, review: state.planningStateReview, tail: output.slice(-700)});
    check("B4: planner ran ZERO times; reviewer ran failed -> capped -> PASS",
      events.filter((e) => e.role === "planner").length === 0
      && reviewerRuns.length === 3
      && reviewerRuns[0].failure?.class === "PROCESS_EXIT_NONZERO"
      && reviewerRuns[1].processStatus === "capped" && reviewerRuns[1].failure === null
      && reviewerRuns[2].verdict?.decision === "PASS",
      reviewerRuns.map((r) => ({proc: r.processStatus, fail: r.failure?.class ?? null, dec: r.verdict?.decision ?? null})));
  } finally {
    cleanup(repo, binDir);
  }
}

// B5. SpecKit gate review: retryable failure -> capped -> FAIL -> planner revision -> re-review PASS.
async function runB5() {
  const repo = makeFixtureRepo("b5-speckit-gate-cap");
  const binDir = installAdapterBin("b5-speckit-gate-cap");
  try {
    const request = "b5 speckit gate retry cap fail pass";
    makeSpecKitPhaseFixture(repo);
    configureOpencodePlanning(repo, {
      framework: "speckit",
      caps: {max_turns: 2, max_tokens: 150000, extra_sessions: 1},
    });
    setScenario(repo, "retry_then_cap_then_fail_then_pass");

    const run = await runAutopilotAsync(repo, binDir, {request, stage: "planning"});
    const output = `${run.stdout}\n${run.stderr}`;
    const state = readState(repo);
    const events = readObservedEvents(repo).filter((e) => !e.wrapUp);
    const reviewerRuns = readRunResults(repo, "plan_reviewer");

    check("B5 (speckit-gate-review): completes planning with exit 0 and tasks_ready",
      run.status === 0 && state.phase === "tasks_ready", {status: run.status, phase: state.phase, tail: output.slice(-700)});
    check("B5: review-spec ran failed -> capped -> FAIL -> planner revision -> PASS",
      reviewerRuns.length >= 4
      && reviewerRuns[0].failure?.class === "PROCESS_EXIT_NONZERO"
      && reviewerRuns[1].processStatus === "capped" && reviewerRuns[1].failure === null
      && reviewerRuns[2].verdict?.decision === "FAIL"
      && reviewerRuns[3].verdict?.decision === "PASS",
      reviewerRuns.map((r) => ({proc: r.processStatus, fail: r.failure?.class ?? null, dec: r.verdict?.decision ?? null})));
    // During review-spec retry->cap->FAIL, planner must NOT re-run until AFTER FAIL.
    const firstSpecIdx = events.findIndex((e) => e.role === "planner");
    const firstFailIdx = events.findIndex((e) => e.role === "plan_reviewer" && e.decision === "FAIL");
    const secondPlannerIdx = events.findIndex((e, i) => i > firstSpecIdx && e.role === "planner");
    check("B5: planner did not re-run during reviewer retry->cap continuation (only after FAIL)",
      firstFailIdx !== -1 && secondPlannerIdx > firstFailIdx,
      events.map((e) => ({role: e.role, status: e.status, decision: e.decision})));
  } finally {
    cleanup(repo, binDir);
  }
}

// B6. Bounded exhaustion: retryable failure -> capped -> capped continuation
//     exhausts extra_sessions: 1 and stops explicitly without re-running planner.
async function runB6() {
  const repo = makeFixtureRepo("b5-capped-exhaust");
  const binDir = installAdapterBin("b5-capped-exhaust");
  try {
    const request = "b5 capped exhaustion";
    const mission = "001-b5-exhaust";
    configureOpencodePlanning(repo, {
      framework: "standalone",
      caps: {max_turns: 2, max_tokens: 150000, extra_sessions: 0},
    });
    seedReviewerCheckpoint(repo, mission, request);
    setScenario(repo, "retry_then_cap_exhaust");

    const run = await runAutopilotAsync(repo, binDir, {request, stage: "planning"});
    const output = `${run.stdout}\n${run.stderr}`;
    const events = readObservedEvents(repo).filter((e) => !e.wrapUp);
    const state = readState(repo);

    check("B6 (bounded exhaustion): exits nonzero with capped convergence exhaustion message",
      run.status !== 0 && output.includes("did not converge after 1 capped generations"),
      {status: run.status, tail: output.slice(-700)});
    check("B6: planner ran ZERO times; continuation exhausted cleanly without INTERNAL_CONTRACT_ERROR",
      events.filter((e) => e.role === "planner").length === 0
      && !output.includes("INTERNAL_CONTRACT_ERROR")
      && output.includes("Resume: ap reset --scope task:standalone:planning:plan_reviewer then ap run")
      && state.standalonePlanningReviewCheckpoint?.position === "reviewer-pending",
      {planners: events.filter((e) => e.role === "planner").length, cp: state.standalonePlanningReviewCheckpoint});
  } finally {
    cleanup(repo, binDir);
  }
}

async function runAndInterruptOnQuotaWait(repo, binDir, {request = "fixture request", stage = "planning"} = {}) {
  const delimiter = process.platform === "win32" ? ";" : ":";
  const base = withoutOuterGitGuard(process.env);
  const env = {...base, PATH: `${binDir}${delimiter}${base.PATH || ""}`};
  const child = spawn(process.execPath, [
    path.join(skillRoot, "scripts", "autopilot.mjs"),
    "run", "--stage", stage, request, "--repo", repo,
  ], {cwd: repo, env, stdio: ["ignore", "pipe", "pipe"], shell: false});

  let stdout = "", stderr = "";
  let exited = false;
  const exitPromise = new Promise((resolve) => {
    child.on("close", (status, signal) => {
      exited = true;
      resolve({status, signal});
    });
    child.on("error", (err) => {
      exited = true;
      resolve({status: null, signal: null, error: String(err)});
    });
  });
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.on("data", (d) => { stderr += d; });

  const waitStarted = await new Promise((resolve) => {
    const deadline = Date.now() + 30000;
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      resolve(val);
    };
    const poll = setInterval(() => {
      if (exited) {
        done(false);
        return;
      }
      try {
        const st = readState(repo);
        if (st.rateLimitWait) {
          done(true);
          return;
        }
      } catch {}
      if (Date.now() > deadline) {
        done(false);
      }
    }, 100);
    exitPromise.then(() => done(false));
  });
  if (waitStarted) {
    try { child.kill("SIGTERM"); } catch {}
  } else if (!exited) {
    try { child.kill("SIGKILL"); } catch {}
  }
  const interruptedExit = await exitPromise;
  return {waitStarted, interruptedExit, stdout, stderr};
}

// B7. Preserved checkpoint on interruption (SIGTERM during quota wait) + clean resume.
async function runB7() {
  const repo = makeFixtureRepo("b5-interrupt-checkpoint");
  const binDir = installAdapterBin("b5-interrupt-checkpoint");
  try {
    const request = "b5 interrupt preserves checkpoint";
    const mission = "001-b5-interrupt";
    configureOpencodePlanning(repo, {
      framework: "standalone",
      caps: {max_turns: 5, max_tokens: 150000, extra_sessions: 1},
      extraPolicy: {max_quota_wait_minutes: 60},
    });
    seedReviewerCheckpoint(repo, mission, request);
    setScenario(repo, "quota_wait_interrupt");

    const {waitStarted, interruptedExit, stdout, stderr} = await runAndInterruptOnQuotaWait(repo, binDir, {request, stage: "planning"});

    const midState = readState(repo);
    check("B7 (interruption checkpoint): entered quota wait and terminated on SIGTERM",
      waitStarted && (interruptedExit.signal === "SIGTERM" || interruptedExit.status !== 0),
      {waitStarted, interruptedExit, tail: `${stdout}\n${stderr}`.slice(-500)});
    check("B7: standalonePlanningReviewCheckpoint preserved at reviewer-pending and NOT escalated",
      midState.standalonePlanningReviewCheckpoint?.position === "reviewer-pending"
      && midState.phase === "planning"
      && midState.step !== "rate_limited_escalation",
      {phase: midState.phase, step: midState.step, cp: midState.standalonePlanningReviewCheckpoint});

    // Clear transient rateLimitWait/exhaustedModels (simulating time passing) and resume with PASS.
    delete midState.rateLimitWait;
    delete midState.exhaustedModels;
    writeState(repo, midState);
    setScenario(repo, "pass");
    const resumed = await runAutopilotAsync(repo, binDir, {request, stage: "planning"});
    const finalState = readState(repo);
    const events = readObservedEvents(repo).filter((e) => !e.wrapUp);
    check("B7: resume from preserved reviewer-pending checkpoint runs reviewer only and reaches tasks_ready",
      resumed.status === 0
      && finalState.phase === "tasks_ready"
      && events.filter((e) => e.role === "planner").length === 0,
      {status: resumed.status, phase: finalState.phase, roles: events.map((e) => e.role)});
  } finally {
    cleanup(repo, binDir);
  }
}

// B8. Interrupted review in reviewExistingPlanning preserves verdictOnlyTurns
//     marker (does NOT clear it), and clean resume consumes and clears it.
async function runB8() {
  const repo = makeFixtureRepo("b5-interrupt-verdict-only");
  const binDir = installAdapterBin("b5-interrupt-verdict-only");
  try {
    const mission = "001-b5-interrupt-vo";
    const verdictOnlyScope = "task:standalone:planning:plan_reviewer";
    const verdictOnlyPrompt = "VERDICT-ONLY TURN: emit AUTOPILOT_REVIEW now from existing artifacts.";
    configureOpencodePlanning(repo, {
      framework: "standalone",
      caps: {max_turns: 2, max_tokens: 150000, extra_sessions: 1},
      extraPolicy: {max_quota_wait_minutes: 60},
    });
    const missionDir = path.join(repo, ".autopilot", "missions", mission);
    fs.mkdirSync(missionDir, {recursive: true});
    fs.writeFileSync(path.join(missionDir, "PLAN.md"), "# Plan\n\nObjective: existing plan.\n");
    fs.writeFileSync(path.join(missionDir, "TASKS.md"), "## Phase 1: General\n\n- [x] Done task — accept: done ; verify: none <!-- autopilot-requires: nothing -->\n");
    writeState(repo, {
      version: 1,
      phase: "planning",
      step: "standalone-plan",
      mission,
      verdictOnlyTurns: {[verdictOnlyScope]: verdictOnlyPrompt},
    });
    setScenario(repo, "quota_wait_interrupt");

    const {waitStarted, interruptedExit, stdout, stderr} = await runAndInterruptOnQuotaWait(repo, binDir, {request: "", stage: "planning"});
    const midState = readState(repo);
    check("B8 (interrupted reviewExistingPlanning): entered quota wait and terminated on SIGTERM",
      waitStarted && (interruptedExit.signal === "SIGTERM" || interruptedExit.status !== 0),
      {waitStarted, interruptedExit, tail: `${stdout}\n${stderr}`.slice(-500)});
    check("B8: verdictOnlyTurns marker preserved on interrupted review (not cleared)",
      midState.verdictOnlyTurns?.[verdictOnlyScope] === verdictOnlyPrompt,
      {verdictOnlyTurns: midState.verdictOnlyTurns});

    delete midState.rateLimitWait;
    delete midState.exhaustedModels;
    writeState(repo, midState);
    setScenario(repo, "pass");
    const resumed = await runAutopilotAsync(repo, binDir, {request: "", stage: "planning"});
    const finalState = readState(repo);
    check("B8: clean resume completes planning and clears verdictOnlyTurns after non-interrupted run",
      resumed.status === 0
      && finalState.planningStateReview?.status === "passed"
      && !(verdictOnlyScope in (finalState.verdictOnlyTurns || {})),
      {status: resumed.status, review: finalState.planningStateReview, verdictOnlyTurns: finalState.verdictOnlyTurns});
  } finally {
    cleanup(repo, binDir);
  }
}

await Promise.all([runB1(), runB2(), runB3(), runB4()]);
await Promise.all([runB5(), runB6(), runB7(), runB8()]);

if (failures) {
  console.error(`\ntest-backlog-5-planning-review-capped-retry: ${failures} check(s) FAILED.`);
  process.exit(1);
}
console.log("test-backlog-5-planning-review-capped-retry: ALL PASSED");
