#!/usr/bin/env node
// Backlog #4: resume an interrupted phase gate instead of re-running the whole
// suite. Real SIGKILL interruption + resume tests (no bwrap required), covering
// standalone and SpecKit gate paths:
// 1. Interrupted vitest gate with same digest resumes only remaining + failed
//    files and merges into one gate result covering the whole suite.
// 2. SpecKit mission layout + both standalone & SpecKit loop wiring verified.
// 3. Multi-command gate: already-finished OK command is skipped; unfinished
//    command runs; failed command is NEVER skipped as passed.
// 4. Changed digest (or changed commands) -> full run.
// 5. Failed files are always re-run (and if still failing, merged result is
//    ok:false with whole-suite counts and failure details preserved).
// 6. Corrupt gate-resume.json -> full run.
// 7. Jest runner (`jest --listTests`) resumes cleanly; unknown runner / missing
//    `{files}` support -> full run; final gate has no resumeKey.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseVitestGateLog } from "./gate-log-parser.mjs";
import {
  deriveTestResumeRunner,
  loadGateResumeRecord,
  parseTestFileOutcomes,
  parseListedTestFiles,
  buildPartialTestResumePlan,
  buildPartialTestResumePlanWithReason,
  mergeResumedTestLog,
} from "./gate-resume.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const autopilotPath = path.join(here, "autopilot.mjs");

let failures = 0;
const check = (name, ok, detail) => {
  if (ok) console.log(`PASS ${name}`);
  else {
    failures++;
    console.log(`FAIL ${name}${detail === undefined ? "" : " " + JSON.stringify(detail)}`);
  }
};

function makeTempRepo(prefix) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `ap-gateresume-${prefix}-`));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "fixture\n");
  spawnSync("git", ["add", "-A"], { cwd: repo });
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

// Install a fake `vitest` binary in binDir.
function installFakeVitest(binDir, { allFiles, callsPath, markerPath, mode = "interrupt-first", failOnResume = null }) {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const allFiles = ${JSON.stringify(allFiles)};
const callsPath = ${JSON.stringify(callsPath)};
const markerPath = ${JSON.stringify(markerPath)};
const mode = ${JSON.stringify(mode)};
const failOnResume = ${JSON.stringify(failOnResume)};

if (args[0] === "list") {
  for (const f of allFiles) process.stdout.write(f + "\\n");
  process.exit(0);
}

const requested = [];
for (let i = 1; i < args.length; i++) {
  if (args[i] === "--exclude" || args[i] === "--config" || args[i] === "--reporter") { i++; continue; }
  if (args[i].startsWith("-")) continue;
  requested.push(args[i]);
}
fs.mkdirSync(path.dirname(callsPath), { recursive: true });
const priorCalls = fs.existsSync(callsPath)
  ? fs.readFileSync(callsPath, "utf8").trim().split("\\n").filter(Boolean).length
  : 0;
fs.appendFileSync(callsPath, JSON.stringify({ call: priorCalls + 1, args, requested }) + "\\n");

if (mode === "interrupt-first" && priorCalls === 0) {
  process.stdout.write(" ✓ tests/a.test.ts (3 tests) 10ms\\n");
  process.stdout.write(" ✓ tests/b.test.ts (2 tests) 12ms\\n");
  process.stdout.write(" ❯ tests/c.test.ts (1 test | 1 failed) 15ms\\n");
  process.stdout.write(" FAIL  tests/c.test.ts > transient failure\\n");
  process.stdout.write("Error: transient boom\\n");
  fs.writeFileSync(markerPath, "ready-to-kill\\n");
  setTimeout(() => process.exit(1), 60000);
  return;
}

const toRun = requested.length ? requested : allFiles;
let passedFiles = 0, failedFiles = 0, passedTests = 0, failedTests = 0;
const failBlocks = [];
for (const f of toRun) {
  const n = f.includes("a.test") ? 3 : f.includes("b.test") ? 2 : f.includes("c.test") ? 1 : 2;
  if (failOnResume && f === failOnResume) {
    failedFiles++;
    failedTests += n;
    process.stdout.write(" ❯ " + f + " (" + n + " test | " + n + " failed) 9ms\\n");
    failBlocks.push(" FAIL  " + f + " > still failing\\nError: still broken");
  } else {
    passedFiles++;
    passedTests += n;
    process.stdout.write(" ✓ " + f + " (" + n + " tests) 8ms\\n");
  }
}
for (const b of failBlocks) process.stdout.write(b + "\\n");
process.stdout.write(" Test Files  " + failedFiles + " failed | " + passedFiles + " passed (" + toRun.length + ")\\n");
process.stdout.write(" Tests  " + failedTests + " failed | " + passedTests + " passed (" + (passedTests + failedTests) + ")\\n");
process.exit(failedFiles > 0 ? 1 : 0);
`;
  const target = path.join(binDir, "vitest");
  fs.writeFileSync(target, script);
  fs.chmodSync(target, 0o755);
}

// Install a fake `jest` binary in binDir.
function installFakeJest(binDir, { repo, allFiles, callsPath, markerPath }) {
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const repo = ${JSON.stringify(repo)};
const allFiles = ${JSON.stringify(allFiles)};
const callsPath = ${JSON.stringify(callsPath)};
const markerPath = ${JSON.stringify(markerPath)};

if (args.includes("--listTests")) {
  for (const f of allFiles) process.stdout.write(path.join(repo, f) + "\\n");
  process.exit(0);
}

const requested = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--testPathIgnorePatterns" || args[i] === "--config") { i++; continue; }
  if (args[i].startsWith("-")) continue;
  requested.push(args[i]);
}
fs.mkdirSync(path.dirname(callsPath), { recursive: true });
const priorCalls = fs.existsSync(callsPath)
  ? fs.readFileSync(callsPath, "utf8").trim().split("\\n").filter(Boolean).length
  : 0;
fs.appendFileSync(callsPath, JSON.stringify({ call: priorCalls + 1, args, requested }) + "\\n");

if (priorCalls === 0) {
  process.stdout.write("PASS tests/j1.test.js\\n");
  process.stdout.write("FAIL tests/j2.test.js\\n");
  fs.writeFileSync(markerPath, "ready-to-kill\\n");
  setTimeout(() => process.exit(1), 60000);
  return;
}

const toRun = requested.length ? requested : allFiles;
for (const f of toRun) {
  process.stdout.write("PASS " + f + "\\n");
}
process.exit(0);
`;
  const target = path.join(binDir, "jest");
  fs.writeFileSync(target, script);
  fs.chmodSync(target, 0o755);
}

