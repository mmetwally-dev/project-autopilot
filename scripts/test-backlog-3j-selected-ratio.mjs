#!/usr/bin/env node
// Backlog #3 (j): tests.retry_full_selected_ratio — early FULL promotion for
// near-full related retry gates. Config, digest/cache keys, probe unit tests,
// gatesSkippingDocsOnly wiring (shared by the standalone and SpecKit loops),
// fallbacks with process-tree cleanup, and a REAL vitest lister fixture.
// The standalone/SpecKit end-to-end flows are in test-backlog-3j-selected-ratio-e2e.mjs.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { DEFAULTS, toRuntimeConfig, toNewLayoutConfig } from "./config-layout.mjs";
import { validateNewConfig } from "./config-validation.mjs";
import { buildEffectiveConfig, renderConfigShow } from "./config-show.mjs";
import { gateRow, buildGateEntries } from "./watch-report.mjs";
import { lastGateKeyOf } from "./autopilot.mjs";
import {
  RELATED_GATE_STATE_KEY,
  captureAnchorTree,
  relatedGateConfigDigest,
  resolveRetryFullSelectedRatio,
  resolveRetrySelectedRatioPaths,
  formatFullGateReasonLabel,
} from "./related-gate.mjs";
import {
  shouldProbeSelectedRatio,
  parseListerCommand,
  parseListerOutput,
  probeSelectedRatio,
  SELECTED_RATIO_MIN_AVAILABLE_BYTES,
  SELECTED_RATIO_TIMEOUT_MS,
} from "./selected-ratio.mjs";
import { createGateResumeRecord, saveGateResumeRecord } from "./gate-resume.mjs";
import { fixtureGit } from "./test-fixtures/fixture-git.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");
const GiB = 1024 * 1024 * 1024;

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; console.log(`PASS ${name}`); }
  catch (err) { failed += 1; console.error(`FAIL ${name}`); console.error(err?.stack || err); }
}

// ---------------------------------------------------------------------------
// Config: default, validation, round-trip, schema, example, docs, config-show
// ---------------------------------------------------------------------------
await test("config: default null, validation, round-trip, schema, example, docs, config-show", () => {
  assert.equal(DEFAULTS.tests.retry_full_selected_ratio, null);
  assert.equal(resolveRetryFullSelectedRatio({}), null);
  assert.equal(resolveRetryFullSelectedRatio({ tests: { retry_full_selected_ratio: 0.5 } }), 0.5);
  assert.equal(resolveRetryFullSelectedRatio({ gates: { retry_full_selected_ratio: 1 } }), 1);
  for (const bad of [0, -0.1, 1.01, NaN, Infinity, "0.5", true, [], {}]) {
    assert.equal(resolveRetryFullSelectedRatio({ gates: { retry_full_selected_ratio: bad } }), null, `resolver must ignore ${JSON.stringify(bad)}`);
  }
  for (const ok of [null, 0.5, 0.01, 1]) {
    assert.equal(validateNewConfig({ tests: { retry_full_selected_ratio: ok } }).errors.length, 0, `accept ${ok}`);
  }
  for (const bad of [0, -0.5, 1.0001, 2, "0.5", true, [], {}, NaN]) {
    const res = validateNewConfig({ tests: { retry_full_selected_ratio: bad } });
    assert.ok(res.errors.some((e) => e.includes("retry_full_selected_ratio")), `reject ${JSON.stringify(bad)}`);
  }
  const rt = toRuntimeConfig({ tests: { retry_full_selected_ratio: 0.5 } });
  assert.equal(rt.gates.retry_full_selected_ratio, 0.5);
  assert.equal(toNewLayoutConfig(rt).tests.retry_full_selected_ratio, 0.5);
  assert.equal(toRuntimeConfig({ tests: {} }).gates?.retry_full_selected_ratio ?? null, null);
  assert.equal(toNewLayoutConfig(toRuntimeConfig({})).tests?.retry_full_selected_ratio ?? null, null);

  const eff = buildEffectiveConfig({ tests: { retry_full_selected_ratio: 0.5 } });
  assert.ok(renderConfigShow(eff, { showOnly: "tests.retry_full_selected_ratio" }).includes("tests.retry_full_selected_ratio: 0.5 [from config.json]"));

  const schema = JSON.parse(fs.readFileSync(path.join(repoRoot, "config.schema.json"), "utf8"));
  const prop = schema.properties.tests.properties.retry_full_selected_ratio;
  assert.deepEqual(prop.type, ["number", "null"]);
  assert.equal(prop.default, null);
  assert.equal(prop.exclusiveMinimum, 0);
  assert.equal(prop.maximum, 1);
  assert.ok(prop.description.length > 40);
  const example = JSON.parse(fs.readFileSync(path.join(repoRoot, "config.example.json"), "utf8"));
  assert.equal(example.tests.retry_full_selected_ratio, null);
  assert.ok(fs.readFileSync(path.join(repoRoot, "docs", "configuration.md"), "utf8").includes("`tests.retry_full_selected_ratio`"));
});

// ---------------------------------------------------------------------------
// Digest and cache keys
// ---------------------------------------------------------------------------
await test("digest: unchanged when off (byte-identical to the pre-feature payload), changes with the threshold", () => {
  const base = { gates: { retry_gate: "related", commands: ["npx vitest run"], retry_max_files: 40 } };
  const legacy = crypto.createHash("sha256").update(JSON.stringify({
    retry_gate: "related",
    commands: ["npx vitest run"],
    retry_test_command: null,
    retry_max_files: 40,
    retry_max_reader_tests: null,
    retry_full_gate_paths: DEFAULTS.tests.retry_full_gate_paths,
  })).digest("hex");
  assert.equal(relatedGateConfigDigest(base), legacy);
  const off = { gates: { ...base.gates, retry_full_selected_ratio: null } };
  assert.equal(relatedGateConfigDigest(off), legacy);
  const half = { gates: { ...base.gates, retry_full_selected_ratio: 0.5 } };
  const sixty = { gates: { ...base.gates, retry_full_selected_ratio: 0.6 } };
  assert.notEqual(relatedGateConfigDigest(half), legacy);
  assert.notEqual(relatedGateConfigDigest(half), relatedGateConfigDigest(sixty));
  // An invalid value resolves to off and so keeps the old digest.
  assert.equal(relatedGateConfigDigest({ gates: { ...base.gates, retry_full_selected_ratio: 7 } }), legacy);
});

