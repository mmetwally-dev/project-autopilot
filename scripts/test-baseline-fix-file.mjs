import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  classifyBaselineRun,
  buildBaselineFixPrompt,
  formatBaselineStopMessage,
  BASELINE_FIX_FILENAME,
} from "./baseline-check.mjs";
import { buildReportModel, renderReport } from "./watch-report.mjs";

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

function makeTempDir(prefix = "ap-baseline3-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// 1. Red check -> BASELINE-FIX.md contains failing commands, error lines (tsc + vitest), and exact rules
await test("buildBaselineFixPrompt includes failing commands, tsc + test errors, and exact rules", () => {
  const tsLog = [
    "tests/e2e/expiry.spec.ts(12,5): error TS2339: Property 'foo' does not exist on type 'Window'.",
    "tests/e2e/expiry.spec.ts(24,7): error TS2322: Type 'string' is not assignable to type 'number'.",
  ].join("\n");
  const vitestLog = [
    " ❯ tests/auth.test.ts (2 tests | 1 failed)",
    " FAIL  tests/auth.test.ts > login > rejects expired token",
    "AssertionError: expected 200 to be 401",
    " Test Files  1 failed (1)",
    " Tests  1 failed | 1 passed (2)",
  ].join("\n");

  const classified = classifyBaselineRun({
    entries: [
      { index: 0, kind: "gate", command: "npx vitest run" },
      { index: 1, kind: "auto", command: "npx tsc --noEmit -p tsconfig.e2e.json", note: "auto-detected" },
    ],
    results: [
      { command: "npx vitest run", ok: false, exitCode: 1, durationMs: 3000, tail: vitestLog },
      { command: "npx tsc --noEmit -p tsconfig.e2e.json", ok: false, exitCode: 2, durationMs: 2000, tail: tsLog },
    ],
  });

  const md = buildBaselineFixPrompt(classified);
  assert.ok(md.includes("### `npx vitest run` [gate]"));
  assert.ok(md.includes("tests/auth.test.ts > login > rejects expired token"));
  assert.ok(md.includes("AssertionError: expected 200 to be 401"));
  assert.ok(md.includes("### `npx tsc --noEmit -p tsconfig.e2e.json` [auto]"));
  assert.ok(md.includes("tests/e2e/expiry.spec.ts:12 TS2339 Property 'foo' does not exist on type 'Window'."));
  assert.ok(md.includes("tests/e2e/expiry.spec.ts:24 TS2322 Type 'string' is not assignable to type 'number'."));

  // Exact rules from (3.1)
  assert.ok(md.includes("- Fix only the listed errors."));
  assert.ok(md.includes("- No behaviour changes or new features."));
  assert.ok(md.includes("- Do not weaken tests (no skip, no deleted assertions)."));
  assert.ok(md.includes("- Run each listed command until it passes and show the output."));
  assert.ok(md.includes("- Report changed files and why."));

  // Backlog #7: operator line at end (outside ## Rules) telling operator to commit before ap run
  const rulesSection = md.split("## Rules")[1].split("## Next (operator)")[0];
  assert.ok(!rulesSection.toLowerCase().includes("commit"), "agent rules must not instruct agent to commit");
  assert.ok(md.includes("## Next (operator)\nCommit the fixes, then run: ap run"));
});

// 2. Secrets redacted: JWT + TOKEN=... + env secrets + Authorization header
await test("buildBaselineFixPrompt redacts JWT, TOKEN=..., Authorization, and env secrets", () => {
  const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
  const envSecret = "sk-live-super-secret-api-key-987654321";
  const inlineToken = "ghp_inlineTokenValue1234567890";
  const log = [
    `src/auth.ts(10,1): error TS2345: Failed with JWT ${jwt}`,
    `src/client.ts(20,1): error TS2345: TOKEN=${inlineToken}`,
    `src/env.ts(30,1): error TS2345: Key was ${envSecret}`,
    `src/http.ts(40,1): error TS2345: Authorization: Bearer my-bearer-secret`,
  ].join("\n");

  const classified = classifyBaselineRun({
    entries: [{ index: 0, kind: "gate", command: "npx tsc --noEmit" }],
    results: [{ command: "npx tsc --noEmit", ok: false, exitCode: 2, durationMs: 1000, tail: log }],
  });

  const md = buildBaselineFixPrompt(classified, {
    secrets: { OPENAI_API_KEY: envSecret },
  });
  assert.ok(!md.includes(jwt), "JWT must be redacted");
  assert.ok(md.includes("<JWT>"), "JWT should be replaced with <JWT>");
  assert.ok(!md.includes(inlineToken), "inline TOKEN=... must be redacted");
  assert.ok(!md.includes(envSecret), "env secret value must be redacted");
  assert.ok(md.includes("<OPENAI_API_KEY>"), "env secret should be replaced with <OPENAI_API_KEY>");
  assert.ok(!md.includes("my-bearer-secret"), "Authorization header value must be redacted");
});

// 3. Size cap: >200 error lines capped at 200 total with "(+N more, see <rel log path>)"
await test("buildBaselineFixPrompt caps total error lines at 200 with (+N more, see <log path>)", () => {
  const repoRoot = "/tmp/fake-repo";
  const logFile = "/tmp/fake-repo/.autopilot/missions/001-cap/gates/baseline-1.log";
  const lines = [];
  for (let i = 1; i <= 250; i++) {
    lines.push(`src/file${i}.ts(${i},1): error TS2322: Error number ${i}.`);
  }
  const classified = classifyBaselineRun({
    entries: [{ index: 0, kind: "gate", command: "npx tsc --noEmit" }],
    results: [{ command: "npx tsc --noEmit", ok: false, exitCode: 2, durationMs: 1000, logFile, tail: "" }],
    readLog: () => lines.join("\n"),
  });

  const md = buildBaselineFixPrompt(classified, {
    repoRoot,
    readLog: () => lines.join("\n"),
    maxLines: 200,
  });
  assert.ok(md.includes("src/file1.ts:1 TS2322 Error number 1."));
  assert.ok(md.includes("src/file200.ts:200 TS2322 Error number 200."));
  assert.ok(!md.includes("src/file201.ts:201 TS2322"), "line 201 must be omitted by 200-line cap");
  assert.ok(
    md.includes("(+50 more, see .autopilot/missions/001-cap/gates/baseline-1.log)"),
    `expected cap notice with relative log path, got tail:\n${md.slice(-400)}`
  );
});

// 4. Infrastructure failure listed under "Environment problems (not code)"
await test("buildBaselineFixPrompt lists infrastructure failures under Environment problems (not code)", () => {
  const classified = classifyBaselineRun({
    entries: [
      { index: 0, kind: "auto", command: "npx tsc --noEmit -p tsconfig.json", note: "auto-detected" },
      { index: 1, kind: "gate", command: "app_server.start_command" },
    ],
    results: [
      { command: "npx tsc --noEmit -p tsconfig.json", ok: false, exitCode: 134, tail: "JavaScript heap out of memory" },
      { command: "app_server.start_command", ok: false, exitCode: 1, reason: "app-server-start-failed", tail: "not ready" },
    ],
  });

  const md = buildBaselineFixPrompt(classified);
  assert.ok(md.includes("## Environment problems (not code)"));
  assert.ok(md.includes("Do NOT change code for these environment problems"));
  assert.ok(md.includes("command crashed (exit 134, out of memory)"));
  assert.ok(md.includes("app server did not start"));
  assert.ok(!md.includes("## Failing Commands"), "no code failures section when all failures are infra");
});

// 5. End-to-end runMissionBaselineCheck: red writes BASELINE-FIX.md + pointer; green removes stale file
await test("runMissionBaselineCheck writes BASELINE-FIX.md on red (with pointer) and removes stale file on green", () => {
  const dir = makeTempDir();
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "state.txt"), "RED\n");
    fs.writeFileSync(path.join(dir, "check.mjs"), [
      "import fs from 'node:fs';",
      "if (fs.readFileSync('state.txt', 'utf8').trim() !== 'GREEN') {",
      "  console.error('src/bad.ts(7,3): error TS2339: Missing prop with TOKEN=supersecretvalue99');",
      "  process.exit(1);",
      "}",
      "process.exit(0);",
    ].join("\n"));
    execFileSync("git", ["add", "state.txt", "check.mjs"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    const scriptFile = path.join(dir, ".tmp-part3-driver.mjs");
    const autopilotUrl = new URL("./autopilot.mjs", import.meta.url).href;
    fs.writeFileSync(scriptFile, `
      import fs from "node:fs";
      import path from "node:path";
      import assert from "node:assert/strict";
      import { runMissionBaselineCheck } from ${JSON.stringify(autopilotUrl)};
      const repo = process.cwd();
      const missionDir = path.join(repo, ".autopilot", "missions", "001-fixfile");
      fs.mkdirSync(missionDir, { recursive: true });
      const fixFile = path.join(missionDir, ${JSON.stringify(BASELINE_FIX_FILENAME)});
      const c = { gates: { network_isolation: false, commands: ["node check.mjs"] } };
      const s = {
        mission: "001-fixfile",
        missionDir,
        phase: "planning",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };

      // Red check writes BASELINE-FIX.md and points to it in stopMessage + REPORT.md
      let stopMsg = null;
      const rRed = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { stopMsg = m; },
      });
      assert.equal(rRed.ok, false);
      assert.equal(fs.existsSync(fixFile), true, "BASELINE-FIX.md must exist after red check");
      const fixContent = fs.readFileSync(fixFile, "utf8");
      assert.ok(fixContent.includes("node check.mjs"));
      assert.ok(fixContent.includes("src/bad.ts:7 TS2339"));
      assert.ok(!fixContent.includes("supersecretvalue99"), "secret must be redacted in BASELINE-FIX.md");
      assert.ok(stopMsg.includes("Ready-to-paste fix prompt: .autopilot/missions/001-fixfile/BASELINE-FIX.md"));
      assert.equal(s.baselineCheck.fixPromptPath, ".autopilot/missions/001-fixfile/BASELINE-FIX.md");
      const reportMd = fs.readFileSync(path.join(missionDir, "REPORT.md"), "utf8");
      assert.ok(reportMd.includes("Ready-to-paste fix prompt: .autopilot/missions/001-fixfile/BASELINE-FIX.md"));

      // Green check removes stale BASELINE-FIX.md
      fs.writeFileSync(path.join(repo, "state.txt"), "GREEN\\n");
      const rGreen = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { throw new Error("unexpected fail: " + m); },
      });
      assert.equal(rGreen.ok, true);
      assert.equal(fs.existsSync(fixFile), false, "stale BASELINE-FIX.md must be removed on green check");
    `);
    try {
      execFileSync(process.execPath, [scriptFile, "--repo", dir], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } finally {
      try { fs.unlinkSync(scriptFile); } catch {}
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 6. Stop message and WATCH-REPORT BASELINE CHECK STAGE show the pointer line
await test("stop message and WATCH-REPORT BASELINE CHECK STAGE show the Ready-to-paste fix prompt pointer", () => {
  const classified = classifyBaselineRun({
    entries: [{ index: 0, kind: "gate", command: "npm test" }],
    results: [{ command: "npm test", ok: false, exitCode: 1, durationMs: 2000, tail: "FAIL tests/a.test.ts" }],
  });
  const ptr = ".autopilot/missions/007-demo/BASELINE-FIX.md";
  const stopMsg = formatBaselineStopMessage(classified, { acceptAvailable: false, fixPromptPath: ptr });
  assert.ok(stopMsg.includes(`Ready-to-paste fix prompt: ${ptr}`));

  const model = buildReportModel({
    state: {
      mission: "007-demo",
      phase: "escalated",
      step: "baseline_red",
      baselineCheck: {
        status: "failed",
        passedCount: 0,
        failedCount: 1,
        hasInfraFailure: false,
        fixPromptPath: ptr,
        results: classified.results,
        failureSummary: classified.failureSummary,
      },
    },
    events: [],
  });
  const report = renderReport(model);
  assert.ok(report.includes(`Ready-to-paste fix prompt: ${ptr}`));
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
