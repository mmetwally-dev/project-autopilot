#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import {adapterDriver} from "./adapter-drivers.mjs";
import {extractExhaustedUntilIso, markExhausted, isExhausted, pruneExhausted, stampStickyFallback, staleStickyFallback, clearRoleFallback, decideRoleFallback, resolveEffectiveRoleModel, canonicalModelId} from "./role-fallback.mjs";

const primary = {adapter: "antigravity", model: "gemini-4-hydrogen-medium"};
const fallback = {adapter: "codex", model: "gpt-6.1-terra"};
const roleConfig = {...primary, fallbacks: [fallback]};
const hit = new Date(2026, 11, 12, 3, 56, 0).getTime();
const evidence = [{message: "Individual quota reached … Resets in 20h55m25s"}];
const until = extractExhaustedUntilIso(evidence, hit);
assert.equal(until, new Date(hit + (20 * 3600 + 55 * 60 + 25) * 1000).toISOString());
assert.equal(extractExhaustedUntilIso([{event: {type: "result", error: evidence[0].message}}], hit), until);
const exhausted = markExhausted({}, primary, "implementer", new Date(hit).toISOString(), {until});
const sticky = stampStickyFallback(fallback, roleConfig, new Date(hit).toISOString(), {until});
assert.equal(exhausted["antigravity/gemini-4-hydrogen-medium"].until, until);
assert.equal(sticky.until, until);
const before = Date.parse(until) - 1;
assert.equal(isExhausted(exhausted, primary, {}, before), true);
assert.equal(Object.keys(pruneExhausted(exhausted, {}, before)).length, 1);
assert.equal(staleStickyFallback({role: "implementer", roleConfig, activeModel: sticky, nowMs: before}), null);
assert.equal(isExhausted(exhausted, primary, {}, Date.parse(until)), false);
assert.equal(Object.keys(pruneExhausted(exhausted, {}, Date.parse(until))).length, 0);
assert.equal(staleStickyFallback({role: "implementer", roleConfig, activeModel: sticky, nowMs: Date.parse(until)}).why, "age");
assert.deepEqual(clearRoleFallback({implementer: sticky}, "implementer"), {});
const noReset = stampStickyFallback(fallback, roleConfig, new Date(hit).toISOString());
assert.equal(staleStickyFallback({role: "implementer", roleConfig, activeModel: noReset, nowMs: hit + 59 * 60000}), null);
assert.equal(staleStickyFallback({role: "implementer", roleConfig, activeModel: noReset, nowMs: hit + 60 * 60000}).why, "age");
const codexHit = new Date(2026, 11, 12, 6, 0).getTime();
assert.equal(extractExhaustedUntilIso([{message: "try again at 5:30 AM"}], codexHit), new Date(2026, 11, 13, 5, 30).toISOString());
assert.equal(extractExhaustedUntilIso([{message: "Resets in 20h55m"}], hit), new Date(hit + (20 * 3600 + 55 * 60) * 1000).toISOString());
console.log("PASS backlog 8 fallback reset time");

// Run the real RATE_LIMITED state-writing block from runRelay with a fixed clock.
const agyEvidence = {"type":"rate_limited","source":"cli_event","reason":"agy_result_error_rate_limit","event":{"event":"result","result":{"conversation_id":"x","status":"ERROR","response":"","error":"Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 18h10m18s.","num_turns":1}}};
const expected = new Date(hit + (18 * 3600 + 10 * 60 + 18) * 1000).toISOString();
assert.equal(extractExhaustedUntilIso([agyEvidence], hit), expected);
for (const item of [{event: {result: {message: agyEvidence.event.result.error}}}, {event: {message: agyEvidence.event.result.error}}]) {
  assert.equal(extractExhaustedUntilIso([item], hit), expected);
}
const codexEvent = {type: "turn.failed", error: {message: "You've hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 4:47 AM."}};
const codexEvidence = adapterDriver("codex").observe([codexEvent], {}).find(item => item.type === "rate_limited");
assert.equal(codexEvidence.reason, "codex_usage_limit");
assert.equal(extractExhaustedUntilIso([codexEvidence]), codexEvidence.retryAt);

const source = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
assert.ok(source.includes('const evidence=Array.isArray(result.failure.evidence)?result.failure.evidence:[];'), "live path reads failure evidence");
const start = source.indexOf('        const nowMs = Date.now();', source.indexOf('// Backlog #18: record the RATE_LIMITED model mission-wide'));
const end = source.indexOf('          // Backlog #6(b):', start);
assert.ok(start > 0 && end > start, "find the live rate-limit state-writing block");
const block = source.slice(start, end);
const runBlock = new (Object.getPrototypeOf(async function(){}).constructor)("ctx", `with (ctx) { ${block} } }`);
const state = {};
const result = {failure: {class: "RATE_LIMITED", evidence: [agyEvidence]}};
const context = {
  Date: class extends Date { static now() { return hit; } },
  now: () => new Date(hit).toISOString(), result, evidence: result.failure.evidence,
  s: state, from: primary, rawRole: roleConfig, roleName: "implementer",
  c: {roles: {implementer: roleConfig}, policy: {}, freeModelAutoFallback: false},
  freeQuotaExhausted: false, agyInvalidModel: false, AGY_INVALID_MODEL_REASON: "agy_invalid_model_selection",
  FREE_QUOTA_REASON: "free_quota", extractExhaustedUntilIso, markExhausted, decideRoleFallback,
  markTriedFreeModel: value => value, extendFallbackWithFree: async ({decision}) => decision,
  agents: {}, discoverModelCatalog: () => [], canonicalModelId, stampStickyFallback,
  __permanentFailedKeys: new Set(), balanceExhausted: false,
};
await runBlock(context);
assert.equal(state.exhaustedModels["antigravity/gemini-4-hydrogen-medium"].until, expected);
assert.equal(state.activeRoleModels.implementer.until, expected);
const later = hit + 61 * 60000;
const stale = staleStickyFallback({role: "implementer", roleConfig, activeModel: state.activeRoleModels.implementer, nowMs: later});
assert.equal(stale, null, "no retrying primary after 60 minutes before the reset");
assert.deepEqual(resolveEffectiveRoleModel(roleConfig, state.activeRoleModels.implementer), fallback);
console.log("PASS real rate-limit evidence and live state-writing block");
