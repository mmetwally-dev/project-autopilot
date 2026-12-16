#!/usr/bin/env node
// Backlog #5:
// (a) Non-test gate commands (type-check, lint, build, etc.) run only when the
//     gate's app-server is not running and after its generated artifact dirs
//     (`.next/dev/types`, etc.) are cleaned, while test commands needing the
//     app-server still get APP_BASE_URL/PORT.
// (b) When a gate-fix run makes no file changes, re-run ONLY the failed gate
//     command(s) once (with app-server stopped and artifacts cleaned):
//     - If they pass: log environmental pass, spend no failure budget, and
//       continue to full confirmation / verification (both standalone & SpecKit).
//     - If they still fail: escalate GATE_NO_PROGRESS (no_file_changes) as today.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { gateCommandUsesAppServer, isNonTestEnvironmentalGateCommand } from "./autopilot.mjs";
import {
  createCheckpoint,
  deltaDigest,
  CHECKPOINT_STATE_KEY,
} from "./phase-stage-checkpoint.mjs";
import { ensureBaseline, sanitizeKeySegment, scopedDelta } from "./implementation-baseline.mjs";
import { recordPendingConfirmation } from "./related-gate.mjs";
import * as standalone from "../adapters/standalone.mjs";
import * as speckit from "../adapters/speckit.mjs";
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

const here = path.dirname(fileURLToPath(import.meta.url));
const autopilotUrl = pathToFileURL(path.join(here, "autopilot.mjs")).href;

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log(`PASS ${name}`);
    return true;
  }
  failed += 1;
  console.error(`FAIL ${name}${detail !== undefined ? ` :: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  return false;
}

function git(cwd, args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return res.stdout;
}

function commitFiles(repo, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "commit fixture files"]);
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

// ── 1. Unit checks for gateCommandUsesAppServer ───────────────────────────────
{
  const mixed = ["npx vitest run", "npm run type-check", "npm run lint", "npm run build", "npm run check:docs"];
  check("unit: vitest uses app-server", gateCommandUsesAppServer("npx vitest run", mixed) === true);
  check("unit: npm test uses app-server", gateCommandUsesAppServer("npm test", mixed) === true);
  check("unit: npm run type-check does not use app-server", gateCommandUsesAppServer("npm run type-check", mixed) === false);
  check("unit: npx tsc --noEmit does not use app-server", gateCommandUsesAppServer("npx tsc --noEmit", mixed) === false);
  check("unit: npm run lint does not use app-server", gateCommandUsesAppServer("npm run lint", mixed) === false);
  check("unit: npm run build does not use app-server", gateCommandUsesAppServer("npm run build", mixed) === false);
  check("unit: custom non-test check alongside test does not use app-server", gateCommandUsesAppServer("npm run check:docs", mixed) === false);
  check("unit: APP_BASE_URL probe uses app-server", gateCommandUsesAppServer('node -e "fetch(process.env.APP_BASE_URL)"', mixed) === true);
  check("unit: standalone probe command (no explicit test cmd) keeps app-server", gateCommandUsesAppServer("exit 1", ["exit 1"]) === true);
  check("unit: env recheck allows type-check/lint/build/other non-test",
    isNonTestEnvironmentalGateCommand("npm run type-check", mixed, true) === true &&
    isNonTestEnvironmentalGateCommand("npx tsc --noEmit", mixed, true) === true &&
    isNonTestEnvironmentalGateCommand("npm run lint", mixed, true) === true &&
    isNonTestEnvironmentalGateCommand("npm run build", mixed, true) === true &&
    isNonTestEnvironmentalGateCommand("npm run check:docs", mixed, true) === true &&
    isNonTestEnvironmentalGateCommand("npm run check:docs", ["npm run check:docs"], false) === true);
  check("unit: env recheck rejects test/e2e/app-server commands",
    isNonTestEnvironmentalGateCommand("npx vitest run", mixed, true) === false &&
    isNonTestEnvironmentalGateCommand("npm test", mixed, true) === false &&
    isNonTestEnvironmentalGateCommand("node scripts/test-all.mjs", ["node scripts/test-all.mjs"], false) === false &&
    isNonTestEnvironmentalGateCommand("npx playwright test", mixed, true) === false &&
    isNonTestEnvironmentalGateCommand('node -e "fetch(process.env.APP_BASE_URL)"', mixed, true) === false &&
    isNonTestEnvironmentalGateCommand("app_server.start_command", mixed, true) === false &&
    isNonTestEnvironmentalGateCommand("exit 1", ["exit 1"], true) === false);
}

