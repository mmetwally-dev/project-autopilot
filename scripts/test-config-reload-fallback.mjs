#!/usr/bin/env node
// Backlog #8: live config reload re-resolves an active sticky fallback against
// the new primary + fallback chain while preserving exhaustedModels.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  markExhausted,
  stampStickyFallback,
  reResolveStickyFallbacksOnConfigReload,
} from "./role-fallback.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name}: ${err?.message || err}`);
    failed += 1;
  }
}

const nowIso = "2026-12-09T13:00:00.000Z";
const nowMs = Date.parse(nowIso);
const policy = { fallback_retry_primary_minutes: 60 };

const primaryDeepSeek = { adapter: "opencode", model: "deepseek/deepseek-chat" };
const fbGemini = { adapter: "antigravity", model: "gemini-4-hydrogen-medium" };
const fbCodex = { adapter: "codex", model: "gpt-6.1-terra" };

// 1. Reordering fallbacks puts non-exhausted codex ahead of sticky gemini; exhausted DeepSeek stays exhausted
check("reordering fallbacks switches active sticky model to first non-exhausted entry and keeps exhaustedModels", () => {
  const oldRoles = {
    implementer: { ...primaryDeepSeek, fallbacks: [fbGemini, fbCodex] },
  };
  const newRoles = {
    implementer: { ...primaryDeepSeek, fallbacks: [fbCodex, fbGemini] },
  };
  const exhausted = markExhausted({}, primaryDeepSeek, "implementer", nowIso, { until: "2026-12-10T03:44:00.000Z" });
  const active = {
    implementer: stampStickyFallback(fbGemini, oldRoles.implementer, nowIso, {
      reason: "RATE_LIMITED",
      until: "2026-12-10T03:44:00.000Z",
    }),
  };

  const res = reResolveStickyFallbacksOnConfigReload({
    oldRoles,
    newRoles,
    activeRoleModels: active,
    exhaustedModels: exhausted,
    policy,
    nowMs,
    nowIso,
  });

  assert.equal(res.changes.length, 1);
  assert.equal(res.changes[0].role, "implementer");
  assert.equal(res.changes[0].cleared, false);
  assert.equal(
    res.changes[0].logLine,
    "fallback re-resolved after config reload: antigravity/gemini-4-hydrogen-medium → codex/gpt-6.1-terra",
  );
  assert.equal(res.activeRoleModels.implementer.adapter, "codex");
  assert.equal(res.activeRoleModels.implementer.model, "gpt-6.1-terra");
  // Exhausted map untouched
  assert.ok(exhausted["opencode/deepseek/deepseek-chat"]);
});

// 2. Skips exhausted entries in the new fallback chain
check("skips exhausted entries in the new chain and picks next non-exhausted fallback", () => {
  const oldRoles = {
    implementer: { ...primaryDeepSeek, fallbacks: [fbGemini] },
  };
  const fbClaude = { adapter: "claude", model: "sonnet" };
  const newRoles = {
    implementer: { ...primaryDeepSeek, fallbacks: [fbCodex, fbClaude, fbGemini] },
  };
  let exhausted = markExhausted({}, primaryDeepSeek, "implementer", nowIso);
  exhausted = markExhausted(exhausted, fbCodex, "implementer", nowIso);
  const active = {
    implementer: stampStickyFallback(fbGemini, oldRoles.implementer, nowIso),
  };

  const res = reResolveStickyFallbacksOnConfigReload({
    oldRoles,
    newRoles,
    activeRoleModels: active,
    exhaustedModels: exhausted,
    policy,
    nowMs,
    nowIso,
  });

  assert.equal(res.changes.length, 1);
  assert.equal(res.activeRoleModels.implementer.adapter, "claude");
  assert.equal(res.activeRoleModels.implementer.model, "sonnet");
  assert.equal(
    res.changes[0].logLine,
    "fallback re-resolved after config reload: antigravity/gemini-4-hydrogen-medium → claude/sonnet",
  );
});

