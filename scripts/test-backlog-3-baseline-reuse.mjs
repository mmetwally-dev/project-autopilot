#!/usr/bin/env node
// Backlog #3 — Baseline retry after a fix reuses passed checks and runs
// targeted tests (previously failing files + vitest/jest related) for failed
// test-runner checks, unless package/lockfile/config files changed or opt-out is set.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  isBaselineReuseOnResumeEnabled,
  captureBaselineTreeSnapshot,
  diffBaselineTreeSnapshots,
  matchesBaselineFullRerunPath,
  extractBaselineFailingTestFiles,
  deriveTargetedTestCommands,
  planBaselineRedResume,
} from "./baseline-check.mjs";
import { DEFAULTS, toRuntimeConfig, toNewLayoutConfig } from "./config-layout.mjs";
import { validateNewConfig } from "./config-validation.mjs";
import { buildEffectiveConfig, renderConfigShow } from "./config-show.mjs";
import { buildReportModel, renderBaselineCheckStage } from "./watch-report.mjs";

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name}`);
    console.error(err?.stack || err);
  }
}

function makeTempDir(prefix = "ap-b3-reuse-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  writeFile(path.join(dir, "package.json"), JSON.stringify({ name: "tmp-app", version: "1.0.0" }, null, 2) + "\n");
  writeFile(path.join(dir, "tsconfig.json"), JSON.stringify({ include: ["src/**/*.ts"] }, null, 2) + "\n");
  writeFile(path.join(dir, "src", "app.ts"), "export const val = 1;\n");
  writeFile(path.join(dir, "docs", "api.md"), "# API\nstatus: broken\n");
  writeFile(path.join(dir, "tests", "unit", "a.test.ts"), "test('a', () => {});\n");
  writeFile(path.join(dir, "tests", "docs", "api-spec-catalog.test.ts"), "test('docs', () => {});\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

// Install fake npx + vitest/tsc/eslint shims in a temp bin directory so
// gateCommandsRun executes real guarded commands without npm network access.
function installToolShims(dir, binDir) {
  writeFile(
    path.join(binDir, "npx"),
    `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
const [tool, ...rest] = process.argv.slice(2);
const target = path.join(${JSON.stringify(binDir)}, tool);
const res = spawnSync(process.execPath, [target, ...rest], { stdio: "inherit" });
process.exit(res.status ?? 1);
`
  );
  fs.chmodSync(path.join(binDir, "npx"), 0o755);

  writeFile(
    path.join(binDir, "tsc"),
    `#!/usr/bin/env node
import fs from "node:fs";
fs.mkdirSync(".autopilot", { recursive: true });
fs.appendFileSync(".autopilot/cmd-runs.log", JSON.stringify({ tool: "tsc", argv: process.argv.slice(2) }) + "\\n");
if (fs.existsSync(".autopilot/tsc-should-fail")) {
  console.error("src/app.ts(1,14): error TS2322: bad type.");
  process.exit(2);
}
console.log("tsc ok");
process.exit(0);
`
  );
  fs.chmodSync(path.join(binDir, "tsc"), 0o755);

  writeFile(
    path.join(binDir, "eslint"),
    `#!/usr/bin/env node
import fs from "node:fs";
fs.mkdirSync(".autopilot", { recursive: true });
fs.appendFileSync(".autopilot/cmd-runs.log", JSON.stringify({ tool: "eslint", argv: process.argv.slice(2) }) + "\\n");
if (fs.existsSync(".autopilot/eslint-should-fail")) {
  console.error("src/app.ts:1:1: Unexpected console [Error/no-console]");
  process.exit(1);
}
console.log("eslint ok");
process.exit(0);
`
  );
  fs.chmodSync(path.join(binDir, "eslint"), 0o755);

  writeFile(
    path.join(binDir, "vitest"),
    `#!/usr/bin/env node
