#!/usr/bin/env node
// Backlog P13 (unrecognized Claude model name) + P14 part 2 (CLI path/version
// difference warns, never fails; mismatch flag uses the #12 normalisation).
// Fake probes / fake CLIs only; no real API calls.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {checkClaudeModelName, suggestClaudeModel, evaluateClaudeModel, probeClaudeModel, claudeCliDifferenceWarning} from "./claude-model-check.mjs";
import {preflightPrimaryModels, primaryModelPreflightMessage} from "./preflight.mjs";
import {validateRoleSelection} from "./config-validation.mjs";
import {adapterDriver} from "./adapter-drivers.mjs";
import {classifyObservedFailure, recordFailureBudget} from "./failure-contract.mjs";
import {resolveRunModel} from "./model-extract.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const agents = JSON.parse(fs.readFileSync(path.join(root, "adapters", "agents.json"), "utf8")).adapters;
const pass = (name) => console.log(`PASS ${name}`);

// 1. Names: aliases, [1m], documented ids accepted; display name refused with hint.
for (const ok of ["opus", "sonnet[1m]", "haiku", "default", "Opus"]) assert.equal(checkClaudeModelName(ok).kind, "ok", ok);
pass("aliases, [1m] and documented ids accepted");
{
  const r = checkClaudeModelName("Opus 5.5");
  assert.equal(r.kind, "unknown");
  assert.equal(r.suggestion, "claude-opus-5-5");
  assert.match(r.hint, /claude-opus-5-5/);
  assert.match(r.hint, /sonnet\[1m\]/);
  assert.match(r.hint, /\.autopilot\/config\.json/);
  assert.equal(suggestClaudeModel("totally wrong name"), null);
  assert.equal(checkClaudeModelName("gpt-5").kind, "unknown");
  pass("display name 'Opus 5.5' refused with mapped hint and valid list");
}
assert.equal(checkClaudeModelName("claude-opus-5-5").kind, "full_id_unlisted");
assert.equal(checkClaudeModelName("claude-sonnet-5-5[1m]").kind, "full_id_unlisted");
pass("full ids recognised as full ids (probe path)");

// 2. Probe paths via preflightPrimaryModels (roles, fallbacks, escalation_model).
const claudeAdapter = agents.claude;
const noDiscover = async () => { throw new Error("claude must not be live-listed"); };
{
  let probes = 0;
  const res = await preflightPrimaryModels({
    config: {roles: {planner: {adapter: "claude", model: "sonnet[1m]"}}},
    agents, discover: noDiscover, probeClaude: () => { probes += 1; return {status: "ok"}; },
  });
  assert.equal(res.ok, true); assert.equal(probes, 0);
  pass("alias passes preflight without a probe");
}
{
  const res = await preflightPrimaryModels({
    config: {roles: {plan_reviewer: {adapter: "claude", model: "Opus 5.5",
      fallbacks: [{adapter: "claude", model: "Sonnet 5"}]},
      implementer: {adapter: "claude", model: "opus", escalation_model: {adapter: "claude", model: "Fable Pro"}}}},
    agents, discover: noDiscover, probeClaude: () => ({status: "ok"}),
  });
  assert.equal(res.ok, false);
  assert.equal(res.problems.length, 3);
  const msg = primaryModelPreflightMessage(res, agents);
  assert.match(msg, /'Opus 5\.5' is not a Claude model name/);
  assert.match(msg, /fallbacks/); assert.match(msg, /escalation_model/);
  pass("unknown names refused in role, fallback and escalation_model");
}
{
  const res = await preflightPrimaryModels({
    config: {roles: {planner: {adapter: "claude", model: "claude-opus-5-5"}}},
    agents, discover: noDiscover, probeClaude: () => ({status: "ok"}),
  });
  assert.equal(res.ok, true);
  assert.match(res.warnings.join("\n"), /documented model list looks outdated/);
  pass("full id: probe OK -> outdated-list warning, continues");
}
{
  const res = await preflightPrimaryModels({
    config: {roles: {planner: {adapter: "claude", model: "claude-opus-9-9"}}},
    agents, discover: noDiscover, probeClaude: () => ({status: "not_found", reason: "unrecognized_model"}),
  });
  assert.equal(res.ok, false);
  assert.match(primaryModelPreflightMessage(res, agents), /unrecognized_model/);
  pass("full id: probe refused -> preflight error");
}
{
  const res = await preflightPrimaryModels({
    config: {roles: {planner: {adapter: "claude", model: "claude-opus-5-5"}}},
    agents, discover: noDiscover, probeClaude: () => ({status: "inconclusive", reason: "timeout"}),
  });
  assert.equal(res.ok, true);
  assert.match(res.warnings.join("\n"), /inconclusive/);
  pass("full id: inconclusive probe warns, does not stop");
}