// 3. Primary changed to a non-exhausted model -> clears sticky entry
check("changing primary to a non-exhausted model clears the sticky entry", () => {
  const oldRoles = {
    implementer: { ...primaryDeepSeek, fallbacks: [fbGemini] },
  };
  const newRoles = {
    implementer: { ...fbCodex, fallbacks: [fbGemini] },
  };
  const exhausted = markExhausted({}, primaryDeepSeek, "implementer", nowIso);
  const active = {
    implementer: stampStickyFallback(fbGemini, oldRoles.implementer, nowIso),
  };

  const res = reResolveStickyFallbacksOnConfigReload({
    oldRoles,
    newRoles,
    activeRoleModels: active,
    exhaustedModels: exhausted,
    policy,
    nowMs,
    nowIso,
  });

  assert.equal(res.changes.length, 1);
  assert.equal(res.changes[0].cleared, true);
  assert.equal("implementer" in res.activeRoleModels, false);
  assert.equal(
    res.changes[0].logLine,
    "fallback re-resolved after config reload: antigravity/gemini-4-hydrogen-medium → codex/gpt-6.1-terra",
  );
});

// 4. Primary exhaustion expired (no longer exhausted) when fallbacks changed -> clears sticky entry
check("primary whose exhaustion expired clears the sticky entry on chain reload", () => {
  const oldRoles = {
    implementer: { ...primaryDeepSeek, fallbacks: [fbGemini] },
  };
  const newRoles = {
    implementer: { ...primaryDeepSeek, fallbacks: [fbCodex, fbGemini] },
  };
  const expiredAt = "2026-12-09T10:00:00.000Z"; // > 60 min before nowMs
  const exhausted = markExhausted({}, primaryDeepSeek, "implementer", expiredAt);
  const active = {
    implementer: stampStickyFallback(fbGemini, oldRoles.implementer, nowIso),
  };

  const res = reResolveStickyFallbacksOnConfigReload({
    oldRoles,
    newRoles,
    activeRoleModels: active,
    exhaustedModels: exhausted,
    policy,
    nowMs,
    nowIso,
  });

  assert.equal(res.changes.length, 1);
  assert.equal(res.changes[0].cleared, true);
  assert.equal("implementer" in res.activeRoleModels, false);
});

// 5. Unrelated role change does not touch sticky fallback
check("unchanged role chain makes no change and logs nothing", () => {
  const oldRoles = {
    implementer: { ...primaryDeepSeek, fallbacks: [fbGemini, fbCodex] },
    verifier: { adapter: "claude", model: "sonnet", fallbacks: [] },
  };
  const newRoles = {
    implementer: { ...primaryDeepSeek, fallbacks: [fbGemini, fbCodex] },
    verifier: { adapter: "claude", model: "opus", fallbacks: [] },
  };
  const exhausted = markExhausted({}, primaryDeepSeek, "implementer", nowIso);
  const active = {
    implementer: stampStickyFallback(fbGemini, oldRoles.implementer, nowIso),
  };

  const res = reResolveStickyFallbacksOnConfigReload({
    oldRoles,
    newRoles,
    activeRoleModels: active,
    exhaustedModels: exhausted,
    policy,
    nowMs,
    nowIso,
  });

  assert.equal(res.changes.length, 0);
  assert.equal(res.activeRoleModels.implementer.model, fbGemini.model);
});

// 6. Wiring check in autopilot.mjs
check("wiring: reloadConfigIfChanged calls reResolveStickyFallbacksOnConfigReload, saves state, logs, and runRelay passes state", () => {
  const src = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
  assert.ok(src.includes("reResolveStickyFallbacksOnConfigReload("), "autopilot.mjs must call reResolveStickyFallbacksOnConfigReload");
  assert.ok(src.includes("reloadConfigIfChanged(c, cfgPath, s);"), "runRelay must pass state to reloadConfigIfChanged");
});

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
