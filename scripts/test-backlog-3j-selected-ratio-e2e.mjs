#!/usr/bin/env node
// Backlog #3 (j) end-to-end, BOTH loops (standalone + SpecKit) through the real
// orchestrator subprocess: tests.retry_full_selected_ratio promotes a near-full
// related retry gate to an early FULL.
//   S1  early FULL + verifier PASS      -> tasks marked, ONE full, zero confirmations
//   S2  verifier deny + changed delta   -> retry from the FULL anchor; RELATED + approval => fresh FULL CONFIRMATION
//   S3  verifier deny + identical delta -> early FULL reused from the passing-result cache (no new gate, no probe)
//   S4  clean resume between gate and verdict -> gate result reused, no second FULL, no second probe
//   S5  blocking red early FULL         -> retry selects the unresolved failing test
//   S6  threshold changes on resume     -> a cached result recorded under the old policy is NOT reused
// The probe is replaced by scripts/test-fixtures/fake-selected-ratio-lister.mjs
// (AUTOPILOT_TEST_SELECTED_RATIO_LISTER); the vitest command is a real-shaped
// ./node_modules/.bin/vitest stub so the production command parser is exercised.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { fixtureGit } from "./test-fixtures/fixture-git.mjs";
import {
  makeFixtureRepo,
  makeSpecKitWorkflowOnly,
  writeConfig,
  runAutopilot,
  runAutopilotUntilMarker,
  cleanup as cleanupHarnessDirs,
} from "./test-fixtures/workflow-order-harness.mjs";
import fsx from "node:fs";
import os from "node:os";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fakeLister = path.join(__dirname, "test-fixtures", "fake-selected-ratio-lister.mjs");
const fakeVitest = path.join(__dirname, "test-fixtures", "fake-vitest-bin.mjs");
const GiB = 1024 * 1024 * 1024;
const FILES = Array.from({ length: 20 }, (_, i) => `src/f${String(i + 1).padStart(2, "0")}.ts`);

let passed = 0;
let failed = 0;
async function test(name, fn) {
  if (process.env.SR_ONLY && !name.includes(process.env.SR_ONLY)) return;
  try { await fn(); passed += 1; console.log(`PASS ${name}`); }
  catch (err) { failed += 1; console.error(`FAIL ${name}`); console.error(err?.stack || err); }
}

function makeBin(body) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-3j-e2e-bin-"));
  const target = path.join(binDir, "cursor-agent");
  fs.writeFileSync(target, body, "utf8");
  fs.chmodSync(target, 0o755);
  return { binDir, cleanup: () => fs.rmSync(binDir, { recursive: true, force: true }) };
}

