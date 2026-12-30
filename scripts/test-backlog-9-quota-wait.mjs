#!/usr/bin/env node
// Backlog Open #9: Wait for earliest quota reset across primary + fallbacks
// instead of escalating when all models are rate-limited (standalone + SpecKit).
//
// Tests:
// 1. Unit: primary resets in 2h vs fallback #2 resets in 1h -> selects fallback #2
//    with 1h wait; later when primary's 2h `until` passes, pruneExhausted +
//    staleStickyFallback + resolveEffectiveRoleModel return to primary.
// 2. Unit: permanent failures only (AUTH_REQUIRED, ACCOUNT_ACCESS_REFUSED) ->
//    no wait candidate, escalates immediately.
// 3. Unit: mixed permanent failure (Claude ACCOUNT_ACCESS_REFUSED) + RATE_LIMITED
//    candidate -> skips permanently refused candidate, waits only for RATE_LIMITED.
// 4. Unit: RATE_LIMITED without `until` (or unparseable `until`) -> bounded
//    probe backoff progression (5m -> 15m -> 30m, capped at 30m).
// 5. Unit: policy.max_quota_wait_minutes = 0 (default) allows 2h+ wait;
//    policy.max_quota_wait_minutes = 30 escalates when earliest reset is 60m away;
//    config layout + validation round-trip.
// 6. Unit: WATCH-REPORT.md renders WAITING FOR QUOTA RESET with next adapter/model
//    and target time (both Status line while waiting and LIVE PROGRESS event).
// 7. Unit/Process: SIGTERM during quota wait aborts cleanly and promptly (no hang).
// 8. E2E (BOTH standalone AND SpecKit):
//    (a) Post-run choke point: primary (3s) + fallback (1s) both RATE_LIMITED ->
//        orchestrator waits ~1s, resumes on earliest-resetting fallback, completes
//        without escalating or spending failure budget, records WAITING FOR QUOTA RESET.
//    (b) Pre-run exhausted check: all candidates pre-exhausted -> waits before
//        launching, runs directly on earliest-resetting fallback without a wasted run.
//    (c) max_quota_wait_minutes cap exceeded -> escalates immediately with duration & cap.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  selectEarliestQuotaResetCandidate,
  markExhausted,
  pruneExhausted,
  stampStickyFallback,
  staleStickyFallback,
  resolveEffectiveRoleModel,
  decideRoleFallback,
  QUOTA_PROBE_BACKOFF_MINUTES,
  AUTH_REQUIRED_FAILURE_CLASS,
  ACCOUNT_ACCESS_REFUSED_FAILURE_CLASS,
  RATE_LIMITED_FAILURE_CLASS,
} from "./role-fallback.mjs";
import {
  waitForQuotaReset,
  __rateLimitWaitHooks,
  defaultInterruptibleSleep,
  formatLocalHHMM,
} from "./rate-limit-wait.mjs";
import { escalateIfRateLimited } from "./planning-review-wiring.mjs";
import { buildReportModel, renderReport } from "./watch-report.mjs";
import { toRuntimeConfig, toNewLayoutConfig } from "./config-layout.mjs";
import { validateNewConfig } from "./config-validation.mjs";
import { withoutOuterGitGuard, makeSpecKitWorkflowOnly } from "./test-fixtures/workflow-order-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(here, "..");

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`PASS ${name}`);
    passed += 1;
  } else {
    console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
    failed += 1;
  }
}