await test("cache keys: passing-result / verifier-continuation key (lastGateKeyOf) changes with the threshold only under related", () => {
  const rel = (r) => ({ gates: { retry_gate: "related", commands: ["npx vitest run"], ...(r === undefined ? {} : { retry_full_selected_ratio: r }) } });
  const full = (r) => ({ gates: { retry_gate: "full", commands: ["npx vitest run"], retry_full_selected_ratio: r } });
  assert.equal(lastGateKeyOf("base", rel(null)), lastGateKeyOf("base", rel(undefined)), "off keeps today's key");
  assert.notEqual(lastGateKeyOf("base", rel(0.5)), lastGateKeyOf("base", rel(null)));
  assert.notEqual(lastGateKeyOf("base", rel(0.5)), lastGateKeyOf("base", rel(0.7)));
  assert.equal(lastGateKeyOf("base", full(0.5)), lastGateKeyOf("base", full(null)), "irrelevant when retry_gate is full");
  // Every recorded-gate lookup/record goes through lastGateKeyOf (both loops).
  const src = fs.readFileSync(path.join(__dirname, "autopilot.mjs"), "utf8");
  assert.ok(src.includes("retryPart=retryGateMode(c)===\"related\"?{retryGate:relatedGateConfigDigest(c)}"));
  assert.equal(src.split("getLastGateResult(checkpoint,lastGateKeyOf(preGateCacheKey,c))").length - 1, 2, "standalone + SpecKit lookups");
});

// ---------------------------------------------------------------------------
// Trigger, command parsing, output parsing
// ---------------------------------------------------------------------------
const mkSel = (n, extra = {}) => ({ mode: "related", files: Array.from({ length: n }, (_, i) => `src/f${i}.ts`), dataFiles: [], pathReaders: [], ...extra });

await test("trigger: off never probes; 19 inputs no, 20 inputs yes; data file needs readers", () => {
  assert.equal(shouldProbeSelectedRatio(mkSel(50), null), false);
  assert.equal(shouldProbeSelectedRatio(mkSel(19), 0.5), false);
  assert.equal(shouldProbeSelectedRatio(mkSel(20), 0.5), true);
  assert.equal(shouldProbeSelectedRatio(mkSel(2, { dataFiles: ["m/en.json"], pathReaders: [] }), 0.5), false);
  assert.equal(shouldProbeSelectedRatio(mkSel(2, { dataFiles: ["m/en.json"], pathReaders: ["t/x.test.ts"] }), 0.5), true);
  assert.equal(shouldProbeSelectedRatio({ mode: "full", files: Array(30).fill("a") }, 0.5), false);
});

await test("parseListerCommand: supported shapes, flags, injected exclude; rejects everything else", () => {
  const files = ["src/a.ts", "tests/b.test.ts"];
  const ok = parseListerCommand(['npx vitest related --run "src/a.ts" "tests/b.test.ts"'], files);
  assert.deepEqual(ok, { ok: true, exclude: ["**/.autopilot/**"], config: null });
  const withFlags = parseListerCommand(['./node_modules/.bin/vitest related --run --exclude "**/e2e/**" --config=vitest.unit.config.ts "src/a.ts" "tests/b.test.ts"'], files);
  assert.deepEqual(withFlags, { ok: true, exclude: ["**/e2e/**", "**/.autopilot/**"], config: "vitest.unit.config.ts" });
  const alreadyExcluded = parseListerCommand(['npx vitest related --run --exclude "**/.autopilot/**" "src/a.ts" "tests/b.test.ts"'], files);
  assert.deepEqual(alreadyExcluded, { ok: true, exclude: ["**/.autopilot/**"], config: null });
  const bad = [
    [['npm test -- "src/a.ts" "tests/b.test.ts"'], "not direct vitest"],
    [['npx jest --findRelatedTests "src/a.ts" "tests/b.test.ts"'], "jest"],
    [['npx vitest related --run --project x "src/a.ts" "tests/b.test.ts"'], "unsupported flag"],
    [['npx vitest related --run --passWithNoTests "src/a.ts" "tests/b.test.ts"'], "unsupported flag"],
    [['node gate.mjs --related "src/a.ts" "tests/b.test.ts" # vitest'], "node wrapper"],
    [['npx vitest related --run "src/a.ts"'], "files differ"],
    [['npx vitest related --run "src/a.ts" "tests/b.test.ts" "src/extra.ts"'], "files differ"],
    [['npx vitest related --run "src/a.ts" "tests/b.test.ts"', 'npx vitest related --run "src/a.ts" "tests/b.test.ts"'], "two commands"],
    [[], "none"],
  ];
  for (const [cmds, why] of bad) {
    const res = parseListerCommand(cmds, files);
    assert.equal(res.ok, false, why);
    assert.ok(res.reason.startsWith("unsupported_command"), `${why}: ${res.reason}`);
  }
});

await test("parseListerOutput: strict marker parsing", () => {
  assert.deepEqual(parseListerOutput('noise\nAUTOPILOT_SELECTED_RATIO={"selected":3,"total":10}\n'), { selected: 3, total: 10 });
  assert.deepEqual(parseListerOutput('AUTOPILOT_SELECTED_RATIO={"selected":1,"total":2}\nAUTOPILOT_SELECTED_RATIO={"selected":2,"total":2}'), { selected: 2, total: 2 });
  for (const bad of ["", null, undefined, "no marker", "AUTOPILOT_SELECTED_RATIO={oops", 'AUTOPILOT_SELECTED_RATIO={"selected":"3","total":10}',
    'AUTOPILOT_SELECTED_RATIO={"selected":11,"total":10}', 'AUTOPILOT_SELECTED_RATIO={"selected":-1,"total":10}', 'AUTOPILOT_SELECTED_RATIO={"selected":1.5,"total":10}', 'AUTOPILOT_SELECTED_RATIO=null']) {
    assert.equal(parseListerOutput(bad), null, JSON.stringify(bad));
  }
});

// ---------------------------------------------------------------------------
// probeSelectedRatio with an injected runner
// ---------------------------------------------------------------------------
const goodSel = () => ({ ...mkSel(20), testCommands: [`npx vitest related --run ${Array.from({ length: 20 }, (_, i) => `"src/f${i}.ts"`).join(" ")}`] });
const okRun = (counts) => async () => ({ status: 0, signal: null, timedOut: false, output: `x\nAUTOPILOT_SELECTED_RATIO=${JSON.stringify(counts)}\n` });

