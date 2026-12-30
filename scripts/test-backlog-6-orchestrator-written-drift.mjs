#!/usr/bin/env node
// Backlog #6: tracked files rewritten ONLY by orchestrator commands
// (verifier-db prepare/cleanup, app-server start/stop, app-server artifact
// cleanup) must not trigger false PHASE_CHECKPOINT_DRIFT after approval, while
// real edits (to normal files OR later edits to the same orchestrator-written
// file) still trigger drift and count as changes, and snapshot failures fall
// back safely to today's behaviour.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  ORCHESTRATOR_WRITTEN_STATE_KEY,
  formatIgnoredOrchestratorFileLog,
  captureWorktreeContentSnapshot,
  diffWorktreeSnapshots,
  recordOrchestratorWrittenDiff,
  matchOrchestratorWrittenPath,
  pruneMutatedOrchestratorWrittenFiles,
  runWithOrchestratorWriteTracking,
} from "./orchestrator-written.mjs";
import { ensureBaseline, scopedDelta, scopedDeltaChunks } from "./implementation-baseline.mjs";
import * as standalone from "../adapters/standalone.mjs";
import {
  CHECKPOINT_STATE_KEY,
  DRIFT_CODE,
  createCheckpoint,
  decideTransition,
  deltaDigest,
  phaseTaskDigest,
  evaluatePlanningGate,
} from "./phase-stage-checkpoint.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const autopilotUrl = pathToFileURL(path.join(here, "autopilot.mjs")).href;
const FAKE_SERVER = path.join(here, "test-fixtures", "fake-app-server.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-bk6-drift-"));
let seq = 0;
const fresh = (name) => {
  const d = path.join(tmp, `${name}-${seq++}`);
  fs.mkdirSync(d, { recursive: true });
  return d;
};

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${name} :: ${err?.stack || err}`);
  }
}

const CLI_LATEST = "supabase-verifier/supabase/.temp/cli-latest";
const MIG_PATH = "packages/db/migrations/manual/001_add_col.sql";

function git(repo, args) {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", shell: false });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout || "";
}

function makeStandaloneRepo({
  prepare = `: > ${CLI_LATEST}`,
  cleanup = `true`,
  startHook = "",
  extraCfg = {},
} = {}) {
  const repo = fresh("repo");
  git(repo, ["init", "-q"]);
  fs.mkdirSync(path.join(repo, "supabase-verifier", "supabase", ".temp"), { recursive: true });
  fs.mkdirSync(path.join(repo, "packages", "db", "migrations", "manual"), { recursive: true });
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, CLI_LATEST), "v3.8.0\n");
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const v = 1;\n");
  fs.writeFileSync(path.join(repo, "README.md"), "# demo\n");
  fs.writeFileSync(path.join(repo, ".env.verifier"), "DB_URL=postgres://local/test\n");
  fs.writeFileSync(path.join(repo, "prepare.sh"), `#!/bin/sh\n${prepare}\n`);
  fs.writeFileSync(path.join(repo, "cleanup.sh"), `#!/bin/sh\n${cleanup}\n`);
  git(repo, ["add", "-A"]);
  git(repo, ["-c", "user.email=t@e.x", "-c", "user.name=T", "commit", "-q", "-m", "init"]);

  // Standalone mission with 1 phase and 1 task.
  const mission = "017-implement-sprint-23";
  const missionDir = path.join(repo, ".autopilot", "missions", mission);
  fs.mkdirSync(missionDir, { recursive: true });
  const tasksFile = path.join(missionDir, "TASKS.md");
  fs.writeFileSync(
    tasksFile,
    `# Tasks\n\n## Phase 1: Sprint\n- [ ] Ship migration and app change\n`
  );
  fs.writeFileSync(path.join(missionDir, "PLAN.md"), "# Plan\n");

  const baselineKey = `mission-${mission}-phase-0`;
  ensureBaseline(repo, baselineKey, { mission, declaredPaths: [] });

  // Simulate implementer work: edit src/app.js + add a migration so prepare_command runs.
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const v = 2;\n");
  fs.writeFileSync(path.join(repo, MIG_PATH), "alter table t add column c int;\n");

  const approvedDelta = scopedDelta(repo, baselineKey, { mission, declaredPaths: [] });
  const approvedDigest = deltaDigest(approvedDelta);

  const phase0 = standalone.phases(repo, mission)[0];
  assert.ok(phase0, "standalone.phases should parse Phase 1");
  const taskDigest = phaseTaskDigest({
    framework: "standalone",
    mission,
    phaseIndex: 0,
    phaseName: phase0.name,
    tasks: phase0.tasks.map((t) => ({ file: t.file, text: t.text })),
    repoRoot: repo,
  });

  // Build valid checkpoint at nextStage "mark_tasks" (after implementer + code_reviewer + verifier PASS).
  const cp = {
    ...createCheckpoint({
      framework: "standalone",
      mission,
      phaseIndex: 0,
      phaseName: phase0.name,
      tasks: phase0.tasks.map((t) => ({ file: t.file, text: t.text })),
      repoRoot: repo,
      baselineKey,
      at: "2026-12-25T20:49:00.000Z",
    }),
    phaseTaskDigest: taskDigest,
    revision: 1,
    nextStage: "mark_tasks",
    deltaDigest: approvedDigest,
    implementer: { runId: "run-1", summary: "implemented" },
    codeReviewer: { runId: "run-2", decision: "PASS", findings: [] },
    verifier: { runId: "run-3", decision: "PASS", findings: [] },
  };

  const startCmd = startHook
    ? `sh -c '${startHook}; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_SERVER)}'`
    : `${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_SERVER)}`;

  const cfg = {
    project: { planning_framework: "standalone" },
    workflow: { mode: "standalone" },
    gates: {
      network_isolation: false,
      app_server: {
        start_command: startCmd,
        port: "auto",
        ready_url: "/",
        ready_timeout_ms: 15000,
        env_file: ".env.verifier",
        prepare_command: "sh prepare.sh",
        cleanup_command: "sh cleanup.sh",
        migration_paths: ["packages/db/migrations/manual/**"],
        ...extraCfg,
      },
    },
  };

  const state = {
    version: 1,
    phase: "implementing",
    step: "verify",
    mission,
    missionDir,
    phaseIndex: 0,
    attempt: 1,
    [CHECKPOINT_STATE_KEY]: cp,
  };
  fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify(state, null, 2));

  return { repo, cfg, state, mission, missionDir, baselineKey, approvedDigest, tasksFile };
}

