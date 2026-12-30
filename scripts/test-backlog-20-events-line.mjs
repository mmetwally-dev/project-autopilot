#!/usr/bin/env node
// Backlog #20: the Events line collapses consecutive network waits of one role
// into one plain-text entry, shows escalations, and lists an operator event once.
import assert from "node:assert/strict";
import { buildOperatorEvents, buildReportModel } from "./watch-report.mjs";
import { resetOperatorEvent } from "./run-history.mjs";

let passed = 0;
function check(name, cond, extra) {
  assert.ok(cond, `${name}${extra !== undefined ? ` :: ${extra}` : ""}`);
  passed += 1;
  console.log(`PASS ${name}`);
}

const msg = JSON.stringify({ type: "error", message: "Reconnecting... 2/5 (workspace routing discovery failed)" });
const wait = (at, waitSec) => ({ type: "operator", reason: "network_wait", role: "verifier", waitSec, evidence: msg, at });
const waits = [];
for (let i = 0; i < 9; i++) waits.push(wait(`2026-12-25T01:${String(10 + i * 5).padStart(2, "0")}:00Z`, 300));

{
  const out = buildOperatorEvents(waits);
  check("9 waits -> one entry", out.length === 1, out.length);
  check("range + role + tries + plain message",
    /^NETWORK WAIT \d\d:\d\d–\d\d:\d\d · verifier · 9 tries · workspace routing discovery failed$/.test(out[0].text), out[0].text);
  check("no raw JSON", !out[0].text.includes("{"));
}
{
  const other = { ...wait("2026-12-25T03:00:00Z", 30), role: "planner" };
  const out = buildOperatorEvents([wait("2026-12-25T01:00:00Z", 30), other]);
  check("different role stays separate", out.length === 2);
}
{
  const events = [
    { type: "operator", reason: "escalation", scope: "mission", cause: "unexpected_error", at: "2026-12-25T02:59:00Z" },
    { type: "operator", reason: "resume", scope: "mission", at: "2026-12-25T05:31:00Z" },
  ];
  const text = buildOperatorEvents(events).map((e) => e.text).join(" | ");
  check("escalation shown with cause", /ESCALATED .* — unexpected_error/.test(text), text);
  check("resume shown", /RESUMED/.test(text), text);
}
{
  const reset = { type: "operator", reason: "reset", scope: "continuation", contScope: "task:standalone:spec:planner", at: "2026-12-24T19:59:12+03:00" };
  const out = buildOperatorEvents([reset, { ...reset }]);
  check("duplicated operator event once", out.length === 1, out.length);
  const synth = resetOperatorEvent({ scope: "continuationAllowance:task:standalone:spec:planner", at: "2026-12-24T20:00:00+03:00" });
  check("synthesized reset matches CLI continuation reset scope", synth.scope === "extra-sessions" && synth.contScope === reset.contScope);
}
{
  const events = [
    { type: "operator", reason: "stop", scope: "mission", at: "2026-12-24T18:16:15+03:00" },
    { type: "operator", reason: "reset", scope: "plan-revision", at: "2026-12-24T19:00:00+03:00" },
  ];
  const text = buildOperatorEvents(events).map((e) => e.text).join(" → ");
  check("mission without waits unchanged", text === "STOPPED 2026-12-24 18:16:15 (ap stop) → operator reset plan revision counter", text);
}
console.log(`${passed} passed`);
