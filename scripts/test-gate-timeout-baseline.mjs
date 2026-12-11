#!/usr/bin/env node
// Backlog #3 (gate timeout + baseline split) unit & E2E tests:
// 1. parseVitestGateLog + timeoutRerunPlan treat stacked "Hook timed out in Nms"
//    (beforeEach/beforeAll/afterEach) like test timeouts for isolated reruns.
// 2. extractTestFailuresForBaseline reads originalLogFile for passingFiles &
//    failures, removes slowFiles (passed on isolated rerun), and counts slowFiles
//    as passed (usable as control).
// 3. applyCachedPhasePreExisting keeps prior phase-baseline pre-existing
//    classification for matching (file, title) failures when control check
//    cannot run, while failing closed on new or unparseable failures.
// 4. E2E in BOTH standalone and SpecKit loops (fake-workflow-adapter.sh):
//    gate with 27 pre-existing failures + single & stacked hook timeouts that
//    pass on isolated rerun -> BASELINE_EXONERATED -> verifier runs, NO extra
//    implementer gate-fix run.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parseVitestGateLog } from "./gate-log-parser.mjs";
import { timeoutRerunPlan, timeoutRerunOutcome } from "./gate-timeout-rerun.mjs";
import {
  extractTestFailuresForBaseline,
  classifyRedGate,
  buildRedGateFindings,
} from "./red-gate-classifier.mjs";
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

function readReport(repo) {
  const mdir = missionDirOf(repo);
  if (!mdir) return "";
  const rPath = path.join(mdir, "REPORT.md");
  return fs.existsSync(rPath) ? fs.readFileSync(rPath, "utf8") : "";
}