function runDriver(repo, code) {
  const driver = path.join(repo, ".autopilot", `driver-${seq++}.mjs`);
  fs.writeFileSync(driver, code);
  const res = spawnSync(process.execPath, [driver], {
    cwd: repo,
    env: process.env,
    encoding: "utf8",
    timeout: 90000,
  });
  const combined = `${res.stdout || ""}\n${res.stderr || ""}`;
  const line = (res.stdout || "").split("\n").find((l) => l.startsWith("RESULT:"));
  assert.ok(line, `driver failed (exit ${res.status}):\n${combined}`);
  return { data: JSON.parse(line.slice(7)), stdout: res.stdout || "", stderr: res.stderr || "", combined };
}

// ── (a) prepare_command rewrites tracked file after approval -> no drift, approval reused, log line printed ──
await test("(a) prepare_command rewrites tracked cli-latest after approval -> no PHASE_CHECKPOINT_DRIFT, approval reused, log line printed", async () => {
  const { repo, cfg, state } = makeStandaloneRepo({ prepare: `: > ${CLI_LATEST}` });
  const r = runDriver(
    repo,
    `
import fs from "node:fs";
import path from "node:path";
import { relayVerifierWithAppForTests, evaluateResumeBypassForTests } from ${JSON.stringify(autopilotUrl)};

const cfg = ${JSON.stringify(cfg)};
const state = ${JSON.stringify(state)};
await relayVerifierWithAppForTests("verify", cfg, state, { deltaPaths: [${JSON.stringify(MIG_PATH)}] }, async () => {
  return { ok: true, status: "completed", review: { decision: "PASS", findings: [] } };
});
// Reload persisted state.json to verify orchestratorWrittenFiles survived persistence.
const persisted = JSON.parse(fs.readFileSync(path.join(process.cwd(), ".autopilot", "state.json"), "utf8"));
const evalRes = evaluateResumeBypassForTests(cfg, persisted);
console.log("RESULT:" + JSON.stringify({
  cliContent: fs.readFileSync(path.join(process.cwd(), ${JSON.stringify(CLI_LATEST)}), "utf8"),
  recorded: persisted[${JSON.stringify(ORCHESTRATOR_WRITTEN_STATE_KEY)}] || null,
  decision: evalRes.decision,
}));
`
  );
  assert.equal(r.data.cliContent, "", "prepare_command should have blanked cli-latest");
  assert.ok(r.data.recorded?.[CLI_LATEST], "cli-latest must be persisted in state.json");
  assert.equal(r.data.recorded[CLI_LATEST].source, "verifier-db prepare");
  assert.equal(r.data.decision.action, "resume", `expected resume, got ${JSON.stringify(r.data.decision)}`);
  assert.equal(r.data.decision.code, "CHECKPOINT_RESUME");
  const expectedLog = formatIgnoredOrchestratorFileLog(CLI_LATEST, "verifier-db prepare");
  assert.equal(
    expectedLog,
    "[drift] ignoring orchestrator-written file: supabase-verifier/supabase/.temp/cli-latest (written by verifier-db prepare)"
  );
  assert.ok(r.stdout.includes(expectedLog), `expected log line ${JSON.stringify(expectedLog)} in stdout:\n${r.stdout}`);
});