// Scenario knobs (read by the fake agent from .autopilot/scenario.json):
//   denyRuns: comma list of 1-based verifier run numbers (whole mission) that return FAIL
//   retry: "changed" | "identical" | "fix"   what the implementer does on a retry round
//   red: true  -> the first implementer round leaves a failing test (tests/a.test.ts)
function agentScript(loop) {
  const planner = loop === "standalone"
    ? `  planner)
    MDIR=$(ls -d .autopilot/missions/* 2>/dev/null | head -n 1 || true)
    if [ -z "$MDIR" ]; then MDIR=".autopilot/missions/001-sr-sa"; fi
    mkdir -p "$MDIR"
    printf '# Plan\\n\\nStandalone selected-ratio e2e.\\n' > "$MDIR/PLAN.md"
    printf '## Phase 1: Impl\\n\\n- [ ] T1.1 Create the twenty source files — files: ${FILES.join(", ")}, tests/a.test.ts ; accept: files exist ; verify: true\\n' > "$MDIR/TASKS.md"
    printf 'planner ok\\n'
    ;;`
    : `  planner)
    STEP=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Planning phase: \\(.*\\)\\.$/\\1/p' | head -n 1)
    mkdir -p .specify specs/001-sr-sk
    case "$STEP" in
      specify)
        printf '{"feature_directory":"specs/001-sr-sk"}' > .specify/feature.json
        printf '# Spec\\n\\nSelected ratio speckit.\\n' > specs/001-sr-sk/spec.md
        ;;
      plan)
        printf '# Plan\\n\\nSelected ratio speckit plan.\\n' > specs/001-sr-sk/plan.md
        ;;
      tasks)
        printf '## Phase 1: Setup\\n\\n- [ ] Create src/p1.ts\\n\\n## Phase 2: Feature\\n\\n- [ ] Create the twenty source files ${FILES.join(" ")}\\n' > specs/001-sr-sk/tasks.md
        ;;
    esac
    printf 'planner ok\\n'
    ;;`;
  const phase1 = loop === "speckit"
    ? `    if printf '%s\\n' "$PROMPT" | grep -q 'Create src/p1.ts'; then
      printf 'export const p1 = 1;\\n' > src/p1.ts
      printf 'implementer ok\\nAUTOPILOT_TASK_RESULT={"summary":"ok","taskLocalCheck":{"command":"true","status":"passed","exitCode":0,"summary":"ok"}}\\n'
      exit 0
    fi
`
    : "";
  return `#!/bin/sh
set -eu
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
SC=.autopilot/scenario.json
knob() { node -e 'const s=JSON.parse(require("fs").readFileSync(".autopilot/scenario.json","utf8"));const v=s[process.argv[1]];process.stdout.write(v===undefined?"":String(v))' "$1"; }
bump() { N=$(cat ".autopilot/$1" 2>/dev/null || echo 0); N=$((N+1)); echo "$N" > ".autopilot/$1"; echo "$N"; }
case "$ROLE" in
${planner}
  plan_reviewer|code_reviewer)
    PREV=$(printf '%s\\n' "$PROMPT" | node -e 'const t=require("fs").readFileSync(0,"utf8");const i=t.indexOf("Previous findings from all earlier review rounds");const out=[];if(i>=0){for(const l of t.slice(i).split("\\n")){const m=/^\\d+\\. (.*)$/.exec(l);if(m)out.push({finding:m[1],status:"fixed"});}}console.log(JSON.stringify(out))')
    printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[],"previous":%s}\\n' "$PREV"
    ;;
  verifier)
    N=$(( $(grep -l '"role": *"verifier"' .autopilot/missions/*/runs/*/result.json 2>/dev/null | wc -l) + 1 ))
    DENY=$(knob denyRuns)
    PREV=$(printf '%s\\n' "$PROMPT" | node -e 'const t=require("fs").readFileSync(0,"utf8");const i=t.indexOf("Previous findings from all earlier review rounds");const out=[];if(i>=0){for(const l of t.slice(i).split("\\n")){const m=/^\\d+\\. (.*)$/.exec(l);if(m)out.push({finding:m[1],status:"fixed"});}}console.log(JSON.stringify(out))')
    # The verifier is read-only: the test itself drops .autopilot/hung-once after killing the run.
    if [ "$N" = "$(knob hangRun)" ] && [ ! -f .autopilot/hung-once ]; then
      sleep 120
    fi
    case ",$DENY," in *",$N,"*) DENYNOW=1 ;; *) DENYNOW=0 ;; esac
    if [ "$DENYNOW" = "1" ]; then
      printf 'AUTOPILOT_REVIEW={"decision":"FAIL","findings":[{"tasks":["T1.1"],"location":"src/f01.ts","problem":"DENYMARK src/f01.ts is incomplete.","correction":"Complete src/f01.ts."}],"previous":%s}\\n' "$PREV"
    else
      printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[],"previous":%s}\\n' "$PREV"
    fi
    ;;
  implementer)
    mkdir -p src tests .autopilot
${phase1}    N=$(bump impl-count)
    if [ "$N" = "1" ]; then
      for i in $(seq -w 1 20); do printf "export const f$i = $i;\\n" > "src/f$i.ts"; done
      printf 'test("a", () => {});\\n' > tests/a.test.ts
      if [ "$(knob red)" = "true" ]; then touch .autopilot/red; fi
    else
      case "$(knob retry)" in
        changed) printf 'export const f01 = 1001; // DENYMARK fixed\\n' > src/f01.ts ;;
        identical) : ;;
        fix) touch .autopilot/test-fixed; printf 'export const f02 = 2002; // fixed\\n' > src/f02.ts ;;
      esac
    fi
    printf 'implementer ok\\nAUTOPILOT_TASK_RESULT={"summary":"ok","taskLocalCheck":{"command":"true","status":"passed","exitCode":0,"summary":"ok"}}\\n'
    ;;
  *)
    printf 'ok\\n'
    ;;
esac
`;
}

