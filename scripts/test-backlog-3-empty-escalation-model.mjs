#!/usr/bin/env node
// Backlog #3: empty escalation_model ({}, or all fields empty) means
// "escalation off" — dropped during layout->runtime conversion, skipped by
// validators if passed raw, and never written as {} by setup / ap config.
// Half-filled entries (cli without model, or model without cli) still fail.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { isEmptyEscalationModel } from "./escalation-model.mjs";
import { DEFAULTS, toRuntimeConfig, toNewLayoutConfig } from "./config-layout.mjs";
import { validateNewConfig, validateRoleSelection } from "./config-validation.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

function makeLayout(implementerPatch = {}) {
  const layout = structuredClone(DEFAULTS);
  layout.project = { ...layout.project, planning_framework: "standalone" };
  for (const r of Object.keys(layout.roles)) {
    if (r === "free_models") continue;
    layout.roles[r] = { ...layout.roles[r], cli: "claude", model: "" };
  }
  layout.roles.implementer = { ...layout.roles.implementer, ...implementerPatch };
  return layout;
}

// 1. isEmptyEscalationModel helper
assert.equal(isEmptyEscalationModel({}), true, "{} is empty");
assert.equal(isEmptyEscalationModel({ cli: "", model: "" }), true, "{cli:'', model:''} is empty");
assert.equal(isEmptyEscalationModel({ adapter: "", model: "", reasoning: "", variant: "" }), true, "all empty strings is empty");
assert.equal(isEmptyEscalationModel(null), false, "null is not treated as {}");
assert.equal(isEmptyEscalationModel(undefined), false, "undefined is false");
assert.equal(isEmptyEscalationModel({ cli: "opencode" }), false, "cli only is not empty");
assert.equal(isEmptyEscalationModel({ model: "x" }), false, "model only is not empty");
assert.equal(isEmptyEscalationModel({ reasoning: "high" }), false, "reasoning only is not empty");
assert.equal(isEmptyEscalationModel({ unknown_key: "" }), false, "unknown key is not empty");
assert.equal(isEmptyEscalationModel({ cli: "opencode", model: "x" }), false, "valid entry is not empty");

// 2. config-layout: layout -> runtime drops empty escalation_model; keeps null & valid & half-filled
{
  const rtEmpty = toRuntimeConfig(makeLayout({ escalation_model: {} }));
  assert.equal("escalation_model" in rtEmpty.roles.implementer, false, "layout {} dropped in runtime role");

  const rtBlank = toRuntimeConfig(makeLayout({ escalation_model: { cli: "", model: "", reasoning: "", variant: "" } }));
  assert.equal("escalation_model" in rtBlank.roles.implementer, false, "layout all-blank dropped in runtime role");

  const rtNull = toRuntimeConfig(makeLayout({ escalation_model: null }));
  assert.equal(rtNull.roles.implementer.escalation_model, null, "null preserved in runtime role");

  const rtCliOnly = toRuntimeConfig(makeLayout({ escalation_model: { cli: "opencode" } }));
  assert.deepEqual(rtCliOnly.roles.implementer.escalation_model, { adapter: "opencode", model: "" });

  const rtModelOnly = toRuntimeConfig(makeLayout({ escalation_model: { model: "x" } }));
  assert.deepEqual(rtModelOnly.roles.implementer.escalation_model, { adapter: "", model: "x" });

  const valid = { cli: "claude", model: "opus", reasoning: "high" };
  const rtValid = toRuntimeConfig(makeLayout({ escalation_model: valid }));
  assert.deepEqual(rtValid.roles.implementer.escalation_model, { adapter: "claude", model: "opus", reasoning: "high" });

  // runtime -> layout omits empty escalation_model too
  const rtWithEmpty = structuredClone(rtEmpty);
  rtWithEmpty.roles.implementer.escalation_model = {};
  const backEmpty = toNewLayoutConfig(rtWithEmpty);
  assert.equal("escalation_model" in backEmpty.roles.implementer, false, "toNewLayoutConfig omits {}");

  const rtWithBlank = structuredClone(rtEmpty);
  rtWithBlank.roles.implementer.escalation_model = { adapter: "", model: "" };
  const backBlank = toNewLayoutConfig(rtWithBlank);
  assert.equal("escalation_model" in backBlank.roles.implementer, false, "toNewLayoutConfig omits {adapter:'', model:''}");

  const backNull = toNewLayoutConfig(rtNull);
  assert.equal(backNull.roles.implementer.escalation_model, null, "toNewLayoutConfig keeps null");
}

