#!/usr/bin/env node
// Backlog Open #4 E2E tests: drive the ACTUAL Standalone and SpecKit loops
// through CAPPED -> CAPPED -> PASS (plus exhausted cap, backstop, FAIL,
// SIGTERM, and cold process resume) in host-bridge mode (allow_hosts set).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureBaseline } from "./implementation-baseline.mjs";
import { fillLayout } from "./config-fill.mjs";
import {
  makeFixtureRepo,
  makeSpecKitWorkflowOnly,
  withoutOuterGitGuard,
  cleanup,
} from "./test-fixtures/workflow-order-harness.mjs";
import { networkIsolationPrefix } from "./shell-guard.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const fakeServer = path.join(here, "test-fixtures", "fake-app-server.mjs");

if (!networkIsolationPrefix() || spawnSync("sh", ["-c", "command -v nsenter"]).status !== 0) {
  console.log("skip: unshare/nsenter network namespaces are not available here");
  process.exit(0);
}

const cleanups = [];
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Builds a fake `opencode` CLI with the scenario baked directly into the script
// so it works identically inside strict read-only bubblewrap sandboxes (no env
// var or writable .autopilot dependency).
function writeFakeOpenCode(binDir, scenario) {
  const bin = path.join(binDir, "opencode");
  const script = `
import fs from "node:fs";
import path from "node:path";

const SCENARIO = ${JSON.stringify(scenario)};
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write("1.0.0\\n");
  process.exit(0);
}
if (args[0] === "models" || args.includes("--list-models")) {
  process.stdout.write("test/model\\n");
  process.exit(0);
}

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { data += c; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function emit(obj, sid = "fake-b4-session") {
  if (!("session_id" in obj)) obj.session_id = sid;
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const prompt = (await readStdin()) + " " + args.join(" ");

if (prompt.includes("Write your hand-off note NOW")) {
  const m = /Write your hand-off note NOW to (\\S+)/.exec(prompt);
  if (m) {
    const p = m[1].replace(/[.,;:]+$/, "");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, "1. Done — partial.\\n2. Found — checked part.\\n3. Next — finish.\\n4. Dead ends — none.\\n");
  }
  emit({ type: "step_start", part: { type: "step-start" } });
  emit({ type: "step_finish", part: { type: "step-finish", tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } } } });
  await sleep(40);
  emit({ type: "text", part: { type: "text", text: "wrap-up note written" } });
  process.exit(0);
}

const isVerifier = prompt.includes("APP_BASE_URL=http://127.0.0.1:")
  || prompt.includes("Retained verifier stack:")
  || prompt.includes("Verify this phase")
  || prompt.includes("PHASE_VERIFY");
const isCodeReviewer = !isVerifier && (prompt.includes("Review this phase") || prompt.includes("AUTOPILOT_REVIEW"));

if (!isVerifier && !isCodeReviewer) {
  fs.mkdirSync(path.join(process.cwd(), "src/lib"), { recursive: true });
  fs.writeFileSync(path.join(process.cwd(), "src/lib/app.js"), "export const val = 42;\\n");
  emit({ type: "text", part: { type: "text", text: "Implemented.\\nAUTOPILOT_TASK_RESULT=" + JSON.stringify({
    summary: "Implemented app.js.",
    taskLocalCheck: { command: "check", status: "passed", exitCode: 0, summary: "ok" },
  }) } });
  process.exit(0);
}

if (isCodeReviewer) {
  const prev = [];
  for (const m of prompt.matchAll(/^\\s*-\\s*(?:\\[[^\\]]+\\]\\s*)?(.+)$/gm)) {
    const line = m[1].trim();
    if (/Bad value|src\\/lib\\/app\\.js/.test(line)) {
      prev.push({ finding: line, status: "fixed", evidence: "updated src/lib/app.js" });
    }
  }
  const body = prev.length > 0
    ? { decision: "PASS", findings: [], previous: prev }
    : { decision: "PASS", findings: [] };
  emit({ type: "text", part: { type: "text", text: "AUTOPILOT_REVIEW=" + JSON.stringify(body) } });
  process.exit(0);
}

const genMatches = prompt.match(/^- Generation \\d+ \\(/gm) || [];
let idx = genMatches.length;
if (idx === 0 && /Round\\s+2\\b|Prior findings to re-check:|Verifier findings|Bad value/i.test(prompt)) {
  idx = 1;
}
const step = SCENARIO[idx] || SCENARIO[SCENARIO.length - 1] || { mode: "pass" };
const urlMatch = /APP_BASE_URL=(http:\\/\\/127\\.0\\.0\\.1:\\d+)/.exec(prompt);
const meta = {
  idx,
  baseUrl: urlMatch ? urlMatch[1] : null,
  hasRetainedNote: prompt.includes("Retained verifier stack:"),
};
emit({ type: "text", part: { type: "text", text: "B4_META=" + JSON.stringify(meta) } }, "fake-b4-" + (idx + 1));

if (step.mode === "hang") {
  emit({ type: "step_start", part: { type: "step-start" } });
  await sleep(60000);
  process.exit(0);
}
if (step.mode === "cap") {
  const sid = "fake-cap-" + (idx + 1);
  emit({ type: "step_start", part: { type: "step-start" } }, sid);
  const tiny = { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } };
  for (let i = 0; i < (step.turns || 40); i++) {
    emit({ type: "step_finish", part: { type: "step-finish", tokens: tiny } }, sid);
    await sleep(60);
  }
  process.exit(0);
}
if (step.mode === "backstop") {
  const sid = "fake-backstop-" + (idx + 1);
  emit({ type: "step_start", part: { type: "step-start" } }, sid);
  const big = { input: step.turnTokens || 80000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } };
  for (let i = 0; i < (step.turns || 20); i++) {
    emit({ type: "step_finish", part: { type: "step-finish", tokens: big } }, sid);
    await sleep(60);
  }
  process.exit(0);
}
if (step.mode === "fail") {
  emit({ type: "text", part: { type: "text", text: 'AUTOPILOT_REVIEW=' + JSON.stringify({
    decision: "FAIL",
    findings: [{ location: "src/lib/app.js:1", problem: "Bad value", correction: "Fix value" }],
  }) } });
  process.exit(0);
}
emit({ type: "text", part: { type: "text", text: 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}' } });
process.exit(0);
`;
  const b64 = Buffer.from(script, "utf8").toString("base64");
  const runner = `await import("data:text/javascript;base64,"+process.env.FIXTURE_B64)`;
  fs.writeFileSync(
    bin,
    `#!/bin/sh\nFIXTURE_B64='${b64}'\nexport FIXTURE_B64\nexec "${process.execPath}" --input-type=module -e '${runner}' opencode "$@"\n`,
    { mode: 0o755 },
  );
  return bin;
}

