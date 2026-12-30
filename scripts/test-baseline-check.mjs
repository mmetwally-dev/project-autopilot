import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  buildBaselineCommandList,
  computeRepoTreeDigest,
  computeBaselineDigest,
  shouldRunBaselineCheck,
  planBaselineResume,
  classifyBaselineResult,
  classifyBaselineRun,
  extractFailureItemsFromLog,
  formatBaselineStopMessage,
  BASELINE_RESUME_FILENAME,
} from "./baseline-check.mjs";
import { createGateResumeRecord, saveGateResumeRecord } from "./gate-resume.mjs";
import { parseRunArgs } from "./mission-naming.mjs";
import {
  buildReportModel,
  renderReport,
  renderBaselineCheckStage,
  classifyStage,
  stageText,
} from "./watch-report.mjs";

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

function makeTempDir(prefix = "ap-baseline1-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "app.mjs"), "export const ok = true;\n");
  execFileSync("git", ["add", "app.mjs"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

// 1. Command list + de-duplication + Part 2 extensibility
await test("buildBaselineCommandList combines gate + final + extra/auto and de-duplicates", () => {
  const cfg = {
    gates: {
      commands: ["npm test", "npm run type-check", "npm test"],
      final_commands: ["npm run type-check", "npm run build"],
    },
  };
  const extra = [
    { kind: "auto", command: "npx tsc --noEmit -p tsconfig.e2e.json", note: "auto-detected" },
    { kind: "extra", command: "npm run build" },
    { kind: "extra", command: "npm run lint" },
  ];
  const list = buildBaselineCommandList(cfg, extra);
  assert.deepEqual(
    list.map((e) => ({ kind: e.kind, command: e.command })),
    [
      { kind: "gate", command: "npm test" },
      { kind: "gate", command: "npm run type-check" },
      { kind: "final", command: "npm run build" },
      { kind: "auto", command: "npx tsc --noEmit -p tsconfig.e2e.json" },
      { kind: "extra", command: "npm run lint" },
    ]
  );
  assert.equal(list[3].note, "auto-detected");
});

// 2. Tree digest + config digest
await test("computeRepoTreeDigest ignores .autopilot/ and changes when working tree changes", () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    const d1 = computeRepoTreeDigest(dir);
    fs.mkdirSync(path.join(dir, ".autopilot", "missions", "001-test"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".autopilot", "state.json"), JSON.stringify({ phase: "planning" }));
    const d2 = computeRepoTreeDigest(dir);
    assert.equal(d1, d2, ".autopilot writes must not change tree digest");

    fs.writeFileSync(path.join(dir, "app.mjs"), "export const ok = false;\n");
    const d3 = computeRepoTreeDigest(dir);
    assert.notEqual(d1, d3, "tracked file edit must change tree digest");

    const entries = buildBaselineCommandList({ gates: { commands: ["npm test"] } });
    const k1 = computeBaselineDigest({ treeDigest: d1, entries, config: { gates: { network_isolation: true } } });
    const k2 = computeBaselineDigest({ treeDigest: d1, entries, config: { gates: { network_isolation: false } } });
    assert.notEqual(k1, k2, "config change must change baseline digest");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 3. shouldRunBaselineCheck: no baselineCheck -> skip; pending/running/failed -> run; pre-impl progress -> skip
await test("shouldRunBaselineCheck skips absent baselineCheck, planning-only, passed/accepted, implementation_started; runs pending/running/failed", () => {
  assert.deepEqual(
    shouldRunBaselineCheck({ command: { name: "plan", stopAfter: "planning" }, baselineCheck: { status: "pending" } }),
    { run: false, reason: "planning_only" }
  );
  assert.deepEqual(
    shouldRunBaselineCheck({ command: { name: "run", stopAfter: null }, baselineCheck: { status: "pending" } }, { activeStage: "planning" }),
    { run: false, reason: "planning_only" }
  );
  // Mission started before this feature existed (no baselineCheck key at all)
  assert.deepEqual(
    shouldRunBaselineCheck({ command: { name: "run", stopAfter: null } }),
    { run: false, reason: "mission_started_before_baseline_check" }
  );
  assert.deepEqual(
    shouldRunBaselineCheck({ command: { name: "run", stopAfter: null }, baselineCheck: { status: "pending" } }),
    { run: true, reason: "pending" }
  );
  assert.deepEqual(
    shouldRunBaselineCheck({ command: { name: "run", stopAfter: null }, baselineCheck: { status: "running" } }),
    { run: true, reason: "resume_running" }
  );
  assert.deepEqual(
    shouldRunBaselineCheck({ command: { name: "run", stopAfter: null }, baselineCheck: { status: "passed", digest: "abc" } }),
    { run: false, reason: "already_passed" }
  );
  assert.deepEqual(
    shouldRunBaselineCheck({ command: { name: "run", stopAfter: null }, baselineCheck: { status: "accepted", digest: "abc" } }),
    { run: false, reason: "already_accepted" }
  );
  assert.deepEqual(
    shouldRunBaselineCheck({ command: { name: "run", stopAfter: null }, baselineCheck: { status: "failed", digest: "abc" } }),
    { run: true, reason: "retry_after_failed" }
  );
  // Pre-implementation site with phaseIndex > 0, phase checkpoint, or impl runs -> implementation_started
  assert.deepEqual(
    shouldRunBaselineCheck(
      { command: { name: "run", stopAfter: null }, phaseIndex: 2, baselineCheck: { status: "pending" } },
      { site: "pre_implementation" }
    ),
    { run: false, reason: "implementation_started" }
  );
  assert.deepEqual(
    shouldRunBaselineCheck(
      { command: { name: "run", stopAfter: null }, phaseIndex: 0, phaseExecutionCheckpoint: { phaseIndex: 0 }, baselineCheck: { status: "pending" } },
      { site: "pre_implementation" }
    ),
    { run: false, reason: "implementation_started" }
  );
  assert.deepEqual(
    shouldRunBaselineCheck(
      { command: { name: "run", stopAfter: null }, phaseIndex: 0, baselineCheck: { status: "pending" } },
      { site: "pre_implementation", implementationRunsCount: 1 }
    ),
    { run: false, reason: "implementation_started" }
  );
  // Pre-implementation site at phase 0 with no checkpoint and no impl runs -> pending runs
  assert.deepEqual(
    shouldRunBaselineCheck(
      { command: { name: "run", stopAfter: null }, phaseIndex: 0, baselineCheck: { status: "pending" } },
      { site: "pre_implementation", implementationRunsCount: 0 }
    ),
    { run: true, reason: "pending" }
  );
});

// 4. Resume plan: same key skips finished commands; changed key re-runs all
await test("planBaselineResume skips finished commands on same digest and re-runs all on changed digest", () => {
  const entries = [
    { index: 0, kind: "gate", command: "cmd-a" },
    { index: 1, kind: "gate", command: "cmd-b" },
    { index: 2, kind: "final", command: "cmd-c" },
  ];
  const rec = createGateResumeRecord("digest-1", entries.map((e) => e.command));
  rec.commandResults["0"] = { command: "cmd-a", ok: true, exitCode: 0, durationMs: 100 };
  rec.commandResults["1"] = { command: "cmd-b", ok: false, exitCode: 1, durationMs: 200 };

  const same = planBaselineResume({ resumeRecord: rec, expectedKey: "digest-1", entries });
  assert.equal(same.resumed, true);
  assert.deepEqual(same.skippedIndices, [0, 1]);
  assert.deepEqual(same.remainingIndices, [2]);

  const changed = planBaselineResume({ resumeRecord: rec, expectedKey: "digest-2", entries });
  assert.equal(changed.resumed, false);
  assert.deepEqual(changed.skippedIndices, []);
  assert.deepEqual(changed.remainingIndices, [0, 1, 2]);
});

// 5. Infrastructure failure classification + stop message format
await test("classifyBaselineRun labels infra failures (app server, shell blocked, command not found) and forbids accept", () => {
  const entries = [
    { index: 0, kind: "gate", command: "app_server.start_command" },
    { index: 1, kind: "gate", command: "npm test" },
    { index: 2, kind: "final", command: "missing-bin --check" },
  ];
  const results = [
    { command: "app_server.start_command", ok: false, exitCode: 1, reason: "app-server-start-failed", tail: "app_server: not ready" },
    { command: "npm test", ok: false, exitCode: 1, shellBlocked: true, reason: "bwrap unavailable", tail: "" },
    { command: "missing-bin --check", ok: false, exitCode: 127, tail: "sh: 1: missing-bin: not found" },
  ];
  const classified = classifyBaselineRun({ entries, results });
  assert.equal(classified.ok, false);
  assert.equal(classified.failedCount, 3);
  assert.equal(classified.infraCount, 3);
  assert.equal(classified.hasInfraFailure, true);
  assert.equal(classified.canAccept, false);
  assert.equal(classified.results[0].infra, true);
  assert.equal(classified.results[0].infraReason, "app server did not start");
  assert.equal(classified.results[1].infra, true);
  assert.match(classified.results[1].infraReason, /shell blocked/);
  assert.equal(classified.results[2].infra, true);
  assert.equal(classified.results[2].infraReason, "command not found");

  // Even if acceptAvailable were true (Part 4), infra failures must NEVER offer option 2 or "Choose one:"
  const msg = formatBaselineStopMessage(classified, { acceptAvailable: true });
  assert.ok(msg.includes("BASELINE CHECK: 3 checks already fail before the mission starts (list below)."));
  assert.ok(msg.includes("  Fix them, commit the fixes, then run: ap run   (Recommended)"));
  assert.ok(!msg.includes("Choose one:"), "one-choice infra message must not include Choose one:");
  assert.ok(!msg.includes("--accept-baseline"), "infra failure must never offer --accept-baseline");
  assert.ok(msg.includes("[infrastructure] app server did not start"));
  assert.ok(msg.includes("[infrastructure] command not found"));
});

// 6. Stop message in Part 1 hides option 2 and "Choose one:"; Part 4 (acceptAvailable) keeps both
await test("formatBaselineStopMessage omits Choose one in Part 1, keeps two choices in Part 4, extracts file:line TS codes", () => {
  const tsLog = [
    "tests/e2e/expiry-popup-multitab.spec.ts(12,5): error TS2339: Property 'foo' does not exist.",
    "tests/e2e/expiry-popup-multitab.spec.ts(24,7): error TS2339: Property 'bar' does not exist.",
    "tests/e2e/expiry-popup-multitab.spec.ts(36,9): error TS2339: Property 'baz' does not exist.",
    "tests/e2e/expiry-popup-multitab.spec.ts(48,3): error TS2339: Property 'qux' does not exist.",
  ].join("\n");
  const extracted = extractFailureItemsFromLog(tsLog);
  assert.equal(extracted.errorCount, 4);
  assert.equal(extracted.totalCount, 4);
  assert.equal(extracted.items[0], "tests/e2e/expiry-popup-multitab.spec.ts:12 TS2339");

  const classified = classifyBaselineRun({
    entries: [{ index: 0, kind: "gate", command: "npx tsc --noEmit -p tsconfig.e2e.json" }],
    results: [{ command: "npx tsc --noEmit -p tsconfig.e2e.json", ok: false, exitCode: 2, tail: tsLog }],
  });
  const msgPart1 = formatBaselineStopMessage(classified, { acceptAvailable: false });
  assert.ok(msgPart1.includes("BASELINE CHECK: 1 checks already fail before the mission starts (list below).\n  Fix them, commit the fixes, then run: ap run   (Recommended)"));
  assert.ok(!msgPart1.includes("Choose one:"), "Part 1 one-choice message must not include Choose one:");
  assert.ok(!msgPart1.includes("--accept-baseline"), "Part 1 must not list option 2");
  assert.ok(msgPart1.includes("tests/e2e/expiry-popup-multitab.spec.ts:12 TS2339"));
  assert.ok(msgPart1.includes("+1 more"));

  const msgPart4 = formatBaselineStopMessage(classified, { acceptAvailable: true });
  assert.ok(msgPart4.includes("Choose one:\n  1) Fix them, commit the fixes, then run: ap run   (Recommended)\n  2) Continue with the old failures: ap run --accept-baseline"));
});

// 7. parseRunArgs recognizes --accept-baseline
await test("parseRunArgs recognizes --accept-baseline flag without treating it as request text", () => {
  const parsed = parseRunArgs(["--accept-baseline"]);
  assert.equal(parsed.error, null);
  assert.equal(parsed.acceptBaseline, true);
  assert.equal(parsed.request, "");
});

// 8. End-to-end orchestration tests via runMissionBaselineCheck + real gateCommandsRun in a temp git repo
// Import autopilot.mjs dynamically after setting up a temp repo? Note autopilot.mjs binds `repo` at import time
// from process.cwd(), so we run a child node script inside the temp repo for real gateCommandsRun execution!
function runInTempRepo(repoDir, inlineScript) {
  const scriptFile = path.join(repoDir, ".tmp-test-driver.mjs");
  const autopilotUrl = new URL("./autopilot.mjs", import.meta.url).href;
  const baselineUrl = new URL("./baseline-check.mjs", import.meta.url).href;
  const gateResumeUrl = new URL("./gate-resume.mjs", import.meta.url).href;
  const source = `
    import fs from "node:fs";
    import path from "node:path";
    import assert from "node:assert/strict";
    import { runMissionBaselineCheck, gateCommandsRun } from ${JSON.stringify(autopilotUrl)};
    import { computeRepoTreeDigest, computeBaselineDigest, buildBaselineCommandList, BASELINE_RESUME_FILENAME } from ${JSON.stringify(baselineUrl)};
    import { createGateResumeRecord, saveGateResumeRecord } from ${JSON.stringify(gateResumeUrl)};
    const repo = process.cwd();
    ${inlineScript}
  `;
  fs.writeFileSync(scriptFile, source);
  try {
    return execFileSync(process.execPath, [scriptFile, "--repo", repoDir], {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } finally {
    try { fs.unlinkSync(scriptFile); } catch {}
  }
}

await test("green baseline check passes -> proceeds to planning and does not run twice", () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, "pass-test.mjs"), "process.exit(0);\n");
    fs.writeFileSync(path.join(dir, "build.mjs"), "process.exit(0);\n");
    execFileSync("git", ["add", "pass-test.mjs", "build.mjs"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "add scripts"], { cwd: dir });

    runInTempRepo(dir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "001-demo");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = {
        gates: {
          network_isolation: false,
          commands: ["node pass-test.mjs"],
          final_commands: ["node build.mjs"],
        },
      };
      const s = {
        mission: "001-demo",
        missionDir,
        phase: "planning",
        step: "planning_new_request",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };
      let failCalled = false;
      const r1 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: () => { failCalled = true; },
      });
      assert.equal(failCalled, false);
      assert.equal(r1.ok, true);
      assert.equal(s.baselineCheck.status, "passed");
      assert.equal(s.baselineCheck.passedCount, 2);
      assert.equal(s.phase, "planning");

      // Second call in the same mission must skip (never runs twice)
      let gatesCalled = false;
      const r2 = await runMissionBaselineCheck(c, s, {
        resumePhase: "tasks_ready",
        stage: null,
        gatesFn: async () => { gatesCalled = true; throw new Error("should not run"); },
        saveStateFn: () => {},
        refreshFn: () => {},
      });
      assert.equal(r2.skipped, true);
      assert.equal(r2.reason, "already_passed");
      assert.equal(gatesCalled, false);
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("red baseline stops before planning with ESCALATED/baseline_red + REPORT.md; fix + ap run re-checks and passes", () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, "check-flag.txt"), "RED\n");
    fs.writeFileSync(path.join(dir, "check.mjs"), [
      "import fs from 'node:fs';",
      "const v = fs.readFileSync('check-flag.txt', 'utf8').trim();",
      "if (v !== 'GREEN') { console.error('src/app.ts(10,2): error TS2322: bad type'); process.exit(1); }",
      "process.exit(0);",
    ].join("\n"));
    execFileSync("git", ["add", "check-flag.txt", "check.mjs"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "add check"], { cwd: dir });

    runInTempRepo(dir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "002-redfix");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = { gates: { network_isolation: false, commands: ["node check.mjs"] } };
      const s = {
        mission: "002-redfix",
        missionDir,
        phase: "planning",
        step: "planning_new_request",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };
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
      assert.equal(s.baselineCheck.status, "failed");
      assert.ok(stopMsg.includes("BASELINE CHECK: 1 checks already fail before the mission starts (list below)."));
      assert.ok(stopMsg.includes("1) Fix them, commit the fixes, then run: ap run   (Recommended)"));
      assert.ok(stopMsg.includes("2) Continue with the old failures: ap run --accept-baseline"));

      const reportMd = fs.readFileSync(path.join(missionDir, "REPORT.md"), "utf8");
      assert.ok(reportMd.includes("BASELINE CHECK: 1 checks already fail before the mission starts"));
      assert.ok(reportMd.includes("src/app.ts:10 TS2322"));

      // Operator fixes the tree and runs ap run again
      fs.writeFileSync(path.join(repo, "check-flag.txt"), "GREEN\\n");
      let stopMsg2 = null;
      const r2 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { stopMsg2 = m; },
      });
      assert.equal(stopMsg2, null);
      assert.equal(r2.ok, true);
      assert.equal(s.baselineCheck.status, "passed");
      assert.equal(s.phase, "planning");
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("interrupted check resumes only unfinished commands on same tree; changed tree re-runs all", () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, "cmd1.mjs"), "import fs from 'node:fs'; fs.appendFileSync('runs.log', 'cmd1\\n');\n");
    fs.writeFileSync(path.join(dir, "cmd2.mjs"), "import fs from 'node:fs'; fs.appendFileSync('runs.log', 'cmd2\\n');\n");
    execFileSync("git", ["add", "cmd1.mjs", "cmd2.mjs"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "add cmds"], { cwd: dir });

    runInTempRepo(dir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "003-resume");
      const gatesDir = path.join(missionDir, "gates");
      fs.mkdirSync(gatesDir, { recursive: true });
      const c = { gates: { network_isolation: false, commands: ["node cmd1.mjs", "node cmd2.mjs"] } };
      const entries = buildBaselineCommandList(c);
      const digest = computeBaselineDigest({ treeDigest: computeRepoTreeDigest(repo), entries, config: c });

      // Simulate an interrupted run where cmd1 finished and cmd2 had not finished yet
      const resumeFile = path.join(gatesDir, BASELINE_RESUME_FILENAME);
      const rec = createGateResumeRecord(digest, entries.map((e) => e.command));
      rec.commandResults["0"] = { command: "node cmd1.mjs", ok: true, exitCode: 0, durationMs: 50, tail: "" };
      saveGateResumeRecord(resumeFile, rec);

      const s = { mission: "003-resume", missionDir, phase: "planning", command: { name: "run", stopAfter: null }, baselineCheck: { status: "running" } };
      const r1 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error(m); },
      });
      assert.equal(r1.ok, true);
      const log1 = fs.readFileSync(path.join(repo, "runs.log"), "utf8").trim().split(/\\r?\\n/);
      assert.deepEqual(log1, ["cmd2"], "same tree must skip finished cmd1 and run only cmd2");

      // Now simulate an interrupted run followed by a tree change -> MUST re-run ALL commands
      fs.unlinkSync(path.join(repo, "runs.log"));
      s.baselineCheck = { status: "running" };
      saveGateResumeRecord(resumeFile, rec);
      fs.writeFileSync(path.join(repo, "app.mjs"), "export const ok = 'changed';\\n");

      const r2 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error(m); },
      });
      assert.equal(r2.ok, true);
      const log2 = fs.readFileSync(path.join(repo, "runs.log"), "utf8").trim().split(/\\r?\\n/);
      assert.deepEqual(log2, ["cmd1", "cmd2"], "changed tree must re-run all commands");
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("flaky test failure that passes on rerun is green", () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    // Test script named test-flaky.mjs so classifyGateCommandKind classifies it as "test"
    fs.writeFileSync(path.join(dir, "test-flaky.mjs"), [
      "import fs from 'node:fs';",
      "const marker = '.autopilot/flaky-attempt';",
      "if (!fs.existsSync(marker)) { fs.mkdirSync('.autopilot', { recursive: true }); fs.writeFileSync(marker, '1'); console.error('flaky fail'); process.exit(1); }",
      "console.log('flaky pass on rerun');",
      "process.exit(0);",
    ].join("\n"));
    execFileSync("git", ["add", "test-flaky.mjs"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "add flaky test"], { cwd: dir });

    runInTempRepo(dir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "004-flaky");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = { gates: { network_isolation: false, commands: ["node test-flaky.mjs"] } };
      const s = { mission: "004-flaky", missionDir, phase: "planning", command: { name: "run", stopAfter: null }, baselineCheck: { status: "pending" } };
      const res = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error("should not fail on flaky rerun: " + m); },
      });
      assert.equal(res.ok, true);
      assert.equal(s.baselineCheck.status, "passed");
      assert.equal(s.baselineCheck.results[0].flakyRerunPassed, true);
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("ap plan skips baseline check, then ap run runs it once before implementation", () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, "ok.mjs"), "import fs from 'node:fs'; fs.appendFileSync('.autopilot/count.txt', '1\\n');\n");
    execFileSync("git", ["add", "ok.mjs"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "add ok"], { cwd: dir });

    runInTempRepo(dir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "005-plan-then-run");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = { gates: { network_isolation: false, commands: ["node ok.mjs"] } };
      const s = { mission: "005-plan-then-run", missionDir, phase: "planning", command: { name: "plan", stopAfter: "planning" }, baselineCheck: { status: "pending" } };

      // During ap plan: skipped (baselineCheck stays pending)
      const rPlan = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
      });
      assert.equal(rPlan.skipped, true);
      assert.equal(rPlan.reason, "planning_only");
      assert.equal(s.baselineCheck.status, "pending");

      // Later ap run before implementation: runs once
      s.phase = "tasks_ready";
      s.command = { name: "run", stopAfter: null };
      const rImpl = await runMissionBaselineCheck(c, s, {
        resumePhase: "tasks_ready",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error(m); },
      });
      assert.equal(rImpl.ok, true);
      assert.equal(s.baselineCheck.status, "passed");
      assert.equal(s.phase, "tasks_ready");
      const runs = fs.readFileSync(path.join(repo, ".autopilot", "count.txt"), "utf8").trim().split(/\\r?\\n/);
      assert.equal(runs.length, 1);
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("error inside baseline check itself escalates as infrastructure, never silently green", () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    runInTempRepo(dir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "006-err");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = { gates: { network_isolation: false, commands: ["node ok.mjs"] } };
      const s = { mission: "006-err", missionDir, phase: "planning", command: { name: "run", stopAfter: null }, baselineCheck: { status: "pending" } };
      let stopMsg = null;
      const res = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        gatesFn: async () => { throw new Error("boom inside runner"); },
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { stopMsg = m; },
      });
      assert.equal(res.ok, false);
      assert.equal(s.phase, "escalated");
      assert.equal(s.step, "baseline_red");
      assert.equal(s.baselineCheck.hasInfraFailure, true);
      assert.ok(stopMsg.includes("boom inside runner"));
      assert.ok(stopMsg.includes("[infrastructure]"));
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 9. WATCH-REPORT stage rendering: RUNNING / PASSED / FAILED / SKIPPED / OMITTED
await test("WATCH-REPORT renders BASELINE CHECK STAGE for running, passed, failed, skipped, and omits when absent", () => {
  // 9a. RUNNING
  const runningEvents = [
    {
      type: "baseline_start",
      at: "2026-12-11T14:10:00+03:00",
      entries: [
        { index: 0, kind: "gate", command: "npm test" },
        { index: 1, kind: "final", command: "npm run build" },
        { index: 2, kind: "auto", command: "npx tsc --noEmit -p tsconfig.e2e.json", note: "auto-detected" },
      ],
    },
    {
      type: "baseline_progress",
      at: "2026-12-11T14:10:15+03:00",
      index: 0,
      kind: "gate",
      command: "npm test",
      status: "passed",
      ok: true,
      durationMs: 15000,
      note: "42/42 tests",
    },
    {
      type: "baseline_progress",
      at: "2026-12-11T14:10:16+03:00",
      index: 1,
      kind: "final",
      command: "npm run build",
      status: "running",
    },
  ];
  const runningModel = buildReportModel({
    state: { mission: "001-demo", phase: "baseline_check", step: "baseline_check" },
    events: runningEvents,
    now: Date.parse("2026-12-11T14:11:00+03:00"),
  });
  assert.equal(runningModel.stage, "BASELINE CHECK");
  assert.equal(stageText(runningModel), "baseline check");
  const runningReport = renderReport(runningModel);
  assert.ok(runningReport.includes("Stage:   baseline check"));
  assert.ok(runningReport.includes("=== BASELINE CHECK STAGE ===  ● RUNNING since 14:10 · 00:01:00 · 1 of 3 done"));
  assert.ok(runningReport.includes("PASSED"));
  assert.ok(runningReport.includes("RUNNING"));
  assert.ok(runningReport.includes("WAITING"));
  assert.ok(runningReport.includes("42/42 tests"));
  assert.ok(runningReport.includes("auto-detected"));

  // 9b. PASSED (appears BEFORE PLANNING STAGE)
  const passedEvents = [
    ...runningEvents,
    {
      type: "baseline_result",
      at: "2026-12-11T14:11:20+03:00",
      ok: true,
      skipped: false,
      passedCount: 3,
      failedCount: 0,
      results: [
        { command: "npm test", kind: "gate", ok: true, durationMs: 15000, note: "42/42 tests" },
        { command: "npm run build", kind: "final", ok: true, durationMs: 25000, note: "" },
        { command: "npx tsc --noEmit -p tsconfig.e2e.json", kind: "auto", ok: true, durationMs: 5000, note: "auto-detected" },
      ],
    },
  ];
  const passedModel = buildReportModel({
    state: { mission: "001-demo", phase: "planning", step: "standalone-plan" },
    runs: [{ id: "r1", role: "planner", status: "running", started_at: "2026-12-11T14:11:21+03:00" }],
    events: passedEvents,
  });
  assert.equal(passedModel.stage, "PLANNING");
  const passedReport = renderReport(passedModel);
  assert.ok(passedReport.includes("=== BASELINE CHECK STAGE ===  ✓ PASSED at 2026-12-11 14:11:20 · 3 of 3 passed"));
  assert.ok(
    passedReport.indexOf("=== BASELINE CHECK STAGE ===") < passedReport.indexOf("=== PLANNING STAGE ==="),
    "BASELINE CHECK STAGE must appear before PLANNING STAGE"
  );

  // 9c. FAILED
  const failedEvents = [
    {
      type: "baseline_start",
      at: "2026-12-11T14:20:00+03:00",
      entries: [
        { index: 0, kind: "gate", command: "npm test" },
        { index: 1, kind: "final", command: "npm run build" },
      ],
    },
    {
      type: "baseline_result",
      at: "2026-12-11T14:20:30+03:00",
      ok: false,
      skipped: false,
      passedCount: 1,
      failedCount: 1,
      infraCount: 0,
      hasInfraFailure: false,
      results: [
        { command: "npm test", kind: "gate", ok: true, durationMs: 10000, note: "10/10 tests" },
        { command: "npm run build", kind: "final", ok: false, durationMs: 20000, note: "4 errors" },
      ],
      failureSummary: [
        {
          command: "npm run build",
          kind: "final",
          infra: false,
          items: ["src/a.ts:12 TS2339", "src/a.ts:15 TS2339", "src/a.ts:20 TS2339"],
          totalCount: 4,
          note: "4 errors",
        },
      ],
    },
  ];
  const failedModel = buildReportModel({
    state: { mission: "001-demo", phase: "escalated", step: "baseline_red" },
    events: failedEvents,
  });
  assert.equal(failedModel.stage, "BASELINE CHECK");
  assert.equal(failedModel.status, "ESCALATED");
  const failedReport = renderReport(failedModel);
  assert.ok(failedReport.includes("Stage:   baseline check"));
  assert.ok(failedReport.includes("=== BASELINE CHECK STAGE ===  ✗ FAILED at 2026-12-11 14:20:30 · 1 passed, 1 failed"));
  assert.ok(failedReport.includes("Failing before the mission starts:"));
  assert.ok(failedReport.includes("npm run build → src/a.ts:12 TS2339, src/a.ts:15 TS2339, src/a.ts:20 TS2339, +1 more"));
  assert.ok(failedReport.includes("BASELINE CHECK: 1 checks already fail before the mission starts (list below)."));
  assert.ok(failedReport.includes("1) Fix them, commit the fixes, then run: ap run   (Recommended)"));
  assert.ok(failedReport.includes("2) Continue with the old failures: ap run --accept-baseline"));

  // 9d. SKIPPED
  const skippedModel = buildReportModel({
    state: { mission: "001-demo", phase: "planning" },
    events: [{ type: "baseline_result", at: "2026-12-11T14:25:00+03:00", ok: true, skipped: true }],
  });
  const skippedStage = renderBaselineCheckStage(skippedModel);
  assert.equal(skippedStage, "=== BASELINE CHECK STAGE ===  – SKIPPED (no gate or extra commands configured)");

  // 9e. Omitted when no baseline check occurred
  const legacyModel = buildReportModel({
    state: { mission: "001-demo", phase: "planning" },
    events: [],
  });
  assert.equal(renderBaselineCheckStage(legacyModel), "");
  assert.equal(classifyStage({ phase: "planning" }, { runs: [] }, [], { runs: [] }, []), "PLANNING");
});