// ── (a2) cleanup_command rewrites tracked file after approval -> no drift, log line cites verifier-db cleanup ──
await test("(a2) cleanup_command rewrites tracked file after approval -> no drift, log line names verifier-db cleanup", async () => {
  const { repo, cfg, state } = makeStandaloneRepo({
    prepare: "true",
    cleanup: `: > ${CLI_LATEST}`,
  });
  const r = runDriver(
    repo,
    `
import fs from "node:fs";
import path from "node:path";
import { relayVerifierWithAppForTests, evaluateResumeBypassForTests } from ${JSON.stringify(autopilotUrl)};

const cfg = ${JSON.stringify(cfg)};
const state = ${JSON.stringify(state)};
await relayVerifierWithAppForTests("verify", cfg, state, { deltaPaths: [${JSON.stringify(MIG_PATH)}] }, async () => {
  return { ok: true, status: "completed", review: { decision: "PASS", findings: [] } };
});
const persisted = JSON.parse(fs.readFileSync(path.join(process.cwd(), ".autopilot", "state.json"), "utf8"));
const evalRes = evaluateResumeBypassForTests(cfg, persisted);
console.log("RESULT:" + JSON.stringify({
  recorded: persisted[${JSON.stringify(ORCHESTRATOR_WRITTEN_STATE_KEY)}] || null,
  decision: evalRes.decision,
}));
`
  );
  assert.equal(r.data.recorded?.[CLI_LATEST]?.source, "verifier-db cleanup");
  assert.equal(r.data.decision.action, "resume");
  assert.ok(
    r.stdout.includes(formatIgnoredOrchestratorFileLog(CLI_LATEST, "verifier-db cleanup")),
    `expected cleanup log line in:\n${r.stdout}`
  );
});