const T0 = Date.parse("2026-12-27T02:40:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const min = (n) => T0 + n * 60_000;

const PRIMARY = { adapter: "antigravity", model: "gemini-4-neon-medium" };
const FB1 = { adapter: "antigravity", model: "gemini-helium-medium" };
const FB2 = { adapter: "antigravity", model: "gemini-4-hydrogen-medium" };
const CLAUDE_FB = { adapter: "claude", model: "sonnet[1m]" };

// ── 1. Earliest reset across primary + fallbacks, plus later return to primary ─
{
  const roleConfig = { ...PRIMARY, fallbacks: [FB1, FB2] };
  let exhausted = {};
  exhausted = markExhausted(exhausted, PRIMARY, "implementer", iso(T0), { until: iso(min(120)) }); // +2h
  exhausted = markExhausted(exhausted, FB1, "implementer", iso(T0), { until: iso(min(180)) });     // +3h
  exhausted = markExhausted(exhausted, FB2, "implementer", iso(T0), { until: iso(min(60)) });      // +1h (earliest!)

  const d = selectEarliestQuotaResetCandidate({
    roleConfig,
    exhausted,
    policy: {},
    nowMs: T0,
  });
  check("1a: picks fallback #2 (1h) over primary (2h) and fallback #1 (3h)",
    d.action === "wait" &&
    d.isPrimary === false &&
    d.candidate?.model === FB2.model &&
    d.waitMs === 60 * 60_000 &&
    d.resumeAtIso === iso(min(60)),
    d);

  // Simulate waking on FB2 at T0 + 60m with primary's 2h `until` preserved on sticky fallback
  const after1h = min(60);
  const pruned1h = pruneExhausted(exhausted, {}, after1h);
  const sticky = stampStickyFallback(d.candidate, roleConfig, iso(after1h), { until: pruned1h["antigravity/gemini-4-neon-medium"].until });
  check("1b: at +1h, effective model is FB2 and primary remains exhausted until +2h",
    resolveEffectiveRoleModel(roleConfig, sticky).model === FB2.model &&
    Boolean(pruned1h["antigravity/gemini-4-neon-medium"]) &&
    !pruned1h["antigravity/gemini-4-hydrogen-medium"],
    { sticky, pruned1h });

  // Still before +2h (e.g. +90m): sticky fallback stays on FB2
  const stale90m = staleStickyFallback({ role: "implementer", roleConfig, activeModel: sticky, policy: {}, nowMs: min(90) });
  check("1c: at +90m (<2h), sticky fallback stays on FB2", stale90m === null, stale90m);

  // At +2h: pruneExhausted drops primary and staleStickyFallback clears sticky -> returns to primary
  const after2h = min(120);
  const pruned2h = pruneExhausted(pruned1h, {}, after2h);
  const stale2h = staleStickyFallback({ role: "implementer", roleConfig, activeModel: sticky, policy: {}, nowMs: after2h });
  const effectiveAfter2h = resolveEffectiveRoleModel(roleConfig, stale2h ? null : sticky);
  check("1d: at +2h, pruneExhausted drops primary and resolveEffectiveRoleModel returns to primary",
    !pruned2h["antigravity/gemini-4-neon-medium"] &&
    stale2h?.why === "age" &&
    effectiveAfter2h.model === PRIMARY.model,
    { pruned2h, stale2h, effectiveAfter2h });
}

// ── 2. Permanent failures only (AUTH_REQUIRED, ACCOUNT_ACCESS_REFUSED) -> no wait ─
{
  const roleConfig = { ...CLAUDE_FB, fallbacks: [{ adapter: "codex", model: "gpt-6.2-sol" }] };
  // Case 2a: exhausted map is empty (permanent failures don't go into exhaustedModels as RATE_LIMITED)
  const dEmpty = selectEarliestQuotaResetCandidate({
    roleConfig,
    exhausted: {},
    policy: {},
    nowMs: T0,
    permanentFailures: ["claude/sonnet[1m]", "codex/gpt-6.2-sol"],
  });
  check("2a: permanent failures with empty exhaustedModels returns action: none",
    dEmpty.action === "none" && dEmpty.reason === "no_rate_limited_candidate", dEmpty);

  // Case 2b: even if exhausted map contains entries tagged with AUTH_REQUIRED / ACCOUNT_ACCESS_REFUSED / permanent:true
  const dTagged = selectEarliestQuotaResetCandidate({
    roleConfig,
    exhausted: {
      "claude/sonnet[1m]": { at: iso(T0), reason: ACCOUNT_ACCESS_REFUSED_FAILURE_CLASS, until: iso(min(5)) },
      "codex/gpt-6.2-sol": { at: iso(T0), reason: AUTH_REQUIRED_FAILURE_CLASS, permanent: true },
    },
    policy: {},
    nowMs: T0,
  });
  check("2b: entries tagged ACCOUNT_ACCESS_REFUSED / AUTH_REQUIRED are never waited on",
    dTagged.action === "none" && dTagged.candidate === null, dTagged);

  // Immediate escalation via decideRoleFallback + escalateIfRateLimited still triggers
  const fb = decideRoleFallback({ role: "implementer", roleConfig, activeModel: { adapter: "codex", model: "gpt-6.2-sol" }, failureClass: ACCOUNT_ACCESS_REFUSED_FAILURE_CLASS });
  check("2c: decideRoleFallback escalates when all fallbacks are permanently refused", fb.action === "escalate", fb);
  const st = { mission: "009-perm", phase: "implementing", step: "implement" };
  let fatalMsg = null;
  escalateIfRateLimited({}, st, "impl", { failure: { class: ACCOUNT_ACCESS_REFUSED_FAILURE_CLASS, domain: "adapter", retryable: false, evidence: [] } }, {
    fatal: (m) => { fatalMsg = m; },
    saveState: () => {},
    escalatePrefix: "implementer",
  });
  check("2d: permanent failure escalates immediately", st.phase === "escalated" && Boolean(fatalMsg), { st, fatalMsg });
}

// ── 3. Mixed permanent failure + RATE_LIMITED candidate -> waits only for RATE_LIMITED ─
{
  const roleConfig = { ...CLAUDE_FB, fallbacks: [PRIMARY, FB1] };
  let exhausted = {};
  exhausted = markExhausted(exhausted, PRIMARY, "implementer", iso(T0), { until: iso(min(45)) });
  exhausted = markExhausted(exhausted, FB1, "implementer", iso(T0), { until: iso(min(90)) });
  // Suppose CLAUDE_FB also had an entry or is in permanentFailures:
  exhausted["claude/sonnet[1m]"] = { at: iso(T0), reason: ACCOUNT_ACCESS_REFUSED_FAILURE_CLASS, until: iso(min(1)) };

  const d = selectEarliestQuotaResetCandidate({
    roleConfig,
    exhausted,
    policy: {},
    nowMs: T0,
    permanentFailures: new Set(["claude/sonnet[1m]"]),
  });
  check("3a: mixed permanent (Claude ACCOUNT_ACCESS_REFUSED) + RATE_LIMITED skips refused and picks earliest RATE_LIMITED (45m)",
    d.action === "wait" &&
    d.candidate?.adapter === "antigravity" &&
    d.candidate?.model === PRIMARY.model &&
    d.waitMs === 45 * 60_000,
    d);
}

// ── 4. Missing or unparseable `until` -> bounded probe backoff (5m -> 15m -> 30m) ─
{
  const roleConfig = { ...PRIMARY, fallbacks: [FB1] };
  let exhausted = markExhausted({}, PRIMARY, "implementer", iso(T0)); // no `until`
  exhausted["antigravity/gemini-helium-medium"] = { at: iso(T0), reason: RATE_LIMITED_FAILURE_CLASS, until: "not-a-timestamp" };

  check("4a: QUOTA_PROBE_BACKOFF_MINUTES starts 5 -> 15 -> 30",
    QUOTA_PROBE_BACKOFF_MINUTES[0] === 5 &&
    QUOTA_PROBE_BACKOFF_MINUTES[1] === 15 &&
    QUOTA_PROBE_BACKOFF_MINUTES[2] === 30,
    QUOTA_PROBE_BACKOFF_MINUTES);

  const waits = [0, 1, 2, 3, 4].map((count) =>
    selectEarliestQuotaResetCandidate({ roleConfig, exhausted, policy: {}, nowMs: T0, triedBackoffCount: count })
  );
  check("4b: backoff progression is 5m -> 15m -> 30m -> 30m -> 30m (capped)",
    waits[0].action === "wait" &&
    waits[0].missingUntil === true &&
    waits[0].waitMs === 5 * 60_000 &&
    waits[1].waitMs === 15 * 60_000 &&
    waits[2].waitMs === 30 * 60_000 &&
    waits[3].waitMs === 30 * 60_000 &&
    waits[4].waitMs === 30 * 60_000,
    waits.map((w) => w.waitMs));

  // waitForQuotaReset force-clears the missing-until candidate and increments quotaWaitBackoffCount
  const savedHooks = { ...__rateLimitWaitHooks };
  let fakeNow = T0;
  __rateLimitWaitHooks.now = () => fakeNow;
  __rateLimitWaitHooks.sleep = async (ms) => { fakeNow += ms; };
  try {
    const state = {
      mission: "009-missing-until",
      phase: "implementing",
      exhaustedModels: { ...exhausted },
      activeRoleModels: {},
    };
    const waited = await waitForQuotaReset({
      decision: waits[0],
      roleName: "implementer",
      roleConfig,
      currentEffective: PRIMARY,
      state,
      policy: {},
      persistState: false,
    });
    check("4c: waitForQuotaReset resumes, force-clears waited missing-until candidate, and increments quotaWaitBackoffCount",
      waited.action === "resume" &&
      !state.exhaustedModels["antigravity/gemini-4-neon-medium"] &&
      Boolean(state.exhaustedModels["antigravity/gemini-helium-medium"]) &&
      state.quotaWaitBackoffCount?.implementer === 1 &&
      state.rateLimitWait === undefined,
      { waited, state });
  } finally {
    Object.assign(__rateLimitWaitHooks, savedHooks);
  }
}

// ── 5. policy.max_quota_wait_minutes: 0 = unlimited; positive cap escalates ──
{
  const roleConfig = { ...PRIMARY, fallbacks: [FB1] };
  let exhausted = {};
  exhausted = markExhausted(exhausted, PRIMARY, "implementer", iso(T0), { until: iso(min(150)) }); // 2.5h
  exhausted = markExhausted(exhausted, FB1, "implementer", iso(T0), { until: iso(min(120)) });     // 2h

  const unlimitedDefault = selectEarliestQuotaResetCandidate({ roleConfig, exhausted, policy: {}, nowMs: T0 });
  const unlimitedZero = selectEarliestQuotaResetCandidate({ roleConfig, exhausted, policy: { max_quota_wait_minutes: 0 }, nowMs: T0 });
  check("5a: unset or 0 max_quota_wait_minutes allows 2h+ wait",
    unlimitedDefault.action === "wait" &&
    unlimitedDefault.waitMs === 120 * 60_000 &&
    unlimitedZero.action === "wait" &&
    unlimitedZero.waitMs === 120 * 60_000,
    { unlimitedDefault, unlimitedZero });

  // 60m away with 30m cap -> escalates with clear message stating wait duration and cap
  let ex60 = {};
  ex60 = markExhausted(ex60, PRIMARY, "implementer", iso(T0), { until: iso(min(90)) });
  ex60 = markExhausted(ex60, FB1, "implementer", iso(T0), { until: iso(min(60)) });
  const capped = selectEarliestQuotaResetCandidate({
    roleConfig,
    exhausted: ex60,
    policy: { max_quota_wait_minutes: 30 },
    nowMs: T0,
  });
  check("5b: positive max_quota_wait_minutes=30 escalates when earliest reset is 60m away with clear duration & cap",
    capped.action === "escalate" &&
    capped.reason === "exceeds_max_quota_wait" &&
    capped.waitMs === 60 * 60_000 &&
    capped.maxQuotaWaitMinutes === 30 &&
    /1h|60m/.test(capped.message) &&
    /30m/.test(capped.message),
    capped);

  // Config validation + layout round-trip
  const valid0 = validateNewConfig({ advanced: { max_quota_wait_minutes: 0 } });
  const valid30 = validateNewConfig({ advanced: { max_quota_wait_minutes: 30 } });
  const invalidNeg = validateNewConfig({ advanced: { max_quota_wait_minutes: -1 } });
  const rt = toRuntimeConfig({ schema_version: "4.0", advanced: { max_quota_wait_minutes: 45 } });
  const v4 = toNewLayoutConfig(rt);
  check("5c: config validation and v4 <-> runtime layout round-trip max_quota_wait_minutes",
    valid0.valid &&
    valid30.valid &&
    !invalidNeg.valid &&
    rt.policy.max_quota_wait_minutes === 45 &&
    v4.advanced.max_quota_wait_minutes === 45,
    { valid0, valid30, invalidNeg, rt: rt.policy.max_quota_wait_minutes, v4: v4.advanced.max_quota_wait_minutes });
}

// ── 6. WATCH-REPORT.md renders WAITING FOR QUOTA RESET with next adapter/model & target time ─
{
  const resumeMs = min(60);
  const timeStr = formatLocalHHMM(resumeMs);
  const state = {
    mission: "009-watch-render",
    phase: "implementing",
    rateLimitWait: {
      resetAt: iso(resumeMs),
      resumeAt: iso(resumeMs),
      time: timeStr,
      role: "implementer",
      adapter: "antigravity",
      model: "gemini-helium-medium",
      next: "antigravity/gemini-helium-medium",
      waitMs: 60 * 60_000,
      duration: "1h",
    },
  };
  const events = [
    {
      type: "quota_wait",
      at: iso(T0),
      role: "implementer",
      adapter: "antigravity",
      model: "gemini-helium-medium",
      resumeAt: iso(resumeMs),
      waitMs: 60 * 60_000,
      reason: "earliest_quota_reset",
    },
  ];
  const model = buildReportModel({ state, runs: [], events, phases: [] });
  const report = renderReport(model, { stamp: "2026-12-27 02:40:00" });
  check("6a: WATCH-REPORT Status line renders WAITING FOR QUOTA RESET with next adapter/model, time, and duration",
    report.includes(`WAITING FOR QUOTA RESET · next: antigravity/gemini-helium-medium at ${timeStr} (in 1h)`),
    report.split("\n").slice(0, 15).join("\n"));
  check("6b: WATCH-REPORT LIVE PROGRESS renders quota_wait event with WAITING FOR QUOTA RESET",
    model.liveProgress.some((e) => e.text.includes("WAITING FOR QUOTA RESET") && e.text.includes("antigravity/gemini-helium-medium")),
    model.liveProgress);
}

// ── 7. SIGTERM during quota wait aborts cleanly and promptly (no hang) ───────
{
  const rateLimitWaitUrl = new URL("./rate-limit-wait.mjs", import.meta.url).href;
  const script = `
    import { waitForQuotaReset } from ${JSON.stringify(rateLimitWaitUrl)};
    const state = { mission: "009-sigterm", phase: "implementing", exhaustedModels: { "antigravity/gemini-4-neon-medium": { at: new Date().toISOString(), reason: "RATE_LIMITED", until: new Date(Date.now() + 3600_000).toISOString() } } };
    const decision = { action: "wait", reason: "earliest_quota_reset", candidate: { adapter: "antigravity", model: "gemini-4-neon-medium" }, key: "antigravity/gemini-4-neon-medium", isPrimary: true, waitMs: 3600_000, resumeAtMs: Date.now() + 3600_000, resumeAtIso: new Date(Date.now() + 3600_000).toISOString(), missingUntil: false };
    console.log("WAIT_STARTED");
    const res = await waitForQuotaReset({ decision, roleName: "implementer", roleConfig: { adapter: "antigravity", model: "gemini-4-neon-medium" }, state, persistState: false, chunkMs: 30_000 });
    console.log("WAIT_RESULT:" + JSON.stringify(res));
    process.exit(res.action === "interrupted" ? 0 : 2);
  `;
  const startMs = Date.now();
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  let sentSig = false;
  child.stdout.on("data", (d) => {
    stdout += d.toString();
    if (!sentSig && stdout.includes("WAIT_STARTED")) {
      sentSig = true;
      setTimeout(() => child.kill("SIGTERM"), 50);
    }
  });
  child.stderr.on("data", (d) => { stderr += d.toString(); });
  const exitCode = await new Promise((resolve) => {
    const t = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} resolve(-1); }, 8000);
    child.on("exit", (code, sig) => { clearTimeout(t); resolve(code ?? sig); });
  });
  const elapsedMs = Date.now() - startMs;
  check("7: SIGTERM during quota wait wakes and exits cleanly and promptly (<3s)",
    exitCode === 0 && elapsedMs < 3000 && stdout.includes('"action":"interrupted"'),
    { exitCode, elapsedMs, stdout, stderr });
}

