import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { DEFAULTS, toRuntimeConfig, toNewLayoutConfig } from "./config-layout.mjs";
import { validateNewConfig } from "./config-validation.mjs";
import {
  resolveChangedTestFiles,
  expandPrecheckCommand,
  runPrecheckCommands,
} from "./phase-precheck.mjs";
import {
  createCheckpoint,
  decideTransition,
  deltaDigest,
  resumeStage,
} from "./phase-stage-checkpoint.mjs";
import { decodeLiveProgress } from "./watch-report.mjs";
import { runPhasePrecheck } from "./autopilot.mjs";
import { runGuardedCommand } from "./guarded-command.mjs";
import { createGitMutationGuard, guardedCommandEnv } from "./relay-guards.mjs";
import { createShellGuard } from "./shell-guard.mjs";

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

check("config-layout and config-validation support tests.precheck_commands", () => {
  assert.deepEqual(DEFAULTS.tests.precheck_commands, []);

  const schema = JSON.parse(fs.readFileSync(path.resolve("config.schema.json"), "utf8"));
  assert.deepEqual(schema.properties.tests.properties.precheck_commands.default, []);
  assert.equal(schema.properties.tests.properties.precheck_commands.type, "array");

  const validCfg = structuredClone(DEFAULTS);
  validCfg.schema_version = "4";
  validCfg.tests.precheck_commands = ["npx tsc --noEmit", "npx vitest run {changed_tests}"];
  const validRes = validateNewConfig(validCfg);
  assert.equal(validRes.valid, true, `expected valid config, got: ${JSON.stringify(validRes.errors)}`);

  const badTypeCfg = structuredClone(validCfg);
  badTypeCfg.tests.precheck_commands = "npx tsc --noEmit";
  const badTypeRes = validateNewConfig(badTypeCfg);
  assert.equal(badTypeRes.valid, false);
  assert.ok(badTypeRes.errors.some((e) => e.includes("tests.precheck_commands")));

  const badElemCfg = structuredClone(validCfg);
  badElemCfg.tests.precheck_commands = [123];
  const badElemRes = validateNewConfig(badElemCfg);
  assert.equal(badElemRes.valid, false);
  assert.ok(badElemRes.errors.some((e) => e.includes("tests.precheck_commands[0]")));

  const runtime = toRuntimeConfig(validCfg);
  assert.deepEqual(runtime.gates.precheck_commands, ["npx tsc --noEmit", "npx vitest run {changed_tests}"]);
  const roundTrip = toNewLayoutConfig(runtime);
  assert.deepEqual(roundTrip.tests.precheck_commands, ["npx tsc --noEmit", "npx vitest run {changed_tests}"]);
});

check("{changed_tests} expands to changed test files + basename-matched test files", () => {
  const repoFiles = [
    "src/auth.ts",
    "src/billing.ts",
    "src/unrelated.ts",
    "tests/auth.test.ts",
    "tests/billing.spec.ts",
    "tests/extra.test.ts",
    "tests/unrelated.test.ts",
  ];
  const changedTests = resolveChangedTestFiles({
    changedFiles: ["src/auth.ts", "tests/extra.test.ts"],
    repoFiles,
  });
  assert.deepEqual(changedTests, ["tests/auth.test.ts", "tests/extra.test.ts"]);

  const expanded = expandPrecheckCommand("npx vitest run {changed_tests}", { changedTests });
  assert.equal(expanded.skip, false);
  assert.equal(expanded.command, "npx vitest run tests/auth.test.ts tests/extra.test.ts");

  const emptyExpanded = expandPrecheckCommand("npx vitest run {changed_tests}", { changedTests: [] });
  assert.equal(emptyExpanded.skip, true);
});

check("resolveChangedTestFiles scopes generic stems to same dir/__tests__ and supports dotted non-generic stems", () => {
  const repoFiles = [
    "app/api/a/route.ts",
    "app/api/a/route.test.ts",
    "app/api/a/__tests__/route.test.ts",
    "app/api/b/route.test.ts",
    "lib/x/deleted-store-classes.ts",
    "tests/unit/deleted-store-classes.test.ts",
    "tests/unit/deleted-store-classes.guard.test.ts",
    "tests/unit/deleted-store-classes-other.test.ts",
  ];

  const routeTests = resolveChangedTestFiles({
    changedFiles: ["app/api/a/route.ts"],
    repoFiles,
  });
  assert.deepEqual(routeTests, [
    "app/api/a/__tests__/route.test.ts",
    "app/api/a/route.test.ts",
  ]);
  assert.equal(routeTests.includes("app/api/b/route.test.ts"), false);

  const nonGenericTests = resolveChangedTestFiles({
    changedFiles: ["lib/x/deleted-store-classes.ts"],
    repoFiles,
  });
  assert.deepEqual(nonGenericTests, [
    "tests/unit/deleted-store-classes.guard.test.ts",
    "tests/unit/deleted-store-classes.test.ts",
  ]);
  assert.equal(nonGenericTests.includes("tests/unit/deleted-store-classes-other.test.ts"), false);
});