// Run gatesSkippingDocsOnly in a child node process so we can SIGKILL it
// mid-gate (simulating an OOM-kill) or let it run to completion and read the
// exact gate result JSON + stdout.
function runGateSubprocess({ repo, binDir, missionName, commands, resumeKey, killOnMarker = null, killLogContains = null, timeoutMs = 30000 }) {
  const resultOut = path.join(repo, ".autopilot", `gate-out-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  const runnerCode = `
import fs from "node:fs";
import path from "node:path";
process.argv.push("--repo", ${JSON.stringify(repo)});
const { gatesSkippingDocsOnly } = await import(${JSON.stringify(autopilotPath)});
const missionDir = path.join(${JSON.stringify(repo)}, ".autopilot", "missions", ${JSON.stringify(missionName)});
fs.mkdirSync(missionDir, { recursive: true });
const s = { phaseIndex: 0, missionDir, mission: ${JSON.stringify(missionName)} };
const c = { gates: { commands: ${JSON.stringify(commands)}, network_isolation: false } };
const g = await gatesSkippingDocsOnly(c, s, {}, [], () => [{ path: "src/app.ts", text: "+change" }], { resumeKey: ${JSON.stringify(resumeKey)} });
fs.writeFileSync(${JSON.stringify(resultOut)}, JSON.stringify(g));
`;
  const scriptFile = path.join(repo, ".autopilot", `run-gate-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
  fs.mkdirSync(path.dirname(scriptFile), { recursive: true });
  fs.writeFileSync(scriptFile, runnerCode);

  const env = { ...process.env, PATH: `${binDir}:${process.env.PATH || ""}` };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptFile], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let killed = false;
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });

    const resumeFilePath = path.join(repo, ".autopilot", "missions", missionName, "gates", "gate-resume.json");
    const readyToKill = () => {
      if (!fs.existsSync(killOnMarker)) return false;
      if (!fs.existsSync(resumeFilePath)) return false;
      let rec;
      try { rec = JSON.parse(fs.readFileSync(resumeFilePath, "utf8")); } catch { return false; }
      if (!rec?.activeCommand?.logFile) return false;
      if (killLogContains) {
        if (!fs.existsSync(rec.activeCommand.logFile)) return false;
        const logText = fs.readFileSync(rec.activeCommand.logFile, "utf8");
        if (!logText.includes(killLogContains)) return false;
      }
      return true;
    };

    let poller = null;
    if (killOnMarker) {
      poller = setInterval(() => {
        if (readyToKill()) {
          clearInterval(poller);
          killed = true;
          try { child.kill("SIGKILL"); } catch {}
        }
      }, 20);
    }
    const timer = setTimeout(() => {
      if (poller) clearInterval(poller);
      try { child.kill("SIGKILL"); } catch {}
    }, timeoutMs);

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (poller) clearInterval(poller);
      let result = null;
      if (fs.existsSync(resultOut)) {
        try { result = JSON.parse(fs.readFileSync(resultOut, "utf8")); } catch {}
      }
      resolve({ code, signal, killed, stdout, stderr, result });
    });
  });
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

