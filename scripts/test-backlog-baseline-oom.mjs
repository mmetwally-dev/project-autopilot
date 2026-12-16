#!/usr/bin/env node
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { classifyBaselineRun, detectInfraFailure } from "./baseline-check.mjs";
import { classifyRedGate } from "./red-gate-classifier.mjs";
import { gateCommandLines } from "./gate-command-report.mjs";
import { raiseChildOomScore } from "./oom-score.mjs";
import { renderWatchReport, readSystemdUnitResult } from "./run-history.mjs";
import { buildReportModel, renderCurrentRun, renderReport } from "./watch-report.mjs";

const require = createRequire(import.meta.url);
const { runDetached } = require("../bin/ap.cjs");

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const FAKE_SERVER = path.join(here, "test-fixtures", "fake-app-server.mjs");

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

const tmpDirs = [];
function makeTempDir(prefix = "ap-oom-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function initGitRepo(dir) {
  spawnSync("git", ["init", "-q"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "app.mjs"), "export const ok = true;\n");
  spawnSync("git", ["add", "app.mjs"], { cwd: dir });
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

try {
  // ── (a) Baseline does NOT start app-server; stops it if already up; later stages start lazily ──
  await test("baseline skips app-server, stops already-running app-server, and later gate/verifier start it lazily", async () => {
    const repo = makeTempDir("ap-oom-parta-");
    initGitRepo(repo);
    const work = makeTempDir("ap-oom-work-");
    const serverStateFile = path.join(work, "server-state.json");
    const reqLogFile = path.join(work, "server-reqs.log");
    const driverFile = path.join(repo, ".tmp-parta-driver.mjs");
    const autopilotUrl = pathToFileURL(path.join(here, "autopilot.mjs")).href;

    const mission = "001-parta";
    const missionDir = path.join(repo, ".autopilot", "missions", mission);
    fs.mkdirSync(missionDir, { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".autopilot", "config.json"),
      JSON.stringify({ schema_version: "4.0", project: { planning_framework: "standalone" } })
    );

    fs.writeFileSync(driverFile, `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import {
        runMissionBaselineCheck,
        gatesForTests,
        relayVerifierWithAppForTests,
        phaseAppForTests,
      } from ${JSON.stringify(autopilotUrl)};

      const serverStateFile = ${JSON.stringify(serverStateFile)};
      const reqLogFile = ${JSON.stringify(reqLogFile)};
      const cfg = {
        gates: {
          baseline_check: true,
          network_isolation: false,
          commands: [
            "node -e \\"if (process.env.APP_BASE_URL) process.exit(2);\\""
          ],
          app_server: {
            start_command: "node " + ${JSON.stringify(FAKE_SERVER)},
            port: "auto",
            ready_url: "/ready",
            warmup_urls: ["/warm"],
            ready_timeout_ms: 15000,
            env: {
              FIXTURE_STATE_FILE: serverStateFile,
              FIXTURE_REQUEST_LOG: reqLogFile,
            },
          },
        },
        policy: { failure_budgets: { infrastructureRetryBudget: 2 } },
      };

      const alive = (pid) => {
        try {
          if (process.platform === "linux") {
            const st = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
            const state = st.slice(st.lastIndexOf(")") + 1).trim().split(/\\s+/)[0];
            if (state === "Z") return false;
          }
          process.kill(pid, 0);
          return true;
        } catch { return false; }
      };

      // 1. Pre-planning baseline check: app server must NOT start
      const sPrePlan = {
        mission: ${JSON.stringify(mission)},
        missionDir: ${JSON.stringify(missionDir)},
        phase: "planning",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };
      const r1 = await runMissionBaselineCheck(cfg, sPrePlan, {
        resumePhase: "planning",
        site: "pre_planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
      });
      assert.equal(r1.ok, true, "pre-planning baseline must pass");
      assert.equal(fs.existsSync(serverStateFile), false, "app-server must NOT start during baseline");
      assert.equal(phaseAppForTests(), null, "phaseApp remains null after baseline");

      // 2. Later stage (phase gate + verifier) starts app-server lazily and keeps it for verifier
      const g = await gatesForTests(
        { ...cfg, gates: { ...cfg.gates, commands: ["node -e \\"if (!process.env.APP_BASE_URL) process.exit(3);\\""] } },
        { phaseIndex: 0 },
        { keepForVerifier: true }
      );
      assert.equal(g.ok, true, "phase gate saw APP_BASE_URL");
      assert.equal(fs.existsSync(serverStateFile), true, "phase gate started app-server lazily");
      const keptSession = phaseAppForTests();
      assert.ok(keptSession && keptSession.port > 0, "phaseApp is retained for verifier");
      const startedPid = JSON.parse(fs.readFileSync(serverStateFile, "utf8")).pid;
      assert.equal(alive(startedPid), true, "app-server process is alive for verifier");

      // 3. If app-server is already up before baseline, baseline stops it and does not restart it
      fs.unlinkSync(serverStateFile);
      const sPreImpl = {
        mission: ${JSON.stringify(mission)},
        missionDir: ${JSON.stringify(missionDir)},
        phase: "tasks_ready",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };
      const r2 = await runMissionBaselineCheck(cfg, sPreImpl, {
        resumePhase: "tasks_ready",
        site: "pre_implementation",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
      });
      assert.equal(r2.ok, true, "pre-implementation baseline must pass");
      assert.equal(phaseAppForTests(), null, "baseline stopped the previously running phaseApp");
      for (let i = 0; i < 40 && alive(startedPid); i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(alive(startedPid), false, "prior app-server process was stopped before baseline");
      assert.equal(fs.existsSync(serverStateFile), false, "baseline did not start a new app-server");

      // 4. Verifier lazily starts app-server when none is up (e.g. reused gate) and releases it afterwards
      let verifierSawUrl = false;
      await relayVerifierWithAppForTests("verify phase", cfg, { phaseIndex: 0 }, {}, async (_role, task) => {
        verifierSawUrl = /APP_BASE_URL=http:\\/\\/127\\.0\\.0\\.1:\\d+/.test(task);
        return { ok: true, review: { decision: "PASS", findings: [] } };
      });
      assert.equal(verifierSawUrl, true, "verifier received APP_BASE_URL from lazily started app-server");
      assert.equal(phaseAppForTests(), null, "verifier released app-server after finishing");
    `);

    const run = spawnSync(process.execPath, [driverFile, "--repo", repo], {
      cwd: repo,
      encoding: "utf8",
      timeout: 45000,
    });
    assert.equal(run.status, 0, `driver failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
  });

  await test("both standalone and SpecKit loops run baseline check before phase gates/app-server", () => {
    const src = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
    const prePlanIdx = src.indexOf('await runMissionBaselineCheck(c,s,{resumePhase:"planning"});');
    assert.ok(prePlanIdx > 0, "shared pre-planning baseline check exists");

    const standaloneFnIdx = src.indexOf("async function runStandaloneImplementation(");
    const speckitFnIdx = src.indexOf("async function runImplementation(");
    assert.ok(standaloneFnIdx > 0 && speckitFnIdx > standaloneFnIdx);

    const standaloneSlice = src.slice(standaloneFnIdx, speckitFnIdx);
    const speckitSlice = src.slice(speckitFnIdx);

    const stBase = standaloneSlice.indexOf('await runMissionBaselineCheck(c,s,{resumePhase:"tasks_ready",site:"pre_implementation"});');
    const stGate = standaloneSlice.indexOf("gatesSkippingDocsOnly(");
    const stVer = standaloneSlice.indexOf("relayVerifierWithApp(");
    assert.ok(stBase > 0 && stGate > stBase && stVer > stGate, "standalone: baseline before gate/verifier");

    const skBase = speckitSlice.indexOf('await runMissionBaselineCheck(c,s,{resumePhase:"tasks_ready",site:"pre_implementation"});');
    const skGate = speckitSlice.indexOf("gatesSkippingDocsOnly(");
    const skVer = speckitSlice.indexOf("relayVerifierWithApp(");
    assert.ok(skBase > 0 && skGate > skBase && skVer > skGate, "speckit: baseline before gate/verifier");
  });

  // ── (b) detach OOM options + child oom_score_adj + SIGKILL/137 classification ──
  await test("detach systemd-run command carries OOMPolicy=continue, OOMScoreAdjust, and unit env", () => {
    const repo = makeTempDir("ap-oom-detach-");
    fs.mkdirSync(path.join(repo, ".autopilot"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify({ mission: "013-acme-app" }));
    const calls = [];
    const spawner = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { pid: 101, unref() {} }; };
    const spawnSyncFn = (cmd, args) => {
      if (cmd === "systemctl" && Array.isArray(args) && args.includes("is-active")) return { status: 3 };
      return { status: 0 };
    };
    const origLog = console.log;
    console.log = () => {};
    try {
      const codeNew = runDetached(["--detach", "new-mission", "--repo", repo], { spawner, spawnSync: spawnSyncFn, useSystemd: true });
      const codeRes = runDetached(["--detach", "--repo", repo], { spawner, spawnSync: spawnSyncFn, useSystemd: true });
      assert.equal(codeNew, 0);
      assert.equal(codeRes, 0);
    } finally {
      console.log = origLog;
    }
    assert.equal(calls.length, 2);
    for (const c of calls) {
      assert.equal(c.cmd, "systemd-run");
      assert.ok(c.args.includes("OOMPolicy=continue"), `missing OOMPolicy=continue in ${JSON.stringify(c.args)}`);
      const oomAdj = c.args.find((a) => String(a).startsWith("OOMScoreAdjust="));
      assert.ok(oomAdj, `missing OOMScoreAdjust= in ${JSON.stringify(c.args)}`);
      const adjVal = Number(oomAdj.split("=")[1]);
      assert.ok(Number.isFinite(adjVal) && adjVal <= 0, `OOMScoreAdjust must be <= 0, got ${oomAdj}`);
      assert.ok(c.args.includes("--setenv=AUTOPILOT_DETACHED_UNIT"), "forwards unit name to child");
    }
    assert.equal(process.env.AUTOPILOT_DETACHED_UNIT, undefined, "unit env not leaked to parent");
  });

  if (process.platform === "linux") {
    await test("raiseChildOomScore keeps child oom_score_adj >= orchestrator score", async () => {
      const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "ignore" });
      try {
        const selfScore = Number.parseInt(fs.readFileSync("/proc/self/oom_score_adj", "utf8").trim(), 10);
        const adjusted = raiseChildOomScore(child.pid);
        const childScore = Number.parseInt(fs.readFileSync(`/proc/${child.pid}/oom_score_adj`, "utf8").trim(), 10);
        assert.ok(childScore >= selfScore, `expected child (${childScore}) >= self (${selfScore})`);
        if (selfScore < 1000) {
          assert.equal(adjusted, true);
          assert.ok(childScore > selfScore, `expected child (${childScore}) > self (${selfScore})`);
        }
      } finally {
        try { child.kill("SIGKILL"); } catch {}
        await new Promise((r) => child.on("close", r));
      }
    });
  }

  await test("gate child killed with SIGKILL or exit 137 is classified as 'out of memory (killed)' infra failure", async () => {
    // Unit checks
    const sigkillInfra = detectInfraFailure({ command: "npm test", ok: false, exitCode: null, signal: "SIGKILL", tail: "" });
    assert.equal(sigkillInfra.infra, true);
    assert.equal(sigkillInfra.infraReason, "out of memory (killed)");

    const timeoutKill = detectInfraFailure({ command: "npm test", ok: false, exitCode: null, signal: "SIGKILL", timedOut: true, timeoutMs: 120000, tail: "" });
    assert.equal(timeoutKill.infra, true);
    assert.equal(timeoutKill.infraReason, "timed out after 2 min");

    const redGateSigkill = classifyRedGate({
      gate: {
        ok: false,
        command: "npm test",
        results: [{ command: "npm test", ok: false, exitCode: null, signal: "SIGKILL", tail: "" }],
      },
    });
    assert.equal(redGateSigkill.classification, "BLOCKING");
    assert.equal(redGateSigkill.infrastructure, true);
    assert.equal(redGateSigkill.reason, "out of memory (killed)");

    const redGate137 = classifyRedGate({
      gate: {
        ok: false,
        command: "npx vitest run",
        results: [{ command: "npx vitest run", ok: false, exitCode: 137, tail: "" }],
      },
    });
    assert.equal(redGate137.classification, "BLOCKING");
    assert.equal(redGate137.infrastructure, true);
    assert.equal(redGate137.reason, "out of memory (killed)");

    assert.ok(
      gateCommandLines(["npm test"], [{ command: "npm test", ok: false, exitCode: null, signal: "SIGKILL", tail: "" }])[0].includes("out of memory (killed)")
    );

    // End-to-end real gate + baseline child sending SIGKILL to itself
    const repo = makeTempDir("ap-oom-sigkill-");
    initGitRepo(repo);
    const mission = "001-sigkill";
    fs.mkdirSync(path.join(repo, ".autopilot", "missions", mission), { recursive: true });
    fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify({ schema_version: "4.0" }));
    const driverFile = path.join(repo, ".tmp-sigkill-driver.mjs");
    const autopilotUrl = pathToFileURL(path.join(here, "autopilot.mjs")).href;
    const redGateUrl = pathToFileURL(path.join(here, "red-gate-classifier.mjs")).href;
    const baselineUrl = pathToFileURL(path.join(here, "baseline-check.mjs")).href;

    fs.writeFileSync(driverFile, `
      import assert from "node:assert/strict";
      import { gatesForTests, runMissionBaselineCheck } from ${JSON.stringify(autopilotUrl)};
      import { classifyRedGate } from ${JSON.stringify(redGateUrl)};
      import { classifyBaselineRun } from ${JSON.stringify(baselineUrl)};

      const killCmd = process.execPath + " -e \\"process.kill(process.pid, 'SIGKILL')\\"";
      const cfg = { gates: { network_isolation: false, baseline_check: true, commands: [killCmd] } };
      const s = { mission: ${JSON.stringify(mission)}, phaseIndex: 0 };

      const g = await gatesForTests(cfg, s);
      assert.equal(g.ok, false);
      const clsGate = classifyRedGate({ gate: g });
      assert.equal(clsGate.classification, "BLOCKING");
      assert.equal(clsGate.infrastructure, true);
      assert.equal(clsGate.reason, "out of memory (killed)");

      const clsBase = classifyBaselineRun({ entries: [{ kind: "gate", command: killCmd }], results: g.results });
      assert.equal(clsBase.hasInfraFailure, true);
      assert.equal(clsBase.results[0].infraReason, "out of memory (killed)");

      let stopMsg = "";
      const bRes = await runMissionBaselineCheck(cfg, {
        mission: ${JSON.stringify(mission)},
        phase: "planning",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      }, {
        resumePhase: "planning",
        stage: null,
        saveStateFn: () => {},
        refreshFn: () => {},
        failFn: (m) => { stopMsg = m; },
      });
      assert.equal(bRes.ok, false);
      assert.equal(bRes.classified.hasInfraFailure, true);
      assert.equal(bRes.classified.results[0].infraReason, "out of memory (killed)");
      assert.ok(stopMsg.includes("out of memory (killed)"), stopMsg);
    `);

    const run = spawnSync(process.execPath, [driverFile, "--repo", repo], {
      cwd: repo,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(run.status, 0, `sigkill driver failed:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`);
  });

  // ── (c) Dead pid / died orchestrator -> INTERRUPTED with unit reason, never RUNNING/(alive) ──
  await test("readSystemdUnitResult parses Result=oom-kill and ignores success", () => {
    const oom = readSystemdUnitResult("ap-acme-013", {
      spawnSyncFn: (cmd, args) => {
        assert.equal(cmd, "systemctl");
        assert.deepEqual(args, ["--user", "show", "ap-acme-013", "-p", "Result"]);
        return { status: 0, stdout: "Result=oom-kill\n" };
      },
    });
    assert.equal(oom, "oom-kill");

    const ok = readSystemdUnitResult("ap-acme-013", {
      spawnSyncFn: () => ({ status: 0, stdout: "Result=success\n" }),
    });
    assert.equal(ok, null);
  });

  await test("WATCH-REPORT shows INTERRUPTED with oom-kill and never RUNNING/(alive) when orchestrator died", () => {
    const repo = makeTempDir("ap-oom-watch-");
    const mission = "013-acme-app";
    const missionDir = path.join(repo, ".autopilot", "missions", mission);
    fs.mkdirSync(missionDir, { recursive: true });
    const deadPid = 208969;

    fs.writeFileSync(
      path.join(repo, ".autopilot", "state.json"),
      JSON.stringify({
        mission,
        phase: "baseline_check",
        step: "baseline_check",
        detachedUnit: "ap-acme-013",
        baselineCheck: { status: "running" },
      })
    );
    fs.writeFileSync(
      path.join(repo, ".autopilot", "owner.pid"),
      JSON.stringify({ pid: deadPid, platform: process.platform, unit: "ap-acme-013" })
    );
    fs.writeFileSync(
      path.join(missionDir, "watch-events.jsonl"),
      [
        JSON.stringify({ type: "baseline_start", pid: deadPid, at: "2026-12-13T10:00:00Z", entries: [{ index: 0, kind: "gate", command: "npx vitest run" }] }),
        JSON.stringify({ type: "baseline_progress", index: 0, status: "running", command: "npx vitest run", startedAt: "2026-12-13T10:00:01Z", at: "2026-12-13T10:00:01Z" }),
      ].join("\n") + "\n"
    );

    const report = renderWatchReport(repo, mission, {
      now: "2026-12-13T10:25:00Z",
      isOwnerAlive: () => false,
      isAlive: () => false,
      readUnitResult: (u) => (u === "ap-acme-013" ? "oom-kill" : null),
    });

    const statusLine = report.split("\n").find((l) => l.startsWith("Status:"));
    assert.ok(statusLine && statusLine.includes("INTERRUPTED") && statusLine.includes("oom-kill"), `bad status line: ${statusLine}`);
    assert.ok(!statusLine.includes("RUNNING"), `status must not say RUNNING: ${statusLine}`);
    assert.ok(!report.includes("(alive)"), "report must not print (alive) for dead pid");
    assert.ok(!report.includes("=== CURRENT RUN ==="), "dead orchestrator has no CURRENT RUN");
    assert.ok(report.includes("BASELINE CHECK STAGE") && report.includes("INTERRUPTED"), "baseline stage shows INTERRUPTED");

    // Also when owner.pid is absent and a run has a dead pid
    fs.unlinkSync(path.join(repo, ".autopilot", "owner.pid"));
    const runDir = path.join(missionDir, "runs", "01-implementer-aaaaaaaa");
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(repo, ".autopilot", "state.json"),
      JSON.stringify({ mission, phase: "implementing", step: "implement", phaseIndex: 0, attempt: 1 })
    );
    fs.writeFileSync(
      path.join(runDir, "status.json"),
      JSON.stringify({ id: "aaaaaaaa", role: "implementer", status: "running", pid: deadPid, phase: 1, attempt: 1, started_at: "2026-12-13T10:00:00Z" })
    );
    const reportNoOwner = renderWatchReport(repo, mission, {
      now: "2026-12-13T10:25:00Z",
      isAlive: () => false,
    });
    const statusLine2 = reportNoOwner.split("\n").find((l) => l.startsWith("Status:"));
    assert.ok(statusLine2 && statusLine2.includes("INTERRUPTED") && !statusLine2.includes("RUNNING"), `no-owner status line: ${statusLine2}`);
    assert.ok(!reportNoOwner.includes("(alive)"), "no-owner report must not print (alive)");

    // Direct renderCurrentRun with a dead pid never prints "(alive)" or "RUNNING"
    const direct = renderCurrentRun({
      stage: "BASELINE CHECK",
      isAlive: () => false,
      current: { kind: "baseline", checkNumber: 1, checkTotal: 1, checkKind: "gate", command: "npx vitest run", pid: deadPid, pidAlive: false, startedAt: "2026-12-13T10:00:00Z" },
      now: "2026-12-13T10:25:00Z",
    });
    assert.ok(!direct.includes("(alive)") && !direct.includes("RUNNING") && direct.includes("INTERRUPTED"), direct);

    // Pure buildReportModel + renderReport with dead pid also shows INTERRUPTED
    const model = buildReportModel({
      state: { mission, phase: "baseline_check", step: "baseline_check", baselineCheck: { status: "running" } },
      events: [{ type: "baseline_start", pid: deadPid, at: "2026-12-13T10:00:00Z", entries: [{ index: 0, kind: "gate", command: "npx vitest run" }] }],
      isAlive: () => false,
      interruptedReason: "oom-kill",
      now: "2026-12-13T10:25:00Z",
    });
    const rendered = renderReport(model);
    assert.ok(rendered.includes("Status:  INTERRUPTED (oom-kill)") && !rendered.includes("(alive)"), rendered);
  });
} finally {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
