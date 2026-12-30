#!/usr/bin/env node
// Backlog #3 & #4 E2E tests for BOTH standalone and SpecKit loops:
// (a) Gate red with 27 failing checks across 8 files that all also fail on the
//     phase baseline -> NOT BLOCKING, verifier runs and PASSes, operator notice
//     recorded once in REPORT.md + events.jsonl.
// (b) Mix of pre-existing (7 files, 24 checks) + new (1 file, 2 checks) -> only
//     the new failure feeds the verifier/implementer; pre-existing failures are
//     not treated as findings.
// (c) Unlinked BLOCKING gate findings (6 files, >4 batch cap) on a 3-task phase
//     -> EXACTLY ONE whole-phase implementer gate-fix run (not 3 tasks x batches)
//     carrying all 6 findings, then gate re-runs and mission completes.
// (d) Unlinked gate-fix run that changes NO files -> re-runs the gate once;
//     if the same failures return, escalates GATE_FIX_NO_PROGRESS (same_gate_failures).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ensureBaseline, sanitizeKeySegment } from "./implementation-baseline.mjs";
import { IMPLEMENTER_NO_FULL_SUITE_LINE } from "./role-progress-prompt.mjs";
import {
  makeFixtureRepo,
  makeFixtureBin,
  makeSpecKitPhaseFixture,
  setScenario,
  writeConfig,
  runAutopilot,
  readObservedEvents,
  withoutOuterGitGuard,
  cleanup,
} from "./test-fixtures/workflow-order-harness.mjs";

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

function missionDirOf(repo) {
  const root = path.join(repo, ".autopilot", "missions");
  if (!fs.existsSync(root)) return null;
  const dirs = fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory()).sort();
  return dirs.length ? path.join(root, dirs[dirs.length - 1]) : null;
}

function enableImplementerPromptRecording(repo) {
  const dir = path.join(repo, ".autopilot");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".autopilot-test-record-impl-prompts"), "1\n");
}

function readImplementerPrompts(repo) {
  const dir = path.join(repo, ".autopilot");
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => /^\.autopilot-test-impl-prompt-\d+\.txt$/.test(f))
    .sort((a, b) => Number(/(\d+)/.exec(a)?.[1] || 0) - Number(/(\d+)/.exec(b)?.[1] || 0))
    .map((f) => fs.readFileSync(path.join(dir, f), "utf8"));
}

function readMissionArtifacts(repo) {
  const mdir = missionDirOf(repo);
  if (!mdir) return { report: "", events: [] };
  const rPath = path.join(mdir, "REPORT.md");
  const ePath = path.join(mdir, "watch-events.jsonl");
  const report = fs.existsSync(rPath) ? fs.readFileSync(rPath, "utf8") : "";
  const events = fs.existsSync(ePath)
    ? fs.readFileSync(ePath, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean)
    : [];
  return { report, events };
}

function readState(repo) {
  const p = path.join(repo, ".autopilot", "state.json");
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null;
}

// Commit real failing (and optional passing) .mjs test files on the base commit,
// plus a small runner script `scripts/test-all.mjs` that outputs vitest-format
// failure counts (or node test-all format) for the configured files.
function commitPreExistingTestFiles(repo, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "commit pre-existing test files"]);
}