await test("probe: above / equal / below the threshold, exact boundary arithmetic", async () => {
  const mk = (counts, ratio = 0.5) => probeSelectedRatio({ repo: "/tmp/none", sel: goodSel(), ratio, readMemory: () => 8 * GiB, run: okRun(counts), env: {} });
  const above = await mk({ selected: 726, total: 1142 });
  assert.deepEqual([above.promote, above.outcome, above.selected, above.total], [true, "promoted", 726, 1142]);
  const equal = await mk({ selected: 571, total: 1142 });
  assert.equal(equal.promote, true);
  const below = await mk({ selected: 570, total: 1142 });
  assert.deepEqual([below.promote, below.outcome], [false, "kept_related"]);
  assert.equal((await mk({ selected: 1, total: 3 }, 1 / 3)).promote, true, "float-safe boundary");
  assert.equal((await mk({ selected: 10, total: 10 }, 1)).promote, true);
  assert.equal((await mk({ selected: 9, total: 10 }, 1)).promote, false);
  assert.ok(Number.isFinite(above.elapsedMs) && above.threshold === 0.5 && above.inputs === 20);
});

await test("probe: every failure mode falls back with a reason and never throws", async () => {
  let calls = 0;
  const base = { repo: "/tmp/none", sel: goodSel(), ratio: 0.5, readMemory: () => 8 * GiB, env: {} };
  const cases = [
    ["low_memory", { readMemory: () => SELECTED_RATIO_MIN_AVAILABLE_BYTES - 1 }, 0],
    ["low_memory", { readMemory: () => NaN }, 0],
    ["unsupported_command", { sel: { ...goodSel(), testCommands: ["npm test"] } }, 0],
    ["timeout", { run: async () => ({ status: null, signal: "SIGKILL", timedOut: true }) }, 1],
    ["guard_blocked", { run: async () => ({ status: 98, shellBlocked: true }) }, 1],
    ["killed_or_oom", { run: async () => ({ status: null, signal: "SIGKILL", timedOut: false }) }, 1],
    ["killed_or_oom", { run: async () => ({ status: 137, signal: null }) }, 1],
    ["child_failed", { run: async () => ({ status: 2, signal: null, output: "boom" }) }, 1],
    ["invalid_output", { run: async () => ({ status: 0, output: "AUTOPILOT_SELECTED_RATIO={bad" }) }, 1],
    ["invalid_output", { run: async () => ({ status: 0, output: "" }) }, 1],
    ["zero_eligible", { run: okRun({ selected: 0, total: 0 }) }, 1],
    ["spawn_failed", { run: async () => { throw new Error("EAGAIN"); } }, 1],
  ];
  for (const [reason, over, expectedCalls] of cases) {
    calls = 0;
    const run = over.run ? async (...a) => { calls += 1; return over.run(...a); } : async () => { calls += 1; return { status: 0, output: "" }; };
    const r = await probeSelectedRatio({ ...base, ...over, run });
    assert.equal(r.promote, false, reason);
    assert.equal(r.outcome, "fallback", reason);
    assert.ok(r.reason.startsWith(reason), `${reason} vs ${r.reason}`);
    assert.equal(calls, expectedCalls, `${reason}: runner calls`);
    assert.ok(Number.isFinite(r.elapsedMs));
  }
  assert.equal(SELECTED_RATIO_TIMEOUT_MS, 90_000);
  assert.equal(SELECTED_RATIO_MIN_AVAILABLE_BYTES, 2 * GiB);
});

// ---------------------------------------------------------------------------
// gatesSkippingDocsOnly wiring (the path both loops share)
// ---------------------------------------------------------------------------
const driver = path.join(__dirname, "test-fixtures", "selected-ratio-wiring-driver.mjs");
const fakeLister = path.join(__dirname, "test-fixtures", "fake-selected-ratio-lister.mjs");
const fakeVitest = path.join(__dirname, "test-fixtures", "fake-vitest-bin.mjs");
const PHASE_KEY = "001-sr:standalone:phase-0";
const cleanups = [];
process.on("exit", () => { for (const d of cleanups) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });

function makeWiringRepo({ ratio = null, gateCommands = ["./node_modules/.bin/vitest run"], retryTestCommand = null, changed = 0, fakeRatio = null, unresolved = [], setup = null, ratioPaths = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-3j-wire-"));
  cleanups.push(dir);
  fixtureGit(["init", "-q"], { cwd: dir });
  fixtureGit(["config", "user.email", "t@example.invalid"], { cwd: dir });
  fixtureGit(["config", "user.name", "T"], { cwd: dir });
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", ".bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"w","type":"module"}\n');
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "tests", "a.test.ts"), "test('a', () => {});\n");
  fs.copyFileSync(fakeVitest, path.join(dir, "node_modules", ".bin", "vitest"));
  fs.chmodSync(path.join(dir, "node_modules", ".bin", "vitest"), 0o755);
  if (setup) setup(dir);
  fixtureGit(["add", "-A"], { cwd: dir });
  fixtureGit(["commit", "-q", "-m", "init"], { cwd: dir });
  const config = {
    gates: {
      commands: gateCommands,
      retry_gate: "related",
      ...(retryTestCommand ? { retry_test_command: retryTestCommand } : {}),
      ...(ratio !== null ? { retry_full_selected_ratio: ratio } : {}),
      ...(ratioPaths ? { retry_selected_ratio_paths: ratioPaths } : {}),
      network_isolation: false,
    },
    policy: {},
    project: { planning_framework: "standalone" },
  };
  const mission = "001-sr";
  fs.mkdirSync(path.join(dir, ".autopilot", "missions", mission), { recursive: true });
  fs.writeFileSync(path.join(dir, ".autopilot", "config.json"), JSON.stringify(config, null, 2));
  const state = {
    version: 1, mission, phase: "implementing", step: "verify", phaseIndex: 0, attempt: 1,
    [RELATED_GATE_STATE_KEY]: {
      phaseKey: PHASE_KEY,
      anchor: { ...captureAnchorTree(dir), gateId: "full-anchor-0", passed: true },
      unresolvedTests: unresolved,
      configDigest: relatedGateConfigDigest(config),
    },
  };
  fs.writeFileSync(path.join(dir, ".autopilot", "state.json"), JSON.stringify(state, null, 2));
  if (fakeRatio) fs.writeFileSync(path.join(dir, ".autopilot", "fake-ratio.json"), JSON.stringify(fakeRatio));
  for (let i = 1; i <= changed; i++) fs.writeFileSync(path.join(dir, "src", `g${String(i).padStart(2, "0")}.ts`), `export const g${i} = ${i};\n`);
  return dir;
}