// ── (a3) app-server start and artifact cleanup writing/removing tracked files -> no drift ──
await test("(a3) app-server start and artifact cleanup changes are tracked and ignored in drift checks", async () => {
  const { repo, cfg, state } = makeStandaloneRepo({
    prepare: "true",
    cleanup: "true",
    startHook: `: > ${CLI_LATEST}`,
  });
  const r = runDriver(
    repo,
    `
import fs from "node:fs";
import path from "node:path";
import { relayVerifierWithAppForTests, evaluateResumeBypassForTests } from ${JSON.stringify(autopilotUrl)};

const cfg = ${JSON.stringify(cfg)};
const state = ${JSON.stringify(state)};
await relayVerifierWithAppForTests("verify", cfg, state, { deltaPaths: [${JSON.stringify(MIG_PATH)}] }, async () => {
  return { ok: true, status: "completed", review: { decision: "PASS", findings: [] } };
});
const persisted = JSON.parse(fs.readFileSync(path.join(process.cwd(), ".autopilot", "state.json"), "utf8"));
const evalRes = evaluateResumeBypassForTests(cfg, persisted);
console.log("RESULT:" + JSON.stringify({
  recorded: persisted[${JSON.stringify(ORCHESTRATOR_WRITTEN_STATE_KEY)}] || null,
  decision: evalRes.decision,
}));
`
  );
  assert.equal(r.data.recorded?.[CLI_LATEST]?.source, "app-server start");
  assert.equal(r.data.decision.action, "resume");
  assert.ok(r.stdout.includes(formatIgnoredOrchestratorFileLog(CLI_LATEST, "app-server start")));

  // Also verify app-server artifact cleanup removing an untracked generated file
  // that existed at baseline (baseline-present -> deleted by cleanup -> no drift).
  const repo2 = fresh("artifact-cleanup");
  git(repo2, ["init", "-q"]);
  const genFile = "apps/web/.next/dev/types/routes.d.ts";
  fs.writeFileSync(path.join(repo2, "README.md"), "ok\n");
  git(repo2, ["add", "-A"]);
  git(repo2, ["-c", "user.email=t@e.x", "-c", "user.name=T", "commit", "-q", "-m", "init"]);
  fs.mkdirSync(path.join(repo2, "apps", "web", ".next", "dev", "types"), { recursive: true });
  fs.writeFileSync(path.join(repo2, genFile), "export type R = string;\n");
  const m2 = "002-clean";
  const m2Dir = path.join(repo2, ".autopilot", "missions", m2);
  fs.mkdirSync(m2Dir, { recursive: true });
  const t2File = path.join(m2Dir, "TASKS.md");
  fs.writeFileSync(t2File, "# Tasks\n\n## Phase 1: P\n- [ ] Task\n");
  fs.writeFileSync(path.join(m2Dir, "PLAN.md"), "# Plan\n");
  const bk2 = `mission-${m2}-phase-0`;
  ensureBaseline(repo2, bk2, { mission: m2, declaredPaths: [] });
  fs.writeFileSync(path.join(repo2, "README.md"), "edited\n");
  const d2 = deltaDigest(scopedDelta(repo2, bk2, { mission: m2, declaredPaths: [] }));
  const p2 = standalone.phases(repo2, m2)[0];
  let cp2 = createCheckpoint({
    framework: "standalone",
    mission: m2,
    phaseIndex: 0,
    phaseName: p2.name,
    tasks: p2.tasks.map((t) => ({ file: t.file, text: t.text })),
    repoRoot: repo2,
    baselineKey: bk2,
    at: "2026-12-25T20:49:00.000Z",
  });
  cp2 = { ...cp2, nextStage: "mark_tasks", revision: 1, deltaDigest: d2, implementer: { runId: "r1", summary: "ok" }, codeReviewer: { runId: "r2", decision: "PASS", findings: [] }, verifier: { runId: "r3", decision: "PASS", findings: [] } };
  const s2 = { version: 1, phase: "implementing", mission: m2, missionDir: m2Dir, phaseIndex: 0, [CHECKPOINT_STATE_KEY]: cp2 };
  fs.writeFileSync(path.join(repo2, ".autopilot", "state.json"), JSON.stringify(s2, null, 2));
  const cfg2 = { project: { planning_framework: "standalone" }, workflow: { mode: "standalone" }, gates: { app_server: { cwd: "apps/web", start_command: "true" } } };
  const r2 = runDriver(
    repo2,
    `
import { cleanAppServerArtifactsTrackedForTests, evaluateResumeBypassForTests } from ${JSON.stringify(autopilotUrl)};
const cfg = ${JSON.stringify(cfg2)};
const state = ${JSON.stringify(s2)};
cleanAppServerArtifactsTrackedForTests(process.cwd(), cfg.gates.app_server, state);
const evalRes = evaluateResumeBypassForTests(cfg, state);
console.log("RESULT:" + JSON.stringify({
  recorded: state[${JSON.stringify(ORCHESTRATOR_WRITTEN_STATE_KEY)}] || null,
  decision: evalRes.decision,
}));
`
  );
  assert.equal(r2.data.recorded?.[genFile]?.type, "absent");
  assert.equal(r2.data.recorded?.[genFile]?.source, "app-server cleanup");
  assert.equal(r2.data.decision.action, "resume");
  assert.ok(r2.stdout.includes(formatIgnoredOrchestratorFileLog(genFile, "app-server cleanup")));
});