function setupMissionRepo({
  framework,
  extraSessions = 3,
  verifierMaxTurns = 4,
  backstopRawTokens = 200000,
  // v4 schema: tests.gate_network=false enables network isolation (host-bridge when allow_hosts is set).
  gateNetwork = false,
  allowHosts = ["demo.supabase.co"],
  implementationRetries = 1,
  verificationRetries = 1,
}) {
  const repo = makeFixtureRepo(`b4-reuse-e2e-${framework}`);
  if (framework === "speckit") makeSpecKitWorkflowOnly(repo);
  cleanups.push(repo);

  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), `ap-b4-reuse-bin-${framework}-`));
  cleanups.push(binDir);

  fs.mkdirSync(path.join(repo, "src/lib"), { recursive: true });
  fs.mkdirSync(path.join(repo, "tests/unit"), { recursive: true });
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({
    type: "module",
    scripts: { "type-check": "node --check src/lib/app.js" },
  }, null, 2));
  fs.writeFileSync(path.join(repo, "src/lib/app.js"), "export const val = 1;\n");
  fs.writeFileSync(path.join(repo, "tests/unit/live.test.mjs"), `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('live', () => assert.ok(true));\n`);
  spawnSync("git", ["add", "-A"], { cwd: repo });
  spawnSync("git", ["commit", "-qm", "seed"], { cwd: repo });

  const apDir = path.join(repo, ".autopilot");
  fs.mkdirSync(apDir, { recursive: true });
  const eventsLog = path.join(apDir, "stack-events.log");
  const serverStateFile = path.join(apDir, "server-state.json");
  const recordedPidsFile = path.join(apDir, "recorded-pids.jsonl");
  const dbFixtureFile = path.join(apDir, "db-fixture.txt");
  const cleanupOrderLog = path.join(apDir, "cleanup-order.jsonl");
  const runId = `b4-e2e-${framework}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const cleanupCheckScript = path.join(apDir, "check-cleanup-order.mjs");
  fs.writeFileSync(cleanupCheckScript, `
