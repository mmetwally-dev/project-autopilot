#!/usr/bin/env node
// Regression tests for:
// A. After GATE_NO_PROGRESS stop, next `ap run` clears gate-derived findings and
//    re-runs the full phase gate first (no implementer run with old findings) in
//    BOTH standalone and SpecKit loops.
// B. State excerpt shape (phase=implementing, reviewFeedback has <key>:gate and
//    gate findings, fixFindingBatches has remainingIndexes, failedGate=null,
//    phaseCheckpointError=NO_PROGRESS, unchanged tree) re-runs the full gate
//    first instead of sending stale gate findings to the implementer.
// C. `ap rebase --note "<text>"` on an escalated mission whose error is not
//    PHASE_CHECKPOINT_DRIFT records/clears the note only (no checkpoint or
//    baseline change) instead of refusing.

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  makeFixtureRepo,
  makeFixtureBin,
  makeSpecKitPhaseFixture,
  setScenario,
  writeConfig,
  runAutopilot,
  readObservedEvents,
  cleanup,
} from "./test-fixtures/workflow-order-harness.mjs";
import {
  createCheckpoint,
  deltaDigest,
  phaseTaskDigest,
  CHECKPOINT_STATE_KEY,
} from "./phase-stage-checkpoint.mjs";
import {
  ensureBaseline,
  sanitizeKeySegment,
  scopedDelta,
} from "./implementation-baseline.mjs";
import * as standalone from "../adapters/standalone.mjs";
import * as speckit from "../adapters/speckit.mjs";

let passed = 0;
let failed = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS ${name}`);
    passed += 1;
    return true;
  }
  console.error(`FAIL ${name}${detail !== undefined ? ` :: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  failed += 1;
  return false;
}

function git(cwd, args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return res.stdout;
}

function readState(repo) {
  const p = path.join(repo, ".autopilot", "state.json");
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
}

function writeState(repo, state) {
  const dir = path.join(repo, ".autopilot");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state, null, 2));
}

function missionDirOf(repo) {
  const root = path.join(repo, ".autopilot", "missions");
  if (!fs.existsSync(root)) return null;
  const dirs = fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory()).sort();
  return dirs.length ? path.join(root, dirs[dirs.length - 1]) : null;
}

function readWatchEvents(repo) {
  const mdir = missionDirOf(repo);
  if (!mdir) return [];
  const ePath = path.join(mdir, "watch-events.jsonl");
  if (!fs.existsSync(ePath)) return [];
  return fs.readFileSync(ePath, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter(Boolean);
}

function commitFixtureFiles(repo, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "commit fixture test files"]);
}

function runRebase(repo, args) {
  return spawnSync(
    process.execPath,
    [path.join(import.meta.dirname, "autopilot.mjs"), "rebase", "--repo", repo, ...args],
    { cwd: repo, encoding: "utf8", shell: false }
  );
}

// ── A. GATE_NO_PROGRESS -> ap run re-runs full gate first in BOTH loops ────────
for (const framework of ["standalone", "speckit"]) {
  const repo = makeFixtureRepo(`gnp-resume-${framework}`);
  const binDir = makeFixtureBin(`gnp-resume-${framework}`);
  try {
    const failFiles = Array.from({ length: 11 }, (_, i) => `tests/unit/unlinked-${i + 1}.test.mjs`);
    const files = {};
    for (const rel of failFiles) files[rel] = "process.exit(0);\n";
    files["scripts/test-all.mjs"] = [
      `import fs from "node:fs";`,
      `if (fs.existsSync(".autopilot/gate-pass-flag")) {`,
      `  console.log(" Test Files  11 passed (11)\\n Tests  11 passed (11)");`,
      `  process.exit(0);`,
      `}`,
      `const files = ${JSON.stringify(failFiles)};`,
      `for (const f of files) console.log(\` ❯ \${f} (1 tests | 1 failed) 5ms\`);`,
      `for (const f of files) console.log(\` FAIL  \${f} > suite > check 1\\nAssertionError: pre-existing failure\`);`,
      `console.log(" Test Files  11 failed | 0 passed (11)");`,
      `console.log(" Tests  11 failed | 0 passed (11)");`,
      `process.exit(1);`,
    ].join("\n") + "\n";
    if (framework === "speckit") {
      makeSpecKitPhaseFixture(repo);
      files["specs/001-fixture/spec.md"] = "# Spec\n\nFixture spec.\n";
      files["specs/001-fixture/plan.md"] = "# Plan\n\nFixture plan.\n";
      files["specs/001-fixture/tasks.md"] = "## Phase 1: Fixture phase\n\n- [ ] T001 Do the fixture task\n";
    } else {
      files[".autopilot/PLAN.md"] = "# Plan\n\nObjective: fixture mission.\n\n## Phase 1: Fixture phase\n\n- [ ] Do the fixture task\n";
    }
    commitFixtureFiles(repo, files);
    writeConfig(repo, {
      planningFramework: framework,
      gatesCommands: ["node scripts/test-all.mjs"],
      failureBudgets: { verificationFailureBudget: 5 },
      networkIsolation: false,
      baselineCheck: false,
    });
    setScenario(repo, "unlinked_gate_no_change");

    const run1 = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
    check(`${framework}/(A) run1 escalated`, run1.status !== 0, { status: run1.status });

    const state1 = readState(repo);
    const fbKey = `${framework}-phase:0`;
    check(`${framework}/(A) run1 stopped with GATE_NO_PROGRESS`,
      state1?.phase === "escalated" &&
      state1?.step === `${framework}_gate_no_progress` &&
      state1?.phaseCheckpointError?.code === "GATE_NO_PROGRESS",
      { phase: state1?.phase, step: state1?.step, err: state1?.phaseCheckpointError });

    check(`${framework}/(A) escalateGateNoProgress cleared failedGate, batch, and gate-derived feedback`,
      !state1?.failedGate?.[fbKey] &&
      !state1?.fixFindingBatches?.[fbKey] &&
      !state1?.reviewFeedback?.[`${fbKey}:gate`] &&
      !state1?.reviewFeedback?.[fbKey],
      {
        failedGate: state1?.failedGate,
        fixFindingBatches: state1?.fixFindingBatches,
        reviewFeedback: state1?.reviewFeedback,
      });

    const implCountBefore = readObservedEvents(repo).filter((e) => e.role === "implementer").length;
    const gateStartsBefore = readWatchEvents(repo).filter((e) => e.type === "gate_start").length;

    // Make the gate pass on resume without touching the git tree.
    fs.writeFileSync(path.join(repo, ".autopilot", "gate-pass-flag"), "pass\n");
    setScenario(repo, "happy_path");

    const run2 = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
    check(`${framework}/(A) run2 completed (exit 0)`, run2.status === 0, {
      status: run2.status,
      stderr: (run2.stderr || "").slice(-500),
    });

    const implCountAfter = readObservedEvents(repo).filter((e) => e.role === "implementer").length;
    const gateStartsAfter = readWatchEvents(repo).filter((e) => e.type === "gate_start").length;
    const verifierCountAfter = readObservedEvents(repo).filter((e) => e.role === "verifier").length;
    check(`${framework}/(A) run2 re-ran full gate first with 0 implementer runs and ran verifier`,
      gateStartsAfter > gateStartsBefore &&
      implCountAfter === implCountBefore &&
      verifierCountAfter >= 1,
      { gateStartsBefore, gateStartsAfter, implCountBefore, implCountAfter, verifierCountAfter });
  } finally {
    cleanup(repo, binDir);
  }
}