check("runPrecheckCommands skips empty {changed_tests} and runs remaining commands", () => {
  const ran = [];
  const res = runPrecheckCommands({
    commands: ["npx vitest run {changed_tests}", "npx tsc --noEmit"],
    cwd: "/tmp/fake-repo",
    env: {},
    shellGuard: {},
    changedFiles: ["README.md"],
    repoFiles: ["README.md", "tests/auth.test.ts"],
    runCommand: (_cwd, cmd) => {
      ran.push(cmd);
      return { status: 0, stdout: "ok", stderr: "", tail: "ok" };
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.skippedAll, false);
  assert.deepEqual(ran, ["npx tsc --noEmit"]);
});

check("runPhasePrecheck emits PRECHECK pass/fail watch event and live-log line", () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "ap-precheck-"));
  try {
    const mission = "001-precheck";
    const missionDir = path.join(tmpRepo, ".autopilot", "missions", mission);
    fs.mkdirSync(missionDir, { recursive: true });
    const s = { mission, phaseIndex: 0 };
    const cfg = { gates: { precheck_commands: ["npm run typecheck"], network_isolation: false, env_allowlist: [] } };

    const passRes = runPhasePrecheck(cfg, s, {
      cwd: tmpRepo,
      env: {},
      shellGuard: {},
      emitWatch: true,
      runCommand: () => ({ status: 0, stdout: "clean", stderr: "", tail: "clean" }),
    });
    assert.equal(passRes.ok, true);

    const failRes = runPhasePrecheck(cfg, s, {
      cwd: tmpRepo,
      env: {},
      shellGuard: {},
      emitWatch: true,
      runCommand: () => ({ status: 2, stdout: "", stderr: "TS2339: Property foo does not exist", tail: "TS2339: Property foo does not exist" }),
    });
    assert.equal(failRes.ok, false);
    assert.match(failRes.output, /TS2339/);

    // Verify decodeLiveProgress renders PRECHECK pass|fail when given precheck events
    const live = decodeLiveProgress({
      events: [
        { type: "precheck", at: "2026-11-29T10:00:00Z", phase: 1, ok: true, command: null },
        { type: "precheck", at: "2026-11-29T10:01:00Z", phase: 1, ok: false, command: "npm run typecheck" },
      ],
    });
    assert.equal(live.length, 2);
    assert.equal(live[0].kind, "PRECHECK");
    assert.equal(live[0].text, "PRECHECK pass");
    assert.equal(live[1].kind, "PRECHECK");
    assert.match(live[1].text, /^PRECHECK fail/);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

check("phase flow: precheck runs once per phase before reviewer, hands off failure to implementer, and respects retry budget", () => {
  // Simulate the phase loop transition with real checkpoint + budget helpers
  let checkpoint = createCheckpoint({
    framework: "speckit",
    mission: "001-precheck",
    phaseIndex: 0,
    phaseName: "Phase 1",
    phaseTaskDigest: "digest-1",
    baselineKey: "speckit:0",
    baselineSha: "abc123",
    at: "2026-11-29T12:00:00Z",
  });
  assert.equal(resumeStage(checkpoint), "implementer");

  // 1. Pre-check fails -> hand off straight back to implementer (never enters code_reviewer)
  const precheckFail = runPrecheckCommands({
    commands: ["npx tsc --noEmit"],
    cwd: "/tmp/fake-repo",
    env: {},
    shellGuard: {},
    changedFiles: ["src/a.ts"],
    repoFiles: ["src/a.ts"],
    runCommand: () => ({ status: 1, stdout: "", stderr: "error TS2339: bad prop", tail: "error TS2339: bad prop" }),
  });
  assert.equal(precheckFail.ok, false);

  const failOutcome = {
    failure: { class: "IMPLEMENTATION_REJECTED", domain: "implementation", retryable: true, sourceRole: "implementer", evidence: [precheckFail.output] },
    budget: { allowed: true, used: 1, limit: 2, budget: "implementation" },
  };
  const backToImpl = decideTransition(checkpoint, failOutcome);
  assert.equal(backToImpl.ok, true, JSON.stringify(backToImpl));
  assert.equal(backToImpl.nextStage, "implementer");
  assert.equal(backToImpl.revision, 2);
  checkpoint = { ...checkpoint, stage: backToImpl.nextStage, revision: backToImpl.revision, attempts: backToImpl.attempts };
  assert.equal(resumeStage(checkpoint), "implementer");

  // 2. Retry budget exhausted -> stops instead of looping forever
  const exhaustedOutcome = {
    failure: { class: "IMPLEMENTATION_REJECTED", domain: "implementation", retryable: true, sourceRole: "implementer", evidence: [precheckFail.output] },
    budget: { allowed: false, used: 2, limit: 2, budget: "implementation" },
  };
  const stopped = decideTransition(checkpoint, exhaustedOutcome);
  assert.equal(stopped.ok, false);
  assert.equal(stopped.code, "IMPLEMENTATION_EXHAUSTED");

  // 3. Pre-check passes -> transitions from implementer to code_reviewer
  const precheckPass = runPrecheckCommands({
    commands: ["npx tsc --noEmit"],
    cwd: "/tmp/fake-repo",
    env: {},
    shellGuard: {},
    changedFiles: ["src/a.ts"],
    repoFiles: ["src/a.ts"],
    runCommand: () => ({ status: 0, stdout: "ok", stderr: "", tail: "ok" }),
  });
  assert.equal(precheckPass.ok, true);
  const toReviewer = decideTransition(checkpoint, {
    stage: "implementer",
    status: "completed",
    runId: "impl-2",
    summary: "fixed TS2339",
    deltaDigest: deltaDigest("fixed diff"),
  });
  assert.equal(toReviewer.ok, true, JSON.stringify(toReviewer));
  assert.equal(toReviewer.nextStage, "code_reviewer");
});

check("runPrecheckCommands with real runGuardedCommand runs synchronously and captures stderr on failure", () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "ap-precheck-real-"));
  try {
    const guard = createGitMutationGuard(tmpRepo, tmpRepo);
    const shellGuard = createShellGuard(tmpRepo);
    shellGuard.networkIsolationEnabled = false;
    const env = guardedCommandEnv(guard, {}, []);

    const observedRunnerResults = [];
    const checkedRunner = (cwd, cmd, runnerEnv, runnerGuard, opts) => {
      const r = runGuardedCommand(cwd, cmd, runnerEnv, runnerGuard, opts);
      observedRunnerResults.push(r);
      return r;
    };

    const passRes = runPrecheckCommands({
      commands: ['node -e "process.exit(0)"'],
      cwd: tmpRepo,
      env,
      shellGuard,
      runCommand: checkedRunner,
    });
    assert.equal(passRes instanceof Promise, false);
    assert.notEqual(typeof passRes?.then, "function");
    assert.equal(passRes.ok, true);

    const failRes = runPrecheckCommands({
      commands: [`node -e "console.error('TS2339 boom'); process.exit(2)"`],
      cwd: tmpRepo,
      env,
      shellGuard,
      runCommand: checkedRunner,
    });
    assert.equal(failRes instanceof Promise, false);
    assert.notEqual(typeof failRes?.then, "function");
    assert.equal(failRes.ok, false);
    assert.equal(failRes.exitCode, 2);
    assert.ok(failRes.output.includes("TS2339 boom"), `expected TS2339 boom in output, got: ${failRes.output}`);

    assert.equal(observedRunnerResults.length, 2);
    for (const r of observedRunnerResults) {
      assert.equal(r instanceof Promise, false);
      assert.notEqual(typeof r?.then, "function");
    }

    // Verify runPhasePrecheck echoes captured output to console on failure and keeps PRECHECK pass|fail
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(" "));
    try {
      const cfg = { gates: { precheck_commands: [`node -e "console.error('TS2339 boom'); process.exit(2)"`], network_isolation: false, env_allowlist: [] } };
      const phaseFail = runPhasePrecheck(cfg, { mission: "001-precheck", phaseIndex: 0 }, {
        cwd: tmpRepo,
        env,
        shellGuard,
        runCommand: runGuardedCommand,
        emitWatch: false,
      });
      assert.equal(phaseFail.ok, false);
      assert.ok(phaseFail.output.includes("TS2339 boom"));
    } finally {
      console.log = origLog;
    }
    assert.ok(logs.some((l) => l.startsWith("PRECHECK fail:")), `expected PRECHECK fail line in logs: ${JSON.stringify(logs)}`);
    assert.ok(logs.some((l) => l.includes("TS2339 boom")), `expected TS2339 boom echoed in logs: ${JSON.stringify(logs)}`);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

check("runPrecheckCommands includes error.message and signal in output and requires status 0", () => {
  const res = runPrecheckCommands({
    commands: ["slow-cmd"],
    cwd: "/tmp/fake-repo",
    env: {},
    shellGuard: {},
    runCommand: () => ({
      status: null,
      signal: "SIGTERM",
      stdout: "partial out",
      stderr: "partial err",
      error: new Error("spawnSync sh ETIMEDOUT"),
    }),
  });
  assert.equal(res.ok, false);
  assert.ok(res.output.includes("partial out"));
  assert.ok(res.output.includes("partial err"));
  assert.ok(res.output.includes("ETIMEDOUT"));
  assert.ok(res.output.includes("SIGTERM"));
});

console.log(`\n${passed} passed`);