// 3. Config save validation.
{
  const bad = await validateRoleSelection({roleName: "plan_reviewer", role: {adapter: "claude", model: "Opus 5.5"}, adapter: claudeAdapter, agents, probeClaude: () => ({status: "ok"})});
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.some(e => /did you mean 'claude-opus-5-5'/.test(e)), bad.errors.join("|"));
  const good = await validateRoleSelection({roleName: "plan_reviewer", role: {adapter: "claude", model: "opus[1m]"}, adapter: claudeAdapter, agents, probeClaude: () => ({status: "ok"})});
  assert.equal(good.valid, true, good.errors.join("|"));
  const full = await validateRoleSelection({roleName: "plan_reviewer", role: {adapter: "claude", model: "claude-opus-5-5"}, adapter: claudeAdapter, agents, probeClaude: () => ({status: "ok"})});
  assert.equal(full.valid, true, full.errors.join("|"));
  assert.ok(full.warnings.some(w => /looks outdated/.test(w)));
  pass("config save validation: refuses display name, accepts alias and probed full id");
}

// 4. Real probe against a fake CLI (unrecognized_model on stdout, exit 0).
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-p13-"));
  try {
    const fake = path.join(dir, "fake-claude");
    fs.writeFileSync(fake, `#!/bin/sh\ncase "$*" in *bad*) echo '{"type":"result","is_error":true,"result":"[claude-code:unrecognized_model]"}';; *) echo '{"type":"result","result":"OK"}';; esac\nexit 0\n`, {mode: 0o755});
    assert.equal(probeClaudeModel({binary: fake}, "claude-bad-1-1").status, "not_found");
    assert.equal(probeClaudeModel({binary: fake}, "claude-opus-5-5").status, "ok");
    const ev = await evaluateClaudeModel({label: "x", adapter: {binary: fake}, model: "claude-bad-1-1"});
    assert.ok(ev.error);
    pass("probe maps fake-CLI unrecognized_model to not_found, else ok");

    // 6. CLI path/version difference warns, never throws/fails.
    const w = claudeCliDifferenceWarning({roleBinary: "/usr/local/bin/claude", operatorBinary: "/home/u/.local/bin/claude", versionOf: (b) => (b.includes("local/bin/claude") && b.startsWith("/home") ? "2.1.284" : "2.1.251")});
    assert.match(w, /\/usr\/local\/bin\/claude, 2\.1\.251/);
    assert.match(w, /\/home\/u\/\.local\/bin\/claude, 2\.1\.284/);
    assert.equal(claudeCliDifferenceWarning({roleBinary: "/a/claude", operatorBinary: "/a/claude"}), null);
    assert.equal(claudeCliDifferenceWarning({roleBinary: "/a/claude", operatorBinary: "/b/claude", versionOf: () => "2.1.284"}), null);
    assert.equal(claudeCliDifferenceWarning({roleBinary: "/a/claude", operatorBinary: null}), null);
    pass("CLI path/version difference yields a warning string only; same path or version is silent");
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
}

// 5. unrecognized_model result is a non-retryable config failure.
{
  const event = {type: "result", subtype: "success", is_error: true, terminal_reason: "api_error", result: "[claude-code:unrecognized_model] Opus 5.5", usage: {input_tokens: 0, output_tokens: 0}};
  const evidence = adapterDriver("claude").observe([event], {});
  const failure = classifyObservedFailure({exitCode: 0, stdout: "", stderr: "", startError: null, timedOut: false, driverless: false, evidence});
  assert.equal(failure?.class, "INVOCATION_MISMATCH");
  assert.equal(failure.retryable, false);
  assert.ok(failure.evidence.some(e => /config\.json/.test(e.message || "")));
  const state = {};
  const budget = recordFailureBudget(state, {}, failure, "role:x");
  assert.equal(budget.allowed, false); assert.equal(budget.used, 0);
  assert.equal(Object.keys(state.failureBudgets || {}).length, 0);
  const prose = [{type: "result", is_error: false, result: "the docs mention [claude-code:unrecognized_model]"}];
  assert.equal(adapterDriver("claude").observe(prose, {}).filter(o => o.type === "invalid_model").length, 0);
  pass("unrecognized_model => INVOCATION_MISMATCH, non-retryable, no adapter budget spent");
}

// 7. Mismatch flag keeps #12 normalisation and stays a flag.
{
  const events = [{type: "system", subtype: "init", model: "claude-opus-5-5"}];
  assert.equal(resolveRunModel("claude", events, "opus").modelMismatch, false);
  assert.equal(resolveRunModel("claude", events, "claude-opus-5-5").modelMismatch, false);
  assert.equal(resolveRunModel("claude", events, "haiku").modelMismatch, true);
  pass("modelMismatch: alias/full id match, different family flagged (warning only)");
}
