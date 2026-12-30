import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { inspectWorktreeEntry } from "./orchestrator-written.mjs";
import { captureAnchorTree, recordPhaseGateForRelatedRetry, selectRetryGate } from "./related-gate.mjs";
import { runFullConfirmationGate } from "./autopilot.mjs";

const cache = "supabase-verifier/supabase/.temp/cli-latest";
const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
const source = fs.readFileSync(fileURLToPath(new URL("./autopilot.mjs", import.meta.url)), "utf8");

function fixture(framework) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ap-related-written-"));
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  fs.mkdirSync(path.dirname(path.join(repo, cache)), { recursive: true });
  fs.mkdirSync(path.join(repo, "src"));
  fs.mkdirSync(path.join(repo, "tests"));
  fs.writeFileSync(path.join(repo, cache), "old\n");
  fs.writeFileSync(path.join(repo, "src/a.js"), "export const a = 1;\n");
  fs.writeFileSync(path.join(repo, "tests/failing.test.js"), "// unresolved\n");
  git("add", ".");
  git("commit", "-qm", "initial");
  const state = { phaseIndex: 0 };
  const phaseKey = `011:${framework}:phase-0`;
  assert.equal(recordPhaseGateForRelatedRetry({ config, state, phaseKey, repo, gateId: "full-1",
    gate: { ok: false, commands: config.gates.commands, results: [{ command: config.gates.commands[0], ok: false }] },
    redGate: { classification: "ISOLATED", failures: [{ file: "tests/failing.test.js", title: "fails" }] },
  }), true);
  fs.writeFileSync(path.join(repo, cache), "orchestrator\n");
  state.orchestratorWrittenFiles = { [cache]: { ...inspectWorktreeEntry(repo, cache), source: "verifier-db prepare" } };
  fs.writeFileSync(path.join(repo, "src/a.js"), "export const a = 2;\n");
  return { repo, state, phaseKey, cleanup: () => fs.rmSync(repo, { recursive: true, force: true }) };
}

for (const framework of ["standalone", "speckit"]) {
  const f = fixture(framework);
  try {
    const select = (state = f.state, options = {}) => selectRetryGate({ config, state, phaseKey: f.phaseKey, repo: f.repo, ...options });
    const related = select();
    assert.equal(related.mode, "related", framework);
    assert.deepEqual(related.files, ["src/a.js", "tests/failing.test.js"]);
    assert.match(related.label, /full confirmation pending/);
    const resumed = JSON.parse(JSON.stringify(f.state));
    assert.deepEqual(select(resumed), related, `${framework} resume`);

    fs.unlinkSync(path.join(f.repo, cache));
    fs.symlinkSync(path.relative(path.dirname(path.join(f.repo, cache)), path.join(f.repo, "src/a.js")), path.join(f.repo, cache));
    resumed.orchestratorWrittenFiles[cache] = inspectWorktreeEntry(f.repo, cache);
    assert.equal(select(resumed).mode, "related", "matching present symlink is excluded");
    fs.unlinkSync(path.join(f.repo, cache));
    fs.writeFileSync(path.join(f.repo, cache), "orchestrator\n");
    resumed.orchestratorWrittenFiles[cache] = inspectWorktreeEntry(f.repo, cache);
    fs.writeFileSync(path.join(f.repo, "other-cache"), "other\n");
    assert.equal(select(resumed).reason, "non_code_file", "other paths remain visible");
    fs.unlinkSync(path.join(f.repo, "other-cache"));

    fs.writeFileSync(path.join(f.repo, cache), "agent edit\n");
    assert.equal(select(resumed).reason, "non_code_file");
    fs.unlinkSync(path.join(f.repo, cache));
    assert.equal(select(resumed).reason, "deleted_or_renamed");
    // Even a matching absent record must never suppress a deletion.
    resumed.orchestratorWrittenFiles[cache] = { type: "absent" };
    assert.equal(select(resumed).reason, "deleted_or_renamed");

    const tree = captureAnchorTree(f.repo);
    assert.equal(select(resumed, { currentTree: { ...tree, head: "different" } }).reason, "head_changed");
    assert.equal(select(resumed, { currentTree: {} }).reason, "missing_head");
    const renamed = { ...tree, dirty: { ...tree.dirty, [cache]: { renamed: true, from: "old-name", hash: "x" } } };
    assert.equal(select(resumed, { currentTree: renamed }).reason, "deleted_or_renamed");

    // The full suite reads the ignored file directly, without an import edge.
    fs.writeFileSync(path.join(f.repo, cache), "orchestrator\n");
    const reader = path.join(f.repo, "tests/direct-reader.cjs");
    fs.writeFileSync(reader, `const fs = require('node:fs');\nif (fs.readFileSync(${JSON.stringify(path.join(f.repo, cache))}, 'utf8') !== 'expected\\n') process.exit(1);\n`);
    let ran = 0;
    const result = await runFullConfirmationGate({
      c: config, s: resumed, checkpoint: {}, phase: { name: "P1" }, phaseTasks: [], phaseBaselineKey: "b1",
      mission: "011", missionDir: null, relatedGatePhaseKey: f.phaseKey,
      pending: { phaseKey: f.phaseKey, attempt: 2, verifierRunId: "v1", verifierFindings: [] },
      runFullGate: async () => {
        ran++;
        const run = spawnSync(process.execPath, [reader], { cwd: f.repo, encoding: "utf8" });
        return { ok: run.status === 0, commands: config.gates.commands,
          results: [{ command: config.gates.commands[0], ok: run.status === 0, exitCode: run.status, tail: "FAIL tests/direct-reader.test.js" }] };
      },
    });
    assert.equal(ran, 1);
    assert.equal(result.ranConfirmation, true);
    assert.equal(result.ok, false, `${framework} must block phase close`);
    console.log(`PASS ${framework}: selection, resume, fallbacks and full confirmation`);
  } finally { f.cleanup(); }
}

// Both production loops pass their own phase key through the shared gate and confirmation path.
for (const key of ["`${mission}:standalone:phase-${s.phaseIndex}`", "`${missionIdentity}:speckit:phase-${s.phaseIndex}`"]) {
  assert.ok(source.includes(key), `missing phase key ${key}`);
}
assert.ok(source.split("runFullConfirmationGate({").length - 1 >= 3);
assert.ok(source.includes("selectRetryGate({config:c,state:s,phaseKey:opts.relatedGatePhaseKey,repo})"));
console.log("PASS both workflows are wired to the shared selection and confirmation");
