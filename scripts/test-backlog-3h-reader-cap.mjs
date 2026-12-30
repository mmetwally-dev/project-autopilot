#!/usr/bin/env node
// Backlog 3(h): separate cap for reader TEST files (tests.retry_max_reader_tests),
// default keeps readers inside retry_max_files; progress ~total from last FULL run.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  DEFAULT_RETRY_MAX_FILES,
  formatFullGateReasonLabel,
  recordPhaseGateForRelatedRetry,
  resolveRetryMaxReaderTests,
  selectRetryGate,
} from "./related-gate.mjs";
import { findPreviousGateExpected } from "./run-history.mjs";
import { DEFAULTS } from "./config-layout.mjs";
import { validateNewConfig } from "./config-validation.mjs";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`); }
  catch (err) { failed += 1; console.error(`FAIL ${name}`); console.error(err?.stack || err); }
}

const READER = 'import { readFileSync } from "node:fs";\nreadFileSync("data/shared.json");\n';

function makeRepo({ readerTests = 0, readerSources = 0, extraSrc = 0 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-3h-"));
  const git = (...a) => {
    const r = spawnSync("git", a, { cwd: dir, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q"); git("config", "user.email", "t@e.c"); git("config", "user.name", "T");
  for (const d of ["src", "tests", "data"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"t","type":"module"}\n');
  fs.writeFileSync(path.join(dir, "vitest.config.ts"), "export default {};\n");
  fs.writeFileSync(path.join(dir, "data", "shared.json"), '{"x":1}\n');
  for (let i = 0; i < readerTests; i += 1) fs.writeFileSync(path.join(dir, "tests", `r${i}.test.ts`), READER);
  for (let i = 0; i < readerSources; i += 1) fs.writeFileSync(path.join(dir, "src", `rs${i}.ts`), READER);
  for (let i = 0; i < extraSrc; i += 1) fs.writeFileSync(path.join(dir, "src", `c${i}.ts`), `export const c${i} = 1;\n`);
  git("add", "."); git("commit", "-q", "-m", "init");
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function seed(config, dir, phaseKey) {
  const state = {};
  assert.equal(recordPhaseGateForRelatedRetry({ config, state, phaseKey, gate: { ok: true, commands: config.gates.commands }, repo: dir, gateId: "a0" }), true);
  return state;
}
const cfg = (extra = {}) => ({ gates: { retry_gate: "related", commands: ["npx vitest run"], ...extra } });
const KEYS = ["016:standalone:phase-0", "016:speckit:phase-0"]; // both loops share selectRetryGate

for (const key of KEYS) {
  const loop = key.includes("speckit") ? "speckit" : "standalone";

  await test(`${loop}: reader tests under the cap stay RELATED even when total > retry_max_files`, () => {
    const { dir, cleanup } = makeRepo({ readerTests: 6 });
    try {
      const config = cfg({ retry_max_files: 3, retry_max_reader_tests: 10 });
      const state = seed(config, dir, key);
      fs.writeFileSync(path.join(dir, "data", "shared.json"), '{"x":2}\n');
      const sel = selectRetryGate({ config, state, phaseKey: key, repo: dir });
      assert.equal(sel.mode, "related", JSON.stringify(sel));
      assert.equal(sel.files.length, 7);
    } finally { cleanup(); }
  });

  await test(`${loop}: reader tests over the cap -> FULL with reason text`, () => {
    const { dir, cleanup } = makeRepo({ readerTests: 6 });
    try {
      const config = cfg({ retry_max_files: 40, retry_max_reader_tests: 5 });
      const state = seed(config, dir, key);
      fs.writeFileSync(path.join(dir, "data", "shared.json"), '{"x":2}\n');
      const sel = selectRetryGate({ config, state, phaseKey: key, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "too_many_reader_tests");
      assert.equal(sel.details.count, 6);
      assert.equal(sel.details.maxReaderTests, 5);
      assert.equal(formatFullGateReasonLabel({ reason: sel.reason, ...sel.details }), "FULL (reader tests 6 > 5)");
    } finally { cleanup(); }
  });

  await test(`${loop}: changed files over retry_max_files -> FULL even with a reader cap`, () => {
    const { dir, cleanup } = makeRepo({ extraSrc: 0 });
    try {
      const config = cfg({ retry_max_files: 3, retry_max_reader_tests: 60 });
      const state = seed(config, dir, key);
      for (let i = 0; i < 4; i += 1) fs.writeFileSync(path.join(dir, "src", `n${i}.ts`), `export const n${i} = 1;\n`);
      const sel = selectRetryGate({ config, state, phaseKey: key, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "too_many_files");
      assert.equal(formatFullGateReasonLabel({ reason: sel.reason, ...sel.details }), "FULL (4 files > 3)");
    } finally { cleanup(); }
  });

  await test(`${loop}: reader SOURCE files still count against retry_max_files`, () => {
    const { dir, cleanup } = makeRepo({ readerSources: 4, readerTests: 2 });
    try {
      const config = cfg({ retry_max_files: 3, retry_max_reader_tests: 60 });
      const state = seed(config, dir, key);
      fs.writeFileSync(path.join(dir, "data", "shared.json"), '{"x":2}\n');
      const sel = selectRetryGate({ config, state, phaseKey: key, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "too_many_files"); // 1 data + 4 sources = 5 > 3 (tests excluded)
      assert.equal(sel.details.count, 5);
    } finally { cleanup(); }
  });

  await test(`${loop}: default config keeps old behaviour (readers inside retry_max_files)`, () => {
    const { dir, cleanup } = makeRepo({ readerTests: 6 });
    try {
      const config = cfg({ retry_max_files: 5 });
      const state = seed(config, dir, key);
      fs.writeFileSync(path.join(dir, "data", "shared.json"), '{"x":2}\n');
      const sel = selectRetryGate({ config, state, phaseKey: key, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "too_many_files");
      assert.equal(sel.details.count, 7); // 1 data + 6 readers
    } finally { cleanup(); }
  });

  await test(`${loop}: unresolved failed tests carry into the related selection`, () => {
    const { dir, cleanup } = makeRepo({ readerTests: 1, extraSrc: 1 });
    try {
      const config = cfg({ retry_max_reader_tests: 60 });
      const state = seed(config, dir, key);
      state.relatedGate ??= {};
      const bucket = Object.values(state).find((v) => v && typeof v === "object" && "anchor" in v) || state;
      bucket.unresolvedTests = ["tests/r0.test.ts"];
      fs.writeFileSync(path.join(dir, "src", "c0.ts"), "export const c0 = 2;\n");
      const sel = selectRetryGate({ config, state, phaseKey: key, repo: dir });
      assert.equal(sel.mode, "related", JSON.stringify(sel));
      assert.ok(sel.files.includes("tests/r0.test.ts"), JSON.stringify(sel.files));
      assert.ok(sel.files.includes("src/c0.ts"));
    } finally { cleanup(); }
  });
}

await test("config: default null, validation, resolver", () => {
  assert.equal(DEFAULTS.tests.retry_max_reader_tests, null);
  assert.equal(DEFAULT_RETRY_MAX_FILES, 40);
  assert.equal(resolveRetryMaxReaderTests({}), null);
  assert.equal(resolveRetryMaxReaderTests({ tests: { retry_max_reader_tests: 60 } }), 60);
  assert.equal(validateNewConfig({ tests: { retry_max_reader_tests: 60 } }).errors.length, 0);
  assert.equal(validateNewConfig({ tests: { retry_max_reader_tests: null } }).errors.length, 0);
  assert.ok(validateNewConfig({ tests: { retry_max_reader_tests: 0 } }).errors.length > 0);
  assert.ok(validateNewConfig({ tests: { retry_max_reader_tests: 1.5 } }).errors.length > 0);
});

await test("progress ~total comes from the last FULL run, not the last related gate", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ap-3h-prog-"));
  try {
    const gates = path.join(repo, ".autopilot", "missions", "m1", "gates");
    fs.mkdirSync(gates, { recursive: true });
    const log = (n) => ` Test Files  ${n} passed (${n})\n      Tests  ${n} passed (${n})\n`;
    const full = path.join(gates, "phase-1-100.log");
    const related = path.join(gates, "phase-1-200.log");
    const open = path.join(gates, "phase-2-300.log");
    fs.writeFileSync(full, log(1100)); fs.writeFileSync(related, log(736)); fs.writeFileSync(open, " ✓ a.test.ts (1 test)\n");
    fs.utimesSync(full, new Date(1000e3), new Date(1000e3));
    fs.utimesSync(related, new Date(2000e3), new Date(2000e3));
    fs.utimesSync(open, new Date(3000e3), new Date(3000e3));
    const events = [{ type: "gate_result", phase: 1, relatedGate: { files: 3 }, results: [{ logFile: related }] }];
    assert.equal(findPreviousGateExpected(repo, "m1", 2)?.total, 736); // without events: old behaviour
    assert.equal(findPreviousGateExpected(repo, "m1", 2, { events })?.total, 1100);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