// ── (b) agent/operator edits a normal file after approval -> drift still detected ──
await test("(b) editing a normal file after approval still triggers PHASE_CHECKPOINT_DRIFT (delta drift)", async () => {
  const { repo, cfg, state } = makeStandaloneRepo({ prepare: `: > ${CLI_LATEST}` });
  const r = runDriver(
    repo,
    `
import fs from "node:fs";
import path from "node:path";
import { relayVerifierWithAppForTests, evaluateResumeBypassForTests } from ${JSON.stringify(autopilotUrl)};

const cfg = ${JSON.stringify(cfg)};
const state = ${JSON.stringify(state)};
await relayVerifierWithAppForTests("verify", cfg, state, { deltaPaths: [${JSON.stringify(MIG_PATH)}] }, async () => {
  return { ok: true, status: "completed", review: { decision: "PASS", findings: [] } };
});
// Real edit to a normal file after approval!
fs.writeFileSync(path.join(process.cwd(), "src", "app.js"), "export const v = 999;\\n");
const persisted = JSON.parse(fs.readFileSync(path.join(process.cwd(), ".autopilot", "state.json"), "utf8"));
const evalRes = evaluateResumeBypassForTests(cfg, persisted);
console.log("RESULT:" + JSON.stringify({ decision: evalRes.decision }));
`
  );
  assert.equal(r.data.decision.action, "escalate");
  assert.equal(r.data.decision.code, DRIFT_CODE);
  assert.equal(r.data.decision.evidence.reason, "delta drift");
});

// ── (c) agent edits the same orchestrator-written file later -> counts as a change ──
await test("(c) editing the same orchestrator-written file later counts as a real change and triggers drift", async () => {
  const { repo, cfg, state, baselineKey, mission } = makeStandaloneRepo({ prepare: `: > ${CLI_LATEST}` });
  const r = runDriver(
    repo,
    `
import fs from "node:fs";
import path from "node:path";
import { relayVerifierWithAppForTests, evaluateResumeBypassForTests } from ${JSON.stringify(autopilotUrl)};

const cfg = ${JSON.stringify(cfg)};
const state = ${JSON.stringify(state)};
await relayVerifierWithAppForTests("verify", cfg, state, { deltaPaths: [${JSON.stringify(MIG_PATH)}] }, async () => {
  return { ok: true, status: "completed", review: { decision: "PASS", findings: [] } };
});
const persisted = JSON.parse(fs.readFileSync(path.join(process.cwd(), ".autopilot", "state.json"), "utf8"));
// First verify approval is reused when only prepare_command touched cli-latest.
const beforeEdit = evaluateResumeBypassForTests(cfg, persisted);
// Now an agent edits that exact same orchestrator-written file!
fs.writeFileSync(path.join(process.cwd(), ${JSON.stringify(CLI_LATEST)}), "v4.0.0-agent-edit\\n");
const afterEdit = evaluateResumeBypassForTests(cfg, persisted);
console.log("RESULT:" + JSON.stringify({
  beforeEdit: beforeEdit.decision,
  afterEdit: afterEdit.decision,
  recorded: persisted[${JSON.stringify(ORCHESTRATOR_WRITTEN_STATE_KEY)}] || null,
}));
`
  );
  assert.equal(r.data.beforeEdit.action, "resume");
  assert.equal(r.data.afterEdit.action, "escalate");
  assert.equal(r.data.afterEdit.code, DRIFT_CODE);
  assert.equal(r.data.afterEdit.evidence.reason, "delta drift");

  // Also verify scopedDeltaChunks includes cli-latest after the agent edit, and
  // pruneMutatedOrchestratorWrittenFiles removes it from mission state.
  const persisted = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
  const chunks = scopedDeltaChunks(repo, baselineKey, {
    mission,
    declaredPaths: [],
    orchestratorWrittenFiles: persisted[ORCHESTRATOR_WRITTEN_STATE_KEY],
  });
  assert.ok(chunks.some((c) => c.path === CLI_LATEST), "agent edit to cli-latest must appear in scopedDeltaChunks");

  const pruned = pruneMutatedOrchestratorWrittenFiles(repo, persisted);
  assert.equal(pruned.changed, true);
  assert.deepEqual(pruned.pruned, [CLI_LATEST]);
  assert.equal(persisted[ORCHESTRATOR_WRITTEN_STATE_KEY], undefined);

  // Even if a later edit sets cli-latest back to empty, it is no longer ignored
  // once pruned after the agent edit.
  fs.writeFileSync(path.join(repo, CLI_LATEST), "");
  const chunksAfterPrune = scopedDeltaChunks(repo, baselineKey, {
    mission,
    declaredPaths: [],
    orchestratorWrittenFiles: persisted[ORCHESTRATOR_WRITTEN_STATE_KEY],
  });
  assert.ok(chunksAfterPrune.some((c) => c.path === CLI_LATEST), "pruned path must stay visible as a normal change");
});