function setTimeoutRerunCommand(repo, cmd) {
  const cfgPath = path.join(repo, ".autopilot", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.gates = cfg.gates || {};
  cfg.gates.timeout_rerun_command = cmd;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}

function enableCappedOpencodeImplementer(repo, binDir, maxTurns = 2) {
  if (process.platform !== "win32") {
    const src = path.join(binDir, "cursor-agent");
    const dst = path.join(binDir, "opencode");
    fs.copyFileSync(src, dst);
    fs.chmodSync(dst, 0o755);
  }
  const cfgPath = path.join(repo, ".autopilot", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.roles.implementer = { ...cfg.roles.implementer, adapter: "opencode" };
  cfg.policy = { ...cfg.policy, per_task_max_turns: maxTurns };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}

function readImplementerRunStatuses(repo) {
  return readObservedEvents(repo)
    .filter((e) => e.role === "implementer")
    .map((e) => {
      const p = path.join(path.dirname(e.file), "status.json");
      if (!fs.existsSync(p)) return null;
      try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
    })
    .filter(Boolean);
}

for (const framework of ["standalone", "speckit"]) {
  // ── (a) 27 failing checks across 8 files, ALL pre-existing on baseline ──
  {
    const repo = makeFixtureRepo(`bg3-pre27-${framework}`);
    const binDir = makeFixtureBin(`bg3-pre27-${framework}`);
    try {
      const preFiles = {};
      const preList = [
        ["tests/unit/pre-1.mjs", 4],
        ["tests/unit/pre-2.mjs", 4],
        ["tests/unit/pre-3.mjs", 4],
        ["tests/unit/pre-4.mjs", 3],
        ["tests/unit/pre-5.mjs", 3],
        ["tests/unit/pre-6.mjs", 3],
        ["tests/unit/pre-7.mjs", 3],
        ["tests/unit/pre-8.mjs", 3],
      ]; // 8 files, 27 checks (>20)
      for (const [rel, count] of preList) {
        const lines = [];
        for (let i = 1; i <= count; i++) {
          lines.push(`console.log(" FAIL  ${rel} > suite > check ${i}");`);
          lines.push(`console.log("AssertionError: pre-existing failure ${i}");`);
        }
        lines.push("process.exit(1);");
        preFiles[rel] = lines.join("\n") + "\n";
      }
      preFiles["tests/unit/control-pass.mjs"] = "process.exit(0);\n";
      preFiles["scripts/test-all.mjs"] = [
        `const specs = ${JSON.stringify(preList)};`,
        `console.log(" ✓ tests/unit/control-pass.mjs (1 test) 4ms");`,
        `for (const [f, n] of specs) console.log(\` ❯ \${f} (\${n} tests | \${n} failed) 5ms\`);`,
        `for (const [f, n] of specs) {`,
        `  for (let i = 1; i <= n; i++) console.log(\` FAIL  \${f} > suite > check \${i}\\nAssertionError: pre-existing failure \${i}\`);`,
        `}`,
        `console.log(" Test Files  8 failed | 10 passed (18)");`,
        `console.log(" Tests  27 failed | 100 passed (127)");`,
        `process.exit(1);`,
      ].join("\n") + "\n";
      commitPreExistingTestFiles(repo, preFiles);
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
      baselineCheck: false,
        networkIsolation: false,
      });
      // Explicit runner template so baseline runs `node {files}` even though the log is vitest-formatted.
      setTimeoutRerunCommand(repo, "node {files}");
      setScenario(repo, "success");

      const run = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 120000 });
      check(`${framework}/(a) 27 pre-existing checks: mission completed (exit 0)`, run.status === 0, { status: run.status, stderr: (run.stderr || "").slice(-500) });

      const observed = readObservedEvents(repo);
      const verifiers = observed.filter((e) => e.role === "verifier");
      check(`${framework}/(a) 27 pre-existing checks: verifier ran and was not skipped`, verifiers.length === 1, { count: verifiers.length });

      const { report, events } = readMissionArtifacts(repo);
      check(`${framework}/(a) 27 pre-existing checks: NOT classified BLOCKING`,
        !report.includes("blocking: too-many-checks") && report.includes("baseline-exonerated"),
        report.slice(-500));
      const preNotices = events.filter((e) => e.type === "gate_preexisting_failures");
      check(`${framework}/(a) 27 pre-existing checks: operator notice recorded once in events.jsonl and REPORT.md`,
        preNotices.length === 1 &&
        preNotices[0].count === 8 &&
        report.includes("Known old gate failures (recorded at phase "),
        { preNotices, reportTail: report.slice(-500) });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── (b) Mix of 7 pre-existing (24 checks) + 1 new failure (2 checks) ──
  {
    const repo = makeFixtureRepo(`bg3-mix-${framework}`);
    const binDir = makeFixtureBin(`bg3-mix-${framework}`);
    try {
      const files = {};
      const preList = [
        ["tests/unit/pre-1.mjs", 4],
        ["tests/unit/pre-2.mjs", 4],
        ["tests/unit/pre-3.mjs", 4],
        ["tests/unit/pre-4.mjs", 3],
        ["tests/unit/pre-5.mjs", 3],
        ["tests/unit/pre-6.mjs", 3],
        ["tests/unit/pre-7.mjs", 3],
      ]; // 7 files, 24 checks
      for (const [rel, count] of preList) {
        const lines = [];
        for (let i = 1; i <= count; i++) {
          lines.push(`console.log(" FAIL  ${rel} > suite > check ${i}");`);
          lines.push(`console.log("AssertionError: failure ${i}");`);
        }
        lines.push("process.exit(1);");
        files[rel] = lines.join("\n") + "\n";
      }
      // New failure passes on baseline!
      files["tests/unit/new-regression.mjs"] = "process.exit(0);\n";
      files["tests/unit/control-pass.mjs"] = "process.exit(0);\n";
      // Runner fails new-regression.mjs on attempt 1, passes it on attempt >= 2.
      files["scripts/test-all.mjs"] = [
        `import fs from "node:fs";`,
        `const attempt = Number((fs.existsSync(".autopilot/.autopilot-test-attempt") ? fs.readFileSync(".autopilot/.autopilot-test-attempt", "utf8") : "0").trim()) || 0;`,
        `const preList = ${JSON.stringify(preList)};`,
        `const specs = attempt <= 1 ? [...preList, ["tests/unit/new-regression.mjs", 2]] : preList;`,
        `console.log(" ✓ tests/unit/control-pass.mjs (1 test) 4ms");`,
        `let total = 0;`,
        `for (const [f, n] of specs) { total += n; console.log(\` ❯ \${f} (\${n} tests | \${n} failed) 5ms\`); }`,
        `for (const [f, n] of specs) {`,
        `  for (let i = 1; i <= n; i++) console.log(\` FAIL  \${f} > suite > check \${i}\\nAssertionError: failure \${i}\`);`,
        `}`,
        `console.log(\` Test Files  \${specs.length} failed | 10 passed (\${specs.length + 10})\`);`,
        `console.log(\` Tests  \${total} failed | 100 passed (\${total + 100})\`);`,
        `process.exit(1);`,
      ].join("\n") + "\n";
      commitPreExistingTestFiles(repo, files);
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
      baselineCheck: false,
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node {files}");
      setScenario(repo, "red_gate_isolated");
      enableImplementerPromptRecording(repo);

      const run = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 120000 });
      check(`${framework}/(b) mixed pre-existing+new: mission completed on attempt 2`, run.status === 0, { status: run.status, stderr: (run.stderr || "").slice(-500) });

      const implPrompts = readImplementerPrompts(repo);
      const retryPrompt = implPrompts[implPrompts.length - 1] || "";
      check(`${framework}/(b) mixed pre-existing+new: retry prompt has ONLY new failure, not pre-existing files`,
        retryPrompt.includes("new-regression.mjs") && !retryPrompt.includes("pre-1.mjs"),
        retryPrompt.slice(-500));
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── (c) Unlinked BLOCKING gate findings -> 1 normal implementer run + quick re-check passes -> full gate ──
  {
    const repo = makeFixtureRepo(`bg3-onefix-${framework}`);
    const binDir = makeFixtureBin(`bg3-onefix-${framework}`);
    try {
      const files = {};
      const newFiles = Array.from({ length: 11 }, (_, i) => `tests/unit/unlinked-${i + 1}.mjs`);
      for (const rel of newFiles) {
        files[rel] = [
          `import fs from "node:fs";`,
          `if (fs.existsSync("output/unlinked-fixed.txt")) process.exit(0);`,
          `process.exit(1);`,
        ].join("\n") + "\n";
      }
      files["scripts/test-all.mjs"] = [
        `import fs from "node:fs";`,
        `const fixed = fs.existsSync("output/unlinked-fixed.txt");`,
        `if (fixed) { console.log(" Test Files  11 passed (11)\\n Tests  11 passed (11)"); process.exit(0); }`,
        `const files = ${JSON.stringify(newFiles)};`,
        `for (const f of files) console.log(\` ❯ \${f} (1 tests | 1 failed) 5ms\`);`,
        `for (const f of files) console.log(\` FAIL  \${f} > suite > check 1\\nAssertionError: unlinked failure\`);`,
        `console.log(" Test Files  11 failed | 0 passed (11)");`,
        `console.log(" Tests  11 failed | 0 passed (11)");`,
        `process.exit(1);`,
      ].join("\n") + "\n";
      commitPreExistingTestFiles(repo, files);
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
      baselineCheck: false,
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node {files}");
      setScenario(repo, "unlinked_gate_multi_task");
      enableImplementerPromptRecording(repo);

      const run = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      check(`${framework}/(c) unlinked gate findings: mission completed after 1 normal implementer run`, run.status === 0, { status: run.status, stderr: (run.stderr || "").slice(-500) });

      const observed = readObservedEvents(repo);
      const implRuns = observed.filter((e) => e.role === "implementer");
      check(`${framework}/(c) unlinked gate findings: 3 initial task runs + EXACTLY 1 unlinked-fix run (total 4)`,
        implRuns.length === 4, { totalImplRuns: implRuns.length });

      const implPrompts = readImplementerPrompts(repo);
      const fixPrompt = implPrompts[implPrompts.length - 1] || "";
      check(`${framework}/(c) unlinked gate findings: prompt uses normal implementer prompt with IMPLEMENTER_NO_FULL_SUITE_LINE and failures`,
        fixPrompt.includes("Whole-phase pass over:") &&
        fixPrompt.includes(IMPLEMENTER_NO_FULL_SUITE_LINE) &&
        fixPrompt.includes("unlinked-1.mjs") &&
        fixPrompt.includes("unlinked-11.mjs"),
        fixPrompt.slice(0, 700));

      const { events } = readMissionArtifacts(repo);
      const rechecks = events.filter((e) => e.type === "gate_quick_recheck");
      const gateStarts = events.filter((e) => e.type === "gate_start");
      check(`${framework}/(c) quick re-check passed then full gate ran`,
        rechecks.length === 1 && rechecks[0].ok === true && gateStarts.length === 2,
        { rechecks, gateStarts: gateStarts.length });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── (d) Quick re-check fails with different failures -> straight back to implementer, NO full gate ──
  {
    const repo = makeFixtureRepo(`bg3-recheck-fail-${framework}`);
    const binDir = makeFixtureBin(`bg3-recheck-fail-${framework}`);
    try {
      const files = {};
      const newFiles = Array.from({ length: 11 }, (_, i) => `tests/unit/unlinked-${i + 1}.mjs`);
      for (const [idx, rel] of newFiles.entries()) {
        if (idx < 5) {
          files[rel] = [
            `import fs from "node:fs";`,
            `if (fs.existsSync("output/partial-fix.txt") || fs.existsSync("output/unlinked-fixed.txt")) process.exit(0);`,
            `console.log(" FAIL  ${rel} > suite > check 1\\nAssertionError: unlinked failure");`,
            `process.exit(1);`,
          ].join("\n") + "\n";
        } else {
          files[rel] = [
            `import fs from "node:fs";`,
            `if (fs.existsSync("output/unlinked-fixed.txt")) process.exit(0);`,
            `console.log(" FAIL  ${rel} > suite > check 1\\nAssertionError: unlinked failure");`,
            `process.exit(1);`,
          ].join("\n") + "\n";
        }
      }
      files["scripts/test-all.mjs"] = [
        `import fs from "node:fs";`,
        `if (fs.existsSync("output/unlinked-fixed.txt")) { console.log(" Test Files  11 passed (11)\\n Tests  11 passed (11)"); process.exit(0); }`,
        `const files = ${JSON.stringify(newFiles)};`,
        `for (const f of files) console.log(\` ❯ \${f} (1 tests | 1 failed) 5ms\`);`,
        `for (const f of files) console.log(\` FAIL  \${f} > suite > check 1\\nAssertionError: unlinked failure\`);`,
        `console.log(" Test Files  11 failed | 0 passed (11)");`,
        `console.log(" Tests  11 failed | 0 passed (11)");`,
        `process.exit(1);`,
      ].join("\n") + "\n";
      commitPreExistingTestFiles(repo, files);
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
      baselineCheck: false,
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node {files}");
      setScenario(repo, "unlinked_gate_recheck_fail");

      const run = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      check(`${framework}/(d) quick re-check fail -> back to implementer -> pass: mission completed`, run.status === 0, { status: run.status, stderr: (run.stderr || "").slice(-500) });

      const observed = readObservedEvents(repo);
      const implRuns = observed.filter((e) => e.role === "implementer");
      const { events } = readMissionArtifacts(repo);
      const rechecks = events.filter((e) => e.type === "gate_quick_recheck");
      const gateStarts = events.filter((e) => e.type === "gate_start");
      check(`${framework}/(d) quick re-check fail skipped full gate and returned to implementer`,
        implRuns.length === 5 &&
        rechecks.length === 2 &&
        rechecks[0].ok === false &&
        rechecks[1].ok === true &&
        gateStarts.length === 2,
        { implRuns: implRuns.length, rechecks, gateStarts: gateStarts.length });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── (e) Fix run with NO file changes -> escalates GATE_NO_PROGRESS immediately, no full gate ──
  {
    const repo = makeFixtureRepo(`bg3-nochange-${framework}`);
    const binDir = makeFixtureBin(`bg3-nochange-${framework}`);
    try {
      const files = {};
      const newFiles = Array.from({ length: 11 }, (_, i) => `tests/unit/unlinked-${i + 1}.mjs`);
      for (const rel of newFiles) files[rel] = "process.exit(0);\n";
      files["scripts/test-all.mjs"] = [
        `const files = ${JSON.stringify(newFiles)};`,
        `for (const f of files) console.log(\` ❯ \${f} (1 tests | 1 failed) 5ms\`);`,
        `for (const f of files) console.log(\` FAIL  \${f} > suite > check 1\\nAssertionError: unlinked failure\`);`,
        `console.log(" Test Files  11 failed | 0 passed (11)");`,
        `console.log(" Tests  11 failed | 0 passed (11)");`,
        `process.exit(1);`,
      ].join("\n") + "\n";
      commitPreExistingTestFiles(repo, files);
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
      baselineCheck: false,
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node {files}");
      setScenario(repo, "unlinked_gate_no_change");

      const run = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      check(`${framework}/(e) fix run no-change: mission escalated`, run.status !== 0, { status: run.status });

      const state = readState(repo);
      check(`${framework}/(e) fix run no-change: escalated with GATE_NO_PROGRESS (no_file_changes)`,
        state?.phase === "escalated" &&
        state?.step === `${framework}_gate_no_progress` &&
        state?.phaseCheckpointError?.code === "GATE_NO_PROGRESS" &&
        state?.phaseCheckpointError?.evidence?.reason === "no_file_changes",
        { phase: state?.phase, step: state?.step, err: state?.phaseCheckpointError });

      const observed = readObservedEvents(repo);
      const implRuns = observed.filter((e) => e.role === "implementer");
      const { events } = readMissionArtifacts(repo);
      const gateStarts = events.filter((e) => e.type === "gate_start");
      check(`${framework}/(e) fix run no-change: stopped after 1 fix run without re-running full gate`,
        implRuns.length === 4 && gateStarts.length === 1,
        { implRuns: implRuns.length, gateStarts: gateStarts.length });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── (f) Fix run edits a file, quick re-check returns SAME failures -> escalates GATE_NO_PROGRESS ──
  {
    const repo = makeFixtureRepo(`bg3-samefail-${framework}`);
    const binDir = makeFixtureBin(`bg3-samefail-${framework}`);
    try {
      const files = {};
      const newFiles = Array.from({ length: 11 }, (_, i) => `tests/unit/unlinked-${i + 1}.mjs`);
      for (const rel of newFiles) {
        files[rel] = [
          `console.log(" ❯ ${rel} (1 tests | 1 failed) 5ms");`,
          `console.log(" FAIL  ${rel} > suite > check 1\\nAssertionError: unlinked failure");`,
          `process.exit(1);`,
        ].join("\n") + "\n";
      }
      files["scripts/test-all.mjs"] = [
        `const files = ${JSON.stringify(newFiles)};`,
        `for (const f of files) console.log(\` ❯ \${f} (1 tests | 1 failed) 5ms\`);`,
        `for (const f of files) console.log(\` FAIL  \${f} > suite > check 1\\nAssertionError: unlinked failure\`);`,
        `console.log(" Test Files  11 failed | 0 passed (11)");`,
        `console.log(" Tests  11 failed | 0 passed (11)");`,
        `process.exit(1);`,
      ].join("\n") + "\n";
      commitPreExistingTestFiles(repo, files);
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
      baselineCheck: false,
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node {files}");
      setScenario(repo, "unlinked_gate_same_failures");

      const run = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      check(`${framework}/(f) fix run same-failures: mission escalated`, run.status !== 0, { status: run.status });

      const state = readState(repo);
      check(`${framework}/(f) fix run same-failures: escalated with GATE_NO_PROGRESS (same_gate_failures)`,
        state?.phase === "escalated" &&
        state?.step === `${framework}_gate_no_progress` &&
        state?.phaseCheckpointError?.code === "GATE_NO_PROGRESS" &&
        state?.phaseCheckpointError?.evidence?.reason === "same_gate_failures",
        { phase: state?.phase, step: state?.step, err: state?.phaseCheckpointError });

      const { events } = readMissionArtifacts(repo);
      const gateStarts = events.filter((e) => e.type === "gate_start");
      const rechecks = events.filter((e) => e.type === "gate_quick_recheck");
      check(`${framework}/(f) fix run same-failures: quick re-check caught same failures without full gate`,
        rechecks.length === 1 && rechecks[0].ok === false && gateStarts.length === 1,
        { rechecks, gateStarts: gateStarts.length });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── (g) Resume with changed tree after failed gate + saved gateFixMode ignored -> quick re-check -> full gate ──
  {
    const repo = makeFixtureRepo(`bg3-resume-changed-${framework}`);
    const binDir = makeFixtureBin(`bg3-resume-changed-${framework}`);
    try {
      const files = {};
      const newFiles = Array.from({ length: 11 }, (_, i) => `tests/unit/unlinked-${i + 1}.mjs`);
      for (const rel of newFiles) {
        files[rel] = [
          `import fs from "node:fs";`,
          `if (fs.existsSync("output/unlinked-fixed.txt")) process.exit(0);`,
          `process.exit(1);`,
        ].join("\n") + "\n";
      }
      files["scripts/test-all.mjs"] = [
        `import fs from "node:fs";`,
        `if (fs.existsSync("output/unlinked-fixed.txt")) { console.log(" Test Files  11 passed (11)\\n Tests  11 passed (11)"); process.exit(0); }`,
        `const files = ${JSON.stringify(newFiles)};`,
        `for (const f of files) console.log(\` ❯ \${f} (1 tests | 1 failed) 5ms\`);`,
        `for (const f of files) console.log(\` FAIL  \${f} > suite > check 1\\nAssertionError: unlinked failure\`);`,
        `console.log(" Test Files  11 failed | 0 passed (11)");`,
        `console.log(" Tests  11 failed | 0 passed (11)");`,
        `process.exit(1);`,
      ].join("\n") + "\n";
      commitPreExistingTestFiles(repo, files);
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
      baselineCheck: false,
        failureBudgets: { verificationFailureBudget: 1 },
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node {files}");
      setScenario(repo, "unlinked_gate_no_change");

      const run1 = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      const stateFile = path.join(repo, ".autopilot", "state.json");
      const state1 = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      const failedSlot1 = state1?.failedGate ? Object.values(state1.failedGate)[0] : null;
      check(`${framework}/(g) run1 escalated on verifier budget with failedGate + deltaDigest`,
        run1.status !== 0 && typeof failedSlot1?.deltaDigest === "string" && failedSlot1.deltaDigest.startsWith("sha256:"),
        { status: run1.status, failedSlot1 });

      // Inject a legacy gateFixMode key in state.json to verify it is ignored.
      state1.gateFixMode = { legacy: { active: true, findings: ["legacy"] } };
      fs.writeFileSync(stateFile, JSON.stringify(state1, null, 2));

      // Simulate tree changed after failed gate, then `ap reset` + `ap run`.
      fs.mkdirSync(path.join(repo, "output"), { recursive: true });
      fs.writeFileSync(path.join(repo, "output", "unlinked-fixed.txt"), "already fixed in tree\n");
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
      baselineCheck: false,
        failureBudgets: { verificationFailureBudget: 5 },
        networkIsolation: false,
      });
      const reset = spawnSync(process.execPath, [path.join(import.meta.dirname, "autopilot.mjs"), "reset", "--repo", repo], {
        cwd: repo, encoding: "utf8", shell: false,
      });
      check(`${framework}/(g) ap reset succeeded`, reset.status === 0, { status: reset.status, stderr: reset.stderr });

      const run2 = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      check(`${framework}/(g) resume with changed delta: mission completed (exit 0)`,
        run2.status === 0, { status: run2.status, stderr: (run2.stderr || "").slice(-500) });

      const observed = readObservedEvents(repo);
      const implRuns = observed.filter((e) => e.role === "implementer");
      const verifierRuns = observed.filter((e) => e.role === "verifier");
      const { events } = readMissionArtifacts(repo);
      const gateStarts = events.filter((e) => e.type === "gate_start");
      const rechecks = events.filter((e) => e.type === "gate_quick_recheck");
      check(`${framework}/(g) resume with changed delta: quick re-check first (0 extra impl runs) then full gate + verifier`,
        implRuns.length === 3 && rechecks.length === 1 && rechecks[0].ok === true && gateStarts.length === 2 && verifierRuns.length === 1,
        { implRuns: implRuns.length, rechecks, gateStarts: gateStarts.length, verifierRuns: verifierRuns.length });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── (h) Linked BLOCKING gate failure -> only the linked task re-runs ──
  {
    const repo = makeFixtureRepo(`bg3-linked-${framework}`);
    const binDir = makeFixtureBin(`bg3-linked-${framework}`);
    try {
      const files = {
        "package.json": JSON.stringify({ name: "fixture", private: true, scripts: { test: "node scripts/test-all.mjs" } }) + "\n",
        "tests/unit/linked-1.mjs": "process.exit(0);\n",
        "scripts/test-all.mjs": [
          `import fs from "node:fs";`,
          `const cFile = ".autopilot/linked-gate-count";`,
          `const n = (fs.existsSync(cFile) ? Number(fs.readFileSync(cFile, "utf8")) : 0) + 1;`,
          `fs.writeFileSync(cFile, String(n));`,
          `if (n >= 2) { console.log(" Test Files  1 passed (1)\\n Tests  1 passed (1)"); process.exit(0); }`,
          `console.log(" ❯ tests/unit/linked-1.mjs (21 tests | 21 failed) 5ms");`,
          `for (let i = 1; i <= 21; i++) console.log(\` FAIL  tests/unit/linked-1.mjs > suite > check \${i}\\nAssertionError: linked failure \${i}\`);`,
          `console.log(" Test Files  1 failed | 0 passed (1)");`,
          `console.log(" Tests  21 failed | 0 passed (21)");`,
          `process.exit(1);`,
        ].join("\n") + "\n",
      };
      commitPreExistingTestFiles(repo, files);
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      setScenario(repo, "unlinked_gate_linked_task");
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["npm test"],
      baselineCheck: false,
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node {files}");
      enableImplementerPromptRecording(repo);

      const run = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      check(`${framework}/(h) linked gate failure: mission completed`, run.status === 0, { status: run.status, stderr: (run.stderr || "").slice(-500) });

      const observed = readObservedEvents(repo);
      const implRuns = observed.filter((e) => e.role === "implementer");
      const implPrompts = readImplementerPrompts(repo);
      const retryPrompt = implPrompts[implPrompts.length - 1] || "";
      check(`${framework}/(h) linked gate failure: only the linked task re-ran (3 initial + 1 linked = 4 impl runs, per-task prompt)`,
        implRuns.length === 4 &&
        !retryPrompt.includes("Whole-phase pass over:") &&
        !retryPrompt.includes("## Unlinked Gate Failures To Fix") &&
        retryPrompt.includes("Do task 1"),
        { implRuns: implRuns.length, promptHead: retryPrompt.slice(0, 400) });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── (i) Legacy state (gate feedback + old gateFixMode, no failedGate) -> quick re-check (type-check only) passes -> full gate ──
  {
    const repo = makeFixtureRepo(`bg3-legacy-pass-${framework}`);
    const binDir = makeFixtureBin(`bg3-legacy-pass-${framework}`);
    try {
      const files = {
        "package.json": JSON.stringify({
          name: "fixture",
          private: true,
          scripts: { test: "node scripts/test-all.mjs", "type-check": "node scripts/type-check.mjs" },
        }) + "\n",
        "scripts/test-all.mjs": [
          `import fs from "node:fs";`,
          `if (fs.existsSync("output/unlinked-fixed.txt")) { console.log(" Test Files  1 passed (1)\\n Tests  1 passed (1)"); process.exit(0); }`,
          `console.log(" ❯ tests/unit/a.mjs (1 tests | 1 failed) 5ms");`,
          `console.log(" FAIL  tests/unit/a.mjs > suite > check 1\\nAssertionError: fail");`,
          `console.log(" Test Files  1 failed | 0 passed (1)");`,
          `process.exit(1);`,
        ].join("\n") + "\n",
        "scripts/type-check.mjs": [
          `import fs from "node:fs";`,
          `if (fs.existsSync("output/typecheck-fixed.txt")) { console.log("type-check ok"); process.exit(0); }`,
          `console.log("src/bad.ts(1,1): error TS2322: bad type");`,
          `process.exit(2);`,
        ].join("\n") + "\n",
      };
      commitPreExistingTestFiles(repo, files);
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["npm test", "npm run type-check"],
      baselineCheck: false,
        failureBudgets: { verificationFailureBudget: 1 },
        networkIsolation: false,
      });
      setScenario(repo, "unlinked_gate_no_change");

      const run1 = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      check(`${framework}/(i) run1 escalated on verifier budget`, run1.status !== 0, { status: run1.status });

      const stateFile = path.join(repo, ".autopilot", "state.json");
      const state1 = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      const fbKey = Object.keys(state1.reviewFeedback || {}).find((k) => !k.endsWith(":gate"));
      check(`${framework}/(i) phase feedback key present`, Boolean(fbKey), state1.reviewFeedback);

      // Rewrite state.json into legacy shape: no failedGate, old gateFixMode, stored gate feedback.
      delete state1.failedGate;
      state1.reviewFeedback[fbKey] = { findings: ["Phase gate FAIL (npm run type-check): src/bad.ts(1,1): error TS2322: bad type"] };
      state1.reviewFeedback[`${fbKey}:gate`] = { findings: ["Verification gate failed: npm run type-check"] };
      state1.gateFixMode = {
        [fbKey]: { active: true, findings: ["legacy"], signature: "legacy", failedCommands: ["npm run type-check"], failures: [] },
      };
      fs.writeFileSync(stateFile, JSON.stringify(state1, null, 2));

      fs.mkdirSync(path.join(repo, "output"), { recursive: true });
      fs.writeFileSync(path.join(repo, "output", "typecheck-fixed.txt"), "fixed\n");
      fs.writeFileSync(path.join(repo, "output", "unlinked-fixed.txt"), "fixed\n");
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["npm test", "npm run type-check"],
      baselineCheck: false,
        failureBudgets: { verificationFailureBudget: 5 },
        networkIsolation: false,
      });
      const reset = spawnSync(process.execPath, [path.join(import.meta.dirname, "autopilot.mjs"), "reset", "--repo", repo], {
        cwd: repo, encoding: "utf8", shell: false,
      });
      check(`${framework}/(i) ap reset succeeded`, reset.status === 0, { status: reset.status, stderr: reset.stderr });

      const run2 = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      check(`${framework}/(i) legacy state resume: mission completed (exit 0)`,
        run2.status === 0, { status: run2.status, stderr: (run2.stderr || "").slice(-500) });

      const state2 = readState(repo);
      check(`${framework}/(i) legacy state resume: gateFixMode removed from state`,
        !state2?.gateFixMode, { gateFixMode: state2?.gateFixMode });

      const observed = readObservedEvents(repo);
      const implRuns = observed.filter((e) => e.role === "implementer");
      const verifierRuns = observed.filter((e) => e.role === "verifier");
      const { events } = readMissionArtifacts(repo);
      const rechecks = events.filter((e) => e.type === "gate_quick_recheck");
      const gateStarts = events.filter((e) => e.type === "gate_start");
      check(`${framework}/(i) legacy state resume: quick re-check ran ONLY type-check, passed, then full gate ran with 0 task re-runs`,
        implRuns.length === 3 &&
        rechecks.length === 1 &&
        rechecks[0].ok === true &&
        JSON.stringify(rechecks[0].commands) === JSON.stringify(["npm run type-check"]) &&
        gateStarts.length === 2 &&
        verifierRuns.length === 1,
        { implRuns: implRuns.length, rechecks, gateStarts: gateStarts.length, verifierRuns: verifierRuns.length });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── (j) Legacy state where type-check still fails -> 1 normal implementer run with unlinked appendix ──
  {
    const repo = makeFixtureRepo(`bg3-legacy-fail-${framework}`);
    const binDir = makeFixtureBin(`bg3-legacy-fail-${framework}`);
    try {
      const files = {
        "package.json": JSON.stringify({
          name: "fixture",
          private: true,
          scripts: { test: "node scripts/test-all.mjs", "type-check": "node scripts/type-check.mjs" },
        }) + "\n",
        "scripts/test-all.mjs": [
          `import fs from "node:fs";`,
          `if (fs.existsSync("output/unlinked-fixed.txt")) { console.log(" Test Files  1 passed (1)\\n Tests  1 passed (1)"); process.exit(0); }`,
          `console.log(" ❯ tests/unit/a.mjs (1 tests | 1 failed) 5ms");`,
          `console.log(" FAIL  tests/unit/a.mjs > suite > check 1\\nAssertionError: fail");`,
          `console.log(" Test Files  1 failed | 0 passed (1)");`,
          `process.exit(1);`,
        ].join("\n") + "\n",
        "scripts/type-check.mjs": [
          `import fs from "node:fs";`,
          `if (fs.existsSync("output/typecheck-fixed.txt")) { console.log("type-check ok"); process.exit(0); }`,
          `console.log("src/bad.ts(1,1): error TS2322: bad type");`,
          `process.exit(2);`,
        ].join("\n") + "\n",
      };
      commitPreExistingTestFiles(repo, files);
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["npm test", "npm run type-check"],
      baselineCheck: false,
        failureBudgets: { verificationFailureBudget: 1 },
        networkIsolation: false,
      });
      setScenario(repo, "unlinked_gate_no_change");

      const run1 = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      check(`${framework}/(j) run1 escalated on verifier budget`, run1.status !== 0, { status: run1.status });

      const stateFile = path.join(repo, ".autopilot", "state.json");
      const state1 = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      const fbKey = Object.keys(state1.reviewFeedback || {}).find((k) => !k.endsWith(":gate"));
      check(`${framework}/(j) phase feedback key present`, Boolean(fbKey), state1.reviewFeedback);

      delete state1.failedGate;
      state1.reviewFeedback[fbKey] = { findings: ["Phase gate FAIL (npm run type-check): src/bad.ts(1,1): error TS2322: bad type"] };
      state1.reviewFeedback[`${fbKey}:gate`] = { findings: ["Verification gate failed: npm run type-check"] };
      state1.gateFixMode = {
        [fbKey]: { active: true, findings: ["legacy"], signature: "legacy", failedCommands: ["npm run type-check"], failures: [] },
      };
      fs.writeFileSync(stateFile, JSON.stringify(state1, null, 2));

      setScenario(repo, "unlinked_gate_multi_task");
      enableImplementerPromptRecording(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["npm test", "npm run type-check"],
      baselineCheck: false,
        failureBudgets: { verificationFailureBudget: 5 },
        networkIsolation: false,
      });
      const reset = spawnSync(process.execPath, [path.join(import.meta.dirname, "autopilot.mjs"), "reset", "--repo", repo], {
        cwd: repo, encoding: "utf8", shell: false,
      });
      check(`${framework}/(j) ap reset succeeded`, reset.status === 0, { status: reset.status, stderr: reset.stderr });

      const run2 = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      check(`${framework}/(j) legacy state resume with failing type-check: mission completed (exit 0)`,
        run2.status === 0, { status: run2.status, stderr: (run2.stderr || "").slice(-500) });

      const state2 = readState(repo);
      check(`${framework}/(j) legacy state resume with failing type-check: gateFixMode removed from state`,
        !state2?.gateFixMode, { gateFixMode: state2?.gateFixMode });

      const observed = readObservedEvents(repo);
      const implRuns = observed.filter((e) => e.role === "implementer");
      const implPrompts = readImplementerPrompts(repo);
      const fixPrompt = implPrompts[implPrompts.length - 1] || "";
      const { events } = readMissionArtifacts(repo);
      const rechecks = events.filter((e) => e.type === "gate_quick_recheck");
      const gateStarts = events.filter((e) => e.type === "gate_start");
      check(`${framework}/(j) legacy state resume with failing type-check: 1 normal implementer run with unlinked appendix, then quick re-check pass and full gate`,
        implRuns.length === 4 &&
        fixPrompt.includes("Whole-phase pass over:") &&
        fixPrompt.includes(IMPLEMENTER_NO_FULL_SUITE_LINE) &&
        fixPrompt.includes("## Unlinked Gate Failures To Fix") &&
        rechecks.length === 2 &&
        rechecks[0].ok === false &&
        rechecks[1].ok === true &&
        gateStarts.length === 2,
        { implRuns: implRuns.length, rechecks, gateStarts: gateStarts.length });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── (k) Backlog #6: unlinked gate FAIL -> quick re-check pass -> verifier FAIL linked to T2 -> ONLY T2 re-runs ──
  {
    const repo = makeFixtureRepo(`bg6-unlinked-${framework}`);
    const binDir = makeFixtureBin(`bg6-unlinked-${framework}`);
    try {
      const files = {};
      const newFiles = Array.from({ length: 11 }, (_, i) => `tests/unit/unlinked-${i + 1}.mjs`);
      for (const rel of newFiles) files[rel] = "process.exit(0);\n";
      files["scripts/test-all.mjs"] = [
        `import fs from "node:fs";`,
        `if (fs.existsSync("output/unlinked-fixed.txt")) { console.log(" Test Files  11 passed (11)\\n Tests  11 passed (11)"); process.exit(0); }`,
        `const files = ${JSON.stringify(newFiles)};`,
        `for (const f of files) console.log(\` ❯ \${f} (1 tests | 1 failed) 5ms\`);`,
        `for (const f of files) console.log(\` FAIL  \${f} > suite > check 1\\nAssertionError: unlinked failure\`);`,
        `console.log(" Test Files  11 failed | 0 passed (11)");`,
        `console.log(" Tests  11 failed | 0 passed (11)");`,
        `process.exit(1);`,
      ].join("\n") + "\n";
      commitPreExistingTestFiles(repo, files);
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
      baselineCheck: false,
        failureBudgets: { verificationFailureBudget: 5 },
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node {files}");
      setScenario(repo, "unlinked_gate_then_verifier_fail");

      const run = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      check(`${framework}/(k) gate FAIL -> unlinked recheck pass -> verifier FAIL(T2): mission completed`,
        run.status === 0, { status: run.status, stderr: (run.stderr || "").slice(-500) });

      const taskLogPath = path.join(repo, ".autopilot", ".autopilot-test-impl-tasks.log");
      const taskLog = fs.existsSync(taskLogPath)
        ? fs.readFileSync(taskLogPath, "utf8").trim().split(/\r?\n/).filter(Boolean)
        : [];
      const observed = readObservedEvents(repo);
      const implRuns = observed.filter((e) => e.role === "implementer");
      check(`${framework}/(k) only T2 re-ran after verifier FAIL (T1 and T3 carried)`,
        implRuns.length === 5 &&
        taskLog.length === 5 &&
        /:T0:/.test(taskLog[0]) &&
        /:T1:/.test(taskLog[1]) &&
        /:T2:/.test(taskLog[2]) &&
        taskLog[3] === "UNLINKED" &&
        /:T1:/.test(taskLog[4]),
        { implRuns: implRuns.length, taskLog });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── (l) Backlog #6: unlinked gate pass modifies T1's own file -> T1 loses facts, T3 carried ──
  {
    const repo = makeFixtureRepo(`bg6-touch-t1-${framework}`);
    const binDir = makeFixtureBin(`bg6-touch-t1-${framework}`);
    try {
      const files = {};
      const newFiles = Array.from({ length: 11 }, (_, i) => `tests/unit/unlinked-${i + 1}.mjs`);
      for (const rel of newFiles) files[rel] = "process.exit(0);\n";
      files["scripts/test-all.mjs"] = [
        `import fs from "node:fs";`,
        `if (fs.existsSync("output/unlinked-fixed.txt")) { console.log(" Test Files  11 passed (11)\\n Tests  11 passed (11)"); process.exit(0); }`,
        `const files = ${JSON.stringify(newFiles)};`,
        `for (const f of files) console.log(\` ❯ \${f} (1 tests | 1 failed) 5ms\`);`,
        `for (const f of files) console.log(\` FAIL  \${f} > suite > check 1\\nAssertionError: unlinked failure\`);`,
        `console.log(" Test Files  11 failed | 0 passed (11)");`,
        `console.log(" Tests  11 failed | 0 passed (11)");`,
        `process.exit(1);`,
      ].join("\n") + "\n";
      commitPreExistingTestFiles(repo, files);
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
      baselineCheck: false,
        failureBudgets: { verificationFailureBudget: 5 },
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node {files}");
      setScenario(repo, "unlinked_gate_then_verifier_fail_touch_t1");

      const run = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      check(`${framework}/(l) gate fix touches T1's file -> mission completed`,
        run.status === 0, { status: run.status, stderr: (run.stderr || "").slice(-500) });

      const taskLogPath = path.join(repo, ".autopilot", ".autopilot-test-impl-tasks.log");
      const taskLog = fs.existsSync(taskLogPath)
        ? fs.readFileSync(taskLogPath, "utf8").trim().split(/\r?\n/).filter(Boolean)
        : [];
      check(`${framework}/(l) T1 (file changed) and T2 (finding) re-ran, T3 carried`,
        taskLog.length === 6 &&
        /:T0:/.test(taskLog[0]) &&
        /:T1:/.test(taskLog[1]) &&
        /:T2:/.test(taskLog[2]) &&
        taskLog[3] === "UNLINKED" &&
        /:T0:/.test(taskLog[4]) &&
        /:T1:/.test(taskLog[5]),
        { taskLog });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // ── (m) Backlog #6: resume quick re-check pass (without task re-runs) -> verifier FAIL(T2) -> ONLY T2 re-runs ──
  {
    const repo = makeFixtureRepo(`bg6-resume-${framework}`);
    const binDir = makeFixtureBin(`bg6-resume-${framework}`);
    try {
      const files = {};
      const newFiles = Array.from({ length: 11 }, (_, i) => `tests/unit/unlinked-${i + 1}.mjs`);
      for (const rel of newFiles) {
        files[rel] = [
          `import fs from "node:fs";`,
          `if (fs.existsSync("output/unlinked-fixed.txt")) process.exit(0);`,
          `process.exit(1);`,
        ].join("\n") + "\n";
      }
      files["scripts/test-all.mjs"] = [
        `import fs from "node:fs";`,
        `if (fs.existsSync("output/unlinked-fixed.txt")) { console.log(" Test Files  11 passed (11)\\n Tests  11 passed (11)"); process.exit(0); }`,
        `const files = ${JSON.stringify(newFiles)};`,
        `for (const f of files) console.log(\` ❯ \${f} (1 tests | 1 failed) 5ms\`);`,
        `for (const f of files) console.log(\` FAIL  \${f} > suite > check 1\\nAssertionError: unlinked failure\`);`,
        `console.log(" Test Files  11 failed | 0 passed (11)");`,
        `console.log(" Tests  11 failed | 0 passed (11)");`,
        `process.exit(1);`,
      ].join("\n") + "\n";
      commitPreExistingTestFiles(repo, files);
      if (framework === "speckit") makeSpecKitPhaseFixture(repo);
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
      baselineCheck: false,
        failureBudgets: { verificationFailureBudget: 1 },
        networkIsolation: false,
      });
      setTimeoutRerunCommand(repo, "node {files}");
      setScenario(repo, "unlinked_gate_then_verifier_fail");

      const run1 = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      const state1 = readState(repo);
      const failedSlot1 = state1?.failedGate ? Object.values(state1.failedGate)[0] : null;
      check(`${framework}/(m) run 1 escalated on verifier budget with failedGate + preWipeFactsByTask`,
        run1.status !== 0 && Boolean(failedSlot1?.preWipeFactsByTask) && Object.keys(failedSlot1.preWipeFactsByTask).length === 3,
        { status: run1.status, failedSlot1 });

      // Simulate external fix before resume -> handleFailedGateBeforeImplementer quick re-check passes.
      fs.mkdirSync(path.join(repo, "output"), { recursive: true });
      fs.writeFileSync(path.join(repo, "output", "unlinked-fixed.txt"), "fixed externally\n");
      const taskLogPath = path.join(repo, ".autopilot", ".autopilot-test-impl-tasks.log");
      fs.writeFileSync(taskLogPath, "");
      writeConfig(repo, {
        planningFramework: framework,
        gatesCommands: ["node scripts/test-all.mjs"],
      baselineCheck: false,
        failureBudgets: { verificationFailureBudget: 5 },
        networkIsolation: false,
      });

      const reset = spawnSync(process.execPath, [path.join(import.meta.dirname, "autopilot.mjs"), "reset", "--repo", repo], {
        cwd: repo, encoding: "utf8", shell: false,
      });
      check(`${framework}/(m) ap reset succeeded`, reset.status === 0, { status: reset.status, stderr: reset.stderr });

      const run2 = runAutopilot(repo, binDir, { request: "implement the fixture tasks", timeoutMs: 120000 });
      check(`${framework}/(m) run 2 quick re-check pass -> verifier FAIL(T2) -> mission completed`,
        run2.status === 0, { status: run2.status, stderr: (run2.stderr || "").slice(-500) });

      const taskLogAfterResume = fs.existsSync(taskLogPath)
        ? fs.readFileSync(taskLogPath, "utf8").trim().split(/\r?\n/).filter(Boolean)
        : [];
      const { events } = readMissionArtifacts(repo);
      const rechecks = events.filter((e) => e.type === "gate_quick_recheck");
      check(`${framework}/(m) resume quick re-check passed and ONLY T2 re-ran after verifier FAIL`,
        rechecks.some((r) => r.ok === true) &&
        taskLogAfterResume.length === 1 &&
        /:T1:/.test(taskLogAfterResume[0]),
        { rechecks, taskLogAfterResume });
    } finally {
      cleanup(repo, binDir);
    }
  }
}

// ── (n) Mission baseline vs phase baseline + mission-delta safety + phase-cache isolation ──
{
  const repo = makeFixtureRepo("bg-mission-vs-phase");
  const binDir = makeFixtureBin("bg-mission-vs-phase");
  try {
    const files = {};
    // 1. Pre-existing failure on mission baseline (stays pre-existing).
    files["tests/unit/pre-existing.mjs"] = [
      `console.log(" FAIL  tests/unit/pre-existing.mjs > suite > check 1");`,
      `console.log("AssertionError: pre-existing failure");`,
      `process.exit(1);`,
    ].join("\n") + "\n";
    // 2. Passes on mission baseline, will be broken before phase baseline is captured.
    files["tests/unit/phase-broken.mjs"] = "process.exit(0);\n";
    // 3. Control passing file.
    files["tests/unit/control-pass.mjs"] = "process.exit(0);\n";
    // Gate runner: on attempt <= 1, fails pre-existing + phase-broken + untracked-new;
    // on attempt >= 2 (after implementer fix), only pre-existing fails.
    files["scripts/test-all.mjs"] = [
      `import fs from "node:fs";`,
      `const attempt = Number((fs.existsSync(".autopilot/.autopilot-test-attempt") ? fs.readFileSync(".autopilot/.autopilot-test-attempt", "utf8") : "0").trim()) || 0;`,
      `console.log(" ✓ tests/unit/control-pass.mjs (1 test) 4ms");`,
      `const specs = attempt <= 1`,
      `  ? [["tests/unit/pre-existing.mjs", 1], ["tests/unit/phase-broken.mjs", 1], ["tests/unit/untracked-new.mjs", 1]]`,
      `  : [["tests/unit/pre-existing.mjs", 1]];`,
      `for (const [f, n] of specs) console.log(\` ❯ \${f} (\${n} tests | \${n} failed) 5ms\`);`,
      `for (const [f, n] of specs) console.log(\` FAIL  \${f} > suite > check 1\\nAssertionError: failure in \${f}\`);`,
      `console.log(\` Test Files  \${specs.length} failed | 1 passed (\${specs.length + 1})\`);`,
      `console.log(\` Tests  \${specs.length} failed | 1 passed (\${specs.length + 1})\`);`,
      `process.exit(1);`,
    ].join("\n") + "\n";
    commitPreExistingTestFiles(repo, files);
    makeSpecKitPhaseFixture(repo);
    writeConfig(repo, {
      planningFramework: "speckit",
      gatesCommands: ["node scripts/test-all.mjs"],
      baselineCheck: false,
      networkIsolation: false,
    });
    setTimeoutRerunCommand(repo, "node {files}");
    setScenario(repo, "red_gate_isolated");
    enableImplementerPromptRecording(repo);

    // Run planning stage only so state.json gets the exact mission identity before dirtying the tree.
    const envPlan = withoutOuterGitGuard(process.env);
    envPlan.PATH = `${binDir}${process.platform === "win32" ? ";" : ":"}${envPlan.PATH || ""}`;
    const planRun = spawnSync(
      process.execPath,
      [path.join(import.meta.dirname, "autopilot.mjs"), "run", "implement the fixture task", "--repo", repo, "--stage", "planning"],
      { cwd: repo, env: envPlan, encoding: "utf8", shell: false, timeout: 60000 },
    );
    check("speckit/(n) planning stage completed cleanly", planRun.status === 0, { status: planRun.status, stderr: (planRun.stderr || "").slice(-400) });

    const statePath = path.join(repo, ".autopilot", "state.json");
    const initState = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
    const missionIdentity = initState.mission || initState.missionSeq || initState.speckitFeatureDir || "mission";
    const missionBaselineKey = `mission-${sanitizeKeySegment(missionIdentity)}`;
    const phaseBaselineKey = `${missionBaselineKey}-phase-0`;

    // Capture mission baseline while phase-broken.mjs passes and untracked-new.mjs does not exist.
    ensureBaseline(repo, missionBaselineKey);

    // Now break phase-broken.mjs and add untracked-new.mjs in the working tree BEFORE phase 0 starts,
    // so phaseBaselineKey captures BOTH as failing!
    fs.writeFileSync(path.join(repo, "tests", "unit", "phase-broken.mjs"), [
      `console.log(" FAIL  tests/unit/phase-broken.mjs > suite > check 1");`,
      `console.log("AssertionError: broken in earlier phase");`,
      `process.exit(1);`,
    ].join("\n") + "\n");
    fs.writeFileSync(path.join(repo, "tests", "unit", "untracked-new.mjs"), [
      `console.log(" FAIL  tests/unit/untracked-new.mjs > suite > check 1");`,
      `console.log("AssertionError: untracked mission test");`,
      `process.exit(1);`,
    ].join("\n") + "\n");

    // Also seed a stale phase-keyed cache entry to verify it is ignored.
    initState.phaseBaselinePreExisting = {
      [phaseBaselineKey]: [
        { file: "tests/unit/phase-broken.mjs", title: "suite > check 1", firstCheck: "suite > check 1", checks: 1 },
        { file: "tests/unit/untracked-new.mjs", title: "suite > check 1", firstCheck: "suite > check 1", checks: 1 },
      ],
    };
    fs.writeFileSync(statePath, JSON.stringify(initState, null, 2));

    const run = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 120000 });
    check("speckit/(n) mission baseline catches phase-broken and untracked-new as NEW -> fix path -> passes",
      run.status === 0, { status: run.status, stderr: (run.stderr || "").slice(-500) });

    const implPrompts = readImplementerPrompts(repo);
    const retryPrompt = implPrompts[implPrompts.length - 1] || "";
    check("speckit/(n) retry prompt includes phase-broken.mjs and untracked-new.mjs, excludes pre-existing.mjs",
      retryPrompt.includes("phase-broken.mjs") &&
      retryPrompt.includes("untracked-new.mjs") &&
      !retryPrompt.includes("pre-existing.mjs"),
      retryPrompt.slice(-600));

    const { report } = readMissionArtifacts(repo);
    const noticeMatch = report.match(/Known old gate failures \(recorded at phase \d+\):[^\n]*/);
    const postState = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, "utf8")) : {};
    const knownFiles = (postState.missionKnownFailures?.entries || []).map((e) => e.file);
    check("speckit/(n) REPORT.md records Known old gate failures notice for ONLY pre-existing.mjs",
      Boolean(noticeMatch) &&
      noticeMatch[0].includes("1 file(s), 1 test(s) — never blocking; any other failure is new.") &&
      knownFiles.includes("tests/unit/pre-existing.mjs") &&
      !knownFiles.includes("tests/unit/phase-broken.mjs") &&
      !knownFiles.includes("tests/unit/untracked-new.mjs"),
      { notice: noticeMatch?.[0] ?? null, knownFiles, reportTail: report.slice(-500) });

    check("speckit/(n) missionKnownFailures records ONLY pre-existing.mjs (phaseBaselinePreExisting is not written)",
      Array.isArray(postState.missionKnownFailures?.entries) &&
      postState.missionKnownFailures.entries.length === 1 &&
      postState.missionKnownFailures.entries[0].file === "tests/unit/pre-existing.mjs" &&
      !postState.phaseBaselinePreExisting?.[missionBaselineKey],
      { missionKnownFailures: postState.missionKnownFailures, phaseBaselinePreExisting: postState.phaseBaselinePreExisting });
  } finally {
    cleanup(repo, binDir);
  }
}

{
  const autoSrc = fs.readFileSync(path.join(import.meta.dirname, "autopilot.mjs"), "utf8");
  check('static: no "gate-fix" taskRef anywhere in autopilot.mjs',
    !autoSrc.includes('taskRef:"gate-fix"') && !autoSrc.includes("taskRef: \"gate-fix\""),
    "found gate-fix taskRef");
}

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
