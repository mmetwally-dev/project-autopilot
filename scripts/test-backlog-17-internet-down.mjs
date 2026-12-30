#!/usr/bin/env node
// Backlog #17: internet down (cheap check fails) -> wait with backoff, no fallback,
// no budget, no 60-min limit; role not relaunched until the check passes.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { waitForNetworkRecovery, applyNetworkWaitExhaustedEvidence, __networkWaitHooks } from "./network-wait.mjs";
import { decideEscalationName } from "./escalation-naming.mjs";
import { resolvePlanningReviewAttempt } from "./planning-review-wiring.mjs";
import { classifyObservedFailure } from "./failure-contract.mjs";
import { appendWatchEvent } from "./watch-events.mjs";
import { buildReportModel, renderReport } from "./watch-report.mjs";

function check(label, cond, detail) {
  assert.ok(cond, detail ? `${label}: ${JSON.stringify(detail)}` : label);
  console.log(`PASS ${label}`);
}

const saved = { ...__networkWaitHooks };
const netFailure = classifyObservedFailure({ exitCode: 1, status: "failed", output: "API Error: Can't reach the API server (EAI_AGAIN)", adapter: "claude", evidence: [] });
const netResult = { status: "failed", role: "verifier", adapter: "claude", model: "opus", failure: netFailure };
let fakeNow = 1_795_000_000_000;
const T0 = fakeNow;