// ── (c2) file already edited by implementer before prepare_command is NOT hidden ──
await test("(c2) file already modified by implementer before prepare_command is NOT marked orchestrator-written", async () => {
  const { repo, cfg, state } = makeStandaloneRepo({ prepare: `echo "prep-clobber" > src/app.js` });
  const r = runDriver(
    repo,
    `
import fs from "node:fs";
import path from "node:path";
import { relayVerifierWithAppForTests, evaluateResumeBypassForTests } from ${JSON.stringify(autopilotUrl)};

const cfg = ${JSON.stringify(cfg)};
const state = ${JSON.stringify(state)};
await relayVerifierWithAppForTests("verify", cfg, state, { deltaPaths: [${JSON.stringify(MIG_PATH)}] }, async () => {
  return { ok: true, status: "completed", review: { decision: "PASS", findings: [] } };
});
const persisted = JSON.parse(fs.readFileSync(path.join(process.cwd(), ".autopilot", "state.json"), "utf8"));
const evalRes = evaluateResumeBypassForTests(cfg, persisted);
console.log("RESULT:" + JSON.stringify({
  recorded: persisted[${JSON.stringify(ORCHESTRATOR_WRITTEN_STATE_KEY)}] || null,
  decision: evalRes.decision,
}));
`
  );
  assert.equal(r.data.recorded?.["src/app.js"], undefined, "agent-edited src/app.js must NOT be marked orchestrator-written");
  assert.equal(r.data.decision.action, "escalate");
  assert.equal(r.data.decision.code, DRIFT_CODE);
  assert.equal(r.data.decision.evidence.reason, "delta drift");
});

// ── (d) snapshot failure -> fail-safe, today's behaviour preserved ──
await test("(d) snapshot failure (returns null or throws) preserves today's behaviour without crashing", async () => {
  for (const mode of ["null", "throw"]) {
    const { repo, cfg, state } = makeStandaloneRepo({ prepare: `: > ${CLI_LATEST}` });
    const r = runDriver(
      repo,
      `
import fs from "node:fs";
import path from "node:path";
import { relayVerifierWithAppForTests, evaluateResumeBypassForTests, setOrchestratorSnapshotFnForTests } from ${JSON.stringify(autopilotUrl)};

setOrchestratorSnapshotFnForTests(${mode === "null" ? "() => null" : '() => { throw new Error("snapshot boom"); }'});
const cfg = ${JSON.stringify(cfg)};
const state = ${JSON.stringify(state)};
const vv = await relayVerifierWithAppForTests("verify", cfg, state, { deltaPaths: [${JSON.stringify(MIG_PATH)}] }, async () => {
  return { ok: true, status: "completed", review: { decision: "PASS", findings: [] } };
});
const evalRes = evaluateResumeBypassForTests(cfg, state);
console.log("RESULT:" + JSON.stringify({
  vvOk: vv?.ok === true,
  recorded: state[${JSON.stringify(ORCHESTRATOR_WRITTEN_STATE_KEY)}] || null,
  decision: evalRes.decision,
}));
`
    );
    assert.equal(r.data.vvOk, true, `verifier relay must still succeed on snapshot ${mode}`);
    assert.equal(r.data.recorded, null, `no orchestrator-written path recorded on snapshot ${mode}`);
    assert.equal(r.data.decision.action, "escalate", `today's drift behaviour preserved on snapshot ${mode}`);
    assert.equal(r.data.decision.code, DRIFT_CODE);
    assert.equal(r.data.decision.evidence.reason, "delta drift");
  }

  // Unit check: captureWorktreeContentSnapshot fails safely when git fails or throws.
  const { repo } = makeStandaloneRepo();
  assert.equal(captureWorktreeContentSnapshot(repo, { gitRunner: () => ({ status: 128, stdout: "", stderr: "fatal" }) }), null);
  assert.equal(captureWorktreeContentSnapshot(repo, { gitRunner: () => ({ error: new Error("ENOENT"), status: null }) }), null);
  assert.equal(captureWorktreeContentSnapshot(repo, { gitRunner: () => { throw new Error("boom"); } }), null);
  assert.equal(diffWorktreeSnapshots(repo, null, { ok: true, entries: new Map() }), null);
  assert.equal(diffWorktreeSnapshots(repo, { ok: true, entries: new Map() }, null), null);

  // runWithOrchestratorWriteTracking still executes fn and returns its value if snapshot fails.
  const st = {};
  const val = await runWithOrchestratorWriteTracking({
    repo,
    state: st,
    source: "verifier-db prepare",
    snapshotFn: () => { throw new Error("fail"); },
    fn: async () => "ok-value",
  });
  assert.equal(val, "ok-value");
  assert.equal(st[ORCHESTRATOR_WRITTEN_STATE_KEY], undefined);
});