function runDriver(dir, opts = {}, env = {}) {
  const res = spawnSync(process.execPath, [driver, dir, JSON.stringify({ phaseKey: PHASE_KEY, ...opts })], {
    cwd: dir, encoding: "utf8", timeout: 120000,
    env: { ...process.env, AUTOPILOT_TEST_SELECTED_RATIO_LISTER: fakeLister, AUTOPILOT_TEST_SELECTED_RATIO_AVAILABLE_BYTES: String(8 * GiB), ...env },
  });
  const line = (res.stdout || "").split("\n").filter((l) => l.startsWith("RESULT ")).pop();
  assert.ok(line, `driver failed (status ${res.status}):\n${res.stdout}\n${res.stderr}`);
  const readLines = (rel) => { try { return fs.readFileSync(path.join(dir, rel), "utf8").split("\n").filter(Boolean); } catch { return []; } };
  const events = readLines(".autopilot/missions/001-sr/watch-events.jsonl").map((l) => JSON.parse(l));
  return {
    result: JSON.parse(line.slice(7)),
    stdout: res.stdout,
    gateLog: readLines(".autopilot/gate-log.txt"),
    listerLog: readLines(".autopilot/lister-log.jsonl").map((l) => JSON.parse(l)),
    events,
    probeEvents: events.filter((e) => e.type === "selected_ratio_probe"),
  };
}

await test("wiring: default OFF with 30 inputs runs RELATED with zero probes", () => {
  const dir = makeWiringRepo({ ratio: null, changed: 30, fakeRatio: { ratios: [{ selected: 99, total: 100 }] } });
  const r = runDriver(dir);
  assert.equal(r.listerLog.length, 0);
  assert.equal(r.probeEvents.length, 0);
  assert.ok(r.result.relatedGate && r.result.relatedGate.fileCount === 30);
  assert.equal(r.result.fullReason, null);
  assert.equal(r.gateLog.length, 1);
  assert.ok(r.gateLog[0].startsWith("RELATED:"));
});

await test("wiring: above / equal threshold promotes to FULL with selected_ratio fullReason, watch metadata and label", () => {
  for (const [selected, label] of [[60, "FULL (selected 60/100 ≥ 50 %)"], [50, "FULL (selected 50/100 ≥ 50 %)"]]) {
    const dir = makeWiringRepo({ ratio: 0.5, changed: 30, fakeRatio: { ratios: [{ selected, total: 100 }] } });
    const r = runDriver(dir);
    assert.deepEqual(r.result.fullReason, { reason: "selected_ratio", count: selected, total: 100, threshold: 0.5 });
    assert.equal(r.result.relatedGate, null, "must be a plain FULL (no related meta => no confirmation owed)");
    assert.deepEqual(r.gateLog, ["FULL"]);
    assert.equal(r.listerLog.length, 1);
    assert.equal(r.listerLog[0].files.length, 30);
    assert.deepEqual(r.listerLog[0].exclude, ["**/.autopilot/**"]);
    assert.equal(r.probeEvents.length, 1);
    const ev = r.probeEvents[0];
    assert.deepEqual([ev.outcome, ev.selected, ev.total, ev.threshold, ev.inputs, ev.phase], ["promoted", selected, 100, 0.5, 30, 1]);
    assert.ok(Number.isFinite(ev.elapsedMs));
    assert.equal(formatFullGateReasonLabel(r.result.fullReason), label);
    assert.ok(r.stdout.includes("running the FULL gate instead"));
    const starts = r.events.filter((e) => e.type === "gate_start");
    const results = r.events.filter((e) => e.type === "gate_result");
    assert.equal(starts.length, 1);
    assert.deepEqual(starts[0].fullReason, r.result.fullReason);
    assert.deepEqual(results[0].fullReason, r.result.fullReason);
    assert.equal(starts[0].relatedGate, undefined);
    const gate = buildGateEntries(r.events)[0];
    assert.ok(gateRow(gate, {}, "T1").note.startsWith(`${label} · PASS`), gateRow(gate, {}, "T1").note);
  }
});

await test("wiring: below the threshold keeps RELATED (one probe, one RELATED run)", () => {
  const dir = makeWiringRepo({ ratio: 0.5, changed: 30, fakeRatio: { ratios: [{ selected: 49, total: 100 }] } });
  const r = runDriver(dir);
  assert.equal(r.listerLog.length, 1);
  assert.ok(r.result.relatedGate);
  assert.equal(r.result.fullReason, null);
  assert.equal(r.gateLog.length, 1);
  assert.ok(r.gateLog[0].startsWith("RELATED:"));
  assert.deepEqual([r.probeEvents[0].outcome, r.probeEvents[0].selected, r.probeEvents[0].total], ["kept_related", 49, 100]);
});

await test("wiring: 19 inputs never probe, 20 inputs probe", () => {
  const d19 = makeWiringRepo({ ratio: 0.5, changed: 19, fakeRatio: { ratios: [{ selected: 99, total: 100 }] } });
  const r19 = runDriver(d19);
  assert.equal(r19.listerLog.length, 0);
  assert.ok(r19.result.relatedGate);
  const d20 = makeWiringRepo({ ratio: 0.5, changed: 20, fakeRatio: { ratios: [{ selected: 99, total: 100 }] } });
  const r20 = runDriver(d20);
  assert.equal(r20.listerLog.length, 1);
  assert.equal(r20.listerLog[0].files.length, 20);
  assert.equal(r20.result.fullReason?.reason, "selected_ratio");
});

await test("wiring: carried failed (unresolved) tests count as inputs and are passed to the lister", () => {
  const dir = makeWiringRepo({ ratio: 0.5, changed: 19, unresolved: ["tests/a.test.ts"], fakeRatio: { ratios: [{ selected: 10, total: 100 }] } });
  const r = runDriver(dir);
  assert.equal(r.listerLog.length, 1, "19 changed + 1 unresolved = 20 inputs");
  assert.ok(r.listerLog[0].files.includes("tests/a.test.ts"));
  assert.equal(r.listerLog[0].files.length, 20);
  assert.ok(r.result.relatedGate, "10 % keeps RELATED");
  assert.ok(r.gateLog[0].includes("tests/a.test.ts"), "the RELATED command carries the unresolved test");
});

