#!/usr/bin/env node
// Backlog #4: codex model discovery paging + hidden models + missing-model probe
// + outdated CLI advice in preflightPrimaryModels and validateRoleSelection.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { discoverModelCatalog, probeCodexModel } from "./model-discovery.mjs";
import { discoverAgentContract } from "./agent-contract.mjs";
import { preflightPrimaryModels, primaryModelPreflightMessage } from "./preflight.mjs";
import { validateRoleSelection, validateConfigForSave } from "./config-validation.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const agents = JSON.parse(fs.readFileSync(path.join(root, "adapters", "agents.json"), "utf8")).adapters;

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-codex-preflight-"));
process.on("exit", () => {
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
});

function writeFakeCodex({ name, execScript = "", appServerLogic = "" }) {
  const dir = fs.mkdtempSync(path.join(tempDir, `${name}-`));
  const logFile = path.join(dir, "exec-calls.log");
  const script = path.join(dir, "fake-codex.mjs");
  fs.writeFileSync(script, `
import fs from "node:fs";
const args = process.argv.slice(2);
const logFile = ${JSON.stringify(logFile)};
if (args[0] === "--version") { process.stdout.write("codex-cli 0.166.0\\n"); process.exit(0); }
if (args[0] === "--help") { process.stdout.write("Usage: codex\\n  --model <m>\\n  --config <kv>\\n  exec resume\\n"); process.exit(0); }
if (args[0] === "app-server") {
  process.stdin.setEncoding("utf8");
  let buf = "";
  process.stdin.on("data", chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
      } else if (msg.method === "model/list") {
        ${appServerLogic}
      }
    }
  });
} else if (args[0] === "exec") {
  fs.appendFileSync(logFile, JSON.stringify(args) + "\\n");
  ${execScript}
}
`);
  let binary;
  if (process.platform === "win32") {
    binary = path.join(dir, "codex.cmd");
    fs.writeFileSync(binary, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  } else {
    binary = path.join(dir, "codex");
    fs.writeFileSync(binary, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    fs.chmodSync(binary, 0o755);
  }
  return { binary, logFile, adapter: { ...agents.codex, binary } };
}

function readExecCalls(logFile) {
  try {
    return fs.readFileSync(logFile, "utf8").split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
  } catch {
    return [];
  }
}

// 1. Pagination (nextCursor) + includeHidden handling
{
  const fake = writeFakeCodex({
    name: "paged-hidden",
    appServerLogic: `
      const includeHidden = Boolean(msg.params?.includeHidden);
      const cursor = msg.params?.cursor || null;
      if (!cursor) {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            data: [{ slug: "gpt-visible-1", displayName: "Visible 1", hidden: false, supportedReasoningEfforts: ["low", "high"] }],
            nextCursor: "page-2"
          }
        }) + "\\n");
      } else if (cursor === "page-2") {
        const data = [{ slug: "gpt-visible-2", displayName: "Visible 2", hidden: false, supportedReasoningEfforts: ["medium"] }];
        if (includeHidden) {
          data.push({ slug: "gpt-hidden-sol", displayName: "Hidden Sol", hidden: true, supportedReasoningEfforts: ["high"] });
        }
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { data, nextCursor: null }
        }) + "\\n");
      }
    `,
    execScript: `process.exit(1);`
  });

  // Setup picker (default includeHidden: false) gets visible models across all pages, without hidden models.
  const pickerCatalog = await discoverModelCatalog(fake.adapter);
  assert.deepEqual(pickerCatalog.map(m => m.id), ["gpt-visible-1", "gpt-visible-2"], "setup picker follows nextCursor and excludes hidden");

  const pickerContract = await discoverAgentContract("codex", fake.adapter);
  assert.deepEqual(pickerContract.models.items.map(m => m.id), ["gpt-visible-1", "gpt-visible-2"]);

  // Preflight and config-validation validate against includeHidden: true -> hidden model passes without probing.
  const pre = await preflightPrimaryModels({
    config: { roles: { plan_reviewer: { adapter: "codex", model: "gpt-hidden-sol" } } },
    agents: { codex: fake.adapter },
  });
  assert.equal(pre.ok, true, "hidden codex model passes preflight");
  assert.equal(readExecCalls(fake.logFile).length, 0, "hidden model found in list must not probe");

  const val = await validateRoleSelection({
    roleName: "plan_reviewer",
    role: { adapter: "codex", model: "gpt-hidden-sol", reasoning: "high" },
    adapter: fake.adapter,
    agents: { codex: fake.adapter },
  });
  assert.equal(val.valid, true, `hidden model passes validateRoleSelection: ${JSON.stringify(val)}`);
  assert.equal(readExecCalls(fake.logFile).length, 0);
  console.log("PASS 1: pagination + includeHidden validation vs visible setup picker");
}

// 2. Missing model from reported list -> probe OK -> warning "your codex CLI looks outdated" and continue
{
  const fake = writeFakeCodex({
    name: "probe-ok",
    appServerLogic: `
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { data: [{ slug: "gpt-old", displayName: "Old", supportedReasoningEfforts: ["medium"] }], nextCursor: null }
      }) + "\\n");
    `,
    execScript: `
      let inp = "";
      process.stdin.on("data", d => { inp += d; });
      process.stdin.on("end", () => {
        process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");
        process.exit(0);
      });
    `
  });

  const pre = await preflightPrimaryModels({
    config: {
      roles: {
        planner: { adapter: "codex", model: "gpt-6.2-sol" },
        plan_reviewer: { adapter: "codex", model: "gpt-6.2-sol" },
      }
    },
    agents: { codex: fake.adapter },
  });
  assert.equal(pre.ok, true, "probe OK allows mission to continue");
  assert.equal(pre.problems.length, 0);
  assert.equal(pre.warnings.length, 2);
  assert.ok(pre.warnings.every(w => w.includes("your codex CLI looks outdated")), pre.warnings);
  assert.equal(readExecCalls(fake.logFile).length, 1, "same missing codex model across two roles is probed once");

  const val = await validateConfigForSave({
    roles: {
      planner: { adapter: "codex", model: "gpt-6.2-sol" },
      plan_reviewer: { adapter: "codex", model: "gpt-6.2-sol" },
      implementer: { adapter: "codex", model: "gpt-old" },
      code_reviewer: { adapter: "codex", model: "gpt-old" },
      verifier: { adapter: "codex", model: "gpt-old" },
    },
    agents: { codex: fake.adapter },
  });
  assert.equal(val.valid, true, `validateConfigForSave keeps probe-OK model valid: ${JSON.stringify(val)}`);
  assert.ok(val.warnings.some(w => w.includes("your codex CLI looks outdated")), val.warnings);
  assert.equal(readExecCalls(fake.logFile).length, 2, "validateConfigForSave probes unique missing model once");
  console.log("PASS 2: missing model probe OK -> outdated warning + continue (preflight + config-validation)");
}

// 3. Missing model from reported list -> probe fails (model not found) -> keep error + codex --version advice
{
  const fake = writeFakeCodex({
    name: "probe-fail",
    appServerLogic: `
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { data: [{ slug: "gpt-old", displayName: "Old", supportedReasoningEfforts: ["medium"] }], nextCursor: null }
      }) + "\\n");
    `,
    execScript: `
      process.stdout.write(JSON.stringify({ type: "turn.failed", error: { message: "model 'nonexistent-model' not found" } }) + "\\n");
      process.exit(1);
    `
  });

  const pre = await preflightPrimaryModels({
    config: { roles: { plan_reviewer: { adapter: "codex", model: "nonexistent-model" } } },
    agents: { codex: fake.adapter },
  });
  assert.equal(pre.ok, false, "probe failure keeps the error");
  assert.equal(pre.problems.length, 1);
  const msg = primaryModelPreflightMessage(pre, { codex: fake.adapter });
  assert.ok(msg.includes("ap config"), msg);
  assert.ok(msg.includes("or the codex CLI may be outdated: check `codex --version`"), msg);

  const val = await validateRoleSelection({
    roleName: "plan_reviewer",
    role: { adapter: "codex", model: "nonexistent-model" },
    adapter: fake.adapter,
    agents: { codex: fake.adapter },
  });
  assert.equal(val.valid, false, "validateRoleSelection keeps error when probe fails");
  assert.equal(val.missingModels.length, 1);
  console.log("PASS 3: missing model probe fail -> keeps error + outdated codex advice");
}

// 4. Missing model -> quota, auth, or network error -> warning + continue (never blocks)
for (const [label, errMsg] of [
  ["quota", "You exceeded your usage limit / quota (429)"],
  ["auth", "401 Unauthorized: please login again"],
  ["network", "stream disconnected: ECONNREFUSED connecting to api"],
]) {
  const fake = writeFakeCodex({
    name: `probe-${label}`,
    appServerLogic: `
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: { data: [{ slug: "gpt-old", displayName: "Old", supportedReasoningEfforts: [] }], nextCursor: null }
      }) + "\\n");
    `,
    execScript: `
      process.stdout.write(JSON.stringify({ type: "error", message: ${JSON.stringify(errMsg)} }) + "\\n");
      process.exit(1);
    `
  });

  const probe = await probeCodexModel(fake.adapter, "gpt-6.2-sol");
  assert.equal(probe.status, "inconclusive", `${label} must be inconclusive, got ${JSON.stringify(probe)}`);

  const pre = await preflightPrimaryModels({
    config: { roles: { plan_reviewer: { adapter: "codex", model: "gpt-6.2-sol" } } },
    agents: { codex: fake.adapter },
  });
  assert.equal(pre.ok, true, `${label} probe error must continue`);
  assert.equal(pre.warnings.length, 1);

  const val = await validateRoleSelection({
    roleName: "plan_reviewer",
    role: { adapter: "codex", model: "gpt-6.2-sol" },
    adapter: fake.adapter,
    agents: { codex: fake.adapter },
  });
  assert.equal(val.valid, true, `${label} probe error must not block validateRoleSelection`);
  assert.equal(val.warnings.length, 1);
}
console.log("PASS 4: quota/auth/network probe errors become warnings and continue");