// ── B. State-excerpt shape (no failedGate, unchanged tree, stale gate feedback + batch) ──
for (const framework of ["speckit", "standalone"]) {
  const repo = makeFixtureRepo(`excerpt-shape-${framework}`);
  const binDir = makeFixtureBin(`excerpt-shape-${framework}`);
  try {
    const files = {
      "scripts/test-all.mjs": [
        `import fs from "node:fs";`,
        `if (fs.existsSync(".autopilot/gate-pass-flag")) {`,
        `  console.log(" Test Files  8 passed (8)\\n Tests  8 passed (8)");`,
        `  process.exit(0);`,
        `}`,
        `console.log(" Test Files  8 failed | 0 passed (8)");`,
        `process.exit(1);`,
      ].join("\n") + "\n",
    };
    const mission = framework === "standalone" ? "001-fixture-mission" : "001-fixture";
    if (framework === "speckit") {
      makeSpecKitPhaseFixture(repo);
      files["specs/001-fixture/spec.md"] = "# Spec\n\nFixture spec.\n";
      files["specs/001-fixture/plan.md"] = "# Plan\n\nFixture plan.\n";
      files["specs/001-fixture/tasks.md"] = "## Phase 1: Fixture phase\n\n- [ ] T001 Do the fixture task\n";
    }
    commitFixtureFiles(repo, files);
    if (framework === "standalone") {
      const mdir = path.join(repo, ".autopilot", "missions", mission);
      fs.mkdirSync(mdir, { recursive: true });
      fs.writeFileSync(path.join(mdir, "SPEC.md"), "# Spec\n\nFixture spec.\n");
      fs.writeFileSync(path.join(mdir, "PLAN.md"), "# Plan\n\nObjective: fixture mission.\n");
      fs.writeFileSync(path.join(mdir, "TASKS.md"), "## Phase 1: Fixture phase\n\n- [ ] Do the fixture task — accept: done ; verify: none\n");
    }
    writeConfig(repo, {
      planningFramework: framework,
      gatesCommands: ["node scripts/test-all.mjs"],
      failureBudgets: { verificationFailureBudget: 5 },
      networkIsolation: false,
      baselineCheck: false,
    });
    setScenario(repo, "happy_path");
    const phaseIdx = 0;
    const fbKey = `${framework}-phase:${phaseIdx}`;
    const baselineKey = `mission-${sanitizeKeySegment(mission)}-phase-${phaseIdx}`;
    let phase;
    let deltaOpts = null;
    if (framework === "standalone") {
      const phases = standalone.phases(repo, mission);
      phase = phases[phaseIdx];
      deltaOpts = { mission, declaredPaths: standalone.declaredDeliverables(repo, mission) };
      ensureBaseline(repo, `mission-${sanitizeKeySegment(mission)}`, deltaOpts);
      ensureBaseline(repo, baselineKey, deltaOpts);
    } else {
      const cfg = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "config.json"), "utf8"));
      const phases = speckit.phases(repo, cfg.planning?.speckit?.task_candidates || ["specs/*/tasks.md"]);
      phase = phases[phaseIdx];
      ensureBaseline(repo, baselineKey);
    }

    const currentDelta = deltaOpts ? scopedDelta(repo, baselineKey, deltaOpts) : scopedDelta(repo, baselineKey);
    const currentDigest = deltaDigest(currentDelta);
    const taskIdentities = phase.tasks.filter((t) => !t.done).map((t) => ({ file: t.file, text: t.text }));
    const checkpoint = createCheckpoint({
      framework,
      mission,
      phaseIndex: phaseIdx,
      phaseName: phase.name,
      tasks: taskIdentities,
      repoRoot: repo,
      baselineKey,
      at: "2026-12-07T13:32:42.177Z",
    });
    checkpoint.nextStage = "implementer";
    checkpoint.attempts = { implementer: 1, code_reviewer: 1, verifier: 0 };
    checkpoint.deltaDigest = currentDigest;

    // Exact scrubbed shape from .realdata/state-excerpt.json
    const staleGateFindings = Array.from({ length: 8 }, (_, i) =>
      `Phase gate FAIL (npx vitest run --exclude "tests/integration/**"): tests/unit/check-${i + 1}.test.ts — AssertionError: expected 500 to be 200`
    );
    writeState(repo, {
      version: 1,
      mission,
      request: "implement the fixture tasks",
      phase: "implementing",
      step: "implement",
      phaseIndex: phaseIdx,
      attempt: 1,
      ...(framework === "speckit" ? { speckitFeatureDir: "001-fixture" } : {}),
      [CHECKPOINT_STATE_KEY]: checkpoint,
      reviewFeedback: {
        [fbKey]: {
          findings: staleGateFindings,
          at: "2026-12-07T13:32:42.177Z",
        },
        [`${fbKey}:gate`]: {
          findings: [`Verification gate failed: npx vitest run --exclude "tests/integration/**"`],
          at: "2026-12-07T13:32:42.178Z",
          source: "automatic",
        },
      },
      fixFindingBatches: {
        [fbKey]: {
          total: 8,
          remainingIndexes: [4, 5, 6, 7],
        },
      },
      failedGate: null,
      phaseCheckpointError: {
        code: "NO_PROGRESS",
        evidence: {
          taskId: `${framework}:P1:T0:fixture`,
          consecutive: 2,
          limit: 2,
        },
      },
    });

    fs.writeFileSync(path.join(repo, ".autopilot", "gate-pass-flag"), "pass\n");

    const run = runAutopilot(repo, binDir, { request: "", timeoutMs: 120000 });
    check(`${framework}/(B) state-excerpt resume completed (exit 0)`, run.status === 0, {
      status: run.status,
      stderr: (run.stderr || "").slice(-500),
    });

    const observedEvents = readObservedEvents(repo);
    const implRuns = observedEvents.filter((e) => e.role === "implementer");
    const verifierRuns = observedEvents.filter((e) => e.role === "verifier");
    const stateAfter = readState(repo);
    check(`${framework}/(B) went straight to gate -> verifier with 0 implementer runs`,
      implRuns.length === 0 && verifierRuns.length === 1,
      { implRuns: implRuns.length, verifierRuns: verifierRuns.length, observedEvents });
    check(`${framework}/(B) cleared stale gate feedback, batch, and NO_PROGRESS error`,
      !stateAfter?.reviewFeedback?.[fbKey] &&
      !stateAfter?.reviewFeedback?.[`${fbKey}:gate`] &&
      !stateAfter?.fixFindingBatches?.[fbKey] &&
      !stateAfter?.phaseCheckpointError,
      {
        reviewFeedback: stateAfter?.reviewFeedback,
        fixFindingBatches: stateAfter?.fixFindingBatches,
        phaseCheckpointError: stateAfter?.phaseCheckpointError,
      });
  } finally {
    cleanup(repo, binDir);
  }
}