// ── 8. Real-path E2E (standalone + SpecKit): post-run, pre-run, and cap ─────
if (process.platform === "win32") {
  console.log("test-backlog-9-quota-wait: E2E SKIP on win32");
  if (failed > 0) process.exit(1);
  console.log(`All ${passed} checks passed.`);
  process.exit(0);
}

function git(cwd, args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: withoutOuterGitGuard(process.env) });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

function makeFakeAgyForQuotaWait() {
  return `#!/usr/bin/env node
"use strict";
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(2);
if (args.includes("--version")) { process.stdout.write("fake-agy-quota-wait 1.0.0\\n"); process.exit(0); }

let model = "default";
const mi = args.indexOf("--model");
if (mi >= 0 && args[mi + 1]) model = args[mi + 1];

let rawStdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { rawStdin += c; });
process.stdin.on("end", () => {
  let prompt = rawStdin;
  try {
    const first = JSON.parse(rawStdin.trim().split("\\n")[0]);
    const c = first?.message?.content ?? first?.content;
    prompt = typeof c === "string" ? c : JSON.stringify(c ?? rawStdin);
  } catch {}
  const roleMatch = prompt.match(/ROLE=([a-z_]+)/i);
  const role = roleMatch ? roleMatch[1].toLowerCase() : "unknown";
  const repoMatch = prompt.match(/REPOSITORY=([^\\n]+)/);
  const repoDir = repoMatch ? repoMatch[1].trim() : process.cwd();

  const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
  const finishOk = (sid, text) => {
    emit({ event: "init", conversation_id: sid });
    emit({ event: "step_update", step_update: { conversation_id: sid, step_index: 1, state: "DONE", step_type: "agent_response", text_delta: text } });
    emit({ event: "result", result: { conversation_id: sid, status: "SUCCESS", response: text, duration_seconds: 1, num_turns: 1 } });
    process.exit(0);
  };
  const failRateLimit = (sid, msg) => {
    emit({ event: "init", conversation_id: sid });
    emit({ event: "result", result: { conversation_id: sid, status: "ERROR", error: msg, duration_seconds: 1, num_turns: 1 } });
    process.stderr.write(msg + "\\n");
    process.exit(1);
  };

  function countPriorRuns(targetRole, targetModel) {
    let count = 0;
    (function walk(dir) {
      if (!fs.existsSync(dir)) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name === "result.json") {
          try {
            const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
            if (parsed && parsed.role === targetRole && (!targetModel || parsed.model === targetModel)) count += 1;
          } catch {}
        }
      }
    })(path.join(repoDir, ".autopilot"));
    return count;
  }

  if (role === "planner") {
    const planMatch = prompt.match(/Write the (?:narrative )?plan to exactly:\\s*(.*)/);
    const tasksMatch = prompt.match(/Write the phased checklist to exactly:\\s*(.*)/);
    if (planMatch && tasksMatch) {
      fs.writeFileSync(planMatch[1].trim(), "# Plan\\n\\nObjective: update README.md\\n");
      fs.writeFileSync(tasksMatch[1].trim(), "## Phase 1: Fixture\\n\\n- [ ] T001 Update README.md\\n");
      return finishOk("agy-planner", "Wrote plan and tasks.");
    }
    const featureFromPrompt = prompt.match(/specs\\/([^\\/\\s]+)\\//);
    if (/Planning phase: specify/.test(prompt)) {
      const dir = path.join(repoDir, "specs", "001-fixture-feature");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "spec.md"), "# Spec\\n\\nUpdate README.md.\\n");
      fs.mkdirSync(path.join(repoDir, ".specify"), { recursive: true });
      fs.writeFileSync(path.join(repoDir, ".specify", "feature.json"), JSON.stringify({ feature_directory: "specs/001-fixture-feature" }));
      return finishOk("agy-planner-specify", "Wrote spec.");
    }
    if (/Planning phase: plan/.test(prompt) && featureFromPrompt) {
      fs.writeFileSync(path.join(repoDir, "specs", featureFromPrompt[1], "plan.md"), "# Plan\\n\\nUpdate README.md.\\n");
      return finishOk("agy-planner-plan", "Wrote plan.");
    }
    if (/Planning phase: tasks/.test(prompt) && featureFromPrompt) {
      fs.writeFileSync(path.join(repoDir, "specs", featureFromPrompt[1], "tasks.md"), "## Phase 1: Fixture\\n\\n- [ ] T001 Update README.md (README.md:1)\\n");
      return finishOk("agy-planner-tasks", "Wrote tasks.");
    }
    return finishOk("agy-planner", "Wrote plan.");
  }

  if (role === "plan_reviewer") {
    const modeFile = path.join(repoDir, ".quota-test-mode");
    const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, "utf8").trim() : "short-wait";
    if (mode === "pre-exhausted") {
      if (model === "gemini-4-neon-medium") {
        return failRateLimit("agy-pr-p", "Quota exhausted, resets in 10s");
      }
      if (model === "gemini-helium-medium") {
        return failRateLimit("agy-pr-fb1", "Quota exhausted, resets in 5s");
      }
    }
    return finishOk("agy-pr-ok", "AUTOPILOT_REVIEW=" + JSON.stringify({ decision: "PASS", findings: [] }));
  }

  if (role === "implementer") {
    const modeFile = path.join(repoDir, ".quota-test-mode");
    const mode = fs.existsSync(modeFile) ? fs.readFileSync(modeFile, "utf8").trim() : "short-wait";
    if (mode === "cap-exceeded") {
      return failRateLimit("agy-impl-cap", "API rate limit exceeded, resets in 2h");
    }
    if (mode === "pre-exhausted") {
      // Pre-seeded exhaustedModels should skip directly to gemini-helium-medium after wait;
      // if primary ever runs, fail loudly!
      if (model === "gemini-4-neon-medium") {
        return failRateLimit("agy-impl-bad", "primary should not have run in pre-exhausted mode");
      }
      fs.appendFileSync(path.join(repoDir, "README.md"), "pre-exhausted-ok-" + model + "\\n");
      return finishOk("agy-impl-pre", "AUTOPILOT_TASK_RESULT=" + JSON.stringify({
        summary: "updated README.md via " + model,
        taskLocalCheck: { command: "true", status: "passed", exitCode: 0, summary: "ok" },
      }));
    }
    // short-wait mode: primary resets in 5s, fallback resets in 1s -> wakes on fallback in ~1s!
    if (model === "gemini-4-neon-medium") {
      return failRateLimit("agy-impl-p", "Quota exhausted, resets in 5s");
    }
    if (model === "gemini-helium-medium") {
      const fbRuns = countPriorRuns("implementer", "gemini-helium-medium");
      if (fbRuns === 0) {
        return failRateLimit("agy-impl-fb0", "Quota exhausted, resets in 1s");
      }
      fs.appendFileSync(path.join(repoDir, "README.md"), "woken-by-" + model + "\\n");
      return finishOk("agy-impl-fb1", "AUTOPILOT_TASK_RESULT=" + JSON.stringify({
        summary: "updated README.md after quota wait via " + model,
        taskLocalCheck: { command: "true", status: "passed", exitCode: 0, summary: "ok" },
      }));
    }
  }

  return finishOk("agy-" + role, "AUTOPILOT_REVIEW=" + JSON.stringify({ decision: "PASS", findings: [] }));
});
`;
}

