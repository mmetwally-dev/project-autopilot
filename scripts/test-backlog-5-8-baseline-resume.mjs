#!/usr/bin/env node
// Backlog #5 + #8 — tsc recognition (node .../bin/tsc), exact baseline_skip hint (infra
// only), and resume that matches previous results by command (settings digest only).

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  collectCoveredTsconfigs,
  autoSkipHint,
  buildBaselineNote,
  captureBaselineTreeSnapshot,
  computeBaselineSettingsDigest,
  planBaselineRedResume,
} from "./baseline-check.mjs";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log(`PASS: ${name}`); }
  catch (err) { failed++; console.error(`FAIL: ${name}`); console.error(err?.stack || err); }
}
const write = (f, c) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, c); };

await test("#5 node ../../node_modules/typescript/bin/tsc (npm script into apps/web) covers apps/web/tsconfig.json", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-b5-"));
  write(path.join(dir, "package.json"), JSON.stringify({ scripts: { "type-check": "npm run type-check --workspace=apps/web" } }));
  write(path.join(dir, "apps/web/package.json"), JSON.stringify({ scripts: { "type-check": "node --max-old-space-size=4096 ../../node_modules/typescript/bin/tsc --noEmit" } }));
  write(path.join(dir, "apps/web/tsconfig.json"), "{}");
  const covered = collectCoveredTsconfigs(dir, ["npm run type-check"]);
  assert.ok(covered.has("apps/web/tsconfig.json"), [...covered].join(","));
  assert.ok(collectCoveredTsconfigs(dir, ["node ./node_modules/typescript/bin/tsc -p apps/web/tsconfig.json"]).has("apps/web/tsconfig.json"));
  assert.equal(collectCoveredTsconfigs(dir, ["echo btsc"]).size, 0);
});

await test("#5 hint names the exact tsconfig path, and only infra failures print it", () => {
  const cmd = "npx tsc --noEmit -p apps/web/tsconfig.json";
  assert.ok(autoSkipHint(cmd).includes('add "apps/web/tsconfig.json" to `tests.baseline_skip`'));
  const infra = buildBaselineNote({ command: cmd, ok: false, exitCode: 134 }, { kind: "auto", infra: true, infraReason: "out of memory" });
  assert.ok(infra.includes('"apps/web/tsconfig.json"'), infra);
  const real = buildBaselineNote({ command: cmd, ok: false, exitCode: 2 }, { kind: "auto", errorCount: 3 });
  assert.ok(!real.includes("baseline_skip"), real);
});

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-b8-"));
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "T"], { cwd: dir });
  write(path.join(dir, "src/a.ts"), "export const a = 1;\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}
const cfg = {};
const settingsDigest = computeBaselineSettingsDigest(cfg);
const mkPrev = (dir, results, extra = {}) => ({
  status: "failed", results, settingsDigest, treeSnapshot: captureBaselineTreeSnapshot(dir), ...extra,
});
const ok = (command) => ({ command, ok: true, exitCode: 0 });
const bad = (command) => ({ command, ok: false, exitCode: 1, tail: "boom" });

await test("#5 a shrunk command list with an unchanged tree reuses passed results by command", () => {
  const dir = makeRepo();
  const prev = mkPrev(dir, [ok("lint"), bad("npx tsc --noEmit -p apps/web/tsconfig.json"), ok("build")]);
  const plan = planBaselineRedResume({
    config: cfg, prevBaselineCheck: prev, repoRoot: dir, settingsDigest,
    entries: [{ kind: "gate", command: "lint" }, { kind: "gate", command: "build" }],
  });
  assert.equal(plan.mode, "reuse", JSON.stringify(plan));
  assert.deepEqual(plan.actions.map((a) => a.action), ["reused", "reused"]);
});

await test("#5 identical commands and unchanged tree still full re-run; new command runs; settings change or old state re-run all", () => {
  const dir = makeRepo();
  const entries = [{ kind: "gate", command: "lint" }, { kind: "gate", command: "build" }];
  const prev = mkPrev(dir, [ok("lint"), bad("build")]);
  const same = planBaselineRedResume({ config: cfg, prevBaselineCheck: prev, repoRoot: dir, settingsDigest, entries });
  assert.equal(same.reason, "no changes since failed baseline");
  const added = planBaselineRedResume({ config: cfg, prevBaselineCheck: prev, repoRoot: dir, settingsDigest, entries: [...entries, { kind: "auto", command: "new-check" }] });
  assert.equal(added.mode, "reuse");
  assert.deepEqual(added.actions.map((a) => [a.command, a.action]), [["lint", "reused"], ["build", "rerun"], ["new-check", "rerun"]]);
  const changed = planBaselineRedResume({ config: cfg, prevBaselineCheck: { ...prev, settingsDigest: "x" }, repoRoot: dir, settingsDigest, entries });
  assert.equal(changed.reason, "baseline settings changed");
  const old = planBaselineRedResume({ config: cfg, prevBaselineCheck: { ...prev, settingsDigest: undefined }, repoRoot: dir, settingsDigest, entries });
  assert.equal(old.mode, "full_rerun");
});

await test("#8 resume plan reads the saved failure from lastFailedBaseline after a stopped resume (status running)", () => {
  // autopilot passes lastFailedBaseline when status === "running"; the plan itself must work on it.
  const dir = makeRepo();
  const lastFailed = mkPrev(dir, [ok("lint"), bad("build")]);
  write(path.join(dir, "src/a.ts"), "export const a = 2;\n");
  const plan = planBaselineRedResume({ config: cfg, prevBaselineCheck: lastFailed, repoRoot: dir, settingsDigest, entries: [{ kind: "gate", command: "lint" }, { kind: "gate", command: "build" }] });
  assert.equal(plan.mode, "reuse");
  assert.deepEqual(plan.actions.map((a) => a.action), ["reused", "rerun"]);
  const running = planBaselineRedResume({ config: cfg, prevBaselineCheck: { ...lastFailed, status: "running" }, repoRoot: dir, settingsDigest, entries: [{ kind: "gate", command: "lint" }] });
  assert.equal(running.reason, "no_previous_failure");
});

await test("#8 autopilot keeps lastFailedBaseline across a stopped resume and clears it on pass/accept/new red", () => {
  const src = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
  assert.match(src, /s\.baselineCheck\?\.status === "running" && s\.lastFailedBaseline\?\.status === "failed"/);
  assert.match(src, /if \(s\.baselineCheck\?\.status === "failed"\) s\.lastFailedBaseline = s\.baselineCheck;/);
  assert.ok((src.match(/delete s\.lastFailedBaseline;/g) || []).length >= 5);
  assert.match(src, /resuming after baseline_red -> full re-run \(\$\{reusePlan\.reason\}\)/);
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