import fs from "node:fs";
const argv = process.argv.slice(2);
fs.mkdirSync(".autopilot", { recursive: true });
fs.appendFileSync(".autopilot/cmd-runs.log", JSON.stringify({ tool: "vitest", argv }) + "\\n");
if (fs.existsSync(".autopilot/vitest-unparseable")) {
  console.error("Error: Missing environment variable DATABASE_URL in global setup");
  process.exit(1);
}
if (fs.existsSync(".autopilot/vitest-related-should-fail") && (argv[0] === "related" || argv.includes("tests/unit/a.test.ts"))) {
  console.log(" ❯ tests/unit/a.test.ts (1 test | 1 failed) 12ms");
  console.log(" FAIL  tests/unit/a.test.ts > related > broke");
  console.log("AssertionError: expected 1 to be 2");
  console.log(" Test Files  1 failed (1)");
  console.log(" Tests  1 failed (1)");
  process.exit(1);
}
if (argv[0] === "related") {
  console.log(" Test Files  0 passed (0)");
  process.exit(0);
}
const docsText = fs.readFileSync("docs/api.md", "utf8");
const docsBroken = docsText.includes("broken");
if (docsBroken && (!argv.some((a) => a.includes(".test.ts")) || argv.includes("tests/docs/api-spec-catalog.test.ts"))) {
  console.log(" ✓ tests/unit/a.test.ts (1 test) 5ms");
  console.log(" ❯ tests/docs/api-spec-catalog.test.ts (1 test | 1 failed) 10ms");
  console.log(" FAIL  tests/docs/api-spec-catalog.test.ts > api spec > matches");
  console.log("AssertionError: status is broken");
  console.log(" Test Files  1 failed | 1 passed (2)");
  console.log(" Tests  1 failed | 1 passed (2)");
  process.exit(1);
}
console.log(" ✓ tests/docs/api-spec-catalog.test.ts (1 test) 8ms");
console.log(" Test Files  1 passed (1)");
console.log(" Tests  1 passed (1)");
process.exit(0);
`
  );
  fs.chmodSync(path.join(binDir, "vitest"), 0o755);
}

function runInRepo(repo, binDir, body) {
  const autopilotUrl = new URL("./autopilot.mjs", import.meta.url).href;
  const watchUrl = new URL("./watch-report.mjs", import.meta.url).href;
  const driver = path.join(repo, ".autopilot", ".tmp-b3-driver.mjs");
  writeFile(
    driver,
    `
    import fs from "node:fs";
    import path from "node:path";
    import assert from "node:assert/strict";
    import { execFileSync } from "node:child_process";
    import { runMissionBaselineCheck } from ${JSON.stringify(autopilotUrl)};
    import { buildReportModel, renderBaselineCheckStage } from ${JSON.stringify(watchUrl)};
    const repo = process.cwd();
    ${body}
    `
  );
  try {
    return execFileSync(process.execPath, [driver, "--repo", repo], {
      cwd: repo,
      encoding: "utf8",
      env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH || ""}` },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    try { fs.unlinkSync(driver); } catch {}
  }
}

// 1. Unit checks for log parsing, git diff across commits + worktree, full-rerun paths, and Jest derivation
await test("parses vitest/jest failing test file paths and rejects unparseable/truncated logs", () => {
  const vitestCrossLog = [
    " × tests/docs/api-spec-catalog.test.ts > api spec > matches docs",
    "   AssertionError: mismatch",
    " FAIL  tests/unit/other.test.ts > suite > case",
  ].join("\n");
  const parsed = extractBaselineFailingTestFiles("npx vitest run", vitestCrossLog);
  assert.equal(parsed.parseable, true);
  assert.deepEqual(parsed.files, ["tests/docs/api-spec-catalog.test.ts", "tests/unit/other.test.ts"]);

  const jestLog = [
    "PASS src/ok.test.js",
    "FAIL tests/auth.spec.ts (2.1 s)",
  ].join("\n");
  const parsedJest = extractBaselineFailingTestFiles("npx jest", jestLog);
  assert.equal(parsedJest.parseable, true);
  assert.deepEqual(parsedJest.files, ["tests/auth.spec.ts"]);

  const unparseable = extractBaselineFailingTestFiles("npx vitest run", "Error: Cannot find module './missing'");
  assert.equal(unparseable.parseable, false);
  assert.deepEqual(unparseable.files, []);

  const truncated = extractBaselineFailingTestFiles(
    "npx vitest run",
    " FAIL  tests/a.test.ts > t\nReached --max-failures\n"
  );
  assert.equal(truncated.parseable, false);

  // Jest targeted command derivation
  const jestTargeted = deriveTargetedTestCommands({
    command: "npx jest --runInBand --testPathIgnorePatterns e2e",
    failingTestFiles: ["tests/auth.spec.ts"],
    changedFiles: ["src/auth.ts"],
  });
  assert.ok(jestTargeted);
  assert.equal(jestTargeted.runner, "jest");
  assert.equal(jestTargeted.commands.length, 2);
  assert.ok(jestTargeted.commands[0].includes("--runInBand --testPathIgnorePatterns e2e --runTestsByPath"));
  assert.ok(jestTargeted.commands[0].includes('"tests/auth.spec.ts"'));
  assert.ok(jestTargeted.commands[1].includes("--findRelatedTests"));
  assert.ok(jestTargeted.commands[1].includes('"src/auth.ts"'));
  assert.ok(jestTargeted.commands[1].includes("--passWithNoTests"));
});