const ALL_FILES = ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts", "tests/d.test.ts"];

// 1. Standalone mission: interrupted gate -> resume with same digest runs only remaining + failed files.
{
  const repo = makeTempRepo("standalone");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-gr-bin-"));
  try {
    const callsPath = path.join(repo, ".autopilot", "vitest-calls.jsonl");
    const markerPath = path.join(repo, ".autopilot", "mid-gate.marker");
    const lintCalls = path.join(repo, ".autopilot", "lint-calls.txt");
    const lintScript = path.join(repo, ".autopilot", "lint.cjs");
    fs.mkdirSync(path.dirname(lintScript), { recursive: true });
    fs.writeFileSync(lintScript, `require("node:fs").appendFileSync(${JSON.stringify(lintCalls)}, "lint\\n");\n`);
    const lintCmd = `node '${lintScript}'`;
    installFakeVitest(binDir, { allFiles: ALL_FILES, callsPath, markerPath });

    const missionName = "001-standalone-mission";
    const commands = ["vitest run", lintCmd];
    const key = "sha256:delta-1|sha256:cmds-1|sha256:cfg-1";

    const run1 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: key, killOnMarker: markerPath, killLogContains: "Error: transient boom" });
    check("standalone: first run SIGKILLed mid-gate", run1.killed && run1.signal === "SIGKILL", { killed: run1.killed, signal: run1.signal });

    const resumeFile = path.join(repo, ".autopilot", "missions", missionName, "gates", "gate-resume.json");
    const watchFile = path.join(repo, ".autopilot", "missions", missionName, "watch-events.jsonl");
    check("standalone: gate-resume.json persisted on interruption", fs.existsSync(resumeFile));
    const eventsAfterInterrupt = readJsonl(watchFile);
    check("standalone: watch events have gate_start and NO gate_result after interrupt",
      eventsAfterInterrupt.some((e) => e.type === "gate_start") && !eventsAfterInterrupt.some((e) => e.type === "gate_result"),
      eventsAfterInterrupt.map((e) => e.type)
    );

    const run2 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: key });
    check("standalone: resumed gate succeeded", run2.code === 0 && run2.result?.ok === true, { code: run2.code, ok: run2.result?.ok, stderr: run2.stderr.slice(-300) });

    const calls = readJsonl(callsPath);
    check("standalone: vitest ran twice (interrupted + resumed)", calls.length === 2, calls);
    check("standalone: resumed vitest ran ONLY failed (c) + unfinished (d) files",
      JSON.stringify(calls[1]?.requested) === JSON.stringify(["tests/c.test.ts", "tests/d.test.ts"]),
      calls[1]
    );
    check("standalone: second command (lint) ran once", fs.readFileSync(lintCalls, "utf8").trim().split("\n").length === 1);
    check("standalone: one resume log line printed",
      (run2.stdout.match(/\[gate\] resumed interrupted gate:/g) || []).length === 1 &&
      run2.stdout.includes("skipped 2/4 passed test file(s)"),
      run2.stdout
    );

    const eventsAfterResume = readJsonl(watchFile);
    const gateResultEvent = [...eventsAfterResume].reverse().find((e) => e.type === "gate_result");
    check("standalone: merged gate_result covers whole suite (4/4 files, 8/8 tests)",
      gateResultEvent?.ok === true &&
      gateResultEvent?.files?.passed === 4 &&
      gateResultEvent?.files?.failed === 0 &&
      gateResultEvent?.files?.total === 4 &&
      gateResultEvent?.tests?.passed === 8 &&
      gateResultEvent?.tests?.failed === 0 &&
      gateResultEvent?.tests?.total === 8,
      gateResultEvent?.counts || gateResultEvent?.files
    );
    check("standalone: merged log file parses all 4 passing files",
      parseVitestGateLog(fs.readFileSync(run2.result.results[0].logFile, "utf8"))?.passedFiles?.length === 4
    );
    check("standalone: gate-resume.json cleared after completion", !fs.existsSync(resumeFile));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