function setupE2E({ framework, mode = "short-wait", maxQuotaWaitMinutes = 0 }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `ap-b9-${framework}-${mode}-`));
  const repo = path.join(tmp, "repo");
  const binDir = path.join(tmp, "bin");
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "backlog9-test@example.invalid"]);
  git(repo, ["config", "user.name", "Backlog 9 Test"]);
  fs.writeFileSync(path.join(repo, "README.md"), "initial\n");
  fs.writeFileSync(path.join(repo, ".quota-test-mode"), mode);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);

  if (framework === "speckit") {
    makeSpecKitWorkflowOnly(repo);
  }

  fs.writeFileSync(path.join(binDir, "agy"), makeFakeAgyForQuotaWait());
  fs.chmodSync(path.join(binDir, "agy"), 0o755);

  const agyNormal = {
    adapter: "antigravity",
    model: "gemini-4-hydrogen-medium",
    reasoning: "medium",
    variant: "",
    resume: false,
    model_source: "default",
    model_verified_at: null,
    capabilities_verified_at: null,
  };
  const implRole = {
    adapter: "antigravity",
    model: "gemini-4-neon-medium",
    reasoning: "medium",
    variant: "",
    resume: false,
    model_source: "default",
    model_verified_at: null,
    capabilities_verified_at: null,
    fallbacks: [
      { adapter: "antigravity", model: "gemini-helium-medium", reasoning: "medium", variant: "" },
    ],
  };

  const planReviewerRole = mode === "pre-exhausted"
    ? {
        adapter: "antigravity",
        model: "gemini-4-neon-medium",
        reasoning: "medium",
        variant: "",
        resume: false,
        model_source: "default",
        model_verified_at: null,
        capabilities_verified_at: null,
        fallbacks: [
          { adapter: "antigravity", model: "gemini-helium-medium", reasoning: "medium", variant: "" },
          { adapter: "antigravity", model: "gemini-4-hydrogen-medium", reasoning: "medium", variant: "" },
        ],
      }
    : agyNormal;

  const config = {
    schema_version: "3.0",
    project: { repo: ".", planning_framework: framework, state_file: ".autopilot/state.json", runs_dir: ".autopilot/runs" },
    roles: {
      planner: agyNormal,
      plan_reviewer: planReviewerRole,
      implementer: implRole,
      code_reviewer: agyNormal,
      verifier: agyNormal,
    },
    workflow: {
      specReview: false,
      planReview: true,
      analysisAfterTasks: false,
      implementationReview: true,
      finalReview: false,
      autoApproveSpec: false,
      autoApprovePlan: false,
      parallelIndependentTasks: false,
      gsdPlanningReview: false,
      standaloneSpec: false,
      relaySafety: { block_git_commit_push: true, verify_read_only_by_snapshot: true, capture_touched_files: true, persist_role_sessions: true },
    },
    gates: { commands: [], env_allowlist: [], require_reviewer: true, network_isolation: true },
    policy: {
      max_plan_revisions: 3,
      retry_delay_ms: 0,
      max_quota_wait_minutes: maxQuotaWaitMinutes,
      checkpoint_after_task: true,
      checkpoint_after_phase: true,
      require_human_commit: true,
      fail_closed_on_relay_violation: true,
      free_model_auto_fallback: false,
      failure_budgets: {
        implementationFailureBudget: 3,
        verificationFailureBudget: 3,
        adapterRetryBudget: 3,
        infrastructureRetryBudget: 2,
      },
    },
    safety: { allow_git_commit: false, allow_git_push: false, allow_destructive_operations: false },
    planning: {
      speckit: { workflow_file: ".specify/workflows/speckit/workflow.yml", task_candidates: [".specify/tasks.md", "specs/*/tasks.md", "specs/*/tasks/*.md"] },
      gsd: { phase_root: ".planning/phases", run_plan_verify: false, run_state_validate: false, write_summary_artifacts: true, write_verification_artifacts: true, write_uat_artifact: true, use_gsd_tools_when_available: false, parallelization: { enabled: false, plan_level: false, task_level: false, max_concurrent_agents: 1, min_plans_for_parallel: 99 }, planning_review: { enabled: false, review_after_each_stage: true, stages: ["discuss", "research", "plan", "plan-check"], max_revisions: 3, read_only_reviewer: true } },
    },
    capabilities: { project_defaults: [], role_requirements: {}, safety_denied: [], legacy_text_inference: false, verification: { browser: "native", require_browser: "when-task-requires" } },
  };

  fs.mkdirSync(path.join(repo, ".autopilot"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify(config, null, 2));
  return { tmp, repo, binDir };
}