// 2. (a) Passed checks reused, failed vitest re-run targeted with failing files + related (committed fix), + (e) WATCH-REPORT
await test("(a) + (e) passed checks reused, failed vitest targeted with failing files + related, WATCH-REPORT rows labelled", () => {
  const dir = makeTempDir();
  const binDir = makeTempDir("ap-b3-bin-");
  try {
    initGitRepo(dir);
    installToolShims(dir, binDir);

    runInRepo(dir, binDir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "001-b3a");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = {
        gates: {
          network_isolation: false,
          commands: ["npx tsc --noEmit", "npx vitest run --exclude tests/e2e/**"],
        },
      };
      const s = {
        mission: "001-b3a",
        missionDir,
        phase: "planning",
        step: "planning_new_request",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };

      // Run 1: tsc passes, vitest fails on tests/docs/api-spec-catalog.test.ts
      let stopMsg = null;
      const r1 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { stopMsg = m; },
      });
      assert.equal(r1.ok, false);
      assert.equal(s.phase, "escalated");
      assert.equal(s.step, "baseline_red");
      assert.ok(stopMsg);
      assert.ok(s.baselineCheck.head, "head commit must be persisted");
      assert.ok(s.baselineCheck.worktreeHash, "worktree hash must be persisted");
      assert.deepEqual(s.baselineCheck.results[1].failingTestFiles, ["tests/docs/api-spec-catalog.test.ts"]);
      assert.equal(s.baselineCheck.results[1].failingTestFilesParseable, true);

      const events1 = fs.readFileSync(path.join(missionDir, "watch-events.jsonl"), "utf8")
        .trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
      const resEvent1 = events1.filter((e) => e.type === "baseline_result").pop();
      assert.equal(resEvent1.head, s.baselineCheck.head);
      assert.deepEqual(resEvent1.results[1].failingTestFiles, ["tests/docs/api-spec-catalog.test.ts"]);

      // Clear run log, commit a docs-only fix (like sample mission 014 e4e987a)
      fs.unlinkSync(path.join(repo, ".autopilot", "cmd-runs.log"));
      fs.writeFileSync(path.join(repo, "docs", "api.md"), "# API\\nstatus: ok\\n");
      execFileSync("git", ["add", "docs/api.md"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "fix docs"], { cwd: repo });

      // Run 2: resume after baseline_red
      const r2 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error("unexpected fail: " + m); },
      });
      assert.equal(r2.ok, true);
      assert.equal(s.baselineCheck.status, "passed");
      assert.equal(s.phase, "planning");

      const calls = fs.readFileSync(path.join(repo, ".autopilot", "cmd-runs.log"), "utf8")
        .trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
      assert.equal(calls.some((x) => x.tool === "tsc"), false, "passed tsc check must be REUSED (not re-run)");
      assert.equal(calls.filter((x) => x.tool === "vitest").length, 2, "failed vitest must run failing files + vitest related");
      assert.equal(calls[0].argv[0], "run");
      assert.ok(calls[0].argv.includes("--exclude"));
      assert.ok(calls[0].argv.includes("tests/e2e/**"));
      assert.ok(calls[0].argv.includes("tests/docs/api-spec-catalog.test.ts"));
      assert.equal(calls[1].argv[0], "related");
      assert.ok(calls[1].argv.includes("docs/api.md"));
      assert.ok(calls[1].argv.includes("--run"));
      assert.ok(calls[1].argv.includes("--exclude"));
      assert.ok(calls[1].argv.includes("tests/e2e/**"));

      // WATCH-REPORT (e) labels REUSED and TARGETED with short notes
      const events2 = fs.readFileSync(path.join(missionDir, "watch-events.jsonl"), "utf8")
        .trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
      const model = buildReportModel({ state: s, events: events2 });
      const stage = renderBaselineCheckStage(model);
      assert.match(stage, /npx tsc --noEmit\\s+REUSED\\s+-\\s+reused/, stage);
      assert.match(stage, /npx vitest run --exclude tests\\/e2e\\/\\*\\*\\s+TARGETED\\s+\\d{2}:\\d{2}:\\d{2}\\s+passed \\(targeted re-run\\)/, stage);
      assert.match(stage, /1 reused/, stage);
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