await test("wiring: a data file WITH readers probes even with few inputs; without readers it does not", () => {
  const setup = (d) => {
    fs.mkdirSync(path.join(d, "data"), { recursive: true });
    fs.writeFileSync(path.join(d, "data", "items.json"), '[{"id":1}]\n');
    fs.writeFileSync(path.join(d, "data", "lonely.json"), '[{"id":1}]\n');
    fs.writeFileSync(path.join(d, "tests", "fs-fullpath.test.ts"), 'import { readFileSync } from "node:fs";\ntest("read", () => { JSON.parse(readFileSync("data/items.json", "utf8")); });\n');
  };
  const withReaders = makeWiringRepo({ ratio: 0.5, setup, fakeRatio: { ratios: [{ selected: 80, total: 100 }] } });
  fs.writeFileSync(path.join(withReaders, "data", "items.json"), '[{"id":2}]\n');
  const r = runDriver(withReaders);
  assert.equal(r.listerLog.length, 1);
  assert.deepEqual(r.listerLog[0].files, ["data/items.json", "tests/fs-fullpath.test.ts"]);
  assert.equal(r.result.fullReason?.reason, "selected_ratio");
  const setupNoReader = (d) => {
    fs.mkdirSync(path.join(d, "data"), { recursive: true });
    fs.writeFileSync(path.join(d, "data", "lonely.json"), '[{"id":1}]\n');
  };
  const noReaders = makeWiringRepo({ ratio: 0.5, setup: setupNoReader, fakeRatio: { ratios: [{ selected: 80, total: 100 }] } });
  fs.writeFileSync(path.join(noReaders, "data", "lonely.json"), '[{"id":2}]\n');
  const r2 = runDriver(noReaders);
  assert.equal(r2.listerLog.length, 0, JSON.stringify([r2.listerLog, r2.result.relatedGate]));
  assert.ok(r2.result.relatedGate);
});

await test("wiring: unsupported command (extra flag / two test commands) keeps RELATED, no lister, reason recorded once", () => {
  const cases = [
    { gateCommands: ["./node_modules/.bin/vitest run"], retryTestCommand: "./node_modules/.bin/vitest related --run --passWithNoTests {files}" },
    { gateCommands: ["./node_modules/.bin/vitest run", "./node_modules/.bin/vitest run --reporter=dot"], retryTestCommand: null },
  ];
  for (const c of cases) {
    const dir = makeWiringRepo({ ratio: 0.5, changed: 30, fakeRatio: { ratios: [{ selected: 99, total: 100 }] }, ...c });
    const r = runDriver(dir);
    assert.equal(r.listerLog.length, 0);
    assert.ok(r.result.relatedGate);
    assert.equal(r.gateLog.filter((l) => l.startsWith("RELATED:")).length, c.gateCommands.length);
    assert.equal(r.probeEvents.length, 1);
    assert.equal(r.probeEvents[0].outcome, "fallback");
    assert.ok(r.probeEvents[0].reason.startsWith("unsupported_command"));
  }
});

await test("wiring: precedence — forced FULL, selector FULL reasons and docs-only skip never probe", () => {
  const forced = makeWiringRepo({ ratio: 0.5, changed: 30, fakeRatio: { ratios: [{ selected: 99, total: 100 }] } });
  const rf = runDriver(forced, { forceFull: true });
  assert.equal(rf.listerLog.length, 0);
  assert.deepEqual(rf.gateLog, ["FULL"]);
  assert.equal(rf.result.fullReason, null);

  const nonCode = makeWiringRepo({ ratio: 0.5, changed: 30, fakeRatio: { ratios: [{ selected: 99, total: 100 }] } });
  fs.mkdirSync(path.join(nonCode, "assets"), { recursive: true });
  fs.writeFileSync(path.join(nonCode, "assets", "logo.png"), "png");
  const rn = runDriver(nonCode);
  assert.equal(rn.listerLog.length, 0);
  assert.equal(rn.result.fullReason.reason, "non_code_file", "the selector's own FULL reason stays");
  assert.deepEqual(rn.gateLog, ["FULL"]);

  const tooMany = makeWiringRepo({ ratio: 0.5, changed: 45, fakeRatio: { ratios: [{ selected: 99, total: 100 }] } });
  const rt = runDriver(tooMany);
  assert.equal(rt.listerLog.length, 0);
  assert.equal(rt.result.fullReason.reason, "too_many_files");

  const docsOnly = makeWiringRepo({ ratio: 0.5, changed: 30, fakeRatio: { ratios: [{ selected: 99, total: 100 }] } });
  const rd = runDriver(docsOnly, {
    chunks: ["docs/x.md"],
    phaseTasks: [{ text: "T1 docs — files: docs/x.md ; verify: true" }],
    checkpoint: { greenFullSuite: { fingerprint: "PLACEHOLDER", ref: "r@now" } },
    greenFromChunks: true,
  });
  assert.equal(rd.listerLog.length, 0);
  assert.equal(rd.result.docsOnlySkip, true, "docs-only skip wins");
  assert.deepEqual(rd.gateLog, []);
});

await test("fallbacks: each failure runs the original RELATED command exactly once and records one watch event", () => {
  const sleepyOk = { ratios: [{ selected: 99, total: 100 }] };
  const cases = [
    ["low_memory", { ...sleepyOk }, { AUTOPILOT_TEST_SELECTED_RATIO_AVAILABLE_BYTES: String(GiB) }, 0],
    ["child_failed", { ...sleepyOk, mode: "crash" }, {}, 1],
    ["killed_or_oom", { ...sleepyOk, mode: "oom" }, {}, 1],
    ["invalid_output", { ...sleepyOk, mode: "invalid" }, {}, 1],
    ["zero_eligible", { ...sleepyOk, mode: "zero" }, {}, 1],
  ];
  for (const [reason, fakeRatio, env, listerCalls] of cases) {
    const dir = makeWiringRepo({ ratio: 0.5, changed: 30, fakeRatio });
    const r = runDriver(dir, {}, env);
    assert.equal(r.listerLog.length, listerCalls, reason);
    assert.ok(r.result.relatedGate, reason);
    assert.equal(r.result.fullReason, null, reason);
    assert.equal(r.gateLog.length, 1, `${reason}: RELATED ran exactly once`);
    assert.ok(r.gateLog[0].startsWith("RELATED:"), reason);
    assert.equal(r.probeEvents.length, 1, reason);
    assert.equal(r.probeEvents[0].outcome, "fallback");
    assert.ok(r.probeEvents[0].reason.startsWith(reason), `${reason}: ${r.probeEvents[0].reason}`);
    assert.ok(Number.isFinite(r.probeEvents[0].elapsedMs));
  }
});