function setTimeoutRerunCommand(repo, cmd) {
  const cfgPath = path.join(repo, ".autopilot", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.gates = cfg.gates || {};
  cfg.gates.timeout_rerun_command = cmd;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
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

// ── Unit Tests ───────────────────────────────────────────────────────────────

// 1. Stacked Hook timed out in Nms + single Hook timed out + pre-existing failures
{
  const preBlocks = [];
  const preHeaderLines = [];
  for (let i = 1; i <= 8; i++) {
    const file = `tests/unit/pre-${i}.test.ts`;
    const count = i <= 3 ? 4 : 3; // 27 total
    preHeaderLines.push(` ❯  node  ${file} (${count} tests | ${count} failed) 25ms`);
    for (let t = 1; t <= count; t++) {
      preBlocks.push(
        ` FAIL   node  ${file} > suite ${i} > check ${t}\n` +
        `AssertionError: expected null not to be null\n` +
        ` ❯ ${file}:${10 + t}:5\n`
      );
    }
  }

  const originalLog = [
    ` ✓  node  tests/unit/passing-a.test.ts (3 tests) 120ms`,
    ` ✓  node  tests/unit/passing-b.test.ts (5 tests) 210ms`,
    ` ❯  node  tests/unit/hook-single.test.ts (2 tests | 1 failed) 60120ms`,
    ` ❯  node  tests/unit/hook-stacked.test.ts (6 tests | 2 failed) 60240ms`,
    ...preHeaderLines,
    ``,
    `⎯⎯⎯⎯⎯⎯ Failed Tests 30 ⎯⎯⎯⎯⎯⎯⎯`,
    ``,
    ` FAIL   node  tests/unit/hook-single.test.ts > single hook suite > case 1`,
    `Error: Hook timed out in 60000ms.`,
    `If this is a long-running hook, pass a timeout value as the last argument or configure it globally with "hookTimeout".`,
    ` ❯ tests/unit/hook-single.test.ts:42:3`,
    ``,
    `⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/30]⎯`,
    ``,
    ` FAIL   node  tests/unit/hook-stacked.test.ts > stacked hook suite > case alpha`,
    ` FAIL   node  tests/unit/hook-stacked.test.ts > stacked hook suite > case beta`,
    `Error: Hook timed out in 60000ms.`,
    `If this is a long-running hook, pass a timeout value as the last argument or configure it globally with "hookTimeout".`,
    ` ❯ tests/unit/hook-stacked.test.ts:88:3`,
    ``,
    `⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[2/30]⎯`,
    ``,
    ...preBlocks,
    ` Test Files  10 failed | 2 passed (12)`,
    `      Tests  30 failed | 8 passed (38)`,
  ].join("\n");

  const parsed = parseVitestGateLog(originalLog);
  check("unit/parser: timeoutFiles includes both single and stacked hook timeout files",
    parsed?.timeoutFiles?.includes("tests/unit/hook-single.test.ts") &&
    parsed?.timeoutFiles?.includes("tests/unit/hook-stacked.test.ts") &&
    parsed?.timeoutFiles?.length === 2,
    parsed?.timeoutFiles);

  const plan = timeoutRerunPlan("npx vitest run", null, originalLog);
  check("unit/rerun-plan: timeoutRerunPlan schedules both hook timeout files",
    plan?.files?.length === 2 &&
    plan.files.includes("tests/unit/hook-single.test.ts") &&
    plan.files.includes("tests/unit/hook-stacked.test.ts"),
    plan?.files);

  const outcome = timeoutRerunOutcome(plan, ["tests/unit/hook-single.test.ts", "tests/unit/hook-stacked.test.ts"]);
  check("unit/rerun-outcome: classified text strips ✓ lines and removes slowFiles",
    !outcome.ok &&
    outcome.slowFiles.length === 2 &&
    outcome.failedFiles.length === 8 &&
    !outcome.text.includes("passing-a.test.ts"),
    { slowFiles: outcome.slowFiles, failedFiles: outcome.failedFiles });

  // 2. extractTestFailuresForBaseline reads originalLogFile when logFile is .classified
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-gate-timeout-unit-"));
  try {
    const origPath = path.join(tmpDir, "gate.log");
    const classPath = path.join(tmpDir, "gate.log.classified");
    fs.writeFileSync(origPath, originalLog);
    fs.writeFileSync(classPath, outcome.text);

    const gate = {
      ok: false,
      command: "npx vitest run",
      logFile: classPath,
      slowFiles: outcome.slowFiles,
      results: [{
        command: "npx vitest run",
        ok: false,
        exitCode: 1,
        logFile: classPath,
        originalLogFile: origPath,
        slowFiles: outcome.slowFiles,
      }],
    };
    const candidate = extractTestFailuresForBaseline({ gate });
    check("unit/extract: eligible is true", candidate.eligible === true, candidate);
    check("unit/extract: passingFiles recovered from originalLogFile + slowFiles",
      candidate.passingFiles.includes("tests/unit/passing-a.test.ts") &&
      candidate.passingFiles.includes("tests/unit/passing-b.test.ts") &&
      candidate.passingFiles.includes("tests/unit/hook-single.test.ts") &&
      candidate.passingFiles.includes("tests/unit/hook-stacked.test.ts"),
      candidate.passingFiles);
    check("unit/extract: slowFiles removed from failures (8 pre-existing remain, 27 checks)",
      candidate.failures.length === 8 &&
      candidate.checkCount === 27 &&
      !candidate.failures.some((f) => f.file.includes("hook-")),
      { files: candidate.failures.map((f) => f.file), checkCount: candidate.checkCount });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ── E2E Tests in BOTH loops (standalone & speckit) ───────────────────────────
for (const framework of ["standalone", "speckit"]) {
  const repo = makeFixtureRepo(`bg3-timeout-baseline-${framework}`);
  const binDir = makeFixtureBin(`bg3-timeout-baseline-${framework}`);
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
      ["tests/unit/pre-8.mjs", 3],
    ]; // 8 files, 27 checks (>20)
    for (const [rel, count] of preList) {
      const lines = [];
      for (let i = 1; i <= count; i++) {
        lines.push(`console.log(" FAIL  ${rel} > suite > check ${i}");`);
        lines.push(`console.log("AssertionError: pre-existing failure ${i}");`);
      }
      lines.push("process.exit(1);");
      files[rel] = lines.join("\n") + "\n";
    }
    // Control passing file + two hook-timeout files that pass when run alone!
    files["tests/unit/control-pass.mjs"] = "process.exit(0);\n";
    files["tests/unit/hook-single.mjs"] = "process.exit(0);\n";
    files["tests/unit/hook-stacked.mjs"] = "process.exit(0);\n";

    // Full gate runner emits Vitest-format output with ✓ passing control,
    // single Hook timed out, stacked Hook timed out, and 27 pre-existing failures.
    files["scripts/test-all.mjs"] = [
      `const specs = ${JSON.stringify(preList)};`,
      `console.log(" ✓  node  tests/unit/control-pass.mjs (1 test) 4ms");`,
      `console.log(" ❯  node  tests/unit/hook-single.mjs (2 tests | 1 failed) 60100ms");`,
      `console.log(" ❯  node  tests/unit/hook-stacked.mjs (6 tests | 2 failed) 60200ms");`,
      `for (const [f, n] of specs) console.log(\` ❯  node  \${f} (\${n} tests | \${n} failed) 5ms\`);`,
      `console.log(" FAIL   node  tests/unit/hook-single.mjs > single hook > case 1");`,
      `console.log("Error: Hook timed out in 60000ms.");`,
      `console.log(" ❯ tests/unit/hook-single.mjs:10:3");`,
      `console.log(" FAIL   node  tests/unit/hook-stacked.mjs > stacked hook > case 1");`,
      `console.log(" FAIL   node  tests/unit/hook-stacked.mjs > stacked hook > case 2");`,
      `console.log("Error: Hook timed out in 60000ms.");`,
      `console.log(" ❯ tests/unit/hook-stacked.mjs:20:3");`,
      `for (const [f, n] of specs) {`,
      `  for (let i = 1; i <= n; i++) console.log(\` FAIL   node  \${f} > suite > check \${i}\\nAssertionError: pre-existing failure \${i}\`);`,
      `}`,
      `console.log(" Test Files  10 failed | 1 passed (11)");`,
      `console.log(" Tests  30 failed | 1 passed (31)");`,
      `process.exit(1);`,
    ].join("\n") + "\n";

    commitFixtureFiles(repo, files);
    if (framework === "speckit") makeSpecKitPhaseFixture(repo);
    writeConfig(repo, {
      planningFramework: framework,
      gatesCommands: ["node scripts/test-all.mjs"],
      networkIsolation: false,
      baselineCheck: false,
    });
    setTimeoutRerunCommand(repo, "node {files}");
    setScenario(repo, "success");

    const run = runAutopilot(repo, binDir, { request: "implement the fixture task", timeoutMs: 120000 });
    check(`${framework}/e2e: mission completed (exit 0)`, run.status === 0, { status: run.status, stderr: (run.stderr || "").slice(-500) });

    const observed = readObservedEvents(repo);
    const verifiers = observed.filter((e) => e.role === "verifier");
    const implementers = observed.filter((e) => e.role === "implementer");
    check(`${framework}/e2e: verifier ran once`, verifiers.length === 1, { count: verifiers.length });
    check(`${framework}/e2e: no extra implementer gate-fix run`, implementers.length === 1, { count: implementers.length });

    const report = readReport(repo);
    check(`${framework}/e2e: both hook timeout files passed on isolated rerun`,
      report.includes("tests/unit/hook-single.mjs: slow under load (passed on isolated rerun)") &&
      report.includes("tests/unit/hook-stacked.mjs: slow under load (passed on isolated rerun)"),
      report.slice(-600));
    check(`${framework}/e2e: classified BASELINE_EXONERATED and NOT BLOCKING`,
      report.includes("baseline-exonerated") && !report.includes("blocking: too-many-checks"),
      report.slice(-600));
  } finally {
    cleanup(repo, binDir);
  }
}

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