// 3. Targeted vitest failure keeps baseline_red with the new output
await test("targeted vitest failure keeps baseline_red with new failure output", () => {
  const dir = makeTempDir();
  const binDir = makeTempDir("ap-b3-bin-");
  try {
    initGitRepo(dir);
    installToolShims(dir, binDir);

    runInRepo(dir, binDir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "002-b3-tfail");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = {
        gates: {
          network_isolation: false,
          commands: ["npx tsc --noEmit", "npx vitest run"],
        },
      };
      const s = {
        mission: "002-b3-tfail",
        missionDir,
        phase: "planning",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };
      await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: () => {},
      });
      assert.equal(s.step, "baseline_red");

      // Fix docs, but break a related test
      fs.writeFileSync(path.join(repo, "docs", "api.md"), "# API\\nstatus: ok\\n");
      fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const val = 2;\\n");
      fs.writeFileSync(path.join(repo, ".autopilot", "vitest-related-should-fail"), "1");
      fs.unlinkSync(path.join(repo, ".autopilot", "cmd-runs.log"));

      let stopMsg2 = null;
      const r2 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { stopMsg2 = m; },
      });
      assert.equal(r2.ok, false);
      assert.equal(s.phase, "escalated");
      assert.equal(s.step, "baseline_red");
      assert.ok(stopMsg2.includes("tests/unit/a.test.ts"), stopMsg2);
      assert.deepEqual(s.baselineCheck.results[1].failingTestFiles, ["tests/unit/a.test.ts"]);

      const events = fs.readFileSync(path.join(missionDir, "watch-events.jsonl"), "utf8")
        .trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
      const stage = renderBaselineCheckStage(buildReportModel({ state: s, events }));
      assert.match(stage, /REUSED/, stage);
      assert.match(stage, /FAILED \\(TARGETED\\)/, stage);
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