import fs from "node:fs";
const [recordedFile, outFile, runId] = process.argv.slice(2);
function isAliveNonZombie(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { return e?.code === "EPERM"; }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
      const st = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
      if (st === "Z" || st === "X") return false;
    } catch { return false; }
  }
  return true;
}
const exists = fs.existsSync(recordedFile);
const snapshots = exists
  ? fs.readFileSync(recordedFile, "utf8").trim().split("\\n").filter(Boolean).map((l) => JSON.parse(l))
  : [];
// Consume recorded PIDs for this stack so the next cleanup checks only the next stack.
if (exists) { try { fs.unlinkSync(recordedFile); } catch {} }
const appPids = [...new Set(snapshots.map((s) => s.appPid).filter((p) => Number.isInteger(p) && p > 0))];
const holderPids = [...new Set(snapshots.flatMap((s) => s.holderPids || []))];
const bridgePids = [...new Set(snapshots.flatMap((s) => s.bridgePids || []))];
const proxyPids = [...new Set(snapshots.flatMap((s) => s.proxyPids || []))];
const allRecorded = [...new Set([...appPids, ...holderPids, ...bridgePids, ...proxyPids])];
const aliveRecorded = allRecorded.filter((pid) => isAliveNonZombie(pid));
const allObservedAliveAtCapture = snapshots.length > 0 && snapshots.every((s) => s.appAliveAtCapture === true);
const liveBridges = [];
if (process.platform === "linux" && runId) {
  const needle = "B4_E2E_RUN_ID=" + runId;
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || pid === process.ppid) continue;
    let envText = "";
    try { envText = fs.readFileSync("/proc/" + entry + "/environ", "utf8"); } catch { continue; }
    if (!envText.split("\\0").includes(needle)) continue;
    let cmd = "";
    try { cmd = fs.readFileSync("/proc/" + entry + "/cmdline", "utf8"); } catch { continue; }
    if (/autopilot-netns-holder|app\\.sock|proxy\\.sock|AUTOPILOT_ALLOW_HOSTS_JSON|allow-proxy|net\\.connect\\(\\+port/.test(cmd)) {
      if (isAliveNonZombie(pid)) liveBridges.push({ pid, cmd: cmd.replace(/\\0/g, " ").slice(0, 120) });
    }
  }
}
fs.appendFileSync(outFile, JSON.stringify({
  recordedFileExisted: exists,
  snapshotCount: snapshots.length,
  allObservedAliveAtCapture,
  appPids,
  holderPids,
  bridgePids,
  proxyPids,
  aliveRecorded,
  liveBridges,
}) + "\\n");
if (!exists || snapshots.length === 0 || allRecorded.length === 0 || aliveRecorded.length > 0 || liveBridges.length > 0) {
  process.exit(1);
}
`);

  const cfgObj = {
    schema_version: "4.0",
    project: { planning_framework: framework },
    roles: {
      planner: { cli: "opencode", model: "test/model" },
      plan_reviewer: { cli: "opencode", model: "test/model" },
      implementer: { cli: "opencode", model: "test/model" },
      code_reviewer: { cli: "opencode", model: "test/model" },
      verifier: { cli: "opencode", model: "test/model" },
    },
    caps: {
      implementer: { max_turns: 30, max_tokens: 200000, extra_sessions: 1 },
      verifier: {
        max_turns: verifierMaxTurns,
        max_tokens: 150000,
        extra_sessions: extraSessions,
        backstop_raw_tokens: backstopRawTokens,
      },
    },
    retries: {
      implementation: implementationRetries,
      verification: verificationRetries,
    },
    time_limits: {
      retry_wait_seconds: 1,
    },
    tests: {
      gate_commands: ["npm run type-check"],
      gate_network: gateNetwork,
      app_server: {
        start_for: "verifier",
        start_command: `sh -c 'echo start >> "${eventsLog}"; exec "${process.execPath}" "${fakeServer}"'`,
        port: "auto",
        ready_url: "/login",
        ready_timeout_ms: 15000,
        env: { FIXTURE_STATE_FILE: serverStateFile },
        allow_hosts: allowHosts,
        prepare_command: `sh -c 'echo prepare >> "${eventsLog}"; echo "fixture-$(date +%s%N)" > "${dbFixtureFile}"'`,
        cleanup_command: `sh -c '"${process.execPath}" "${cleanupCheckScript}" "${recordedPidsFile}" "${cleanupOrderLog}" "${runId}" && echo cleanup >> "${eventsLog}" && rm -f "${dbFixtureFile}"'`,
        migration_paths: ["src/**"],
      },
    },
    workflow: {
      plan_review: false,
      spec_review: false,
      code_review_per_phase: true,
      final_review: false,
      analysis_after_tasks: false,
    },
  };
  fs.writeFileSync(path.join(apDir, "config.json"), JSON.stringify(fillLayout(cfgObj), null, 2));

  const taskId = framework === "speckit" ? "T001" : "T1.1";
  const taskLine = `- [ ] ${taskId} Verify live DB endpoint in src/lib/app.js; verify: node --test tests/unit/live.test.mjs`;

  if (framework === "speckit") {
    const featureDir = path.join(repo, "specs", "001-b4-reuse");
    fs.mkdirSync(featureDir, { recursive: true });
    fs.writeFileSync(path.join(featureDir, "spec.md"), "# Spec\nLive DB check.\n");
    fs.writeFileSync(path.join(featureDir, "plan.md"), "# Plan\nUpdate src/lib/app.js.\n");
    fs.writeFileSync(path.join(featureDir, "tasks.md"), `# Tasks\n\n## Phase 1: Live app\n\n${taskLine}\n`);
    fs.writeFileSync(path.join(repo, ".specify", "feature.json"), JSON.stringify({ feature_directory: "specs/001-b4-reuse" }, null, 2));
    spawnSync("git", ["add", "-A"], { cwd: repo });
    spawnSync("git", ["commit", "-qm", "seed speckit"], { cwd: repo });
    fs.writeFileSync(path.join(apDir, "state.json"), JSON.stringify({
      mission: "001-b4-reuse",
      framework: "speckit",
      featureDir: "specs/001-b4-reuse",
      phase: "implementing",
      phaseIndex: 0,
      attempt: 1,
    }, null, 2));
    ensureBaseline(repo, "mission-001-b4-reuse");
    ensureBaseline(repo, "mission-001-b4-reuse-phase-0");
  } else {
    const mDir = path.join(apDir, "missions", "001-b4-reuse");
    fs.mkdirSync(mDir, { recursive: true });
    fs.writeFileSync(path.join(mDir, "PLAN.md"), "# Plan\nUpdate src/lib/app.js.\n");
    fs.writeFileSync(path.join(mDir, "TASKS.md"), `# Tasks\n\n## Phase 1 — Live app\n\n${taskLine}\n`);
    fs.writeFileSync(path.join(apDir, "state.json"), JSON.stringify({
      mission: "001-b4-reuse",
      framework: "standalone",
      phase: "implementing",
      phaseIndex: 0,
      attempt: 1,
    }, null, 2));
    ensureBaseline(repo, "mission-001-b4-reuse");
    ensureBaseline(repo, "mission-001-b4-reuse-phase-0");
  }

  return { repo, binDir, eventsLog, serverStateFile, recordedPidsFile, dbFixtureFile, cleanupOrderLog, runId };
}