// 2. SpecKit mission layout + loop wiring check (both standalone & SpecKit loops pass resumeKey).
{
  const repo = makeTempRepo("speckit");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-gr-sk-bin-"));
  try {
    const callsPath = path.join(repo, ".autopilot", "vitest-calls.jsonl");
    const markerPath = path.join(repo, ".autopilot", "mid-gate.marker");
    installFakeVitest(binDir, { allFiles: ALL_FILES, callsPath, markerPath });

    const missionName = "001-speckit-feature";
    const commands = ["vitest run"];
    const key = "sha256:speckit-delta|sha256:cmds|sha256:cfg";

    const run1 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: key, killOnMarker: markerPath, killLogContains: "Error: transient boom" });
    check("speckit: first run SIGKILLed mid-gate", run1.killed);
    const run2 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: key });
    check("speckit: resumed gate succeeded", run2.code === 0 && run2.result?.ok === true, { code: run2.code, ok: run2.result?.ok });
    const calls = readJsonl(callsPath);
    check("speckit: resumed vitest ran ONLY failed + unfinished files",
      calls.length === 2 && JSON.stringify(calls[1].requested) === JSON.stringify(["tests/c.test.ts", "tests/d.test.ts"]),
      calls
    );

    const src = fs.readFileSync(autopilotPath, "utf8");
    const wiredCalls = src.match(/gatesSkippingDocsOnly\([^\n]*\{resumeKey:preGateCacheKey\?lastGateKeyOf\(preGateCacheKey,c\):null(?:,[^\n}]*)?\}\)/g) || [];
    check("both loops: standalone AND SpecKit verifier gates pass resumeKey", wiredCalls.length === 2, { count: wiredCalls.length });
    const finalGateMatch = src.match(/label:"final gate"[\s\S]{0,160}/);
    check("final gate: does NOT pass resumeKey (stays one complete run)", Boolean(finalGateMatch) && !finalGateMatch[0].includes("resumeKey"));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

// 3. Multi-command gate: command 0 finishes OK, command 1 is SIGKILLed -> resume skips command 0 and runs command 1.
{
  const repo = makeTempRepo("multicmd");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-gr-mc-bin-"));
  try {
    const callsPath = path.join(repo, ".autopilot", "vitest-calls.jsonl");
    const markerPath = path.join(repo, ".autopilot", "cmd1.marker");
    const cmd1Calls = path.join(repo, ".autopilot", "cmd1-calls.txt");
    // vitest always passes in full here
    installFakeVitest(binDir, { allFiles: ALL_FILES, callsPath, markerPath: path.join(repo, ".autopilot", "unused"), mode: "always-pass" });
    const cmd1Script = path.join(repo, ".autopilot", "cmd1.cjs");
    fs.mkdirSync(path.dirname(cmd1Script), { recursive: true });
    fs.writeFileSync(cmd1Script, `
const fs = require("node:fs");
const callsFile = ${JSON.stringify(cmd1Calls)};
const marker = ${JSON.stringify(markerPath)};
const prev = fs.existsSync(callsFile) ? fs.readFileSync(callsFile, "utf8").trim().split("\\n").filter(Boolean).length : 0;
fs.appendFileSync(callsFile, "run-" + (prev + 1) + "\\n");
if (prev === 0) {
  fs.writeFileSync(marker, "kill-during-cmd1\\n");
  setTimeout(() => process.exit(1), 60000);
} else {
  process.stdout.write("lint ok\\n");
  process.exit(0);
}
`);
    const commands = ["vitest run", `node '${cmd1Script}'`];
    const key = "sha256:mc-delta|sha256:mc-cmds";
    const missionName = "002-multicmd";

    const run1 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: key, killOnMarker: markerPath });
    check("multicmd: killed during command 1 after command 0 passed", run1.killed);
    const run2 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: key });
    check("multicmd: resumed gate succeeded", run2.code === 0 && run2.result?.ok === true, { code: run2.code, ok: run2.result?.ok });
    check("multicmd: command 0 (vitest) was SKIPPED on resume (called once total)", readJsonl(callsPath).length === 1);
    check("multicmd: command 1 ran twice (interrupted + resumed)", fs.readFileSync(cmd1Calls, "utf8").trim().split("\n").length === 2);
    check("multicmd: merged result includes both commands with cmd0 resumedSkipped=true",
      run2.result?.results?.length === 2 && run2.result.results[0].resumedSkipped === true && run2.result.results[1].ok === true
    );
    check("multicmd: resume log line names skipped command", /\[gate\] resumed interrupted gate: skipped 1 passed command\(s\): vitest run/.test(run2.stdout), run2.stdout);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