// 10. Follow-up 1 tests: mid-mission legacy resume, pre-impl phaseIndex>0, non-test no flaky rerun, completed failed re-runs all
await test("legacy mission with no baselineCheck in state skips with log line; pre-impl phaseIndex>0 skips implementation_started", () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    const out = runInTempRepo(dir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "007-legacy");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = { gates: { network_isolation: false, commands: ["node -e 'process.exit(1)'"] } };

      // Legacy mission (no baselineCheck key at all)
      let ran = false;
      const legacyState = { mission: "007-legacy", missionDir, phase: "tasks_ready", phaseIndex: 6, command: { name: "run", stopAfter: null } };
      const rLegacy = await runMissionBaselineCheck(c, legacyState, {
        resumePhase: "tasks_ready",
        site: "pre_implementation",
        stage: null,
        gatesFn: async () => { ran = true; return { ok: true, results: [] }; },
        saveStateFn: () => {},
        refreshFn: () => {},
      });
      assert.equal(rLegacy.skipped, true);
      assert.equal(rLegacy.reason, "mission_started_before_baseline_check");
      assert.equal(ran, false);

      // Pending baselineCheck at pre-implementation with phaseIndex > 0
      const midState = { mission: "007-legacy", missionDir, phase: "tasks_ready", phaseIndex: 1, command: { name: "run", stopAfter: null }, baselineCheck: { status: "pending" } };
      const rMid = await runMissionBaselineCheck(c, midState, {
        resumePhase: "tasks_ready",
        site: "pre_implementation",
        stage: null,
        gatesFn: async () => { ran = true; return { ok: true, results: [] }; },
        saveStateFn: () => {},
        refreshFn: () => {},
      });
      assert.equal(rMid.skipped, true);
      assert.equal(rMid.reason, "implementation_started");
      assert.equal(ran, false);
    `);
    assert.ok(out.includes("[baseline] skipped: mission started before the baseline check existed"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("flaky re-run is NOT attempted for failing tsc, lint, or build commands", () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, "typecheck-fail.mjs"), "import fs from 'node:fs'; fs.appendFileSync('counts.log', 'tsc\\n'); process.exit(1);\n");
    fs.writeFileSync(path.join(dir, "lint-fail.mjs"), "import fs from 'node:fs'; fs.appendFileSync('counts.log', 'lint\\n'); process.exit(1);\n");
    fs.writeFileSync(path.join(dir, "build-fail.mjs"), "import fs from 'node:fs'; fs.appendFileSync('counts.log', 'build\\n'); process.exit(1);\n");
    execFileSync("git", ["add", "typecheck-fail.mjs", "lint-fail.mjs", "build-fail.mjs"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "add deterministic fail cmds"], { cwd: dir });

    runInTempRepo(dir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "008-no-flaky");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = {
        gates: {
          network_isolation: false,
          commands: ["node typecheck-fail.mjs", "node lint-fail.mjs"],
          final_commands: ["node build-fail.mjs"],
        },
      };
      const s = { mission: "008-no-flaky", missionDir, phase: "planning", command: { name: "run", stopAfter: null }, baselineCheck: { status: "pending" } };
      let stopMsg = null;
      const res = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { stopMsg = m; },
      });
      assert.equal(res.ok, false);
      assert.ok(stopMsg);
      const runs = fs.readFileSync(path.join(repo, "counts.log"), "utf8").trim().split(/\\r?\\n/);
      assert.deepEqual(runs, ["tsc", "lint", "build"], "each deterministic tsc/lint/build command must run exactly once");
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test("completed failed check is never reused: ap run on same tree re-runs ALL commands", () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, "pass-cmd.mjs"), "import fs from 'node:fs'; fs.mkdirSync('.autopilot', { recursive: true }); fs.appendFileSync('.autopilot/all-runs.log', 'pass\\n'); process.exit(0);\n");
    fs.writeFileSync(path.join(dir, "fail-cmd.mjs"), "import fs from 'node:fs'; fs.mkdirSync('.autopilot', { recursive: true }); fs.appendFileSync('.autopilot/all-runs.log', 'fail\\n'); process.exit(1);\n");
    execFileSync("git", ["add", "pass-cmd.mjs", "fail-cmd.mjs"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "add cmds"], { cwd: dir });

    runInTempRepo(dir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "009-failed-rerun-all");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = { gates: { network_isolation: false, commands: ["node pass-cmd.mjs", "node fail-cmd.mjs"] } };
      const s = { mission: "009-failed-rerun-all", missionDir, phase: "planning", command: { name: "run", stopAfter: null }, baselineCheck: { status: "pending" } };

      // Run 1: completes with 1 pass, 1 fail
      await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: () => {},
      });
      assert.equal(s.baselineCheck.status, "failed");
      const firstRuns = fs.readFileSync(path.join(repo, ".autopilot", "all-runs.log"), "utf8").trim().split(/\\r?\\n/);
      assert.deepEqual(firstRuns, ["pass", "fail"]);

      // Run 2 on the EXACT SAME TREE: must re-run ALL commands (both pass and fail)
      await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: () => {},
      });
      assert.equal(s.baselineCheck.status, "failed");
      const secondRuns = fs.readFileSync(path.join(repo, ".autopilot", "all-runs.log"), "utf8").trim().split(/\\r?\\n/);
      assert.deepEqual(secondRuns, ["pass", "fail", "pass", "fail"], "completed failed check must re-run all commands even on same tree");
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 11. Backlog #7: baseline_red resume with a committed fix (HEAD moved) still reuses passed checks
await test("baseline_red resume after committing a fix (HEAD moved) reuses passed checks", () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    fs.writeFileSync(path.join(dir, "src-pass.mjs"), "export const ok = true;\n");
    fs.writeFileSync(path.join(dir, "src-fix.mjs"), "export const fixed = false;\n");
    fs.writeFileSync(path.join(dir, "check-pass.mjs"), "import fs from 'node:fs'; fs.mkdirSync('.autopilot', { recursive: true }); fs.appendFileSync('.autopilot/runs.log', 'pass\\n'); process.exit(0);\n");
    fs.writeFileSync(path.join(dir, "check-fix.mjs"), "import fs from 'node:fs'; import { fixed } from './src-fix.mjs'; fs.mkdirSync('.autopilot', { recursive: true }); fs.appendFileSync('.autopilot/runs.log', 'fix\\n'); if (!fixed) { console.error('src-fix.mjs(1,1): error TS2322: bad'); process.exit(2); } process.exit(0);\n");
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "add checks"], { cwd: dir });

    runInTempRepo(dir, `
      const missionDir = path.join(repo, ".autopilot", "missions", "009-committed-fix");
      fs.mkdirSync(missionDir, { recursive: true });

      const c = { gates: { network_isolation: false, commands: ["node check-pass.mjs", "node check-fix.mjs"] } };
      const s = { mission: "009-committed-fix", missionDir, phase: "planning", command: { name: "run", stopAfter: null }, baselineCheck: { status: "pending" } };

      const r1 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: () => {},
      });
      assert.equal(r1.ok, false);
      assert.equal(s.step, "baseline_red");

      // Operator fixes src-fix.mjs and commits BEFORE running ap run (HEAD advances)
      const { execFileSync: gitExec } = await import("node:child_process");
      fs.writeFileSync(path.join(repo, "src-fix.mjs"), "export const fixed = true;\\n");
      gitExec("git", ["add", "src-fix.mjs"], { cwd: repo });
      gitExec("git", ["commit", "-q", "-m", "fix baseline"], { cwd: repo });

      const r2 = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error("unexpected fail: " + m); },
      });
      assert.equal(r2.ok, true);
      assert.equal(s.baselineCheck.status, "passed");
      const log = fs.readFileSync(path.join(repo, ".autopilot", "runs.log"), "utf8").trim().split(/\\r?\\n/);
      assert.deepEqual(log, ["pass", "fix", "fix"], "committed fix moved HEAD but passed check was reused");
    `);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 12. Structural verification: both loops (standalone + SpecKit) are wired in autopilot.mjs
await test("both loops (standalone and SpecKit) have pre-planning and pre-implementation baseline check wiring", () => {
  const src = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
  const calls = src.match(/await runMissionBaselineCheck\(/g) || [];
  assert.equal(calls.length, 3, `expected exactly 3 runMissionBaselineCheck call sites (pre-planning + standalone impl + speckit impl), got ${calls.length}`);
  assert.ok(src.includes("activeAcceptBaseline=parsed.acceptBaseline===true;"));
  assert.ok(src.includes('"baselineCheck"'));
  assert.ok(src.includes('s.baselineCheck={status:"pending"}'));
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