// 4. (b) package.json / lockfile / tsconfig* / tool config change & opt-out -> full re-run
await test("(b) package.json change and config opt-out trigger full baseline re-run", () => {
  // Check full-rerun path rules for lockfiles, tsconfig*, tool configs
  for (const p of [
    "package.json",
    "apps/web/package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "bun.lockb",
    "tsconfig.json",
    "packages/core/tsconfig.build.json",
    "vitest.config.ts",
    "vite.config.mjs",
    "jest.config.js",
    "eslint.config.mjs",
    "next.config.ts",
    "playwright.config.ts",
    ".env.local",
  ]) {
    assert.equal(matchesBaselineFullRerunPath(p).match, true, `expected ${p} to force full re-run`);
  }
  assert.equal(matchesBaselineFullRerunPath("docs/api.md").match, false);
  assert.equal(matchesBaselineFullRerunPath("src/app.ts").match, false);

  const dir = makeTempDir();
  const binDir = makeTempDir("ap-b3-bin-");
  try {
    initGitRepo(dir);
    installToolShims(dir, binDir);

    runInRepo(dir, binDir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "003-b3b");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = {
        gates: {
          network_isolation: false,
          commands: ["npx tsc --noEmit", "npx vitest run"],
        },
      };
      const s = {
        mission: "003-b3b",
        missionDir,
        phase: "planning",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };

      await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: () => {},
      });
      assert.equal(s.step, "baseline_red");

      // Fix docs AND modify package.json -> MUST trigger FULL baseline re-run
      fs.writeFileSync(path.join(repo, "docs", "api.md"), "# API\\nstatus: ok\\n");
      const pkg = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8"));
      pkg.description = "touched";
      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify(pkg, null, 2) + "\\n");
      fs.unlinkSync(path.join(repo, ".autopilot", "cmd-runs.log"));

      const r2 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error("unexpected fail: " + m); },
      });
      assert.equal(r2.ok, true);
      const calls = fs.readFileSync(path.join(repo, ".autopilot", "cmd-runs.log"), "utf8")
        .trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
      assert.equal(calls.some((x) => x.tool === "tsc"), true, "package.json change must re-run tsc too");
      const vitestCalls = calls.filter((x) => x.tool === "vitest");
      assert.equal(vitestCalls.length, 1);
      assert.equal(vitestCalls[0].argv[0], "run");
      assert.ok(!vitestCalls[0].argv.some((a) => a.includes(".test.ts")), "must be full vitest run, not targeted");
      assert.equal(s.baselineCheck.reuseSummary?.mode, "full_rerun");
      assert.match(s.baselineCheck.reuseSummary?.reason || "", /package\\.json/);

      // Opt-out tests.baseline_reuse_on_resume: false -> full re-run even for src/app.ts change
      fs.writeFileSync(path.join(repo, "docs", "api.md"), "# API\\nstatus: broken\\n");
      const cOff = { gates: { network_isolation: false, baseline_reuse_on_resume: false, commands: ["npx tsc --noEmit", "npx vitest run"] } };
      s.baselineCheck = { status: "pending" };
      await runMissionBaselineCheck(cOff, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: () => {},
      });
      assert.equal(s.step, "baseline_red");
      fs.writeFileSync(path.join(repo, "docs", "api.md"), "# API\\nstatus: ok\\n");
      fs.unlinkSync(path.join(repo, ".autopilot", "cmd-runs.log"));
      await runMissionBaselineCheck(cOff, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error(m); },
      });
      const optOutCalls = fs.readFileSync(path.join(repo, ".autopilot", "cmd-runs.log"), "utf8")
        .trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
      assert.equal(optOutCalls.some((x) => x.tool === "tsc"), true, "opt-out must re-run all checks");
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

// 5. (c) Unparseable failure -> full re-run of that command (while passed check is reused)
await test("(c) unparseable test failure forces full re-run of that command while keeping passed checks reused", () => {
  const dir = makeTempDir();
  const binDir = makeTempDir("ap-b3-bin-");
  try {
    initGitRepo(dir);
    installToolShims(dir, binDir);

    runInRepo(dir, binDir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "004-b3c");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = {
        gates: {
          network_isolation: false,
          commands: ["npx tsc --noEmit", "npx vitest run"],
        },
      };
      const s = {
        mission: "004-b3c",
        missionDir,
        phase: "planning",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };

      fs.writeFileSync(path.join(repo, ".autopilot", "vitest-unparseable"), "1");
      await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: () => {},
      });
      assert.equal(s.step, "baseline_red");
      assert.equal(s.baselineCheck.results[1].failingTestFilesParseable, false);

      // Fix vitest unparseable condition and change a source file
      fs.unlinkSync(path.join(repo, ".autopilot", "vitest-unparseable"));
      fs.writeFileSync(path.join(repo, "docs", "api.md"), "# API\\nstatus: ok\\n");
      fs.unlinkSync(path.join(repo, ".autopilot", "cmd-runs.log"));

      const r2 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error("unexpected fail: " + m); },
      });
      assert.equal(r2.ok, true);
      const calls = fs.readFileSync(path.join(repo, ".autopilot", "cmd-runs.log"), "utf8")
        .trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
      assert.equal(calls.some((x) => x.tool === "tsc"), false, "tsc passed earlier and must be reused");
      const vitestCalls = calls.filter((x) => x.tool === "vitest");
      assert.equal(vitestCalls.length, 1, "unparseable test failure must re-run in full once");
      assert.deepEqual(vitestCalls[0].argv.slice(0, 2), ["run", "--exclude"]);
      assert.equal(s.baselineCheck.results[0].reuseStatus, "reused");
      assert.equal(s.baselineCheck.results[1].reuseStatus, "rerun");
      assert.equal(s.baselineCheck.results[1].reuseReason, "previous failure unparseable");

      const events = fs.readFileSync(path.join(missionDir, "watch-events.jsonl"), "utf8")
        .trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
      const stage = renderBaselineCheckStage(buildReportModel({ state: s, events }));
      assert.match(stage, /npx tsc --noEmit\\s+REUSED/, stage);
      assert.match(stage, /npx vitest run\\s+RE-RUN\\s+\\d{2}:\\d{2}:\\d{2}\\s+re-run \\(previous failure unparseable\\)/, stage);
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

