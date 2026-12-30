#!/usr/bin/env node
// Backlog #20 (resume event), #21 (reused gate row), #22 (LIVE PROGRESS dedupe), #23 (config reload event).
import assert from "node:assert/strict";
import fs from "node:fs";
import { buildOperatorEvents, buildGateEntries, gateRow, decodeLiveProgress } from "./watch-report.mjs";
import { continuesUnfinishedMission } from "./autopilot.mjs";

let failed = 0;
function check(name, fn) {
  try { fn(); console.log(`PASS ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}`, e.message); }
}

check("#20 ap run on an unfinished mission is a resume", () => {
  assert.equal(continuesUnfinishedMission("run", {}, { status: "running" }), true);
  assert.equal(continuesUnfinishedMission("run", { request: "" }, { status: "escalated" }), true);
});
check("#20 ap run with a fresh request / finished mission / no state is not a resume", () => {
  assert.equal(continuesUnfinishedMission("run", { request: "build X" }, { status: "running" }), false);
  assert.equal(continuesUnfinishedMission("run", {}, { status: "complete" }), false);
  assert.equal(continuesUnfinishedMission("run", {}, { status: "cancelled" }), false);
  assert.equal(continuesUnfinishedMission("run", {}, null), false);
});
check("#20 the run path writes the resume event", () => {
  const src = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('if(command==="resume" || continuesUnfinished){'));
});

check("#21 reused gate row is labelled with the original run", () => {
  const events = [
    { type: "gate_start", phase: 2, at: "2026-12-25T04:07:00+03:00" },
    { type: "gate_result", phase: 2, ok: true, durationMs: 44 * 60000 + 10000, at: "2026-12-25T04:51:10+03:00" },
    { type: "gate_start", phase: 2, reused: true, at: "2026-12-25T08:31:00+03:00" },
    { type: "gate_result", phase: 2, ok: true, durationMs: 0, reused: true, at: "2026-12-25T08:31:00+03:00" },
  ];
  const gates = buildGateEntries(events);
  const row = gateRow(gates[1], {}, "2");
  assert.match(row.note, /^REUSED \(resume — no run\)/);
  assert.match(row.note, /04:07/);
  assert.match(row.note, /00:44:10/);
  assert.doesNotMatch(gateRow(gates[0], {}, "2").note, /REUSED/);
});

check("#22 ACTION line and its ACTIVITY twin show once (truncated form kept)", () => {
  const full = "cd /workspace/repository; timeout 400 npx vitest run a.test.ts b.test.ts";
  const act = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: full } }] } });
  const progress = [
    "2026-12-25T09:32:38+03:00  ACTION | TOOL=bash | cd /workspace/repository; timeout 400 npx vitest run a.test.ts…",
    `2026-12-25T09:32:38+03:00  ACTIVITY | STREAM=stdout | BYTES=9 | LAST=${act}`,
    "2026-12-25T09:32:45+03:00  ACTION | TOOL=bash | ls -la",
  ];
  const out = decodeLiveProgress({ progress });
  assert.equal(out.length, 2);
  assert.ok(out[0].text.endsWith("…"));
});

check("#23 config reload shows old → new, max 3 keys then +N more", () => {
  const ev = [{ type: "operator", reason: "config_reload", at: "2026-12-25T09:10:00+03:00", changes: [
    "roles.implementer.model claude-sonnet-5-5[1m] → sonnet[1m]", "roles.code_reviewer.model claude-opus-5-5 → opus", "roles.planner.model a → b", "roles.verifier.model c → d", "x.y 1 → 2" ] }];
  const [e] = buildOperatorEvents(ev);
  assert.match(e.text, /^config reloaded 09:10: implementer\.model claude-sonnet-5-5\[1m\] → sonnet\[1m\]; /);
  assert.match(e.text, /\+2 more$/);
});
check("#23 reloadConfigIfChanged writes the event", () => {
  const src = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
  assert.ok(src.includes('reason: "config_reload"'));
});

if (failed) process.exit(1);