// ── (e) unit contract: repeated orchestrator rewrites, mission-scoped key, malformed entries fail-closed ──
await test("(e) repeated orchestrator rewrites update hash; malformed entries fail closed; key is mission-scoped", async () => {
  const { repo } = makeStandaloneRepo();
  const state = {};

  // First rewrite by prepare_command: v3.8.0 -> ""
  const b1 = captureWorktreeContentSnapshot(repo);
  fs.writeFileSync(path.join(repo, CLI_LATEST), "");
  const a1 = captureWorktreeContentSnapshot(repo);
  const r1 = recordOrchestratorWrittenDiff({ repo, state, before: b1, after: a1, source: "verifier-db prepare" });
  assert.equal(r1.changed, true);
  assert.equal(state[ORCHESTRATOR_WRITTEN_STATE_KEY][CLI_LATEST].source, "verifier-db prepare");

  // Second rewrite by cleanup_command: "" -> "v3.9.0\n" (was dirty before, matches previous orchestrator record -> updated!)
  const b2 = captureWorktreeContentSnapshot(repo);
  fs.writeFileSync(path.join(repo, CLI_LATEST), "v3.9.0\n");
  const a2 = captureWorktreeContentSnapshot(repo);
  const r2 = recordOrchestratorWrittenDiff({ repo, state, before: b2, after: a2, source: "verifier-db cleanup" });
  assert.equal(r2.changed, true);
  assert.equal(state[ORCHESTRATOR_WRITTEN_STATE_KEY][CLI_LATEST].source, "verifier-db cleanup");
  assert.ok(matchOrchestratorWrittenPath(repo, CLI_LATEST, state[ORCHESTRATOR_WRITTEN_STATE_KEY]));

  // Malformed entries in state fail closed (never ignored).
  assert.equal(matchOrchestratorWrittenPath(repo, CLI_LATEST, { [CLI_LATEST]: { type: "file", hash: "bad" } }), null);
  assert.equal(matchOrchestratorWrittenPath(repo, CLI_LATEST, { [CLI_LATEST]: { type: "unknown" } }), null);

  // Key is included in MISSION_SCOPED_STATE_KEYS so new missions never inherit it.
  const autopilotSrc = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
  const m = autopilotSrc.match(/const MISSION_SCOPED_STATE_KEYS=Object\.freeze\(\[([\s\S]*?)\]\);/);
  assert.ok(m && m[1].includes("ORCHESTRATOR_WRITTEN_STATE_KEY"), "ORCHESTRATOR_WRITTEN_STATE_KEY must be in MISSION_SCOPED_STATE_KEYS");
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed}/${passed + failed} passed`);
if (failed > 0) process.exit(1);