function assertCleanupOrder(ctx, expectedCount) {
  assert.ok(fs.existsSync(ctx.cleanupOrderLog), `cleanup-order log missing at ${ctx.cleanupOrderLog}`);
  const rows = fs.readFileSync(ctx.cleanupOrderLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(rows.length, expectedCount, JSON.stringify(rows));
  for (const row of rows) {
    assert.equal(row.recordedFileExisted, true, `recorded PID file must exist before cleanup_command runs: ${JSON.stringify(row)}`);
    assert.ok(row.snapshotCount > 0, `at least one live PID snapshot must be recorded: ${JSON.stringify(row)}`);
    assert.equal(row.allObservedAliveAtCapture, true, `app PID must have been observed alive during verifier run: ${JSON.stringify(row)}`);
    assert.ok(row.appPids.length > 0, `app PID must be recorded: ${JSON.stringify(row)}`);
    assert.ok(row.holderPids.length > 0, `holder PID(s) must be recorded: ${JSON.stringify(row)}`);
    assert.ok(row.bridgePids.length > 0, `bridge PID(s) must be recorded: ${JSON.stringify(row)}`);
    assert.ok(row.proxyPids.length > 0, `proxy PID(s) must be recorded: ${JSON.stringify(row)}`);
    assert.deepEqual(row.aliveRecorded, [], `ALL recorded app/holder/bridge/proxy PIDs must be dead/zombie BEFORE cleanup_command runs: ${JSON.stringify(row)}`);
    assert.deepEqual(row.liveBridges, [], `bridge/holder/proxy processes must be dead BEFORE cleanup_command runs: ${JSON.stringify(row)}`);
  }
}

function readEvents(p) {
  return fs.existsSync(p) ? fs.readFileSync(p, "utf8").trim().split("\n").filter(Boolean) : [];
}
function readServerPid(serverStateFile) {
  try { return JSON.parse(fs.readFileSync(serverStateFile, "utf8")).pid; } catch { return null; }
}
function readVerifierRuns(repo) {
  const found = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile() && e.name === "status.json") {
        try {
          const st = JSON.parse(fs.readFileSync(full, "utf8"));
          if (st.role !== "verifier") continue;
          const runDir = path.dirname(full);
          const candidateLogs = ["stdout.log", "events.jsonl", "output.log", "raw.log"]
            .map((n) => path.join(runDir, n))
            .filter((p) => fs.existsSync(p));
          let meta = null;
          for (const lp of candidateLogs) {
            const text = fs.readFileSync(lp, "utf8");
            const m = /B4_META=(\{[^\n\\]*\}|\{.*?\})/g;
            for (const match of text.matchAll(m)) {
              try {
                meta = JSON.parse(match[1].replace(/\\"/g, '"'));
              } catch {}
            }
            if (meta) break;
          }
          if (!meta) continue;
          found.push({
            runDir,
            at: st.startedAt || runDir,
            baseUrl: meta.baseUrl,
            hasRetainedNote: meta.hasRetainedNote,
            idx: meta.idx,
            status: st.status || null,
          });
        } catch {}
      }
    }
  };
  walk(path.join(repo, ".autopilot"));
  return found.sort((a, b) => String(a.runDir).localeCompare(String(b.runDir)));
}
function isAliveNonZombie(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { return e?.code === "EPERM"; }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const st = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
      if (st === "Z" || st === "X") return false;
    } catch { return false; }
  }
  return true;
}