// 3. validateNewConfig & validateRoleSelection
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-b3-"));
try {
  const layoutEmpty = makeLayout({ escalation_model: {} });
  const v4Res = validateNewConfig(layoutEmpty);
  assert.equal(v4Res.valid, true, `validateNewConfig with {} should pass: ${JSON.stringify(v4Res.errors)}`);

  const bin = path.join(dir, "fake-full");
  fs.writeFileSync(bin, '#!/bin/sh\nif [ "$1" = "--help" ]; then echo "--model MODEL --effort LEVEL --variant VAR --resume-last"; else echo ok; fi\n');
  fs.chmodSync(bin, 0o755);
  const full = { binary: bin, probe: ["--help"], write: ["run"], read_only: ["plan"], model_flag: "--model", effort_flag: "--effort", variant_flag: "--variant", model_discovery: "manual" };
  const agents = { full, opencode: full };
  const base = { adapter: "full", model: "", reasoning: "", variant: "", resume: false };

  // Raw {} passed directly to validateRoleSelection passes
  const rawEmpty = await validateRoleSelection({ roleName: "implementer", role: { ...base, escalation_model: {} }, adapter: full, agents });
  assert.equal(rawEmpty.valid, true, `raw {} should pass: ${JSON.stringify(rawEmpty.errors)}`);

  // From layout {} -> toRuntimeConfig -> validateRoleSelection passes
  const rtFromEmpty = toRuntimeConfig(makeLayout({ escalation_model: {} }));
  const rtRes = await validateRoleSelection({ roleName: "implementer", role: { ...base, ...rtFromEmpty.roles.implementer }, adapter: full, agents });
  assert.equal(rtRes.valid, true, `converted {} should pass: ${JSON.stringify(rtRes.errors)}`);

  // {cli: "opencode"} without model still fails
  const rtCliOnly = toRuntimeConfig(makeLayout({ escalation_model: { cli: "opencode" } }));
  const cliOnlyRes = await validateRoleSelection({ roleName: "implementer", role: rtCliOnly.roles.implementer, adapter: full, agents });
  assert.equal(cliOnlyRes.valid, false, "{cli:'opencode'} without model must fail");
  assert.ok(cliOnlyRes.errors.some(e => /model is required/.test(e)), JSON.stringify(cliOnlyRes.errors));

  // {model: "x"} without cli still fails
  const rtModelOnly = toRuntimeConfig(makeLayout({ escalation_model: { model: "x" } }));
  const modelOnlyRes = await validateRoleSelection({ roleName: "implementer", role: rtModelOnly.roles.implementer, adapter: full, agents });
  assert.equal(modelOnlyRes.valid, false, "{model:'x'} without cli must fail");
  assert.ok(modelOnlyRes.errors.some(e => /adapter is missing or unknown/.test(e)), JSON.stringify(modelOnlyRes.errors));

  // Full valid entry still works
  const rtValid = toRuntimeConfig(makeLayout({ escalation_model: { cli: "full", model: "big", reasoning: "" } }));
  const validRes = await validateRoleSelection({ roleName: "implementer", role: rtValid.roles.implementer, adapter: full, agents });
  assert.equal(validRes.valid, true, `valid escalation_model should pass: ${JSON.stringify(validRes.errors)}`);

  // 4. setup.mjs --edit (ap config writer path) never writes {}
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, ".autopilot"), { recursive: true });
  const seeded = makeLayout({ escalation_model: {} });
  fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify(seeded, null, 2));

  const fakeBinDir = path.join(dir, "bin");
  fs.mkdirSync(fakeBinDir, { recursive: true });
  const fakeClaude = path.join(fakeBinDir, "claude");
  const realTrue = fs.existsSync("/usr/bin/true") ? "/usr/bin/true" : "/bin/true";
  fs.copyFileSync(realTrue, fakeClaude);
  fs.chmodSync(fakeClaude, 0o755);

  const setupRes = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [path.join(here, "setup.mjs"), "--edit", "--repo", repo],
      {
        env: {
          ...process.env,
          AUTOPILOT_SETUP_FORCE_INTERACTIVE: "1",
          PATH: [fakeBinDir, "/usr/bin", "/bin"].join(path.delimiter),
        },
        stdio: ["pipe", "pipe", "pipe"],
      }
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`setup.mjs --edit timed out:\n${stdout}\n${stderr}`));
    }, 15000);
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.stdin.write(["2", "5", "1", "1"].map(a => `${a}\n`).join(""));
    child.stdin.end();
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
  assert.equal(setupRes.status, 0, `setup.mjs --edit failed (${setupRes.status}):\n${setupRes.stdout}\n${setupRes.stderr}`);
  const written = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "config.json"), "utf8"));
  assert.equal("escalation_model" in written.roles.implementer, false, "setup.mjs --edit must omit empty escalation_model");

  console.log("PASS test-backlog-3-empty-escalation-model");
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
