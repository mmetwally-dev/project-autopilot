#!/usr/bin/env node
// Backlog #11 (remaining parts): targeted-read revision prompts + live config
// reload before every continuation allowance check.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { planningContinuationLive, consumeContinuationLive, REVISION_READ_LINE, REVISION_CONTINUATION_LINE } from "./autopilot.mjs";
import { loadAndMigrateConfig } from "./config-migration.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");

// ---- Part A: prompt wording ----
for (const arts of ["SPEC.md and CODEMAP.md", "SPEC.md, PLAN.md and TASKS.md", "PLAN.md and TASKS.md"]) {
  const line = REVISION_READ_LINE(arts);
  assert.ok(!/read the current[^.]* in full/i.test(line), "no read-in-full instruction");
  assert.ok(line.includes(`Do NOT read ${arts} in full`));
  assert.ok(/hand-off note first/.test(line) && /rg\/grep/.test(line) && /line range/.test(line) && /whole section/.test(line));
  assert.ok(/impact-closure/.test(line) && /error codes/.test(line) && /CODEMAP dependencies/.test(line) && /recheck the changed anchors/.test(line));
}
assert.ok(/already marked done in the hand-off note/.test(REVISION_CONTINUATION_LINE));
assert.ok(!/read the current SPEC\.md[^`"]* in full/.test(src), "spec revision brief source has no 'in full' read");
assert.ok(!/read the current (SPEC\.md, )?PLAN\.md and TASKS\.md in full/.test(src), "plan revision brief source has no 'in full' read");
assert.ok(src.includes('REVISION_READ_LINE("SPEC.md and CODEMAP.md")'));
assert.ok(src.includes('REVISION_READ_LINE("SPEC.md, PLAN.md and TASKS.md")'));
assert.ok(src.includes('REVISION_READ_LINE("PLAN.md and TASKS.md")'));
assert.ok(/feedback && plannerHandoffNote \? REVISION_CONTINUATION_LINE/.test(src), "spec continuation line wired");
assert.ok(/plannerHandoffNote\?REVISION_CONTINUATION_LINE/.test(src), "plan continuation line wired");
console.log("PASS revision prompts: targeted read + impact closure + continuation line");

// ---- Part B: static ----
{
  const stripped = src.replace(/export function planningContinuationLive[\s\S]*?\n}\n/, "").replace(/export function consumeContinuationLive[\s\S]*?\n}\n/, "");
  assert.ok(!/(?<!function )handlePlanningContinuation\(/.test(stripped.replace(/^import .*$/gm, "")), "no direct handlePlanningContinuation( call outside helper");
  assert.ok(!/(?<!function )consumeContinuation\(/.test(stripped.replace(/^import .*$/gm, "")), "no direct consumeContinuation( call outside helper");
  console.log("PASS static: no direct continuation call outside the helpers");
}

// ---- Part B: behaviour ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-b11-"));
try {
  const roles = { planner: { adapter: "opencode" }, plan_reviewer: { adapter: "opencode" }, implementer: { adapter: "opencode", model: "gemini-4-argon-medium" }, code_reviewer: { adapter: "opencode" }, verifier: { adapter: "opencode" } };
  const cfgFile = path.join(tmp, "config.json");
  let bump = 0;
  const write = (extra, obj = null) => {
    const cfg = obj || { schema_version: 4, project: { name: "t", planning_framework: "standalone" }, roles, tests: { gate_commands: ["npm test"] },
      policy: { caps: { planner: { extra_sessions: extra }, code_reviewer: { extra_sessions: extra }, verifier: { extra_sessions: extra } } } };
    fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
    const t = new Date(Date.now() + 2000 * ++bump);
    fs.utimesSync(cfgFile, t, t);
  };
  write(2);
  const c = loadAndMigrateConfig(cfgFile, { persist: false }).config;
  const quiet = (fn) => { const l = console.log, w = console.warn; console.log = console.warn = () => {}; try { return fn(); } finally { console.log = l; console.warn = w; } };
  assert.equal(c.policy.caps.planner.extra_sessions, 2, "initial value loaded");
  const capped = { capped: { type: "turns", used: 40, limit: 40 } };

  // Planner: raise 2 -> 4 after the relay, before the check.
  const s1 = {};
  const first = quiet(() => planningContinuationLive(c, s1, "planner", capped, "task:t:planner", "capped", cfgFile));
  assert.equal(first.limit, 2, "baseline limit before the change");
  write(4);
  const raised = quiet(() => planningContinuationLive(c, s1, "planner", capped, "task:t:planner", "capped", cfgFile));
  assert.equal(raised.limit, 4, "raise takes effect at the check");
  assert.equal(raised.allowed, true);
  // Lower below used (used is 2): stops at once.
  write(1);
  const lowered = quiet(() => planningContinuationLive(c, s1, "planner", capped, "task:t:planner", "capped", cfgFile));
  assert.equal(lowered.limit, 1);
  assert.equal(lowered.allowed, false, "lowering below used count stops at once");
  console.log("PASS planner: raise and lower extra_sessions seen at the allowance check");

  // Code reviewer / verifier (consumeContinuationLive with role allowance).
  for (const role of ["code_reviewer", "verifier"]) {
    write(1);
    const s2 = {};
    quiet(() => consumeContinuationLive(c, s2, `scope:${role}`, role, cfgFile));
    write(3);
    const up = quiet(() => consumeContinuationLive(c, s2, `scope:${role}`, role, cfgFile));
    assert.equal(up.limit, 3, `${role}: raise seen`);
    write(0);
    const down = quiet(() => consumeContinuationLive(c, s2, `scope:${role}`, role, cfgFile));
    assert.equal(down.limit, 0);
    assert.equal(down.allowed, false, `${role}: lowering stops at once`);
  }
  console.log("PASS code_reviewer/verifier: raise and lower seen at the allowance check");

  // No allowance arg site (implementer/final review style) still reloads.
  write(2);
  const s3 = {};
  const noArg = quiet(() => consumeContinuationLive(c, s3, "scope:impl", undefined, cfgFile));
  assert.ok(Number.isInteger(noArg.limit));
  console.log("PASS no-allowance-arg site works through the helper");

  // Invalid config keeps the previous values.
  write(3);
  quiet(() => consumeContinuationLive(c, {}, "scope:inv", "verifier", cfgFile));
  write(9, { schema_version: 4, project: { name: "t", planning_framework: "standalone" }, roles: { ...roles, implementer: { adapter: "nonexistent_adapter_xyz" } }, policy: { caps: { verifier: { extra_sessions: 9 } } } });
  const kept = quiet(() => consumeContinuationLive(c, {}, "scope:inv2", "verifier", cfgFile));
  assert.equal(kept.limit, 3, "invalid config keeps the previous allowance");
  console.log("PASS invalid config keeps previous values");
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