await test("fallbacks: timeout kills the WHOLE process tree (descendant included) and keeps RELATED once", async () => {
  const dir = makeWiringRepo({ ratio: 0.5, changed: 30, fakeRatio: { ratios: [{ selected: 99, total: 100 }], mode: "hang" } });
  const t0 = Date.now();
  const r = runDriver(dir, {}, { AUTOPILOT_TEST_SELECTED_RATIO_TIMEOUT_MS: "1500" });
  assert.ok(Date.now() - t0 < 60000);
  assert.equal(r.probeEvents[0].reason, "timeout");
  assert.ok(r.probeEvents[0].elapsedMs >= 1400);
  assert.equal(r.gateLog.length, 1);
  assert.ok(r.gateLog[0].startsWith("RELATED:"));
  const pid = Number(fs.readFileSync(path.join(dir, ".autopilot", "grandchild.pid"), "utf8"));
  assert.ok(pid > 1);
  let alive = true;
  for (let i = 0; i < 40 && alive; i++) {
    try { process.kill(pid, 0); await new Promise((res) => setTimeout(res, 100)); } catch { alive = false; }
  }
  assert.equal(alive, false, "the lister's grandchild must be dead after the timeout");
});

// ---------------------------------------------------------------------------
// REAL vitest: listed specs == the specs the RELATED command runs; no test executed
// ---------------------------------------------------------------------------
function findVitestHome() {
  const cands = [process.env.AP_TEST_VITEST_HOME, repoRoot, process.cwd()].filter(Boolean);
  for (const c of cands) if (fs.existsSync(path.join(c, "node_modules", "vitest", "package.json"))) return c;
  return null;
}
const vitestHome = findVitestHome();