function runAutopilot(repo, binDir, args, timeoutMs = 180000) {
  const base = withoutOuterGitGuard({ ...process.env });
  const env = { ...base, PATH: `${binDir}:${base.PATH || ""}` };
  return spawnSync(process.execPath, [path.join(skillRoot, "scripts", "autopilot.mjs"), ...args, "--repo", repo], {
    cwd: repo,
    encoding: "utf8",
    env,
    timeout: timeoutMs,
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  });
}

function readAllRunResults(root) {
  const results = [];
  (function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "result.json") results.push(JSON.parse(fs.readFileSync(full, "utf8")));
    }
  })(root);
  return results.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

function findMissionDir(repo) {
  const missionsRoot = path.join(repo, ".autopilot", "missions");
  for (const name of fs.readdirSync(missionsRoot)) {
    if (name === "planning") continue;
    return path.join(missionsRoot, name);
  }
  return null;
}

function readWatchEvents(missionDir) {
  const file = path.join(missionDir, "watch-events.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

// 8a. Post-run E2E in BOTH standalone AND SpecKit
for (const framework of ["standalone", "speckit"]) {
  const env = setupE2E({ framework, mode: "short-wait", maxQuotaWaitMinutes: 0 });
  try {
    const run = runAutopilot(env.repo, env.binDir, ["run", "update README"]);
    check(`8a (${framework}): mission completes (exit 0) after waiting for earliest reset (~1s fallback)`,
      run.status === 0,
      { status: run.status, stdout: (run.stdout || "").slice(-1200), stderr: (run.stderr || "").slice(-1200) });

    const results = readAllRunResults(path.join(env.repo, ".autopilot"));
    const implRuns = results.filter((r) => r.role === "implementer");
    check(`8b (${framework}): primary (5s) -> fallback (1s) -> wait -> fallback completes (3 implementer runs)`,
      implRuns.length === 3 &&
      implRuns[0].model === "gemini-4-neon-medium" &&
      implRuns[0].failure?.class === "RATE_LIMITED" &&
      implRuns[1].model === "gemini-helium-medium" &&
      implRuns[1].failure?.class === "RATE_LIMITED" &&
      implRuns[2].model === "gemini-helium-medium" &&
      implRuns[2].status === "completed",
      implRuns.map((r) => ({ model: r.model, status: r.status, failure: r.failure?.class })));

    const state = JSON.parse(fs.readFileSync(path.join(env.repo, ".autopilot", "state.json"), "utf8"));
    check(`8c (${framework}): no failure budget spent and state.rateLimitWait cleaned up`,
      Object.keys(state.failureBudgets || {}).length === 0 &&
      state.rateLimitWait === undefined &&
      state.phase === "complete",
      { phase: state.phase, failureBudgets: state.failureBudgets, rateLimitWait: state.rateLimitWait });

    const missionDir = findMissionDir(env.repo);
    const events = missionDir ? readWatchEvents(missionDir) : [];
    const quotaEvent = events.find((e) => e.type === "quota_wait");
    check(`8d (${framework}): watch-events.jsonl records quota_wait with WAITING FOR QUOTA RESET and earliest fallback`,
      Boolean(quotaEvent) &&
      quotaEvent.role === "implementer" &&
      quotaEvent.adapter === "antigravity" &&
      quotaEvent.model === "gemini-helium-medium" &&
      Boolean(quotaEvent.resumeAt) &&
      Number.isFinite(quotaEvent.waitMs) &&
      String(quotaEvent.message || "").includes("WAITING FOR QUOTA RESET"),
      quotaEvent);

    const watchReport = missionDir && fs.existsSync(path.join(missionDir, "WATCH-REPORT.md"))
      ? fs.readFileSync(path.join(missionDir, "WATCH-REPORT.md"), "utf8")
      : "";
    check(`8e (${framework}): WATCH-REPORT.md records WAITING FOR QUOTA RESET`,
      watchReport.includes("WAITING FOR QUOTA RESET") && watchReport.includes("antigravity/gemini-helium-medium"),
      watchReport.slice(0, 1500));
  } finally {
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
}

// 8b. Pre-run exhausted E2E (standalone): plan_reviewer exhausts both neon (5s) and
// helium (2s) before succeeding on hydrogen; when implementer starts with [neon, helium],
// pre-run exhausted check waits ~2s and runs implementer directly on helium without wasting a run on neon.
{
  const env = setupE2E({ framework: "standalone", mode: "pre-exhausted", maxQuotaWaitMinutes: 0 });
  try {
    const run = runAutopilot(env.repo, env.binDir, ["run", "update README"]);
    check("8f (pre-run exhausted): mission completes (exit 0) without running exhausted primary",
      run.status === 0,
      { status: run.status, stdout: (run.stdout || "").slice(-1200), stderr: (run.stderr || "").slice(-1200) });

    const results = readAllRunResults(path.join(env.repo, ".autopilot"));
    const implRuns = results.filter((r) => r.role === "implementer");
    check("8g (pre-run exhausted): only 1 implementer run executed directly on earliest-resetting fallback",
      implRuns.length === 1 &&
      implRuns[0].model === "gemini-helium-medium" &&
      implRuns[0].status === "completed",
      implRuns.map((r) => ({ model: r.model, status: r.status })));

    const missionDir = findMissionDir(env.repo);
    const events = missionDir ? readWatchEvents(missionDir) : [];
    check("8h (pre-run exhausted): quota_wait event recorded for implementer pre-run wait",
      events.some((e) => e.type === "quota_wait" && e.role === "implementer" && e.model === "gemini-helium-medium"),
      events);
  } finally {
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
}

// 8c. max_quota_wait_minutes cap exceeded E2E (standalone) -> escalates immediately with duration & cap
{
  const env = setupE2E({ framework: "standalone", mode: "cap-exceeded", maxQuotaWaitMinutes: 30 });
  try {
    const startMs = Date.now();
    const run = runAutopilot(env.repo, env.binDir, ["run", "update README"]);
    const elapsedMs = Date.now() - startMs;
    const combined = `${run.stdout || ""}\n${run.stderr || ""}`;
    check("8i (cap exceeded): escalates immediately (<15s) naming wait duration and max_quota_wait_minutes",
      run.status !== 0 &&
      elapsedMs < 15000 &&
      combined.includes("policy.max_quota_wait_minutes (30m)") &&
      /2h|120m/.test(combined),
      { status: run.status, elapsedMs, combined: combined.slice(-1200) });
  } finally {
    fs.rmSync(env.tmp, { recursive: true, force: true });
  }
}

console.log("");
if (failed > 0) {
  console.error(`${failed} checks failed, ${passed} passed.`);
  process.exit(1);
}
console.log(`All ${passed} checks passed.`);