// ── 2. Part (a): Fake app-server writing broken TS into tsconfig-included dir ─
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ap-b5-race-"));
  try {
    const setupGateRepo = (name) => {
      const repo = path.join(tmpRoot, name);
      fs.mkdirSync(repo, { recursive: true });
      git(repo, ["init", "-q"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      git(repo, ["config", "user.name", "Test"]);
      commitFiles(repo, {
        "package.json": JSON.stringify({
          name: "next-fixture",
          private: true,
          scripts: {
            "type-check": "node scripts/type-check.mjs",
            lint: "node scripts/lint.mjs",
            build: "node scripts/build.mjs",
          },
        }, null, 2) + "\n",
        "apps/web/tsconfig.json": JSON.stringify({
          include: ["src/**/*.ts", ".next/dev/types/**/*.ts"],
        }, null, 2) + "\n",
        "apps/web/src/ok.ts": "export const ok = true;\n",
        "scripts/fake-next-dev.mjs": [
          `import fs from "node:fs";`,
          `import http from "node:http";`,
          `import path from "node:path";`,
          `const port = Number(process.env.PORT);`,
          `const typesDir = path.join(process.cwd(), ".next", "dev", "types");`,
          `const validatorPath = path.join(typesDir, "validator.ts");`,
          `const logFile = process.env.FAKE_SERVER_LOG;`,
          `const writeBroken = () => {`,
          `  fs.mkdirSync(typesDir, { recursive: true });`,
          `  fs.writeFileSync(validatorPath, "export const broken = ; // TS1128 TS1003\\n");`,
          `};`,
          `writeBroken();`,
          `const iv = setInterval(writeBroken, 40);`,
          `if (logFile) fs.appendFileSync(logFile, JSON.stringify({ event: "start", pid: process.pid, port }) + "\\n");`,
          `const srv = http.createServer((req, res) => {`,
          `  if (req.url === "/ready" || req.url === "/hello") { res.writeHead(200); res.end("ok"); return; }`,
          `  res.writeHead(404); res.end("nope");`,
          `});`,
          `srv.listen(port, "127.0.0.1");`,
          `const shutdown = () => { clearInterval(iv); srv.close(() => process.exit(0)); };`,
          `process.on("SIGTERM", shutdown);`,
          `process.on("SIGINT", shutdown);`,
        ].join("\n") + "\n",
        "scripts/test-all.mjs": [
          `import fs from "node:fs";`,
          `const logFile = process.env.FAKE_STEP_LOG;`,
          `const url = process.env.APP_BASE_URL;`,
          `const port = process.env.PORT;`,
          `if (!url || !port) { console.error("missing APP_BASE_URL/PORT"); process.exit(1); }`,
          `const res = await fetch(url + "/hello");`,
          `if (res.status !== 200) { console.error("bad status", res.status); process.exit(1); }`,
          `if (logFile) fs.appendFileSync(logFile, JSON.stringify({ step: "test", hasAppUrl: true, port, brokenPresent: fs.existsSync("apps/web/.next/dev/types/validator.ts") }) + "\\n");`,
          `console.log(" Test Files  1 passed (1)\\n Tests  1 passed (1)");`,
        ].join("\n") + "\n",
        "scripts/type-check.mjs": [
          `import fs from "node:fs";`,
          `import path from "node:path";`,
          `const logFile = process.env.FAKE_STEP_LOG;`,
          `const tsconfig = JSON.parse(fs.readFileSync("apps/web/tsconfig.json", "utf8"));`,
          `const includesDevTypes = Array.isArray(tsconfig.include) && tsconfig.include.some((p) => p.includes(".next/dev/types"));`,
          `const brokenFile = path.join("apps", "web", ".next", "dev", "types", "validator.ts");`,
          `const hasAppEnv = Boolean(process.env.APP_BASE_URL || process.env.PORT);`,
          `const brokenExists = includesDevTypes && fs.existsSync(brokenFile);`,
          `if (logFile) fs.appendFileSync(logFile, JSON.stringify({ step: "type-check", hasAppEnv, brokenExists }) + "\\n");`,
          `if (brokenExists) {`,
          `  console.error("apps/web/.next/dev/types/validator.ts(1,21): error TS1128: Declaration or statement expected.");`,
          `  process.exit(2);`,
          `}`,
          `if (hasAppEnv) {`,
          `  console.error("expected APP_BASE_URL/PORT not to be set for type-check");`,
          `  process.exit(3);`,
          `}`,
          `console.log("type-check ok");`,
        ].join("\n") + "\n",
        "scripts/lint.mjs": [
          `import fs from "node:fs";`,
          `const logFile = process.env.FAKE_STEP_LOG;`,
          `if (logFile) fs.appendFileSync(logFile, JSON.stringify({ step: "lint", hasAppEnv: Boolean(process.env.APP_BASE_URL), brokenExists: fs.existsSync("apps/web/.next/dev/types/validator.ts") }) + "\\n");`,
          `if (fs.existsSync("apps/web/.next/dev/types/validator.ts")) process.exit(2);`,
          `console.log("lint ok");`,
        ].join("\n") + "\n",
        "scripts/build.mjs": [
          `import fs from "node:fs";`,
          `const logFile = process.env.FAKE_STEP_LOG;`,
          `if (logFile) fs.appendFileSync(logFile, JSON.stringify({ step: "build", hasAppEnv: Boolean(process.env.APP_BASE_URL), brokenExists: fs.existsSync("apps/web/.next/dev/types/validator.ts") }) + "\\n");`,
          `if (fs.existsSync("apps/web/.next/dev/types/validator.ts")) process.exit(2);`,
          `console.log("build ok");`,
        ].join("\n") + "\n",
      });
      return repo;
    };

    const runDriver = (repo, commands, opts, { alsoRunVerifier = false } = {}) => {
      const serverLog = path.join(repo, ".autopilot", "server-events.jsonl");
      const stepLog = path.join(repo, ".autopilot", "step-events.jsonl");
      fs.mkdirSync(path.dirname(serverLog), { recursive: true });
      const driver = path.join(repo, ".autopilot", "driver.mjs");
      fs.writeFileSync(driver, `
import { gatesForTests, relayVerifierWithAppForTests, phaseAppForTests } from ${JSON.stringify(autopilotUrl)};
const cfg = {
  gates: {
    commands: ${JSON.stringify(commands)},
    network_isolation: false,
    env_allowlist: ["FAKE_SERVER_LOG", "FAKE_STEP_LOG"],
    app_server: {
      start_command: ${JSON.stringify(`${JSON.stringify(process.execPath)} ../../scripts/fake-next-dev.mjs`)},
      cwd: "apps/web",
      port: "auto",
      ready_url: "/ready",
      ready_timeout_ms: 15000,
      env: { FAKE_SERVER_LOG: ${JSON.stringify(serverLog)} },
    },
  },
};
const state = { phaseIndex: 0 };
const gate = await gatesForTests(cfg, state, ${JSON.stringify(opts)});
const keptAfterGate = Boolean(phaseAppForTests());
let verifierSawUrl = false;
if (${JSON.stringify(alsoRunVerifier)}) {
  await relayVerifierWithAppForTests("verify", cfg, state, {}, async (_role, task) => {
    verifierSawUrl = /APP_BASE_URL=http:\\/\\/127\\.0\\.0\\.1:\\d+/.test(task);
    return { ok: true, review: { decision: "PASS", findings: [] } };
  });
}
const keptAfterVerifier = Boolean(phaseAppForTests());
console.log("DRIVER:" + JSON.stringify({ ok: gate.ok, gate, keptAfterGate, verifierSawUrl, keptAfterVerifier }));
`);
      const res = spawnSync(process.execPath, [driver], {
        cwd: repo,
        env: { ...process.env, FAKE_SERVER_LOG: serverLog, FAKE_STEP_LOG: stepLog },
        encoding: "utf8",
        timeout: 60000,
      });
      const line = (res.stdout || "").split("\n").find((l) => l.startsWith("DRIVER:"));
      const parsed = line ? JSON.parse(line.slice(7)) : null;
      const steps = fs.existsSync(stepLog)
        ? fs.readFileSync(stepLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
        : [];
      const srvEvents = fs.existsSync(serverLog)
        ? fs.readFileSync(serverLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
        : [];
      return { res, parsed, steps, srvEvents };
    };

    // 2a: FULL CONFIRMATION order: test -> type-check -> lint -> build
    {
      const repo = setupGateRepo("full-confirm-race");
      const { res, parsed, steps, srvEvents } = runDriver(
        repo,
        ["node scripts/test-all.mjs", "npm run type-check", "npm run lint", "npm run build"],
        { keepForVerifier: false, fullConfirmation: true, label: "full confirmation" }
      );
      check("part(a) fullConfirmation: gate passed despite fake next dev writing broken validator.ts",
        res.status === 0 && parsed?.ok === true,
        { status: res.status, stderr: res.stderr, parsed, steps });
      check("part(a) fullConfirmation: test saw APP_BASE_URL and broken .next/dev/types while server ran; type-check/lint/build ran after stop+clean",
        steps.length === 4 &&
        steps[0].step === "test" && steps[0].hasAppUrl === true && steps[0].brokenPresent === true &&
        steps[1].step === "type-check" && steps[1].hasAppEnv === false && steps[1].brokenExists === false &&
        steps[2].step === "lint" && steps[2].hasAppEnv === false && steps[2].brokenExists === false &&
        steps[3].step === "build" && steps[3].hasAppEnv === false && steps[3].brokenExists === false,
        steps);
      const serverPid = srvEvents[0]?.pid;
      const isPidAlive = (pid) => {
        if (!pid) return false;
        try {
          if (process.platform === "linux" && fs.existsSync(`/proc/${pid}/stat`)) {
            const st = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
            const state = st.slice(st.lastIndexOf(")") + 1).trim().split(/\s+/)[0];
            if (state === "Z" || state === "X") return false;
          }
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      const serverAlive = isPidAlive(serverPid);
      check("part(a) fullConfirmation: server stopped and .next removed after gate",
        srvEvents.length === 1 && !serverAlive && !fs.existsSync(path.join(repo, "apps", "web", ".next")),
        { srvEvents, serverAlive });
    }

    // 2b: keepForVerifier=true with test -> type-check, then relayVerifierWithApp still gets a server
    {
      const repo = setupGateRepo("keep-for-verifier");
      const { res, parsed, steps } = runDriver(
        repo,
        ["node scripts/test-all.mjs", "npm run type-check"],
        { keepForVerifier: true },
        { alsoRunVerifier: true }
      );
      check("part(a) keepForVerifier: gate passed and verifier lazily re-acquired APP_BASE_URL",
        res.status === 0 && parsed?.ok === true && parsed?.keptAfterGate === false && parsed?.verifierSawUrl === true && parsed?.keptAfterVerifier === false,
        { status: res.status, parsed, steps, stderr: res.stderr });
      check("part(a) keepForVerifier: .next cleaned after verifier finished",
        !fs.existsSync(path.join(repo, "apps", "web", ".next")));
    }

    // 2c: Non-test before test: type-check -> test-all (non-test runs before server starts)
    {
      const repo = setupGateRepo("nontest-before-test");
      const { res, parsed, steps, srvEvents } = runDriver(
        repo,
        ["npm run type-check", "node scripts/test-all.mjs"],
        { keepForVerifier: false }
      );
      check("part(a) nontest-before-test: passed with type-check before server start and test against server",
        res.status === 0 && parsed?.ok === true && srvEvents.length === 1 &&
        steps.length === 2 &&
        steps[0].step === "type-check" && steps[0].brokenExists === false &&
        steps[1].step === "test" && steps[1].hasAppUrl === true,
        { res: res.status, parsed, steps, srvEvents });
    }

    // 2d: Non-test commands only -> server never starts
    {
      const repo = setupGateRepo("nontest-only");
      const { res, parsed, steps, srvEvents } = runDriver(
        repo,
        ["npm run type-check", "npm run lint"],
        { keepForVerifier: false }
      );
      check("part(a) nontest-only: passed and never started app-server",
        res.status === 0 && parsed?.ok === true && srvEvents.length === 0 && steps.length === 2,
        { parsed, steps, srvEvents });
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// ── 3 & 4 & 5. Part (b): No-change gate-fix re-run & guards (standalone + SpecKit) ──
function setupGateFixStageRepo({
  prefix,
  framework,
  typecheckMode = "env-fail-once",
  testMode = "pass",
  gatesCommands = ["node scripts/test-all.mjs", "npm run type-check"],
  timeoutRerunCommand = null,
  withPendingConfirmation,
}) {
  const repo = makeFixtureRepo(prefix);
  const binDir = makeFixtureBin(prefix);
  const unlinkedFiles = Array.from({ length: 11 }, (_, i) => `tests/unit/unlinked-${i + 1}.mjs`);
  const files = {
    "package.json": JSON.stringify({
      name: "fixture",
      private: true,
      scripts: { "type-check": "node scripts/type-check.mjs" },
    }, null, 2) + "\n",
    "scripts/test-all.mjs": testMode === "unlinked-fail-subset-passes"
      ? [
          `import fs from "node:fs";`,
          `fs.appendFileSync(".autopilot/test-all-calls.log", "call\\n");`,
          `const files = ${JSON.stringify(unlinkedFiles)};`,
          `for (const f of files) console.log(\` ❯ \${f} (1 tests | 1 failed) 5ms\`);`,
          `for (const f of files) console.log(\` FAIL  \${f} > suite > check 1\\nAssertionError: unlinked failure\`);`,
          `console.log(" Test Files  11 failed | 0 passed (11)");`,
          `console.log(" Tests  11 failed | 0 passed (11)");`,
          `process.exit(1);`,
        ].join("\n") + "\n"
      : [
          `import fs from "node:fs";`,
          `fs.appendFileSync(".autopilot/test-all-calls.log", "call\\n");`,
          `console.log(" Test Files  2 passed (2)\\n Tests  2 passed (2)");`,
        ].join("\n") + "\n",
    "scripts/type-check.mjs": typecheckMode === "env-fail-once"
      ? [
          `import fs from "node:fs";`,
          `const cFile = ".autopilot/tc-calls";`,
          `const n = (fs.existsSync(cFile) ? Number(fs.readFileSync(cFile, "utf8")) : 0) + 1;`,
          `fs.writeFileSync(cFile, String(n));`,
          `if (n === 1) {`,
          `  console.error("apps/web/.next/dev/types/validator.ts(2249,1): error TS1128: Declaration or statement expected.");`,
          `  process.exit(2);`,
          `}`,
          `console.log("type-check ok");`,
        ].join("\n") + "\n"
      : typecheckMode === "fail-odd"
        ? [
            `import fs from "node:fs";`,
            `const cFile = ".autopilot/tc-calls";`,
            `const n = (fs.existsSync(cFile) ? Number(fs.readFileSync(cFile, "utf8")) : 0) + 1;`,
            `fs.writeFileSync(cFile, String(n));`,
            `if (n % 2 === 1) {`,
            `  console.error("apps/web/.next/dev/types/validator.ts(2249,1): error TS1128: Declaration or statement expected.");`,
            `  process.exit(2);`,
            `}`,
            `console.log("type-check ok");`,
          ].join("\n") + "\n"
        : [
            `import fs from "node:fs";`,
            `fs.appendFileSync(".autopilot/tc-always-fail.log", "fail\\n");`,
            `console.error("src/real-error.ts(10,1): error TS2322: Type string is not assignable to number.");`,
            `process.exit(2);`,
          ].join("\n") + "\n",
  };
  if (testMode === "unlinked-fail-subset-passes") {
    for (const rel of unlinkedFiles) files[rel] = "process.exit(0);\n";
  }

  const mission = framework === "standalone" ? "001-fixture-mission" : "001-fixture";
  if (framework === "speckit") {
    makeSpecKitPhaseFixture(repo);
    files["specs/001-fixture/spec.md"] = "# Spec\n\nFixture spec.\n";
    files["specs/001-fixture/plan.md"] = "# Plan\n\nFixture plan.\n";
    files["specs/001-fixture/tasks.md"] = "## Phase 1: Fixture phase\n\n- [ ] T001 Do the fixture task\n";
  }
  commitFiles(repo, files);

  if (framework === "standalone") {
    const mdir = path.join(repo, ".autopilot", "missions", mission);
    fs.mkdirSync(mdir, { recursive: true });
    fs.writeFileSync(path.join(mdir, "SPEC.md"), "# Spec\n\nFixture spec.\n");
    fs.writeFileSync(path.join(mdir, "PLAN.md"), "# Plan\n\nObjective: fixture mission.\n");
    fs.writeFileSync(path.join(mdir, "TASKS.md"), "## Phase 1: Fixture phase\n\n- [ ] Do the fixture task — accept: done ; verify: none\n");
  }

  writeConfig(repo, {
    planningFramework: framework,
    gatesCommands,
    failureBudgets: { verificationFailureBudget: 3 },
    networkIsolation: false,
    baselineCheck: false,
  });
  if (withPendingConfirmation || timeoutRerunCommand) {
    // Disable mission-final code review in the confirm_gate fixture so phase 1
    // completion reaches phase="complete" without invoking a read-only bwrap
    // final-reviewer role (tested separately where bwrap is available).
    const cfgPath = path.join(repo, ".autopilot", "config.json");
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    if (withPendingConfirmation) cfg.workflow = { ...(cfg.workflow || {}), finalReview: false };
    if (timeoutRerunCommand) cfg.gates = { ...(cfg.gates || {}), timeout_rerun_command: timeoutRerunCommand };
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
  }
  setScenario(repo, "unlinked_gate_no_change");

  const phaseIdx = 0;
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
    at: "2026-12-15T22:25:00.000Z",
  });
  checkpoint.nextStage = "verifier";
  checkpoint.attempts = { implementer: 1, code_reviewer: 1, verifier: 0 };
  checkpoint.deltaDigest = currentDigest;
  checkpoint.implementer = { runId: "impl-1", summary: "done" };
  checkpoint.codeReviewer = { runId: "rev-1", decision: "PASS", findings: [] };

  const state = {
    version: 1,
    mission,
    request: "implement the fixture tasks",
    phase: "implementing",
    step: withPendingConfirmation ? "confirm_gate" : "verify",
    phaseIndex: phaseIdx,
    attempt: 1,
    ...(framework === "speckit" ? { speckitFeatureDir: "001-fixture" } : {}),
    [CHECKPOINT_STATE_KEY]: checkpoint,
  };
  if (withPendingConfirmation) {
    const relatedPhaseKey = `${mission}:${framework}:phase-${phaseIdx}`;
    recordPendingConfirmation(state, {
      phaseKey: relatedPhaseKey,
      attempt: 1,
      verifierRunId: "ver-provisional-1",
      verifierFindings: [],
      relatedGate: { fileCount: 1, files: ["README.md"], anchorGateId: "anchor-1" },
      deltaDigest: currentDigest,
    });
  }
  writeState(repo, state);
  return { repo, binDir };
}

for (const framework of ["standalone", "speckit"]) {
  // 3a: FULL CONFIRMATION gate fails environmentally -> no-change fix -> re-run passes -> continues to confirm_gate -> completes (no bwrap needed!)
  {
    const { repo, binDir } = setupGateFixStageRepo({
      prefix: `b5-env-confirm-${framework}`,
      framework,
      typecheckMode: "env-fail-once",
      withPendingConfirmation: true,
    });
    try {
      const run = runAutopilot(repo, binDir, { request: "", timeoutMs: 120000 });
      const stateAfter = readState(repo);
      const events = readWatchEvents(repo);
      const rechecks = events.filter((e) => e.type === "gate_quick_recheck");
      const observed = readObservedEvents(repo);
      const implRuns = observed.filter((e) => e.role === "implementer");
      const verifierRuns = observed.filter((e) => e.role === "verifier");

      check(`${framework}/(b) fullConfirmation environmental pass: mission completed (exit 0, no GATE_NO_PROGRESS)`,
        run.status === 0 && stateAfter?.phase === "complete",
        { status: run.status, phase: stateAfter?.phase, step: stateAfter?.step, stderr: (run.stderr || "").slice(-500) });
      check(`${framework}/(b) fullConfirmation environmental pass: logged environmental continuation line and FULL CONFIRMATION PASS`,
        (run.stdout || "").includes("[gate] npm run type-check passed on re-run after a no-change fix — environmental failure, continuing") &&
        (run.stdout || "").includes("FULL CONFIRMATION PASS"),
        { stdoutTail: (run.stdout || "").slice(-1200) });
      check(`${framework}/(b) fullConfirmation environmental pass: re-ran ONLY failed command (npm run type-check), spent 0 failure budget, 0 extra verifier runs, cleared phase env marker`,
        rechecks.length === 1 &&
        rechecks[0].ok === true &&
        JSON.stringify(rechecks[0].commands) === JSON.stringify(["npm run type-check"]) &&
        (!stateAfter?.failureBudgets || Object.keys(stateAfter.failureBudgets).length === 0) &&
        !stateAfter?.gateEnvRecheckUsed &&
        implRuns.length === 1 &&
        verifierRuns.length === 0,
        { rechecks, failureBudgets: stateAfter?.failureBudgets, gateEnvRecheckUsed: stateAfter?.gateEnvRecheckUsed, implRuns: implRuns.length, verifierRuns: verifierRuns.length });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // 3b: Normal verifier gate fails environmentally -> no-change fix -> re-run passes -> continues to verification (no budget spent, no GATE_NO_PROGRESS)
  {
    const { repo, binDir } = setupGateFixStageRepo({
      prefix: `b5-env-verify-${framework}`,
      framework,
      typecheckMode: "env-fail-once",
      withPendingConfirmation: false,
    });
    try {
      const run = runAutopilot(repo, binDir, { request: "", timeoutMs: 120000 });
      const stateAfter = readState(repo);
      const events = readWatchEvents(repo);
      const rechecks = events.filter((e) => e.type === "gate_quick_recheck");
      const gateResults = events.filter((e) => e.type === "gate_result");
      const bwrapUnavailable = (run.stderr || "").includes("READ_ONLY_CONTAINMENT_UNAVAILABLE");

      check(`${framework}/(b) verify environmental pass: logged environmental line and re-ran ONLY npm run type-check`,
        (run.stdout || "").includes("[gate] npm run type-check passed on re-run after a no-change fix — environmental failure, continuing") &&
        rechecks.length === 1 &&
        rechecks[0].ok === true &&
        JSON.stringify(rechecks[0].commands) === JSON.stringify(["npm run type-check"]),
        { status: run.status, rechecks, stdoutTail: (run.stdout || "").slice(-1200) });
      check(`${framework}/(b) verify environmental pass: spent 0 failure budget and second full gate passed`,
        (!stateAfter?.failureBudgets || Object.keys(stateAfter.failureBudgets).length === 0) &&
        gateResults.length === 2 &&
        gateResults[0].ok === false &&
        gateResults[1].ok === true &&
        stateAfter?.phaseCheckpointError?.code !== "GATE_NO_PROGRESS",
        { failureBudgets: stateAfter?.failureBudgets, gateResults, err: stateAfter?.phaseCheckpointError });
      if (!bwrapUnavailable) {
        check(`${framework}/(b) verify environmental pass: mission completed cleanly (exit 0)`,
          run.status === 0 && stateAfter?.phase === "complete",
          { status: run.status, phase: stateAfter?.phase, stderr: (run.stderr || "").slice(-400) });
      } else {
        check(`${framework}/(b) verify environmental pass (sandbox bwrap skip): reached verifier stage cleanly`,
          stateAfter?.[CHECKPOINT_STATE_KEY]?.nextStage === "verifier" &&
          stateAfter?.[CHECKPOINT_STATE_KEY]?.codeReviewer?.decision === "PASS",
          { nextStage: stateAfter?.[CHECKPOINT_STATE_KEY]?.nextStage, codeReviewer: stateAfter?.[CHECKPOINT_STATE_KEY]?.codeReviewer, step: stateAfter?.step });
      }
    } finally {
      cleanup(repo, binDir);
    }
  }

  // 4: Still failing on re-run after no-change fix -> escalates GATE_NO_PROGRESS (no_file_changes) as before
  {
    const { repo, binDir } = setupGateFixStageRepo({
      prefix: `b5-still-fail-${framework}`,
      framework,
      typecheckMode: "always-fail",
      withPendingConfirmation: true,
    });
    try {
      const run = runAutopilot(repo, binDir, { request: "", timeoutMs: 120000 });
      const stateAfter = readState(repo);
      const events = readWatchEvents(repo);
      const rechecks = events.filter((e) => e.type === "gate_quick_recheck");
      check(`${framework}/(b) still-failing re-run: escalated GATE_NO_PROGRESS (no_file_changes)`,
        run.status !== 0 &&
        stateAfter?.phase === "escalated" &&
        stateAfter?.step === `${framework}_gate_no_progress` &&
        stateAfter?.phaseCheckpointError?.code === "GATE_NO_PROGRESS" &&
        stateAfter?.phaseCheckpointError?.evidence?.reason === "no_file_changes" &&
        rechecks.length === 1 &&
        rechecks[0].ok === false,
        { status: run.status, phase: stateAfter?.phase, step: stateAfter?.step, err: stateAfter?.phaseCheckpointError, rechecks });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // 5a: Test-command failure + no-change fix -> GATE_NO_PROGRESS immediately (no recheck pass even if timeout_rerun_command files pass)
  {
    const { repo, binDir } = setupGateFixStageRepo({
      prefix: `b5-test-nochange-${framework}`,
      framework,
      testMode: "unlinked-fail-subset-passes",
      gatesCommands: ["node scripts/test-all.mjs"],
      timeoutRerunCommand: "node {files}",
      withPendingConfirmation: true,
    });
    try {
      const run = runAutopilot(repo, binDir, { request: "", timeoutMs: 120000 });
      const stateAfter = readState(repo);
      const events = readWatchEvents(repo);
      const rechecks = events.filter((e) => e.type === "gate_quick_recheck");
      const gateResults = events.filter((e) => e.type === "gate_result");
      const implRuns = readObservedEvents(repo).filter((e) => e.role === "implementer");
      check(`${framework}/(5a) test-command fail + no-change fix: escalated GATE_NO_PROGRESS with 0 rechecks and 1 gate`,
        run.status !== 0 &&
        stateAfter?.phase === "escalated" &&
        stateAfter?.step === `${framework}_gate_no_progress` &&
        stateAfter?.phaseCheckpointError?.code === "GATE_NO_PROGRESS" &&
        stateAfter?.phaseCheckpointError?.evidence?.reason === "no_file_changes" &&
        rechecks.length === 0 &&
        gateResults.length === 1 &&
        implRuns.length === 1,
        { status: run.status, phase: stateAfter?.phase, step: stateAfter?.step, err: stateAfter?.phaseCheckpointError, rechecks, gateResults: gateResults.length, implRuns: implRuns.length });
    } finally {
      cleanup(repo, binDir);
    }
  }

  // 5b: Two environmental no-change passes in one phase -> second escalates even when re-run would pass
  {
    const { repo, binDir } = setupGateFixStageRepo({
      prefix: `b5-loop-guard-${framework}`,
      framework,
      typecheckMode: "fail-odd",
      withPendingConfirmation: true,
    });
    try {
      const run = runAutopilot(repo, binDir, { request: "", timeoutMs: 120000 });
      const stateAfter = readState(repo);
      const events = readWatchEvents(repo);
      const rechecks = events.filter((e) => e.type === "gate_quick_recheck");
      const gateResults = events.filter((e) => e.type === "gate_result");
      const implRuns = readObservedEvents(repo).filter((e) => e.role === "implementer");
      const tcCallsPath = path.join(repo, ".autopilot", "tc-calls");
      const tcCalls = fs.existsSync(tcCallsPath) ? Number(fs.readFileSync(tcCallsPath, "utf8")) : 0;
      check(`${framework}/(5b) two environmental no-change fixes in one phase: second escalated GATE_NO_PROGRESS`,
        run.status !== 0 &&
        stateAfter?.phase === "escalated" &&
        stateAfter?.step === `${framework}_gate_no_progress` &&
        stateAfter?.phaseCheckpointError?.code === "GATE_NO_PROGRESS" &&
        stateAfter?.phaseCheckpointError?.evidence?.reason === "no_file_changes" &&
        rechecks.length === 1 &&
        rechecks[0].ok === true &&
        gateResults.length === 2 &&
        gateResults[0].ok === false &&
        gateResults[1].ok === false &&
        implRuns.length === 2 &&
        tcCalls === 3,
        { status: run.status, phase: stateAfter?.phase, step: stateAfter?.step, err: stateAfter?.phaseCheckpointError, rechecks, gateResults: gateResults.length, implRuns: implRuns.length, tcCalls });
    } finally {
      cleanup(repo, binDir);
    }
  }
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