function makeVitestFixture(kind) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ap-3j-vt-${kind}-`));
  cleanups.push(dir);
  fs.symlinkSync(path.join(vitestHome, "node_modules"), path.join(dir, "node_modules"));
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"fx","type":"module"}\n');
  for (const d of ["src", "a", "b", "shared", "skipme", ".autopilot"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const mark = path.join(dir, "ran.mark");
  fs.writeFileSync(path.join(dir, "src", "leaf.js"), "export const leaf = 1;\n");
  fs.writeFileSync(path.join(dir, "src", "mid.js"), 'import { leaf } from "./leaf.js";\nexport const mid = leaf + 1;\n');
  fs.writeFileSync(path.join(dir, "src", "top.js"), 'import { mid } from "./mid.js";\nexport const top = mid + 1;\n');
  fs.writeFileSync(path.join(dir, "src", "other.js"), "export const other = 3;\n");
  const body = (imp, name) => `import fs from "node:fs";\nimport { ${imp[0]} } from "${imp[1]}";\nimport { test, expect } from "vitest";\nfs.writeFileSync(${JSON.stringify(mark)}, "executed");\ntest("${name}", () => expect(${imp[0]}).toBeDefined());\n`;
  fs.writeFileSync(path.join(dir, "a", "one.test.js"), body(["top", "../src/top.js"], "one"));      // transitive: top -> mid -> leaf
  fs.writeFileSync(path.join(dir, "a", "two.test.js"), body(["other", "../src/other.js"], "two"));   // unrelated
  fs.writeFileSync(path.join(dir, "b", "three.test.js"), body(["leaf", "../src/leaf.js"], "three"));
  fs.writeFileSync(path.join(dir, "shared", "s.test.js"), body(["mid", "../src/mid.js"], "shared"));
  fs.writeFileSync(path.join(dir, "skipme", "x.test.js"), body(["leaf", "../src/leaf.js"], "cfgx"));
  fs.writeFileSync(path.join(dir, ".autopilot", "ap.test.js"), body(["leaf", "../src/leaf.js"], "ap"));
  if (kind === "single") {
    fs.writeFileSync(path.join(dir, "vitest.config.js"), 'import { defineConfig, configDefaults } from "vitest/config";\nexport default defineConfig({ test: { exclude: [...configDefaults.exclude, "**/skipme/**"] } });\n');
  } else {
    fs.writeFileSync(path.join(dir, "vitest.config.js"), 'import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { projects: [\n  { test: { name: "pa", include: ["a/**/*.test.js", "shared/*.test.js"] } },\n  { test: { name: "pb", include: ["b/**/*.test.js", "shared/*.test.js"] } },\n] } });\n');
  }
  return { dir, mark };
}

function realRelatedRun(dir, files, extra = []) {
  const out = path.join(dir, "real-run.json");
  spawnSync(process.execPath, [path.join(dir, "node_modules", "vitest", "vitest.mjs"), "related", "--run", ...extra, "--reporter=json", `--outputFile=${out}`, ...files], { cwd: dir, encoding: "utf8", timeout: 120000 });
  const j = JSON.parse(fs.readFileSync(out, "utf8"));
  fs.rmSync(out);
  return j.testResults.map((r) => path.relative(dir, r.name)).sort();
}
function realFullRun(dir, extra = []) {
  const out = path.join(dir, "real-full.json");
  spawnSync(process.execPath, [path.join(dir, "node_modules", "vitest", "vitest.mjs"), "run", ...extra, "--reporter=json", `--outputFile=${out}`], { cwd: dir, encoding: "utf8", timeout: 120000 });
  const j = JSON.parse(fs.readFileSync(out, "utf8"));
  fs.rmSync(out);
  return j.testResults.map((r) => path.relative(dir, r.name)).sort();
}
function listerRun(dir, files, exclude) {
  const specFile = path.join(dir, "spec.json");
  fs.writeFileSync(specFile, JSON.stringify({ repo: dir, files, exclude, config: null, includeFiles: true }));
  const res = spawnSync(process.execPath, [path.join(__dirname, "selected-ratio-lister.mjs"), specFile], { cwd: dir, encoding: "utf8", timeout: 120000 });
  fs.rmSync(specFile);
  assert.equal(res.status, 0, res.stderr);
  const parsed = parseListerOutput(res.stdout);
  const full = JSON.parse(res.stdout.split("\n").find((l) => l.startsWith("AUTOPILOT_SELECTED_RATIO=")).slice("AUTOPILOT_SELECTED_RATIO=".length));
  return { ...parsed, selectedFiles: full.selectedFiles.map((s) => path.relative(dir, s.slice(s.indexOf(":") + 1))), totalFiles: full.totalFiles.map((s) => path.relative(dir, s.slice(s.indexOf(":") + 1))) };
}

if (!vitestHome) {
  console.log("SKIP real-vitest lister fixtures: no node_modules/vitest found (set AP_TEST_VITEST_HOME)");
} else {
  await test("real vitest (single project, configured + injected excludes): listed specs equal what RELATED/FULL actually run; nothing executed", () => {
    const { dir, mark } = makeVitestFixture("single");
    const files = ["src/leaf.js"];
    const exclude = ["**/.autopilot/**"];
    const listed = listerRun(dir, files, exclude);
    assert.equal(fs.existsSync(mark), false, "listing must not execute any test");
    const ran = realRelatedRun(dir, files, ["--exclude", "**/.autopilot/**"]);
    assert.equal(fs.existsSync(mark), true, "sanity: the real run does execute tests");
    assert.deepEqual(listed.selectedFiles, ran);
    // transitive import (one -> top -> mid -> leaf) selected, unrelated test not, excludes honoured
    assert.ok(ran.includes("a/one.test.js") && ran.includes("shared/s.test.js") && ran.includes("b/three.test.js"));
    assert.ok(!ran.includes("a/two.test.js") && !ran.includes("skipme/x.test.js") && !ran.some((f) => f.startsWith(".autopilot/")));
    const full = realFullRun(dir, ["--exclude", "**/.autopilot/**"]);
    assert.deepEqual(listed.totalFiles, full);
    assert.equal(listed.selected, ran.length);
    assert.equal(listed.total, full.length);
    assert.equal(listed.total, 4, "a/one, a/two, b/three, shared/s");
  });

  await test("real vitest (two projects, a spec file in both): project+file identity counts match the real run", () => {
    const { dir, mark } = makeVitestFixture("projects");
    fs.rmSync(path.join(dir, "ran.mark"), { force: true });
    const listed = listerRun(dir, ["src/leaf.js"], []);
    assert.equal(fs.existsSync(mark), false);
    const ran = realRelatedRun(dir, ["src/leaf.js"]);
    assert.equal(listed.selected, ran.length, "shared/s.test.js runs once per project and is counted per project");
    assert.equal(ran.filter((f) => f === "shared/s.test.js").length, 2);
    const full = realFullRun(dir);
    assert.equal(listed.total, full.length);
    assert.equal(listed.selected < listed.total, true);
  });

  await test("real vitest through the default guarded runner: probeSelectedRatio end to end (promote + keep, nothing executed)", async () => {
    const { dir, mark } = makeVitestFixture("single");
    const sel = (file) => ({ mode: "related", files: [file], dataFiles: [], pathReaders: [], testCommands: [`./node_modules/.bin/vitest related --run "${file}"`] });
    const cfg = { gates: { network_isolation: false, env_allowlist: [] } };
    // leaf.js -> 3 of 4 specs (75 %), other.js -> 1 of 4 (25 %)
    const hi = await probeSelectedRatio({ repo: dir, config: cfg, sel: sel("src/leaf.js"), ratio: 0.5, env: {}, readMemory: () => 8 * GiB });
    assert.deepEqual([hi.outcome, hi.selected, hi.total], ["promoted", 3, 4], JSON.stringify(hi));
    const lo = await probeSelectedRatio({ repo: dir, config: cfg, sel: sel("src/other.js"), ratio: 0.5, env: {}, readMemory: () => 8 * GiB });
    assert.deepEqual([lo.outcome, lo.selected, lo.total], ["kept_related", 1, 4], JSON.stringify(lo));
    assert.equal(fs.existsSync(mark), false, "no test executed by the probes");
  });
}

// ---------------------------------------------------------------------------
// Backlog #3 (k): tests.retry_selected_ratio_paths (probe afresh for small
// changes in widely imported paths)
// ---------------------------------------------------------------------------
await test("(k) config: default [], validation, digest only when the ratio is on and paths set", () => {
  assert.deepEqual(DEFAULTS.tests.retry_selected_ratio_paths, []);
  assert.deepEqual(resolveRetrySelectedRatioPaths({}), []);
  assert.deepEqual(resolveRetrySelectedRatioPaths({ tests: { retry_selected_ratio_paths: ["a/**", "", 3] } }), ["a/**"]);
  assert.equal(validateNewConfig({ tests: { retry_selected_ratio_paths: ["packages/core/src/**"] } }).errors.length, 0);
  assert.ok(validateNewConfig({ tests: { retry_selected_ratio_paths: "x" } }).errors.length > 0);
  assert.ok(validateNewConfig({ tests: { retry_selected_ratio_paths: [""] } }).errors.length > 0);
  assert.ok(validateNewConfig({ tests: { retry_selected_ratio_paths: [1] } }).errors.length > 0);
  const base = { gates: { retry_gate: "related", commands: ["npx vitest run"], retry_full_selected_ratio: 0.5 } };
  const withPaths = { gates: { ...base.gates, retry_selected_ratio_paths: ["packages/core/src/**"] } };
  assert.equal(relatedGateConfigDigest({ gates: { ...base.gates, retry_selected_ratio_paths: [] } }), relatedGateConfigDigest(base));
  assert.notEqual(relatedGateConfigDigest(withPaths), relatedGateConfigDigest(base));
  assert.notEqual(lastGateKeyOf("k", withPaths), lastGateKeyOf("k", base));
  // Ratio off: the paths are irrelevant, digest unchanged.
  const off = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
  assert.equal(relatedGateConfigDigest({ gates: { ...off.gates, retry_selected_ratio_paths: ["a/**"] } }), relatedGateConfigDigest(off));
  const rt = toRuntimeConfig(toNewLayoutConfig({ gates: { retry_selected_ratio_paths: ["p/**"] } }));
  assert.deepEqual(rt.gates.retry_selected_ratio_paths, ["p/**"]);
  const schema = JSON.parse(fs.readFileSync(path.join(repoRoot, "config.schema.json"), "utf8"));
  assert.equal(schema.properties.tests.properties.retry_selected_ratio_paths.type, "array");
});

await test("(k) trigger: one input under a configured glob probes; elsewhere / empty paths do not", () => {
  const one = (f) => mkSel(0, { files: [f] });
  assert.equal(shouldProbeSelectedRatio(one("packages/core/src/pricing/a.ts"), 0.5, ["packages/core/src/**"]), true);
  assert.equal(shouldProbeSelectedRatio(one("apps/web/src/a.ts"), 0.5, ["packages/core/src/**"]), false);
  assert.equal(shouldProbeSelectedRatio(one("packages/core/src/pricing/a.ts"), 0.5, []), false);
  assert.equal(shouldProbeSelectedRatio(one("packages/core/src/pricing/a.ts"), 0.5), false);
  assert.equal(shouldProbeSelectedRatio(one("packages/core/src/pricing/a.ts"), null, ["packages/core/src/**"]), false, "ratio off never probes");
});

const K_PATHS = ["src/**"];
await test("(k) wiring: 1 input under a configured path probes afresh; >= 50 % runs FULL, < 50 % keeps RELATED", () => {
  const hi = runDriver(makeWiringRepo({ ratio: 0.5, ratioPaths: K_PATHS, changed: 1, fakeRatio: { ratios: [{ selected: 65, total: 100 }] } }));
  assert.equal(hi.listerLog.length, 1);
  assert.equal(hi.listerLog[0].files.length, 1);
  assert.deepEqual(hi.result.fullReason, { reason: "selected_ratio", count: 65, total: 100, threshold: 0.5 });
  assert.equal(hi.result.relatedGate, null);
  assert.deepEqual(hi.gateLog, ["FULL"]);
  assert.equal(hi.probeEvents.length, 1);
  const lo = runDriver(makeWiringRepo({ ratio: 0.5, ratioPaths: K_PATHS, changed: 1, fakeRatio: { ratios: [{ selected: 49, total: 100 }] } }));
  assert.equal(lo.listerLog.length, 1);
  assert.ok(lo.result.relatedGate);
  assert.equal(lo.result.fullReason, null);
  assert.equal(lo.gateLog.length, 1);
  assert.ok(lo.gateLog[0].startsWith("RELATED:"));
});

await test("(k) wiring: same 1-file input with the key empty or absent = old behaviour (no probe); non-matching path no probe", () => {
  for (const ratioPaths of [null, [], ["other/**"]]) {
    const r = runDriver(makeWiringRepo({ ratio: 0.5, ratioPaths, changed: 1, fakeRatio: { ratios: [{ selected: 99, total: 100 }] } }));
    assert.equal(r.listerLog.length, 0, JSON.stringify(ratioPaths));
    assert.equal(r.probeEvents.length, 0);
    assert.ok(r.result.relatedGate);
    assert.ok(r.gateLog[0].startsWith("RELATED:"));
  }
});

await test("(k) wiring: probe failure keeps RELATED (fail-safe) for a 1-file path-triggered probe", () => {
  const dir = makeWiringRepo({ ratio: 0.5, ratioPaths: K_PATHS, changed: 1, fakeRatio: { ratios: [{ selected: 99, total: 100 }] } });
  const r = runDriver(dir, {}, { AUTOPILOT_TEST_SELECTED_RATIO_AVAILABLE_BYTES: String(1 * GiB) });
  assert.ok(r.result.relatedGate);
  assert.equal(r.gateLog.length, 1);
  assert.ok(r.gateLog[0].startsWith("RELATED:"));
  assert.equal(r.probeEvents.length, 1);
  assert.equal(r.probeEvents[0].outcome, "fallback");
  assert.equal(r.probeEvents[0].reason, "low_memory");
  const dir2 = makeWiringRepo({ ratio: 0.5, ratioPaths: K_PATHS, changed: 1, fakeRatio: { mode: "crash" } });
  const r2 = runDriver(dir2);
  assert.ok(r2.result.relatedGate);
  assert.equal(r2.probeEvents[0].outcome, "fallback");
});

await test("(k) wiring: a valid interrupted-gate resume record is honoured, no new probe decision discards finished tests", () => {
  const relatedCmd = (dir) => runDriver(dir, {}, {}).result.commands[0];
  // Learn the exact RELATED command for this repo shape, then plant records.
  const probeDir = makeWiringRepo({ ratio: 0.5, ratioPaths: K_PATHS, changed: 1, fakeRatio: { ratios: [{ selected: 1, total: 100 }] } });
  const relatedCommand = relatedCmd(probeDir);
  assert.ok(relatedCommand.includes("related"));
  const KEY = "k-resume-key";
  const plant = (dir, commands) => {
    const gatesDir = path.join(dir, ".autopilot", "missions", "001-sr", "gates");
    fs.mkdirSync(gatesDir, { recursive: true });
    const rec = createGateResumeRecord(KEY, commands);
    rec.commandResults["0"] = { command: commands[0], ok: false, durationMs: 5 };
    saveGateResumeRecord(path.join(gatesDir, "gate-resume.json"), rec);
  };
  // Interrupted RELATED gate + a probe that WOULD promote: the probe is skipped, RELATED continues.
  const d1 = makeWiringRepo({ ratio: 0.5, ratioPaths: K_PATHS, changed: 1, fakeRatio: { ratios: [{ selected: 99, total: 100 }] } });
  plant(d1, [relatedCommand]);
  const r1 = runDriver(d1, { resumeKey: KEY });
  assert.equal(r1.listerLog.length, 0, "no probe while a valid related resume record exists");
  assert.equal(r1.probeEvents.length, 0);
  assert.ok(r1.result.relatedGate);
  assert.equal(r1.result.fullReason, null);
  assert.ok(r1.stdout.includes("resuming the interrupted related gate"));
  // Interrupted early-FULL gate + a probe that would now keep RELATED: FULL is continued, not swapped.
  const d2 = makeWiringRepo({ ratio: 0.5, ratioPaths: K_PATHS, changed: 1, fakeRatio: { ratios: [{ selected: 1, total: 100 }] } });
  plant(d2, ["./node_modules/.bin/vitest run"]);
  const r2 = runDriver(d2, { resumeKey: KEY });
  assert.equal(r2.listerLog.length, 0);
  assert.equal(r2.result.relatedGate, null);
  assert.equal(r2.result.fullReason.reason, "selected_ratio");
  assert.deepEqual(r2.gateLog, ["FULL"]);
  assert.ok(r2.stdout.includes("resuming the interrupted FULL gate"));
  // A record for another command (stale) does not suppress the probe.
  const d3 = makeWiringRepo({ ratio: 0.5, ratioPaths: K_PATHS, changed: 1, fakeRatio: { ratios: [{ selected: 99, total: 100 }] } });
  plant(d3, ["something else"]);
  const r3 = runDriver(d3, { resumeKey: KEY });
  assert.equal(r3.listerLog.length, 1);
  assert.equal(r3.result.fullReason?.reason, "selected_ratio");
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