function captureLiveStackPids(ctx) {
  let appPid = null;
  try { appPid = JSON.parse(fs.readFileSync(ctx.serverStateFile, "utf8")).pid; } catch {}
  const holderPids = [];
  const bridgePids = [];
  const proxyPids = [];
  if (process.platform === "linux" && ctx.runId) {
    const needle = `B4_E2E_RUN_ID=${ctx.runId}`;
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (pid === process.pid || pid === process.ppid) continue;
      let envText = "";
      try { envText = fs.readFileSync(`/proc/${entry}/environ`, "utf8"); } catch { continue; }
      if (!envText.split("\0").includes(needle)) continue;
      let cmd = "";
      try { cmd = fs.readFileSync(`/proc/${entry}/cmdline`, "utf8"); } catch { continue; }
      if (!isAliveNonZombie(pid)) continue;
      if (/autopilot-netns-holder/.test(cmd)) holderPids.push(pid);
      else if (/proxy\.sock|AUTOPILOT_ALLOW_HOSTS_JSON|allow-proxy/.test(cmd)) proxyPids.push(pid);
      else if (/app\.sock|net\.connect\(\+port/.test(cmd)) bridgePids.push(pid);
    }
  }
  const snap = {
    appPid,
    appAliveAtCapture: isAliveNonZombie(appPid),
    holderPids,
    bridgePids,
    proxyPids,
  };
  fs.appendFileSync(ctx.recordedPidsFile, JSON.stringify(snap) + "\n");
  return snap;
}