// 6. (d) Failed lint -> full re-run of lint only (passed tsc and vitest reused)
await test("(d) failed lint re-runs lint in full only while passed tsc and vitest are reused", () => {
  const dir = makeTempDir();
  const binDir = makeTempDir("ap-b3-bin-");
  try {
    initGitRepo(dir);
    installToolShims(dir, binDir);

    runInRepo(dir, binDir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "005-b3d");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = {
        gates: {
          network_isolation: false,
          commands: ["npx tsc --noEmit", "npx vitest run", "npx eslint ."],
        },
      };
      const s = {
        mission: "005-b3d",
        missionDir,
        phase: "planning",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };

      // Fix docs so vitest passes; only eslint fails
      fs.writeFileSync(path.join(repo, "docs", "api.md"), "# API\\nstatus: ok\\n");
      fs.writeFileSync(path.join(repo, ".autopilot", "eslint-should-fail"), "1");
      await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: () => {},
      });
      assert.equal(s.step, "baseline_red");
      assert.equal(s.baselineCheck.passedCount, 2);
      assert.equal(s.baselineCheck.failedCount, 1);

      // Fix lint error in src/app.ts
      fs.unlinkSync(path.join(repo, ".autopilot", "eslint-should-fail"));
      fs.writeFileSync(path.join(repo, "src", "app.ts"), "export const val = 42;\\n");
      fs.unlinkSync(path.join(repo, ".autopilot", "cmd-runs.log"));

      const r2 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error("unexpected fail: " + m); },
      });
      assert.equal(r2.ok, true);
      const calls = fs.readFileSync(path.join(repo, ".autopilot", "cmd-runs.log"), "utf8")
        .trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
      assert.deepEqual(calls.map((x) => x.tool), ["eslint"], "only failed lint must re-run; tsc and vitest reused");

      const events = fs.readFileSync(path.join(missionDir, "watch-events.jsonl"), "utf8")
        .trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
      const stage = renderBaselineCheckStage(buildReportModel({ state: s, events }));
      assert.match(stage, /npx tsc --noEmit\\s+REUSED/, stage);
      assert.match(stage, /npx vitest run\\s+REUSED/, stage);
      assert.match(stage, /npx eslint \\.\\s+RE-RUN\\s+\\d{2}:\\d{2}:\\d{2}\\s+re-run \\(failed in previous baseline run\\)/, stage);
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