// ── C. ap rebase --note "<text>" on escalated mission with non-drift error ─────
{
  const repo = makeFixtureRepo("rebase-note-only");
  const binDir = makeFixtureBin("rebase-note-only");
  try {
    makeSpecKitPhaseFixture(repo);
    commitFixtureFiles(repo, {
      "specs/001-fixture/spec.md": "# Spec\n\nFixture spec.\n",
      "specs/001-fixture/plan.md": "# Plan\n\nFixture plan.\n",
      "specs/001-fixture/tasks.md": "## Phase 1: Fixture phase\n\n- [ ] T001 Do the fixture task\n",
    });
    writeConfig(repo, {
      planningFramework: "speckit",
      gatesCommands: ["node -e 'process.exit(0)'"],
      networkIsolation: false,
      baselineCheck: false,
    });
    const mission = "fixture-rebase-note";
    const baselineKey = `mission-${sanitizeKeySegment(mission)}-phase-0`;
    ensureBaseline(repo, baselineKey);
    const cfg = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "config.json"), "utf8"));
    const phase = speckit.phases(repo, cfg.planning?.speckit?.task_candidates || ["specs/*/tasks.md"])[0];
    const cp = createCheckpoint({
      framework: "speckit",
      mission,
      phaseIndex: 0,
      phaseName: phase.name,
      tasks: phase.tasks.map((t) => ({ file: t.file, text: t.text })),
      repoRoot: repo,
      baselineKey,
      at: "2026-12-07T13:32:42.177Z",
    });
    const origDigest = deltaDigest("unchanged-checkpoint-digest");
    cp.deltaDigest = origDigest;

    writeState(repo, {
      version: 1,
      mission,
      phase: "escalated",
      step: "speckit_gate_no_progress",
      phaseIndex: 0,
      speckitFeatureDir: "001-fixture",
      [CHECKPOINT_STATE_KEY]: cp,
      phaseCheckpointError: {
        code: "GATE_NO_PROGRESS",
        evidence: { reason: "no_file_changes" },
      },
    });

    // Without --note, ap rebase still refuses.
    const refuse = runRebase(repo, ["--yes"]);
    check("C: ap rebase without --note still refuses on GATE_NO_PROGRESS",
      refuse.status !== 0 && /refusing to rebase/i.test(refuse.stderr || ""),
      { status: refuse.status, stderr: refuse.stderr });

    // With --note, ap rebase records the note only without touching checkpoint/error.
    const setNote = runRebase(repo, ["--note", "ignore pre-existing checks", "--yes"]);
    check("C: ap rebase --note succeeds on GATE_NO_PROGRESS",
      setNote.status === 0 && /only updated.*note/i.test(setNote.stdout || ""),
      { status: setNote.status, stdout: setNote.stdout, stderr: setNote.stderr });

    const s1 = readState(repo);
    check("C: operatorPhaseNote recorded; checkpoint and phaseCheckpointError untouched",
      s1?.operatorPhaseNote?.text === "ignore pre-existing checks" &&
      s1?.operatorPhaseNote?.phaseIndex === 0 &&
      s1?.phaseCheckpointError?.code === "GATE_NO_PROGRESS" &&
      s1?.[CHECKPOINT_STATE_KEY]?.deltaDigest === origDigest,
      { note: s1?.operatorPhaseNote, err: s1?.phaseCheckpointError, cpDigest: s1?.[CHECKPOINT_STATE_KEY]?.deltaDigest });

    // With --note "", ap rebase clears the note only (works for NO_PROGRESS too).
    s1.phaseCheckpointError = { code: "NO_PROGRESS", evidence: { taskId: "T0", consecutive: 2, limit: 2 } };
    writeState(repo, s1);
    const clearNote = runRebase(repo, ["--note", "", "--yes"]);
    check("C: ap rebase --note '' clears note on NO_PROGRESS",
      clearNote.status === 0 && /only cleared.*note/i.test(clearNote.stdout || ""),
      { status: clearNote.status, stdout: clearNote.stdout, stderr: clearNote.stderr });

    const s2 = readState(repo);
    check("C: operatorPhaseNote removed and NO_PROGRESS error untouched",
      !s2?.operatorPhaseNote && s2?.phaseCheckpointError?.code === "NO_PROGRESS",
      { note: s2?.operatorPhaseNote, err: s2?.phaseCheckpointError });
  } finally {
    cleanup(repo, binDir);
  }
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
