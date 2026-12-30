#!/usr/bin/env node
// Backlog #6:
// (a) preflight failure before mission opens must not say "escalated as
//     unexpected_error" or "run `ap run` to resume"; when a request was given,
//     it prints: Nothing was started. Fix the cause, then run the same request again: ap run "<request>"
// (b) runDetached refuses a bare `ap run --detach` (no request, no --mission)
//     at once when state.phase is complete or cancelled (same text as noOpenTaskMessage),
//     without creating a unit or appending to the old mission's log.
// (c) bare `ap run` on complete/cancelled fails open-work check before preflight.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  makeFixtureRepo,
  makeFixtureBin,
  writeConfig,
  withoutOuterGitGuard,
  skillRoot,
  cleanup,
} from "./test-fixtures/workflow-order-harness.mjs";

const require = createRequire(import.meta.url);
const { runDetached } = require("../bin/ap.cjs");

const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), "ap-emptybin-b6-"));
process.on("exit", () => {
  try { fs.rmSync(emptyBin, { recursive: true, force: true }); } catch {}
});

function runAutopilotMissingCli(repoDir, args = []) {
  const base = withoutOuterGitGuard(process.env);
  return spawnSync(
    process.execPath,
    [path.join(skillRoot, "scripts", "autopilot.mjs"), "run", ...args, "--repo", repoDir],
    {
      cwd: repoDir,
      encoding: "utf8",
      timeout: 50000,
      env: { ...base, PATH: `${emptyBin}${path.delimiter}${base.PATH || ""}` },
    }
  );
}

// 1. Preflight failure on a new request prints "Nothing was started..." without escalation wording
{
  const repo = makeFixtureRepo("b6-preflight-msg");
  const binDir = makeFixtureBin("b6-preflight-msg");
  try {
    writeConfig(repo, { planningFramework: "standalone", gatesCommands: ["true"] });
    fs.rmSync(path.join(binDir, "cursor-agent"), { force: true });
    fs.rmSync(path.join(binDir, "cursor-agent.cmd"), { force: true });

    const sp = path.join(repo, ".autopilot", "state.json");
    fs.mkdirSync(path.dirname(sp), { recursive: true });
    const completedState = {
      version: 1,
      phase: "complete",
      step: "complete",
      mission: "016-implement-sprint-22",
      planningRequest: "old finished request",
    };
    fs.writeFileSync(sp, JSON.stringify(completedState, null, 2));
    const beforeBytes = fs.readFileSync(sp);

    const res = runAutopilotMissingCli(repo, ["implement sprint 23"]);
    const out = `${res.stdout || ""}\n${res.stderr || ""}`;
    assert.notEqual(res.status, 0, "preflight failure must exit non-zero");
    assert.ok(!out.includes("escalated as unexpected_error"), `must not claim escalation:\n${out}`);
    assert.ok(!out.includes("run `ap run` to resume"), `must not advise bare ap run to resume:\n${out}`);
    assert.ok(
      out.includes('Nothing was started. Fix the cause, then run the same request again: ap run "implement sprint 23"'),
      `expected exact retry hint:\n${out}`
    );
    assert.equal(Buffer.compare(beforeBytes, fs.readFileSync(sp)), 0, "completed state must stay untouched");
    console.log("PASS 1: preflight failure on new request prints Nothing was started + exact request");

    // 2. Bare `ap run` (no request) on complete/cancelled fails open-work check BEFORE preflight
    for (const phase of ["complete", "cancelled"]) {
      fs.writeFileSync(sp, JSON.stringify({ ...completedState, phase }, null, 2));
      const bareRes = runAutopilotMissingCli(repo, []);
      const bareOut = `${bareRes.stdout || ""}\n${bareRes.stderr || ""}`;
      assert.notEqual(bareRes.status, 0);
      assert.ok(
        bareOut.includes("No open task to continue and no feature description provided. Run `ap run <description>` or use `--mission <name>`."),
        `${phase}: expected noOpenTaskMessage before preflight:\n${bareOut}`
      );
      assert.ok(!bareOut.includes("Preflight failed"), `${phase}: must refuse before preflight:\n${bareOut}`);
    }
    console.log("PASS 2: bare ap run on complete/cancelled refuses before preflight");
  } finally {
    cleanup(repo, binDir);
  }
}

// 3. runDetached refuses bare run on complete/cancelled without creating unit or old-mission log
{
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ap-detached-b6-"));
  try {
    const apDir = path.join(repo, ".autopilot");
    const oldLog = path.join(apDir, "missions", "016-implement-sprint-22", "orchestrator.log");
    fs.mkdirSync(apDir, { recursive: true });

    const captureErr = (fn) => {
      const origErr = console.error;
      let errText = "";
      console.error = (...args) => { errText += args.join(" ") + "\n"; };
      let code;
      try { code = fn(); } finally { console.error = origErr; }
      return { code, errText };
    };

    for (const phase of ["complete", "completed", "cancelled"]) {
      fs.writeFileSync(
        path.join(apDir, "state.json"),
        JSON.stringify({ phase, mission: "016-implement-sprint-22" }, null, 2)
      );
      const calls = [];
      const spawner = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { pid: 99, unref() {} }; };
      const { code, errText } = captureErr(() =>
        runDetached(["--detach", "--repo", repo], { spawner, useSystemd: true })
      );
      assert.equal(code, 2, `${phase}: runDetached must return 2`);
      assert.equal(calls.length, 0, `${phase}: must not spawn unit`);
      assert.equal(fs.existsSync(oldLog), false, `${phase}: must not create old mission log`);
      assert.ok(
        errText.includes("No open task to continue and no feature description provided. Run `ap run <description>` or use `--mission <name>`."),
        `${phase}: expected noOpenTaskMessage, got:\n${errText}`
      );
    }

    // With an active phase, bare `ap run --detach` still resumes the open mission
    fs.writeFileSync(
      path.join(apDir, "state.json"),
      JSON.stringify({ phase: "implementing", mission: "017-active" }, null, 2)
    );
    const activeCalls = [];
    const activeCode = runDetached(["--detach", "--repo", repo], {
      spawner: (cmd, args, opts) => { activeCalls.push({ cmd, args, opts }); return { pid: 100, unref() {} }; },
      spawnSync: () => ({ status: 3 }),
      useSystemd: true,
    });
    assert.equal(activeCode, 0);
    assert.equal(activeCalls.length, 1);
    assert.equal(activeCalls[0].args[activeCalls[0].args.indexOf("--unit") + 1], "ap-017-active");
    console.log("PASS 3: runDetached refuses bare run on complete/cancelled and allows open mission resume");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}