// 7. Config layout, validation, schema, example, docs, config-show, and shared standalone/SpecKit wiring
await test("config layout, validation, schema, example, docs, config-show, and standalone/SpecKit shared wiring", () => {
  assert.equal(DEFAULTS.tests.baseline_reuse_on_resume, true);
  assert.equal(isBaselineReuseOnResumeEnabled({}), true);
  assert.equal(isBaselineReuseOnResumeEnabled({ gates: { baseline_reuse_on_resume: false } }), false);
  assert.equal(isBaselineReuseOnResumeEnabled({ tests: { baseline_reuse_on_resume: false } }), false);

  const rtOff = toRuntimeConfig({ tests: { baseline_reuse_on_resume: false } });
  assert.equal(rtOff.gates.baseline_reuse_on_resume, false);
  const back = toNewLayoutConfig(rtOff);
  assert.equal(back.tests.baseline_reuse_on_resume, false);

  assert.equal(validateNewConfig({ tests: { baseline_reuse_on_resume: true } }).valid, true);
  assert.equal(validateNewConfig({ tests: { baseline_reuse_on_resume: false } }).valid, true);
  assert.equal(validateNewConfig({ tests: { baseline_reuse_on_resume: "yes" } }).valid, false);

  const eff = buildEffectiveConfig({ tests: { baseline_reuse_on_resume: false } });
  const shown = renderConfigShow(eff, { showOnly: "tests.baseline_reuse_on_resume" });
  assert.ok(shown.includes("tests.baseline_reuse_on_resume: false [from config.json]"), shown);

  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const schema = JSON.parse(fs.readFileSync(path.join(root, "config.schema.json"), "utf8"));
  assert.equal(schema.properties.tests.properties.baseline_reuse_on_resume.type, "boolean");
  assert.equal(schema.properties.tests.properties.baseline_reuse_on_resume.default, true);
  const example = JSON.parse(fs.readFileSync(path.join(root, "config.example.json"), "utf8"));
  assert.equal(example.tests.baseline_reuse_on_resume, true);
  const docs = fs.readFileSync(path.join(root, "docs", "configuration.md"), "utf8");
  assert.ok(docs.includes("`tests.baseline_reuse_on_resume`"));

  // Standalone & SpecKit share runMissionBaselineCheck and handle tasks_ready baseline_red resume
  const autopilotSrc = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
  const calls = autopilotSrc.match(/await runMissionBaselineCheck\(/g) || [];
  assert.equal(calls.length, 3);
  assert.ok(autopilotSrc.includes('s.phase==="escalated" && s.step==="baseline_red"'));
});

// 8. Pre-implementation tasks_ready site (shared by standalone & SpecKit after `ap plan`) reuses passed checks on resume
await test("pre_implementation tasks_ready site (standalone/SpecKit) reuses passed checks and targeted-reruns failed vitest", () => {
  const dir = makeTempDir();
  const binDir = makeTempDir("ap-b3-bin-");
  try {
    initGitRepo(dir);
    installToolShims(dir, binDir);

    runInRepo(dir, binDir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "006-b3impl");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = {
        gates: {
          network_isolation: false,
          commands: ["npx tsc --noEmit", "npx vitest run"],
        },
      };
      const s = {
        mission: "006-b3impl",
        missionDir,
        phase: "tasks_ready",
        step: "tasks_ready",
        phaseIndex: 0,
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };
      await runMissionBaselineCheck(c, s, {
        resumePhase: "tasks_ready",
        site: "pre_implementation",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: () => {},
      });
      assert.equal(s.phase, "escalated");
      assert.equal(s.step, "baseline_red");
      assert.equal(s.baselineCheck.resumePhase, "tasks_ready");

      fs.writeFileSync(path.join(repo, "docs", "api.md"), "# API\\nstatus: ok\\n");
      fs.unlinkSync(path.join(repo, ".autopilot", "cmd-runs.log"));
      const r2 = await runMissionBaselineCheck(c, s, {
        resumePhase: "tasks_ready",
        site: "pre_implementation",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error("unexpected fail: " + m); },
      });
      assert.equal(r2.ok, true);
      assert.equal(s.phase, "tasks_ready");
      assert.equal(s.step, "tasks_ready");
      const calls = fs.readFileSync(path.join(repo, ".autopilot", "cmd-runs.log"), "utf8")
        .trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
      assert.equal(calls.some((x) => x.tool === "tsc"), false, "passed tsc must be reused on tasks_ready resume");
      assert.equal(calls.filter((x) => x.tool === "vitest").length, 2);
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