// 4. Changed digest after interruption -> full run (no resume).
{
  const repo = makeTempRepo("changed-digest");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-gr-cd-bin-"));
  try {
    const callsPath = path.join(repo, ".autopilot", "vitest-calls.jsonl");
    const markerPath = path.join(repo, ".autopilot", "mid-gate.marker");
    installFakeVitest(binDir, { allFiles: ALL_FILES, callsPath, markerPath });
    const missionName = "003-changed-digest";
    const commands = ["vitest run"];

    const run1 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: "sha256:delta-OLD", killOnMarker: markerPath, killLogContains: "Error: transient boom" });
    check("changed-digest: first run SIGKILLed", run1.killed);
    const run2 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: "sha256:delta-NEW" });
    check("changed-digest: second run succeeded", run2.code === 0 && run2.result?.ok === true);
    const calls = readJsonl(callsPath);
    check("changed-digest: second run was a FULL run (no file subset)", calls.length === 2 && calls[1].requested.length === 0, calls);
    check("changed-digest: no resume log line printed", !/\[gate\] resumed interrupted gate:/.test(run2.stdout));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

// 5. Failed file STILL fails on resume -> gate is ok:false, failed file re-ran, merged counts cover whole suite.
{
  const repo = makeTempRepo("still-failing");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-gr-sf-bin-"));
  try {
    const callsPath = path.join(repo, ".autopilot", "vitest-calls.jsonl");
    const markerPath = path.join(repo, ".autopilot", "mid-gate.marker");
    installFakeVitest(binDir, { allFiles: ALL_FILES, callsPath, markerPath, failOnResume: "tests/c.test.ts" });
    const missionName = "004-still-failing";
    const commands = ["vitest run"];
    const key = "sha256:sf-delta";

    const run1 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: key, killOnMarker: markerPath, killLogContains: "Error: transient boom" });
    check("still-failing: first run SIGKILLed", run1.killed);
    const run2 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: key });
    check("still-failing: resumed gate reports ok:false (never reuses failed as passed)", run2.code === 0 && run2.result?.ok === false, { ok: run2.result?.ok });
    const parsedMerged = parseVitestGateLog(fs.readFileSync(run2.result.results[0].logFile, "utf8"));
    check("still-failing: merged summary has 3 passed, 1 failed, 4 total files",
      parsedMerged?.summary?.files?.passed === 3 &&
      parsedMerged?.summary?.files?.failed === 1 &&
      parsedMerged?.summary?.files?.total === 4 &&
      parsedMerged?.failedFiles?.includes("tests/c.test.ts"),
      parsedMerged?.summary
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

// 6. Corrupt gate-resume.json -> full run without error.
{
  const repo = makeTempRepo("corrupt");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-gr-cor-bin-"));
  try {
    const callsPath = path.join(repo, ".autopilot", "vitest-calls.jsonl");
    const markerPath = path.join(repo, ".autopilot", "mid-gate.marker");
    installFakeVitest(binDir, { allFiles: ALL_FILES, callsPath, markerPath });
    const missionName = "005-corrupt";
    const commands = ["vitest run"];
    const key = "sha256:corrupt-delta";

    const run1 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: key, killOnMarker: markerPath, killLogContains: "Error: transient boom" });
    check("corrupt: first run SIGKILLed", run1.killed);
    const resumeFile = path.join(repo, ".autopilot", "missions", missionName, "gates", "gate-resume.json");
    assert.ok(fs.existsSync(resumeFile), "gate-resume.json should exist before corrupting");
    fs.writeFileSync(resumeFile, "{ truncated corrupt json");

    const run2 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: key });
    check("corrupt: second run succeeded cleanly", run2.code === 0 && run2.result?.ok === true);
    const calls = readJsonl(callsPath);
    check("corrupt: fell back to FULL run (no file subset)", calls.length === 2 && calls[1].requested.length === 0, calls);
    check("corrupt: no resume log line printed", !/\[gate\] resumed interrupted gate:/.test(run2.stdout));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