try {
  // ── A. Down for 3h20m (> 60 min): loop of cheap checks, then a single "retry" ──
  {
    fakeNow = T0;
    const sleeps = [];
    const hosts = [];
    const downUntil = T0 + 200 * 60_000;
    const statuses = [];
    __networkWaitHooks.now = () => fakeNow;
    __networkWaitHooks.sleep = async (ms) => { sleeps.push(ms / 1000); fakeNow += ms; };
    __networkWaitHooks.internetCheck = async (host) => { hosts.push(host); return fakeNow >= downUntil; };
    __networkWaitHooks.probe = async () => { throw new Error("provider probe must not run while internet is down"); };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-net-down-"));
    const missionDir = path.join(tmp, ".autopilot", "missions", "017-down");
    fs.mkdirSync(missionDir, { recursive: true });
    const state = { mission: "017-down", phase: "implementation", failureBudgets: {} };
    const res = await waitForNetworkRecovery({
      result: netResult, config: { advanced: { network_wait_minutes: 60 } }, state, roleName: "verifier", adapter: "claude", model: "opus",
      saveState: (st) => { if (st.networkWait) statuses.push({ ...st.networkWait }); },
      appendWatchEvent, missionDir,
    });
    check("backoff 30,60,120 then 300s steps", JSON.stringify(sleeps.slice(0, 5)) === "[30,60,120,300,300]", sleeps.slice(0, 6));
    check("waited past 60 min (200 min of fake time)", fakeNow - T0 >= 200 * 60_000, fakeNow - T0);
    check("check targets the failing provider host", hosts.every((h) => h === "api.anthropic.com") && hosts.length > 10, hosts.length);
    check("result is retry with a fresh provider-wait window", res.action === "retry" && res.waitState.startedAtMs === fakeNow && res.waitState.attempt === 0, res);
    check("no budget spent", Object.keys(state.failureBudgets).length === 0, state.failureBudgets);
    check("networkWait cleared on recovery", state.networkWait === undefined, state);
    check("status carries down flag + downSince while waiting", statuses.length > 0 && statuses.every((w) => w.down === true && w.downSince === new Date(T0).toISOString()), statuses[0]);
    const events = fs.readFileSync(path.join(missionDir, "watch-events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    check("exactly one network_down event on recovery", events.length === 1 && events[0].reason === "network_down" && events[0].role === "verifier", events);

    // Status + Events text
    const model = buildReportModel({ repo: tmp, state: { ...state, networkWait: statuses[0] }, runs: [], events: [] });
    check("Status shows NETWORK DOWN since HH:MM — waiting (next check in 30s)", /NETWORK DOWN since \d\d:\d\d — waiting \(next check in 30s\)/.test(renderReport(model)), renderReport(model).slice(0, 500));
    const rep = renderReport(buildReportModel({ repo: tmp, state, runs: [], events }));
    check("Events show NETWORK DOWN HH:MM–HH:MM (3h Xm) · verifier", /NETWORK DOWN \d\d:\d\d–\d\d:\d\d \(3h \d+m\) · verifier/.test(rep), rep.slice(0, 800));
  }

  // ── B. Check passes, provider alone failing -> old path (wait, then escalate/fallback) ──
  {
    fakeNow = T0;
    let checks = 0;
    __networkWaitHooks.internetCheck = async () => { checks += 1; return true; };
    __networkWaitHooks.sleep = async (ms) => { fakeNow += ms; };
    __networkWaitHooks.probe = async () => false;
    const state = { phase: "implementation" };
    const first = await waitForNetworkRecovery({ result: netResult, config: { advanced: { network_wait_minutes: 1 } }, state, roleName: "verifier", adapter: "claude" });
    check("check passes -> provider wait path retries", first.action === "retry" && !first.internetWasDown, first);
    const second = await waitForNetworkRecovery({ result: netResult, config: { advanced: { network_wait_minutes: 1 } }, state, roleName: "verifier", adapter: "claude", waitState: first.waitState });
    const third = await waitForNetworkRecovery({ result: netResult, config: { advanced: { network_wait_minutes: 1 } }, state, roleName: "verifier", adapter: "claude", waitState: second.waitState });
    check("provider-only outage still exhausts after network_wait_minutes", third.action === "escalate" && third.downHours === undefined, third);
  }

  // ── C. Safety cap: clean "internet down for N h" escalation ──
  {
    fakeNow = T0;
    __networkWaitHooks.internetCheck = async () => false;
    __networkWaitHooks.sleep = async (ms) => { fakeNow += ms; };
    const state = { phase: "planning", step: "plan_review", failureBudgets: {} };
    const res = await waitForNetworkRecovery({ result: netResult, config: { advanced: { network_wait_minutes: 60, network_down_max_hours: 2 } }, state, roleName: "verifier", adapter: "claude" });
    check("cap -> escalate with downHours 2", res.action === "escalate" && res.downHours === 2 && fakeNow - T0 >= 2 * 3_600_000, res);
    const ex = applyNetworkWaitExhaustedEvidence(netResult, res.maxWaitMin, res.evidence, res.downHours);
    const naming = decideEscalationName({ failureClass: "NETWORK_UNAVAILABLE", retryable: false, used: 0, limit: 0, budget: null, evidence: ex.failure.evidence });
    check("escalation names internet down for 2 h", naming.step === "network_unavailable_escalation" && naming.detail.startsWith("internet down for 2 h") && naming.detail.includes("ap run"), naming);

    // planning-review wiring: same path through resolvePlanningReviewAttempt, no rerun, no budget
    let reruns = 0; let fatalMsg = null;
    const st2 = { mission: "x", phase: "planning", step: "plan_review", failureBudgets: {} };
    await resolvePlanningReviewAttempt(
      { advanced: { network_wait_minutes: 60, network_down_max_hours: 1 }, policy: { failure_budgets: { adapterRetryBudget: 3, infrastructureRetryBudget: 3 } } },
      st2, "speckit-gate-review", { ...netResult, role: "plan_reviewer" },
      async () => { reruns += 1; return netResult; },
      { fatal: (m) => { fatalMsg = m; }, saveState: () => {}, escalatePrefix: "SpecKit gate" },
    );
    check("planning wiring: zero reruns, zero budget, clean message", reruns === 0 && Object.keys(st2.failureBudgets).length === 0 && /internet down for 1 h/.test(fatalMsg || ""), { reruns, fatalMsg, b: st2.failureBudgets });
  }

  // ── D. Stopped mission interrupts the down wait ──
  {
    fakeNow = T0;
    __networkWaitHooks.internetCheck = async () => false;
    const state = { phase: "implementation" };
    __networkWaitHooks.sleep = async (ms) => { fakeNow += ms; state.phase = "stopped"; };
    const res = await waitForNetworkRecovery({ result: netResult, config: {}, state, roleName: "verifier", adapter: "claude" });
    check("stop during internet-down wait -> interrupted", res.action === "interrupted", res);
  }
} finally {
  Object.assign(__networkWaitHooks, saved);
}
console.log("ALL PASS test-backlog-17-internet-down");