const cleanupDirs = [];
function setupRepo(loop, { scenario = {}, ratios = [{ selected: 60, total: 100 }], ratio = 0.5, listerMode = "ok" } = {}) {
  const repo = makeFixtureRepo(`sr-${loop}`);
  if (loop === "speckit") makeSpecKitWorkflowOnly(repo);
  fs.writeFileSync(path.join(repo, "package.json"), '{"name":"sr","type":"module"}\n');
  fs.mkdirSync(path.join(repo, "node_modules", ".bin"), { recursive: true });
  fs.copyFileSync(fakeVitest, path.join(repo, "node_modules", ".bin", "vitest"));
  fs.chmodSync(path.join(repo, "node_modules", ".bin", "vitest"), 0o755);
  fixtureGit(["add", "-A"], { cwd: repo });
  fixtureGit(["commit", "-q", "-m", "gate stub"], { cwd: repo });
  writeConfig(repo, {
    planningFramework: loop,
    gatesCommands: ["./node_modules/.bin/vitest run"],
    networkIsolation: false,
    baselineCheck: loop === "standalone",
  });
  setRatioConfig(repo, ratio);
  fs.mkdirSync(path.join(repo, ".autopilot"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".autopilot", "scenario.json"), JSON.stringify(scenario));
  fs.writeFileSync(path.join(repo, ".autopilot", "fake-ratio.json"), JSON.stringify({ ratios, mode: listerMode }));
  return repo;
}
function setRatioConfig(repo, ratio) {
  const cfgPath = path.join(repo, ".autopilot", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  // The first run migrates the fixture config to the v4 layout (tests.* / workflow.final_review).
  const t = cfg.tests || cfg.gates;
  t.retry_gate = "related";
  if (ratio === null) delete t.retry_full_selected_ratio; else t.retry_full_selected_ratio = ratio;
  if (cfg.workflow) { if ("final_review" in cfg.workflow) cfg.workflow.final_review = false; else cfg.workflow.finalReview = false; }
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}
function withEnv(extra, fn) {
  const env = {
    AUTOPILOT_TEST_SELECTED_RATIO_LISTER: fakeLister,
    AUTOPILOT_TEST_SELECTED_RATIO_AVAILABLE_BYTES: String(8 * GiB),
    ...extra,
  };
  const prior = {};
  for (const k of Object.keys(env)) { prior[k] = process.env[k]; process.env[k] = env[k]; }
  const restore = () => { for (const k of Object.keys(env)) { if (prior[k] === undefined) delete process.env[k]; else process.env[k] = prior[k]; } };
  try {
    const out = fn();
    if (out && typeof out.then === "function") return out.finally(restore);
    restore();
    return out;
  } catch (e) { restore(); throw e; }
}
const lines = (repo, rel) => { try { return fs.readFileSync(path.join(repo, rel), "utf8").split("\n").filter(Boolean); } catch { return []; } };
function watchEvents(repo) {
  const out = [];
  const dir = path.join(repo, ".autopilot", "missions");
  if (!fs.existsSync(dir)) return out;
  for (const m of fs.readdirSync(dir)) for (const l of lines(repo, `.autopilot/missions/${m}/watch-events.jsonl`)) { try { out.push(JSON.parse(l)); } catch { /* skip */ } }
  return out;
}
function runsByRole(repo, role) {
  const out = [];
  const dir = path.join(repo, ".autopilot", "missions");
  if (!fs.existsSync(dir)) return out;
  for (const m of fs.readdirSync(dir)) {
    const rd = path.join(dir, m, "runs");
    if (!fs.existsSync(rd)) continue;
    for (const id of fs.readdirSync(rd).sort()) {
      try { const j = JSON.parse(fs.readFileSync(path.join(rd, id, "result.json"), "utf8")); if (j.role === role) out.push(j); } catch { /* skip */ }
    }
  }
  return out;
}
const stateOf = (repo) => JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
const fullCount = (repo) => lines(repo, ".autopilot/gate-log.txt").filter((l) => l === "FULL").length;
const relatedLines = (repo) => lines(repo, ".autopilot/gate-log.txt").filter((l) => l.startsWith("RELATED:"));
const confirmations = (repo) => watchEvents(repo).filter((e) => e.type === "gate_start" && e.fullConfirmation === true);
const promotedStarts = (repo) => watchEvents(repo).filter((e) => e.type === "gate_start" && e.fullReason?.reason === "selected_ratio");
const probeEvents = (repo) => watchEvents(repo).filter((e) => e.type === "selected_ratio_probe");
const listerCalls = (repo) => lines(repo, ".autopilot/lister-log.jsonl").length;
function tasksTicked(repo) {
  const state = stateOf(repo);
  return state.phase === "complete";
}

// SpecKit verifies phase 1 (setup) first, so the phase under test is verifier run 2.
const denyRun = (loop) => (loop === "speckit" ? "2" : "1");
const vOffset = (loop) => (loop === "speckit" ? 1 : 0);

for (const loop of ["standalone", "speckit"]) {
  // The baseline FULL (standalone) / phase-1 FULL (SpecKit) both precede the
  // phase under test, so they count as `base` FULL runs.
  const base = 1;

  await test(`[${loop}] S1 early FULL + verifier PASS: tasks marked, one FULL for the phase, zero confirmations`, () => {
    const repo = setupRepo(loop, { scenario: {} });
    const { binDir, cleanup } = makeBin(agentScript(loop));
    try {
      const run = withEnv({}, () => runAutopilot(repo, binDir, { request: `sr s1 ${loop}`, timeoutMs: 180000 }));
      assert.equal(run.status, 0, `STDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
      assert.equal(tasksTicked(repo), true);
      assert.equal(fullCount(repo), base + 1, lines(repo, ".autopilot/gate-log.txt").join(" | "));
      assert.deepEqual(relatedLines(repo), []);
      assert.equal(confirmations(repo).length, 0);
      assert.equal(run.stdout.includes("full confirmation gate"), false);
      assert.equal(listerCalls(repo), 1, lines(repo, ".autopilot/lister-log.jsonl").join("\n").slice(0, 600) + JSON.stringify(probeEvents(repo)));
      const promoted = promotedStarts(repo);
      assert.equal(promoted.length, 1);
      assert.deepEqual(promoted[0].fullReason, { reason: "selected_ratio", count: 60, total: 100, threshold: 0.5 });
      assert.equal(promoted[0].relatedGate, undefined);
      const probes = probeEvents(repo);
      assert.equal(probes.length, 1);
      assert.equal(probes[0].outcome, "promoted");
      assert.equal(runsByRole(repo, "verifier").length, 1 + vOffset(loop));
      const tasks = fs.readdirSync(path.join(repo, ".autopilot", "missions")).length;
      assert.ok(tasks >= 1);
    } finally { cleanup(); cleanupHarnessDirs(); }
  });

  await test(`[${loop}] S2 verifier deny + changed delta: retry from the FULL anchor; RELATED + approval owes a fresh FULL CONFIRMATION`, () => {
    const repo = setupRepo(loop, { scenario: { denyRuns: denyRun(loop), retry: "changed" } });
    const { binDir, cleanup } = makeBin(agentScript(loop));
    try {
      const run = withEnv({}, () => runAutopilot(repo, binDir, { request: `sr s2 ${loop}`, timeoutMs: 240000 }));
      assert.equal(run.status, 0, `STDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
      assert.equal(tasksTicked(repo), true);
      const rel = relatedLines(repo);
      assert.equal(rel.length, 1, lines(repo, ".autopilot/gate-log.txt").join(" | "));
      assert.equal(rel[0], "RELATED:src/f01.ts", "the retry selects only the changed file relative to the early FULL anchor");
      assert.equal(fullCount(repo), base + 2, "early FULL + the FULL CONFIRMATION after the RELATED approval");
      assert.equal(confirmations(repo).length, 1);
      assert.equal(promotedStarts(repo).length, 1);
      assert.equal(listerCalls(repo), 1, "the 1-input retry is under the probe threshold");
      assert.equal(runsByRole(repo, "verifier").length, 2 + vOffset(loop));
    } finally { cleanup(); cleanupHarnessDirs(); }
  });

  await test(`[${loop}] S3 verifier deny + identical delta: the early FULL is reused from the passing-result cache`, () => {
    const repo = setupRepo(loop, { scenario: { denyRuns: denyRun(loop), retry: "identical" } });
    const { binDir, cleanup } = makeBin(agentScript(loop));
    try {
      const run = withEnv({}, () => runAutopilot(repo, binDir, { request: `sr s3 ${loop}`, timeoutMs: 240000 }));
      assert.equal(run.status, 0, `STDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
      assert.equal(tasksTicked(repo), true);
      assert.equal(fullCount(repo), base + 1, "no second FULL: the identical delta reuses the early FULL");
      assert.deepEqual(relatedLines(repo), []);
      assert.equal(confirmations(repo).length, 0);
      assert.equal(listerCalls(repo), 1, "the cache hit does not probe again");
      assert.equal(runsByRole(repo, "verifier").length, 2 + vOffset(loop));
    } finally { cleanup(); cleanupHarnessDirs(); }
  });

  await test(`[${loop}] S5 blocking red early FULL: the retry selects the unresolved failing test`, () => {
    const repo = setupRepo(loop, { scenario: { red: true, retry: "fix" } });
    const { binDir, cleanup } = makeBin(agentScript(loop));
    try {
      const run = withEnv({}, () => runAutopilot(repo, binDir, { request: `sr s5 ${loop}`, timeoutMs: 240000 }));
      assert.equal(run.status, 0, `STDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
      assert.equal(tasksTicked(repo), true);
      const rel = relatedLines(repo);
      assert.equal(rel.length >= 1, true, lines(repo, ".autopilot/gate-log.txt").join(" | "));
      assert.ok(rel[0].split(":")[1].split(",").includes("tests/a.test.ts"), `retry must carry the unresolved test: ${rel[0]}`);
      assert.ok(rel[0].includes("src/f02.ts"));
      assert.equal(promotedStarts(repo).length, 1);
      assert.equal(promotedStarts(repo)[0].relatedGate, undefined);
    } finally { cleanup(); cleanupHarnessDirs(); }
  });

  await test(`[${loop}] S4 clean resume between gate and verdict: the early FULL result is reused, no second FULL, no second probe`, async () => {
    const repo = setupRepo(loop, { scenario: { hangRun: loop === "speckit" ? 2 : 1 } });
    const { binDir, cleanup } = makeBin(agentScript(loop));
    try {
      const run1 = await withEnv({}, () => runAutopilotUntilMarker(repo, binDir, { request: `sr s4 ${loop}`, markerFile: path.join(repo, ".autopilot", "never-written.marker"), readyWhen: () => fullCount(repo) >= base + 1, settleMs: 4000, timeoutMs: 180000 }));
      assert.ok(run1.readyObserved && run1.killed, `run1 not killed at the verifier: ${run1.stderr.slice(-300)}\n${run1.stdout.slice(-1500)}`);
      assert.equal(fullCount(repo), base + 1, "the early FULL ran before the kill");
      assert.equal(stateOf(repo).phase === "complete", false);
      fs.writeFileSync(path.join(repo, ".autopilot", "hung-once"), "1");
      const run2 = withEnv({}, () => runAutopilot(repo, binDir, { request: `sr s4 ${loop}`, timeoutMs: 180000 }));
      assert.equal(run2.status, 0, `STDOUT:\n${run2.stdout}\nSTDERR:\n${run2.stderr}`);
      assert.equal(tasksTicked(repo), true);
      assert.ok(run2.stdout.includes("gate result reused on resume (digest unchanged)"), run2.stdout.slice(-1500));
      assert.equal(fullCount(repo), base + 1, "no second FULL after the resume");
      assert.equal(listerCalls(repo), 1, "no second probe after the resume");
      assert.equal(confirmations(repo).length, 0);
      assert.deepEqual(relatedLines(repo), []);
    } finally { cleanup(); cleanupHarnessDirs(); }
  });

  await test(`[${loop}] S6 threshold changes while stopped between gate and verdict: the cached RELATED result is NOT reused`, async () => {
    const repo = setupRepo(loop, { ratio: null, scenario: { hangRun: loop === "speckit" ? 2 : 1 } });
    const { binDir, cleanup } = makeBin(agentScript(loop));
    try {
      const run1 = await withEnv({}, () => runAutopilotUntilMarker(repo, binDir, { request: `sr s6 ${loop}`, markerFile: path.join(repo, ".autopilot", "never-written.marker"), readyWhen: () => relatedLines(repo).length >= 1, settleMs: 4000, timeoutMs: 180000 }));
      assert.ok(run1.readyObserved && run1.killed, `run1 not killed at the verifier: ${run1.stderr.slice(-300)}\n${run1.stdout.slice(-1500)}`);
      assert.equal(relatedLines(repo).length, 1, "ratio off: the 20-input gate ran RELATED");
      assert.equal(listerCalls(repo), 0);
      const before = lines(repo, ".autopilot/gate-log.txt").length;
      setRatioConfig(repo, 0.5);
      fs.writeFileSync(path.join(repo, ".autopilot", "hung-once"), "1");
      const run2 = withEnv({}, () => runAutopilot(repo, binDir, { request: `sr s6 ${loop}`, timeoutMs: 180000 }));
      assert.equal(run2.status, 0, `STDOUT:\n${run2.stdout}\nSTDERR:\n${run2.stderr}`);
      assert.equal(run2.stdout.includes("gate result reused on resume"), false, "the old-policy RELATED result must not be reused");
      assert.ok(lines(repo, ".autopilot/gate-log.txt").length > before, "a new gate ran under the new policy");
      assert.equal(tasksTicked(repo), true);
    } finally { cleanup(); cleanupHarnessDirs(); }
  });

  await test(`[${loop}] S7 probe fallback (low memory): the original RELATED runs exactly once, a FULL CONFIRMATION follows the approval`, () => {
    const repo = setupRepo(loop, { scenario: {} });
    const { binDir, cleanup } = makeBin(agentScript(loop));
    try {
      const run = withEnv({ AUTOPILOT_TEST_SELECTED_RATIO_AVAILABLE_BYTES: String(GiB) }, () => runAutopilot(repo, binDir, { request: `sr s7 ${loop}`, timeoutMs: 180000 }));
      assert.equal(run.status, 0, `STDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
      assert.equal(tasksTicked(repo), true);
      assert.equal(relatedLines(repo).length, 1, lines(repo, ".autopilot/gate-log.txt").join(" | "));
      assert.equal(listerCalls(repo), 0);
      assert.equal(promotedStarts(repo).length, 0);
      const probes = probeEvents(repo);
      assert.equal(probes.length, 1);
      assert.equal(probes[0].outcome, "fallback");
      assert.equal(probes[0].reason, "low_memory");
      assert.equal(confirmations(repo).length, 1);
    } finally { cleanup(); cleanupHarnessDirs(); }
  });
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