// 7. Jest runner (`jest --listTests`) resumes cleanly + failed command is NEVER skipped + unit checks.
{
  const repo = makeTempRepo("jest");
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-gr-jest-bin-"));
  try {
    const callsPath = path.join(repo, ".autopilot", "jest-calls.jsonl");
    const markerPath = path.join(repo, ".autopilot", "jest.marker");
    const jestFiles = ["tests/j1.test.js", "tests/j2.test.js", "tests/j3.test.js"];
    installFakeJest(binDir, { repo, allFiles: jestFiles, callsPath, markerPath });
    const missionName = "006-jest";
    const commands = ["jest --runInBand"];
    const key = "sha256:jest-delta";

    const run1 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: key, killOnMarker: markerPath, killLogContains: "FAIL tests/j2.test.js" });
    check("jest: first run SIGKILLed mid-gate", run1.killed);
    const run2 = await runGateSubprocess({ repo, binDir, missionName, commands, resumeKey: key });
    check("jest: resumed gate succeeded", run2.code === 0 && run2.result?.ok === true, { code: run2.code, ok: run2.result?.ok });
    const calls = readJsonl(callsPath);
    check("jest: resumed run executed ONLY failed (j2) + unfinished (j3)",
      calls.length === 2 && JSON.stringify(calls[1].requested) === JSON.stringify(["tests/j2.test.js", "tests/j3.test.js"]),
      calls[1]
    );
    const parsedJest = parseVitestGateLog(fs.readFileSync(run2.result.results[0].logFile, "utf8"));
    check("jest: merged log covers all 3 files", parsedJest?.summary?.files?.passed === 3 && parsedJest?.summary?.files?.total === 3, parsedJest?.summary);

    // Failed command 0 in gate-resume.json must NEVER be skipped as passed.
    const cmdLog = path.join(repo, ".autopilot", "failcmd.txt");
    const c0Script = path.join(repo, ".autopilot", "c0.cjs");
    const c1Script = path.join(repo, ".autopilot", "c1.cjs");
    fs.mkdirSync(path.dirname(c0Script), { recursive: true });
    fs.writeFileSync(c0Script, `require("node:fs").appendFileSync(${JSON.stringify(cmdLog)}, "cmd0\\n");\n`);
    fs.writeFileSync(c1Script, `require("node:fs").appendFileSync(${JSON.stringify(cmdLog)}, "cmd1\\n");\n`);
    const c0 = `node '${c0Script}'`;
    const c1 = `node '${c1Script}'`;
    const resumeFile = path.join(repo, ".autopilot", "missions", "007-failcmd", "gates", "gate-resume.json");
    fs.mkdirSync(path.dirname(resumeFile), { recursive: true });
    fs.writeFileSync(resumeFile, JSON.stringify({
      version: 1,
      key: "sha256:failcmd",
      commands: [c0, c1],
      startedAt: new Date().toISOString(),
      completed: false,
      commandResults: {
        "0": { command: c0, ok: false, exitCode: 1, durationMs: 10, logFile: null, tail: "fail", slowFiles: [], shellBlocked: false },
      },
      activeCommand: null,
    }));
    const runFailCmd = await runGateSubprocess({ repo, binDir, missionName: "007-failcmd", commands: [c0, c1], resumeKey: "sha256:failcmd" });
    check("failed-cmd: failed command 0 is NEVER skipped (both commands ran)",
      runFailCmd.result?.ok === true &&
      JSON.stringify(fs.readFileSync(cmdLog, "utf8").trim().split("\n")) === JSON.stringify(["cmd0", "cmd1"])
    );

    // Unit checks on runner derivation & validation
    const vRunner = deriveTestResumeRunner("npx vitest run --reporter=default --exclude 'tests/e2e/**'", null);
    check("unit: vitest runner derived", vRunner?.runner === "vitest" && vRunner.listCommand === "npx vitest list --filesOnly --exclude 'tests/e2e/**'", vRunner);
    const jRunner = deriveTestResumeRunner("npx jest --runInBand", null);
    check("unit: jest runner derived", jRunner?.runner === "jest" && jRunner.listCommand === "npx jest --runInBand --listTests", jRunner);
    const wrapped = deriveTestResumeRunner("npm test", "npx vitest run {files}");
    check("unit: wrapper with vitest timeout_rerun_command derived", wrapped?.runner === "vitest" && wrapped.listCommand === "npx vitest list --filesOnly", wrapped);
    check("unit: unknown runner returns null", deriveTestResumeRunner("pytest -q", null) === null);
    check("unit: shell pipeline returns null", deriveTestResumeRunner("npx vitest run | tee out.log", null) === null);
    check("unit: non-vitest custom template returns null", deriveTestResumeRunner("npm test", "node custom.js {files}") === null);
    check("unit: unfinished command with 0 remaining files fails closed",
      buildPartialTestResumePlan({
        command: "npx vitest run",
        priorPassedDetails: { "a.test.ts": { file: "a.test.ts", tests: 2, lines: [" ✓ a.test.ts (2 tests)"] } },
        allTestFiles: ["a.test.ts"],
      }) === null
    );
    const badFile = path.join(repo, ".autopilot", "bad.json");
    fs.writeFileSync(badFile, JSON.stringify({ version: 1, key: "k", commands: ["vitest run"], completed: true, commandResults: {} }));
    check("unit: completed record is not resumed", loadGateResumeRecord(badFile, "k", ["vitest run"]) === null);
    const merged = mergeResumedTestLog(" ✓ b.test.ts (2 tests) 5ms\n Test Files  1 passed (1)\n Tests  2 passed (2)\n", {
      "a.test.ts": { file: "a.test.ts", tests: 3, lines: [" ✓ a.test.ts (3 tests) 4ms"] },
    });
    check("unit: mergeResumedTestLog sums files and tests", merged.files.passed === 2 && merged.files.total === 2 && merged.tests.passed === 5 && merged.tests.total === 5, merged);

    // 8. Vitest projects list + crashed gate log: project labels + Next.js [id]/(app) bracketed paths.
    const realListText = fs.readFileSync(path.join(here, "test-fixtures", "vitest-projects-list.txt"), "utf8");
    const realLogText = fs.readFileSync(path.join(here, "test-fixtures", "vitest-crashed-gate.log"), "utf8");
    const realOutcomes = parseTestFileOutcomes(realLogText);
    const realListed = parseListedTestFiles(realListText);
    const realCmd = 'npx vitest run --exclude "tests/integration/**" --exclude "tests/unit/duplicates.test.ts"';
    const realPlanRes = buildPartialTestResumePlanWithReason({
      command: realCmd,
      priorPassedDetails: realOutcomes.passedDetails,
      allTestFiles: realListed,
    });
    check("vitest-projects: parseTestFileOutcomes finds 15 passed files", realOutcomes.passedFiles.length === 15, realOutcomes.passedFiles.length);
    check("vitest-projects: parseListedTestFiles strips project labels for all 40 files",
      realListed.length === 40 && realListed.every((f) => !/^\[[^\]]+\]\s/.test(f)),
      { count: realListed.length, sample: realListed.slice(0, 3) }
    );
    check("vitest-projects: buildPartialTestResumePlan skips 15 passed files and schedules 25 remaining",
      realPlanRes.reason === null &&
      realPlanRes.plan?.skippedFiles.length === 15 &&
      realPlanRes.plan?.remainingFiles.length === 25 &&
      realPlanRes.plan.remainingFiles.some((f) => f.includes("[locale]") && f.includes("(app)")),
      { reason: realPlanRes.reason, skipped: realPlanRes.plan?.skippedFiles.length, remaining: realPlanRes.plan?.remainingFiles.length }
    );

    // 9. Path safety: allow [ ] ( ), refuse ", $, `, backslash, newline, and leading -.
    for (const bad of ['a"b.test.ts', "a$b.test.ts", "a`b.test.ts", "a\nb.test.ts", "-bad.test.ts"]) {
      const badRes = buildPartialTestResumePlanWithReason({
        command: "npx vitest run",
        priorPassedDetails: { "a.test.ts": { file: "a.test.ts", tests: 1, lines: [" ✓ a.test.ts (1 test)"] } },
        allTestFiles: ["a.test.ts", bad],
      });
      check(`unit: unsafe path refused (${JSON.stringify(bad)})`, badRes.plan === null && /unsafe test file path/.test(badRes.reason || ""), badRes);
    }
    {
      const { SAFE_FILE_PATH_RE } = await import("./gate-timeout-rerun.mjs");
      check("unit: SAFE_FILE_PATH_RE allows [ ] ( ) and refuses backslash",
        SAFE_FILE_PATH_RE.test("apps/web/src/app/[locale]/(app)/[id]/page.test.tsx") &&
        !SAFE_FILE_PATH_RE.test("a\\b.test.ts")
      );
    }

    // 10. Subprocess resume with vitest project labels + Next.js bracketed paths.
    {
      const brRepo = makeTempRepo("brackets");
      const brBin = fs.mkdtempSync(path.join(os.tmpdir(), "ap-gr-br-bin-"));
      try {
        const brCalls = path.join(brRepo, ".autopilot", "vitest-calls.jsonl");
        const brMarker = path.join(brRepo, ".autopilot", "mid-gate.marker");
        const brListed = [
          "[node] tests/a.test.ts",
          "[sequential] tests/b.test.ts",
          "[jsdom] apps/web/src/app/[locale]/(app)/patients/[id]/page.test.tsx",
        ];
        const brScript = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
if (args[0] === "list") {
  for (const l of ${JSON.stringify(brListed)}) process.stdout.write(l + "\\n");
  process.exit(0);
}
const requested = [];
for (let i = 1; i < args.length; i++) {
  if (args[i] === "--exclude" || args[i] === "--config" || args[i] === "--reporter") { i++; continue; }
  if (args[i].startsWith("-")) continue;
  requested.push(args[i]);
}
fs.mkdirSync(${JSON.stringify(path.dirname(brCalls))}, { recursive: true });
const priorCalls = fs.existsSync(${JSON.stringify(brCalls)}) ? fs.readFileSync(${JSON.stringify(brCalls)}, "utf8").trim().split("\\n").filter(Boolean).length : 0;
fs.appendFileSync(${JSON.stringify(brCalls)}, JSON.stringify({ call: priorCalls + 1, requested }) + "\\n");
if (priorCalls === 0) {
  process.stdout.write(" ✓ |node| tests/a.test.ts (2 tests) 5ms\\n", () => {
    setTimeout(() => {
      fs.writeFileSync(${JSON.stringify(brMarker)}, "ready\\n");
    }, 50);
  });
  setTimeout(() => process.exit(1), 60000);
} else {
  for (const f of requested) process.stdout.write(" ✓ " + f + " (1 test) 4ms\\n");
  process.stdout.write(" Test Files  " + requested.length + " passed (" + requested.length + ")\\n");
  process.stdout.write(" Tests  " + requested.length + " passed (" + requested.length + ")\\n");
  process.exit(0);
}
`;
        fs.writeFileSync(path.join(brBin, "vitest"), brScript);
        fs.chmodSync(path.join(brBin, "vitest"), 0o755);
        const r1 = await runGateSubprocess({ repo: brRepo, binDir: brBin, missionName: "008-brackets", commands: ["vitest run"], resumeKey: "sha256:br", killOnMarker: brMarker, killLogContains: "✓ |node| tests/a.test.ts" });
        check("brackets: first run SIGKILLed", r1.killed);
        const r2 = await runGateSubprocess({ repo: brRepo, binDir: brBin, missionName: "008-brackets", commands: ["vitest run"], resumeKey: "sha256:br" });
        check("brackets: resumed gate succeeded", r2.code === 0 && r2.result?.ok === true, r2);
        const calls = readJsonl(brCalls);
        check("brackets: resumed run executed only remaining files including [locale]/(app)/[id]",
          calls.length === 2 &&
          JSON.stringify(calls[1].requested) === JSON.stringify(["tests/b.test.ts", "apps/web/src/app/[locale]/(app)/patients/[id]/page.test.tsx"]),
          calls[1]
        );
      } finally {
        fs.rmSync(brRepo, { recursive: true, force: true });
        fs.rmSync(brBin, { recursive: true, force: true });
      }
    }

    // 11. Resume record exists but no plan can be built -> prints "[gate] resume not possible: <reason>".
    {
      const npRepo = makeTempRepo("noplan");
      const npBin = fs.mkdtempSync(path.join(os.tmpdir(), "ap-gr-np-bin-"));
      try {
        const npCalls = path.join(npRepo, ".autopilot", "vitest-calls.jsonl");
        const npMarker = path.join(npRepo, ".autopilot", "mid-gate.marker");
        installFakeVitest(npBin, { allFiles: ["tests/x.test.ts"], callsPath: npCalls, markerPath: npMarker });
        // First run logs tests/a.test.ts and tests/b.test.ts as passed, but vitest list only returns tests/x.test.ts -> 0 matches.
        const r1 = await runGateSubprocess({ repo: npRepo, binDir: npBin, missionName: "009-noplan", commands: ["vitest run"], resumeKey: "sha256:np", killOnMarker: npMarker, killLogContains: "Error: transient boom" });
        check("no-plan: first run SIGKILLed", r1.killed);
        const r2 = await runGateSubprocess({ repo: npRepo, binDir: npBin, missionName: "009-noplan", commands: ["vitest run"], resumeKey: "sha256:np" });
        check("no-plan: fell back to full run and printed resume not possible reason",
          r2.code === 0 &&
          r2.result?.ok === true &&
          /\[gate\] resume not possible: no listed files matched prior passed files/.test(r2.stdout),
          r2.stdout
        );
      } finally {
        fs.rmSync(npRepo, { recursive: true, force: true });
        fs.rmSync(npBin, { recursive: true, force: true });
      }
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(binDir, { recursive: true, force: true });
  }
}

if (failures) {
  console.log(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("All gate-resume checks passed.");