async function runAutopilot(ctx, scenario) {
  writeFakeOpenCode(ctx.binDir, scenario);
  return await new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(here, "autopilot.mjs"), "run"], {
      cwd: ctx.repo,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...withoutOuterGitGuard(process.env),
        PATH: `${ctx.binDir}:${process.env.PATH}`,
        B4_E2E_RUN_ID: ctx.runId,
      },
    });
    let stdout = "";
    let stderr = "";
    let pending = "";
    child.stdout.on("data", (d) => {
      const s = d.toString("utf8");
      stdout += s;
      pending += s;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.includes("[app-server] host-bridge ready:")) {
          try { captureLiveStackPids(ctx); } catch {}
        }
      }
    });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 180000);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

try {
  // 1. Standalone CAPPED -> CAPPED -> PASS in host-bridge mode
  {
    const ctx = setupMissionRepo({ framework: "standalone", extraSessions: 3 });
    const res = await runAutopilot(ctx, [{ mode: "cap" }, { mode: "cap" }, { mode: "pass" }]);
    assert.equal(res.status, 0, `standalone CAPPED->CAPPED->PASS failed:\n${res.stdout}\n${res.stderr}`);
    assert.deepEqual(readEvents(ctx.eventsLog), ["prepare", "start", "cleanup"], res.stdout);
    const runs = readVerifierRuns(ctx.repo);
    assert.equal(runs.length, 3, JSON.stringify(runs));
    assert.ok(runs[0].baseUrl, JSON.stringify(runs));
    assert.equal(runs[1].baseUrl, runs[0].baseUrl, "session 2 must reuse same APP_BASE_URL");
    assert.equal(runs[2].baseUrl, runs[0].baseUrl, "session 3 must reuse same APP_BASE_URL");
    assert.equal(runs[0].hasRetainedNote, false, "first session must NOT claim stack was reused");
    assert.equal(runs[1].hasRetainedNote, true, "second session must get retained continuation note");
    assert.equal(runs[2].hasRetainedNote, true, "third session must get retained continuation note");
    assert.match(res.stdout, /host-bridge ready/);
    assert.match(res.stdout, /reusing healthy verifier stack across verifier retry/);
    const pid = readServerPid(ctx.serverStateFile);
    assert.ok(pid > 0 && !alive(pid), "server must be gone after PASS");
    assertCleanupOrder(ctx, 1);
    console.log("PASS E2E standalone CAPPED -> CAPPED -> PASS (host-bridge, 1 prepare/start/cleanup)");
  }

  // 2. SpecKit CAPPED -> CAPPED -> PASS in host-bridge mode
  {
    const ctx = setupMissionRepo({ framework: "speckit", extraSessions: 3 });
    const res = await runAutopilot(ctx, [{ mode: "cap" }, { mode: "cap" }, { mode: "pass" }]);
    assert.equal(res.status, 0, `speckit CAPPED->CAPPED->PASS failed:\n${res.stdout}\n${res.stderr}`);
    assert.deepEqual(readEvents(ctx.eventsLog), ["prepare", "start", "cleanup"], res.stdout);
    const runs = readVerifierRuns(ctx.repo);
    assert.equal(runs.length, 3, JSON.stringify(runs));
    assert.equal(runs[1].baseUrl, runs[0].baseUrl);
    assert.equal(runs[2].baseUrl, runs[0].baseUrl);
    assert.equal(runs[0].hasRetainedNote, false);
    assert.equal(runs[1].hasRetainedNote, true);
    assert.equal(runs[2].hasRetainedNote, true);
    assert.match(res.stdout, /host-bridge ready/);
    const pid = readServerPid(ctx.serverStateFile);
    assert.ok(pid > 0 && !alive(pid));
    assertCleanupOrder(ctx, 1);
    console.log("PASS E2E speckit CAPPED -> CAPPED -> PASS (host-bridge, 1 prepare/start/cleanup)");
  }

  // 3. Exhausted cap releases cleanly (extraSessions=1: cap #1 reuses, cap #2 escalates & cleans up)
  {
    const ctx = setupMissionRepo({ framework: "standalone", extraSessions: 1 });
    const res = await runAutopilot(ctx, [{ mode: "cap" }, { mode: "cap" }]);
    assert.notEqual(res.status, 0, "exhausted cap must escalate");
    assert.match(res.stderr + res.stdout, /did not converge/);
    assert.deepEqual(readEvents(ctx.eventsLog), ["prepare", "start", "cleanup"]);
    const runs = readVerifierRuns(ctx.repo);
    assert.equal(runs.length, 2, JSON.stringify(runs));
    assert.equal(runs[1].baseUrl, runs[0].baseUrl);
    const pid = readServerPid(ctx.serverStateFile);
    assert.ok(pid > 0 && !alive(pid));
    assertCleanupOrder(ctx, 1);
    console.log("PASS E2E standalone exhausted cap releases cleanly");
  }

  // 4. Backstop: 1st firing reuses stack; 2nd consecutive firing escalates and cleans up
  {
    const ctx = setupMissionRepo({ framework: "standalone", extraSessions: 3, verifierMaxTurns: 30, backstopRawTokens: 200000 });
    const res = await runAutopilot(ctx, [{ mode: "backstop", turnTokens: 80000, turns: 20 }, { mode: "backstop", turnTokens: 80000, turns: 20 }]);
    assert.notEqual(res.status, 0, "two consecutive backstops must escalate");
    assert.match(res.stderr + res.stdout, /cumulative backstop twice in a row/);
    assert.deepEqual(readEvents(ctx.eventsLog), ["prepare", "start", "cleanup"]);
    const runs = readVerifierRuns(ctx.repo);
    assert.equal(runs.length, 2, JSON.stringify(runs));
    assert.equal(runs[1].baseUrl, runs[0].baseUrl);
    const pid = readServerPid(ctx.serverStateFile);
    assert.ok(pid > 0 && !alive(pid));
    assertCleanupOrder(ctx, 1);
    console.log("PASS E2E standalone consecutive backstop reuses once then escalates and cleans up");
  }

  // 5. Terminal FAIL releases cleanly (no retention across implementer retry)
  {
    const ctx = setupMissionRepo({ framework: "standalone", extraSessions: 3, implementationRetries: 2, verificationRetries: 2 });
    const res = await runAutopilot(ctx, [{ mode: "fail" }, { mode: "pass" }]);
    assert.equal(res.status, 0, `standalone FAIL->PASS failed:\n${res.stdout}\n${res.stderr}`);
    assert.deepEqual(readEvents(ctx.eventsLog), ["prepare", "start", "cleanup", "prepare", "start", "cleanup"]);
    const runs = readVerifierRuns(ctx.repo);
    assert.equal(runs.length, 2, JSON.stringify(runs));
    assert.equal(runs[1].hasRetainedNote, false, "FAIL must NOT retain stack across implementer retry");
    const pid = readServerPid(ctx.serverStateFile);
    assert.ok(pid > 0 && !alive(pid));
    assertCleanupOrder(ctx, 2);
    console.log("PASS E2E standalone FAIL releases cleanly before retry");
  }

  // 6. SIGTERM during verifier releases app + bridges + runs cleanup_command
  {
    const ctx = setupMissionRepo({ framework: "standalone", extraSessions: 3 });
    writeFakeOpenCode(ctx.binDir, [{ mode: "hang" }]);
    const child = spawn(process.execPath, [path.join(here, "autopilot.mjs"), "run"], {
      cwd: ctx.repo,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...withoutOuterGitGuard(process.env),
        PATH: `${ctx.binDir}:${process.env.PATH}`,
        B4_E2E_RUN_ID: ctx.runId,
      },
    });
    let out = "";
    let pending = "";
    child.stdout.on("data", (d) => {
      const s = d.toString("utf8");
      out += s;
      pending += s;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) {
        if (line.includes("[app-server] host-bridge ready:")) {
          try { captureLiveStackPids(ctx); } catch {}
        }
      }
    });
    child.stderr.on("data", (d) => { out += d.toString("utf8"); });
    for (let i = 0; i < 300 && !fs.existsSync(ctx.recordedPidsFile); i++) await sleep(100);
    // Give verifier a moment to actually start inside the orchestrator.
    await sleep(1200);
    assert.ok(fs.existsSync(ctx.recordedPidsFile), `live PIDs must be captured before SIGTERM:\n${out}`);
    const pid = readServerPid(ctx.serverStateFile);
    assert.ok(pid > 0 && alive(pid), `server must be alive during hung verifier:\n${out}`);
    child.kill("SIGTERM");
    await new Promise((r) => child.on("close", r));
    await sleep(500);
    assert.equal(alive(pid), false, "server must be gone after SIGTERM");
    assert.deepEqual(readEvents(ctx.eventsLog), ["prepare", "start", "cleanup"], `cleanup must run on SIGTERM:\n${out}`);
    assertCleanupOrder(ctx, 1);
    console.log("PASS E2E standalone SIGTERM releases app + bridges + cleanup");
  }

  // 7. Cold process resume starts fresh (prepare/start/cleanup)
  {
    const ctx = setupMissionRepo({ framework: "standalone", extraSessions: 1 });
    const r1 = await runAutopilot(ctx, [{ mode: "cap" }, { mode: "cap" }]);
    assert.notEqual(r1.status, 0);
    assert.deepEqual(readEvents(ctx.eventsLog), ["prepare", "start", "cleanup"]);
    // Simulate operator resetting continuation and resuming in a fresh process.
    const statePath = path.join(ctx.repo, ".autopilot", "state.json");
    const st = JSON.parse(fs.readFileSync(statePath, "utf8"));
    st.phase = "implementing";
    delete st.step;
    delete st.continuationBudgets;
    fs.writeFileSync(statePath, JSON.stringify(st, null, 2));
    const r2 = await runAutopilot(ctx, [{ mode: "pass" }]);
    assert.equal(r2.status, 0, `cold resume failed:\n${r2.stdout}\n${r2.stderr}`);
    assert.deepEqual(readEvents(ctx.eventsLog), ["prepare", "start", "cleanup", "prepare", "start", "cleanup"]);
    const runs = readVerifierRuns(ctx.repo);
    assert.equal(runs[runs.length - 1].hasRetainedNote, false, "cold resume must start fresh without retained note");
    assertCleanupOrder(ctx, 2);
    console.log("PASS E2E cold process resume recovers cleanly and starts fresh");
  }
} finally {
  for (const dir of cleanups) {
    try { cleanup(dir); } catch { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  }
}
