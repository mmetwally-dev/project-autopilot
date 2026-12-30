#!/usr/bin/env node
// Backlog #8 (Phase 2) E2E Regression Tests:
// Covers BOTH standalone and SpecKit loops using real `node scripts/autopilot.mjs run`
// subprocesses and a fast self-contained fake CLI (`cursor-agent`):
//   1. Focused phase PASS -> skips FULL, writes checkpoints/phase-1.json (with
//      reviewFindings, changedFiles, treeDigest, reviewRunId, reviewResultPath),
//      continues unattended to Phase 2.
//   2. Runtime delta touching a fast_gate_risk_paths file NOT listed in TASKS.md/tasks.md
//      triggers FULL and resets phasesSinceLastFull.
//   3. Single final-suite contract: final phase runs FULL once; post-phases final gate
//      reuses it on identical treeDigest (full suite runs ONCE, not twice, while
//      final_gate_commands still runs).
//   4. Cross-phase regression missed in Phase 1 caught at final FULL ->
//      attributeFailedTestsToPhases names Phase 1 -> late fix edits non-test source
//      file -> code_reviewer + verifier run mechanically -> final FULL re-runs & passes.
//   5. Exhausted fast_gate_final_fix_rounds escalates cleanly with failing tests and
//      candidate owner phase(s).
//   6. Mid-mission config switch back to "per_phase" resumes per-phase FULL cleanly.
//   7. Post-final code change (final-review fix round) invalidates
//      lastGreenFullTreeDigest and forces another FULL before mission completion.
//   8. Corrupt manifest in checkpoints/ is surfaced loudly during late-failure
//      attribution (never silently ignored).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withoutOuterGitGuard } from "./test-fixtures/workflow-order-harness.mjs";
import { PHASE_CHECKPOINT_SCHEMA } from "./fast-gate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(__dirname, "..");

const tempDirs = new Set();
process.on("exit", () => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

let passed = 0;
let failed = 0;

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${name} (${Date.now() - t0}ms)`);
    console.error(err?.stack || err);
  }
}

function git(cwd, args) {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: withoutOuterGitGuard(process.env),
    shell: false,
  });
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout || "").trim()}`);
  }
  return (r.stdout || "").trim();
}

// Self-contained Node script acting as the fake `cursor-agent` CLI.
// Runs cleanly both outside and inside Linux bubblewrap (single file, uses process.execPath).
function makeFakeBin() {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-fg-bin-"));
  tempDirs.add(binDir);
  const script = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write("fake-cursor-agent 1.0.0\\n");
  process.exit(0);
}

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { stdin += c; });
process.stdin.on("end", () => {
  const cwd = process.cwd();
  let scenario = "basic";
  try {
    scenario = fs.readFileSync(path.join(cwd, ".autopilot", ".fast-gate-scenario"), "utf8").trim();
  } catch {}

  const roleLine = (stdin.trimStart().split(/\\r?\\n/, 1)[0] || "");
  const role = roleLine.startsWith("ROLE=") ? roleLine.slice("ROLE=".length).trim() : "";

  const isLateFix = stdin.includes("late-failure repair round");
  const isFinalReview = /final repository review/i.test(stdin) || stdin.includes("MISSION_FINAL") || stdin.includes("Mission-final review FAIL") || stdin.includes("SpecKit mission-final review FAIL");
  const isFinalReviewFix = stdin.includes("Mission-final review FAIL") || stdin.includes("SpecKit mission-final review FAIL");

  function phaseNumberFromPrompt() {
    const m1 = stdin.match(/Phase:\\s*Phase\\s*(\\d+)/i) || stdin.match(/##\\s*Phase\\s*(\\d+)/i) || stdin.match(/Phase\\s+(\\d+)\\s*\\/\\s*\\d+/i);
    if (m1) return Number(m1[1]);
    if (stdin.includes("src/p3.js") || stdin.includes("Phase 3")) return 3;
    if (stdin.includes("src/p2.js") || stdin.includes("Phase 2")) return 2;
    return 1;
  }

  function finishTask(summary) {
    process.stdout.write(summary + "\\nAUTOPILOT_TASK_RESULT=" + JSON.stringify({
      summary,
      taskLocalCheck: { command: "check", status: "passed", exitCode: 0, summary: "ok" }
    }) + "\\n");
    process.exit(0);
  }

  function finishReview(decision, findings = []) {
    process.stdout.write("AUTOPILOT_REVIEW=" + JSON.stringify({ decision, findings }) + "\\n");
    process.exit(0);
  }

  if (role === "implementer") {
    if (isLateFix) {
      fs.mkdirSync(path.join(cwd, ".autopilot"), { recursive: true });
      fs.appendFileSync(path.join(cwd, ".autopilot", "late-fix-prompts.log"), stdin + "\\n===END===\\n");
      if (scenario === "exhaust_late_fix") {
        // Edit only a test comment without fixing the broken source file
        const p = path.join(cwd, "tests", "p1.test.js");
        fs.appendFileSync(p, "// still broken attempt\\n");
        return finishTask("Attempted fix without resolving root cause.");
      }
      // Fix the Phase 1 cross-phase regression in non-test source file src/p1.js!
      fs.writeFileSync(path.join(cwd, "src", "p1.js"), "export const p1 = 'fixed';\\n");
      return finishTask("Fixed cross-phase regression in src/p1.js.");
    }

    if (isFinalReviewFix) {
      fs.writeFileSync(path.join(cwd, "src", "p2.js"), "export const p2 = 'post-final-review-fixed';\\n");
      fs.writeFileSync(path.join(cwd, ".autopilot", ".final-review-fixed"), "1");
      return finishTask("Applied final review fix to src/p2.js.");
    }

    const pNum = phaseNumberFromPrompt();
    if (pNum === 1) {
      if (scenario === "cross_phase_fix" || scenario === "exhaust_late_fix" || scenario === "corrupt_manifest") {
        fs.writeFileSync(path.join(cwd, "src", "p1.js"), "export const p1 = 'BROKEN_IN_FULL';\\n");
      } else {
        fs.writeFileSync(path.join(cwd, "src", "p1.js"), "export const p1 = 'ok-v2';\\n");
      }
      return finishTask("Implemented phase 1 in src/p1.js.");
    }

    if (pNum === 2) {
      fs.writeFileSync(path.join(cwd, "src", "p2.js"), "export const p2 = 'ok-v2';\\n");
      if (scenario === "runtime_risk_path") {
        fs.mkdirSync(path.join(cwd, "src", "risk"), { recursive: true });
        fs.writeFileSync(path.join(cwd, "src", "risk", "billing.js"), "export const billing = 2;\\n");
      }
      if (scenario === "switch_to_per_phase") {
        const cfgFile = path.join(cwd, ".autopilot", "config.json");
        const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
        if (cfg.tests) cfg.tests.full_confirmation_cadence = "per_phase";
        if (cfg.gates) cfg.gates.full_confirmation_cadence = "per_phase";
        fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
        const future = (Date.now() / 1000) + 5;
        fs.utimesSync(cfgFile, future, future);
      }
      if (scenario === "corrupt_manifest") {
        const state = JSON.parse(fs.readFileSync(path.join(cwd, ".autopilot", "state.json"), "utf8"));
        const mdir = path.join(cwd, ".autopilot", "missions", state.mission, "checkpoints");
        fs.mkdirSync(mdir, { recursive: true });
        fs.writeFileSync(path.join(mdir, "phase-9.json"), "{ corrupt json !!!");
      }
      return finishTask("Implemented phase 2 in src/p2.js.");
    }

    if (pNum === 3) {
      fs.writeFileSync(path.join(cwd, "src", "p3.js"), "export const p3 = 'ok-v2';\\n");
      return finishTask("Implemented phase 3 in src/p3.js.");
    }

    return finishTask("Implemented task.");
  }

  if (role === "code_reviewer") {
    if (isFinalReview && scenario === "post_final_invalidation") {
      const alreadyFixed = fs.existsSync(path.join(cwd, ".autopilot", ".final-review-fixed"));
      if (!alreadyFixed) {
        return finishReview("FAIL", ["Final review: update src/p2.js to post-final-review-fixed."]);
      }
      return finishReview("PASS", []);
    }
    if (!isFinalReview && !isLateFix && phaseNumberFromPrompt() === 1 && scenario === "basic_and_single_final") {
      return finishReview("PASS", ["Non-blocking note on src/p1.js"]);
    }
    return finishReview("PASS", []);
  }

  if (role === "verifier") {
    return finishReview("PASS", []);
  }

  // Fallback for any other role
  return finishReview("PASS", []);
});
`;
  if (process.platform === "win32") {
    const jsPath = path.join(binDir, "fake-cursor.mjs");
    fs.writeFileSync(jsPath, script);
    fs.writeFileSync(path.join(binDir, "cursor-agent.cmd"), `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\nexit /b %errorlevel%\r\n`);
  } else {
    const target = path.join(binDir, "cursor-agent");
    fs.writeFileSync(target, script);
    fs.chmodSync(target, 0o755);
  }
  return binDir;
}

function makeFixtureRepo({ framework, scenario, phasesCount = 2, fastGateFinalFixRounds = 3, finalCommands = ["node scripts/final-build.mjs"] }) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `ap-fg-${framework}-${scenario}-`));
  tempDirs.add(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "fg-test@example.invalid"]);
  git(repo, ["config", "user.name", "Fast Gate Test"]);

  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });

  fs.writeFileSync(path.join(repo, "src", "p1.js"), "export const p1 = 'init';\n");
  fs.writeFileSync(path.join(repo, "src", "p2.js"), "export const p2 = 'init';\n");
  fs.writeFileSync(path.join(repo, "src", "p3.js"), "export const p3 = 'init';\n");
  fs.writeFileSync(path.join(repo, "tests", "p1.test.js"), "// test p1\n");
  fs.writeFileSync(path.join(repo, "tests", "p2.test.js"), "// test p2\n");
  fs.writeFileSync(path.join(repo, "tests", "p3.test.js"), "// test p3\n");

  // The Vitest shim delegates to this runner; related retries also use it directly.
  // --related passes even when src/p1.js has BROKEN_IN_FULL (simulating a cross-phase regression
  // missed by Phase 1's focused gate); --full fails on tests/p1.test.js referencing src/p1.js.
  fs.writeFileSync(path.join(repo, "scripts", "test-runner.mjs"), `import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const isFull = args.includes("--full") || args[0] === "run";
const relIdx = args.indexOf("--related");
const files = relIdx !== -1 ? args.slice(relIdx + 1) : [];
const outputFile = args.find((arg) => arg.startsWith("--outputFile.json="))?.slice("--outputFile.json=".length);
const logPath = path.join(process.cwd(), ".autopilot", "test-invocations.jsonl");
fs.mkdirSync(path.dirname(logPath), { recursive: true });

let ok = true;
if (isFull) {
  const p1 = fs.readFileSync(path.join(process.cwd(), "src", "p1.js"), "utf8");
  if (p1.includes("BROKEN_IN_FULL")) {
    ok = false;
  }
}

fs.appendFileSync(logPath, JSON.stringify({ mode: isFull ? "full" : "related", files, ok, outputFile, args, at: new Date().toISOString() }) + "\\n");
if (outputFile) {
  const testResults = [1, 2, 3].map((n) => {
    const failed = !ok && n === 1;
    return { name: path.join(process.cwd(), "tests", "p" + n + ".test.js"), status: failed ? "failed" : "passed", assertionResults: [{ status: failed ? "failed" : "passed", fullName: n === 1 ? "phase1 > cross-phase invariant" : "phase " + n, failureMessages: failed ? ["AssertionError: cross-phase invariant"] : [] }] };
  });
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, JSON.stringify({ testResults, numFailedTestSuites: ok ? 0 : 1, numFailedTests: ok ? 0 : 1, numTotalTestSuites: 3, numTotalTests: 3, success: ok }));
}
console.log(ok ? "Test Files  3 passed (3)\\nTests  3 passed (3)" : "Test Files  1 failed | 2 passed (3)\\nTests  1 failed | 2 passed (3)");
if (!ok) {
  console.error("FAIL tests/p1.test.js > phase1 > cross-phase invariant");
  console.error("AssertionError: expected src/p1.js to not contain BROKEN_IN_FULL");
  console.error("    at tests/p1.test.js:1:1");
  console.error("    at src/p1.js:1:1");
  process.exit(1);
}
console.log(isFull ? "FULL TEST SUITE PASSED (3 passed)" : "RELATED TESTS PASSED (" + files.length + " files)");
`);

  const vitestBin = path.join(repo, "node_modules", ".bin");
  fs.mkdirSync(vitestBin, { recursive: true });
  const vitestShim = path.join(vitestBin, "vitest");
  fs.writeFileSync(vitestShim, `#!/usr/bin/env node\nimport("../../scripts/test-runner.mjs");\n`);
  fs.chmodSync(vitestShim, 0o755);

  fs.writeFileSync(path.join(repo, "scripts", "final-build.mjs"), `import fs from "node:fs";
import path from "node:path";
const logPath = path.join(process.cwd(), ".autopilot", "final-build-invocations.jsonl");
fs.mkdirSync(path.dirname(logPath), { recursive: true });
fs.appendFileSync(logPath, JSON.stringify({ ok: true, at: new Date().toISOString() }) + "\\n");
console.log("FINAL BUILD OK");
`);

  const missionName = "1-fast-gate";
  const speckitFeature = "001-fast-gate";
  const requestText = `fast-gate ${framework} ${scenario}`;
  const tasksLines = [
    "# Tasks",
    "",
    "## Phase 1: Core",
    "- [ ] 1.1 Update `src/p1.js` — accept: updated ; verify: check",
    "",
    "## Phase 2: Feature",
    "- [ ] 2.1 Update `src/p2.js` — accept: updated ; verify: check",
  ];
  if (phasesCount >= 3) {
    tasksLines.push("", "## Phase 3: Polish", "- [ ] 3.1 Update `src/p3.js` — accept: updated ; verify: check");
  }
  tasksLines.push("");

  if (framework === "speckit") {
    const workflowDir = path.join(repo, ".specify", "workflows", "speckit");
    fs.mkdirSync(workflowDir, { recursive: true });
    fs.writeFileSync(path.join(workflowDir, "workflow.yml"), [
      "- id: specify", "  type: command", "  command: /speckit.specify",
      "- id: review-spec", "  type: gate", "  message: Review the spec",
      "- id: plan", "  type: command", "  command: /speckit.plan",
      "- id: review-plan", "  type: gate", "  message: Review the plan",
      "- id: tasks", "  type: command", "  command: /speckit.tasks",
      "- id: review-tasks", "  type: gate", "  message: Review the tasks",
      "- id: implement", "  type: command", "  command: /speckit.implement", "",
    ].join("\n"));
    const featureDir = path.join(repo, "specs", speckitFeature);
    fs.mkdirSync(featureDir, { recursive: true });
    fs.writeFileSync(path.join(featureDir, "spec.md"), "# Spec\n\nFast gate test spec.\n");
    fs.writeFileSync(path.join(featureDir, "plan.md"), "# Plan\n\nFast gate test plan.\n");
    fs.writeFileSync(path.join(featureDir, "tasks.md"), tasksLines.join("\n"));
    fs.writeFileSync(path.join(repo, ".specify", "feature.json"), JSON.stringify({
      feature_directory: `specs/${speckitFeature}`,
    }, null, 2));
  }

  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "initial fixture"]);

  // Write .autopilot config, mission artifacts (for standalone), scenario file, and tasks_ready state
  const missionDir = path.join(repo, ".autopilot", "missions", missionName);
  fs.mkdirSync(missionDir, { recursive: true });
  if (framework === "standalone") {
    fs.writeFileSync(path.join(missionDir, "PLAN.md"), "# Plan\n\nDeliverables:\n- `src/p1.js`\n- `src/p2.js`\n- `src/p3.js`\n- `src/risk/billing.js`\n- `tests/p1.test.js`\n");
    fs.writeFileSync(path.join(missionDir, "TASKS.md"), tasksLines.join("\n"));
  }

  fs.writeFileSync(path.join(repo, ".autopilot", ".fast-gate-scenario"), scenario);

  const config = {
    schema_version: "4.0",
    project: { planning_framework: framework },
    roles: Object.fromEntries(["planner", "plan_reviewer", "implementer", "code_reviewer", "verifier"].map((role) => [
      role, { cli: "cursor", model: "", reasoning: "", variant: "", resume_session: false },
    ])),
    workflow: {
      code_review_per_phase: true,
      final_review: true,
      standalone_spec: false,
      pause_for_plan_approval: false,
    },
    tests: {
      gate_commands: ["./node_modules/.bin/vitest run"],
      final_gate_commands: finalCommands,
      baseline_check: true,
      retry_gate: "related",
      retry_test_command: "node scripts/test-runner.mjs --related {files}",
      full_confirmation_cadence: "risk_or_final",
      fast_gate_risk_paths: ["src/risk/**"],
      fast_gate_full_every_n_phases: 0,
      fast_gate_final_fix_rounds: fastGateFinalFixRounds,
      gate_network: true,
    },
    retries: {
      plan_revisions: 2,
      final_review_fix_rounds: 2,
      implementation: 5,
      verification: 5,
      cli_errors: 3,
      infrastructure: 3,
    },
    time_limits: {
      retry_wait_seconds: 0,
    },
    safety: { allow_git_commit: false, allow_git_push: false, allow_destructive_operations: false },
  };
  fs.writeFileSync(path.join(repo, ".autopilot", "config.json"), JSON.stringify(config, null, 2));

  const state = {
    phase: "tasks_ready",
    step: "tasks_ready",
    mission: missionName,
    missionSeq: 1,
    planningRequest: requestText,
    ...(framework === "speckit" ? { speckitFeatureDir: speckitFeature } : {}),
    baselineCheck: { status: "pending" },
  };
  fs.writeFileSync(path.join(repo, ".autopilot", "state.json"), JSON.stringify(state, null, 2));

  return { repo, missionDir, requestText };
}

const TIMEOUT_FACTOR = (() => {
  const v = Number(process.env.AP_TEST_TIMEOUT_FACTOR);
  return Number.isFinite(v) && v > 0 ? v : 1;
})();

function runAutopilot(repo, binDir, requestText, timeoutMs = 90000) {
  const delimiter = process.platform === "win32" ? ";" : ":";
  const base = withoutOuterGitGuard(process.env);
  const env = { ...base, PATH: `${binDir}${delimiter}${base.PATH || ""}` };
  const effectiveTimeout = Math.ceil(timeoutMs * TIMEOUT_FACTOR);
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [path.join(skillRoot, "scripts", "autopilot.mjs"), "run", requestText, "--repo", repo],
      { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"], shell: false }
    );
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGKILL"); } catch {}
    }, effectiveTimeout);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ status: code, timedOut, stdout, stderr });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ status: 1, timedOut, stdout, stderr: `${stderr}\n${err?.message || err}` });
    });
  });
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs.readFileSync(filePath, "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

function readMissionRunResults(missionDir) {
  const runsDir = path.join(missionDir, "runs");
  if (!fs.existsSync(runsDir)) return [];
  return fs.readdirSync(runsDir)
    .map((name) => path.join(runsDir, name, "result.json"))
    .filter((p) => fs.existsSync(p))
    .map((p) => JSON.parse(fs.readFileSync(p, "utf8")))
    .sort((a, b) => String(a.started_at || a.startedAt || "").localeCompare(String(b.started_at || b.startedAt || "")) || String(a.run_id || "").localeCompare(String(b.run_id || "")));
}

const binDir = makeFakeBin();

await Promise.all(["standalone", "speckit"].map(async (framework) => {
  // Scenarios 1 & 3: Focused phase PASS skips FULL + writes checkpoints/phase-1.json +
  // continues unattended to Phase 2 + Single final-suite contract (full runs ONCE post-baseline!)
  await test(`[${framework}] 1 & 3: focused phase skips FULL, writes checkpoint manifest, single final-suite reuse`, async () => {
    const { repo, missionDir, requestText } = makeFixtureRepo({
      framework,
      scenario: "basic_and_single_final",
      phasesCount: 2,
    });
    const res = await runAutopilot(repo, binDir, requestText);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);

    const state = readJson(path.join(repo, ".autopilot", "state.json"));
    assert.equal(state.phase, "complete");
    assert.equal(state.fastGate.cadence, "risk_or_final");
    assert.equal(state.fastGate.phasesSinceLastFull, 0);
    assert.deepEqual(state.fastGate.unconfirmedPhases, []);
    assert.ok(typeof state.fastGate.lastGreenFullTreeDigest === "string" && state.fastGate.lastGreenFullTreeDigest.length > 0);

    // Checkpoint phase-1.json: skipped FULL, has reviewFindings, changedFiles, treeDigest, reviewRunId, reviewResultPath
    const cp1 = readJson(path.join(missionDir, "checkpoints", "phase-1.json"));
    assert.equal(cp1.schema, PHASE_CHECKPOINT_SCHEMA);
    assert.equal(cp1.phaseNumber, 1);
    assert.equal(cp1.fullConfirmed, false);
    assert.equal(cp1.fullReason, "focused_phase_pass");
    assert.ok(cp1.changedFiles.some((f) => f.path === "src/p1.js" && /^[a-f0-9]{64}$/.test(f.sha256)), JSON.stringify(cp1.changedFiles));
    assert.ok(typeof cp1.treeDigest === "string" && cp1.treeDigest.length > 0);
    assert.ok(Array.isArray(cp1.reviewFindings) && cp1.reviewFindings.some((f) => String(f).includes("src/p1.js")), JSON.stringify(cp1.reviewFindings));
    assert.ok(cp1.reviewRunId, "expected reviewRunId");
    assert.ok(cp1.reviewResultPath && cp1.reviewResultPath.endsWith("/result.json"), cp1.reviewResultPath);

    // Checkpoint phase-2.json: FULL confirmed (final_phase)
    const cp2 = readJson(path.join(missionDir, "checkpoints", "phase-2.json"));
    assert.equal(cp2.phaseNumber, 2);
    assert.equal(cp2.fullConfirmed, true);
    assert.equal(cp2.fullReason, "final_phase");
    assert.equal(cp2.priorCheckpointId, "phase-1");

    // Watch events
    const events = readJsonl(path.join(missionDir, "watch-events.jsonl"));
    const fgCheckpoints = events.filter((e) => e.type === "fast_gate_checkpoint");
    assert.equal(fgCheckpoints.length, 2, JSON.stringify(fgCheckpoints));
    assert.equal(fgCheckpoints[0].phase, 1);
    assert.equal(fgCheckpoints[0].fullConfirmed, false);
    assert.equal(fgCheckpoints[0].reason, "focused_phase_pass");
    assert.equal(fgCheckpoints[0].phasesSinceLastFull, 1);
    assert.equal(fgCheckpoints[1].phase, 2);
    assert.equal(fgCheckpoints[1].fullConfirmed, true);
    assert.equal(fgCheckpoints[1].reason, "final_phase");

    const fgFinals = events.filter((e) => e.type === "fast_gate_final");
    assert.ok(fgFinals.length >= 1 && fgFinals.every((e) => e.required === false && e.reason === "unchanged_tree_reuse"), JSON.stringify(fgFinals));

    // Single final-suite contract: 1 baseline --full + EXACTLY 1 post-baseline --full (NOT 2!)
    const invocations = readJsonl(path.join(repo, ".autopilot", "test-invocations.jsonl"));
    const fullRuns = invocations.filter((i) => i.mode === "full");
    const relatedRuns = invocations.filter((i) => i.mode === "related");
    assert.equal(fullRuns.length, 2, `expected 1 baseline + 1 final FULL (total 2), got ${fullRuns.length}: ${JSON.stringify(invocations)}`);
    const instrumentedRuns = fullRuns.filter((i) => i.outputFile);
    assert.ok(instrumentedRuns.length > 0, `expected injected JSON reporter: ${JSON.stringify(fullRuns)}`);
    for (const run of instrumentedRuns) {
      assert.ok(run.args.includes("--reporter=json"));
      const artifact = readJson(run.outputFile);
      assert.equal(artifact.testResults.length, artifact.numTotalTestSuites);
      assert.equal(artifact.success, run.ok);
    }
    assert.ok(relatedRuns.length >= 2, `expected related gates on Phase 1 & Phase 2, got ${relatedRuns.length}`);

    // final_gate_commands still ran (1 baseline + 1 post-phases final gate = 2)!
    const buildRuns = readJsonl(path.join(repo, ".autopilot", "final-build-invocations.jsonl"));
    assert.equal(buildRuns.length, 2, `final_gate_commands must execute on baseline and post-phases final gate (got ${buildRuns.length})`);
  });

  // Scenario 2: Runtime delta touching a fast_gate_risk_paths file NOT listed in TASKS.md/tasks.md
  // triggers FULL and resets phasesSinceLastFull
  await test(`[${framework}] 2: runtime delta hitting fast_gate_risk_paths (unlisted in tasks) triggers FULL and resets phasesSinceLastFull`, async () => {
    const { repo, missionDir, requestText } = makeFixtureRepo({
      framework,
      scenario: "runtime_risk_path",
      phasesCount: 3,
      finalCommands: [],
    });
    const res = await runAutopilot(repo, binDir, requestText);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);

    const state = readJson(path.join(repo, ".autopilot", "state.json"));
    assert.equal(state.phase, "complete");
    // Planned schedule from TASKS.md/tasks.md did NOT know about Phase 2's runtime risk edit
    assert.deepEqual(state.fastGate.plannedSchedule.map((e) => e.phaseNumber), [3], JSON.stringify(state.fastGate.plannedSchedule));

    const cp1 = readJson(path.join(missionDir, "checkpoints", "phase-1.json"));
    const cp2 = readJson(path.join(missionDir, "checkpoints", "phase-2.json"));
    const cp3 = readJson(path.join(missionDir, "checkpoints", "phase-3.json"));
    assert.equal(cp1.fullConfirmed, false);
    assert.equal(cp2.fullConfirmed, true);
    assert.equal(cp2.fullReason, "risk_path");
    assert.deepEqual(cp2.matchedRiskGlobs, ["src/risk/**"]);
    assert.equal(cp3.fullConfirmed, true);
    assert.equal(cp3.fullReason, "final_phase");

    const events = readJsonl(path.join(missionDir, "watch-events.jsonl"));
    const p2Ev = events.find((e) => e.type === "fast_gate_checkpoint" && e.phase === 2);
    assert.ok(p2Ev, "expected fast_gate_checkpoint event for phase 2");
    assert.equal(p2Ev.fullConfirmed, true);
    assert.equal(p2Ev.reason, "risk_path");
    assert.deepEqual(p2Ev.matchedRiskGlobs, ["src/risk/**"]);
    assert.equal(p2Ev.phasesSinceLastFull, 0);

    // 1 baseline + 1 risk FULL (Phase 2) + 1 final FULL (Phase 3) = 3 total
    const fullRuns = readJsonl(path.join(repo, ".autopilot", "test-invocations.jsonl")).filter((i) => i.mode === "full");
    assert.equal(fullRuns.length, 3, JSON.stringify(fullRuns));
  });

  // Scenario 4: Cross-phase regression missed in Phase 1 caught at final FULL ->
  // attributeFailedTestsToPhases names Phase 1 -> late fix edits non-test source file ->
  // code_reviewer + verifier run mechanically -> final FULL re-runs and passes!
  await test(`[${framework}] 4: cross-phase regression attributed to Phase 1 -> late fix edits source -> mechanical review + verifier -> FULL passes`, async () => {
    const { repo, missionDir, requestText } = makeFixtureRepo({
      framework,
      scenario: "cross_phase_fix",
      phasesCount: 2,
      finalCommands: [],
    });
    const res = await runAutopilot(repo, binDir, requestText);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);

    const state = readJson(path.join(repo, ".autopilot", "state.json"));
    assert.equal(state.phase, "complete");
    assert.equal(state.fastGate.finalFixRoundsUsed, 1);
    assert.equal(state.finalReviewFixRoundsUsed, undefined, "fastGate late-fix rounds must stay separate from finalReviewFixRoundsUsed");

    // Verify implementer late-fix prompt named Phase 1 and tests/p1.test.js
    const latePromptLog = fs.readFileSync(path.join(repo, ".autopilot", "late-fix-prompts.log"), "utf8");
    assert.match(latePromptLog, /Phase 1/i, "late-fix brief must name candidate owner Phase 1");
    assert.match(latePromptLog, /tests\/p1\.test\.js/, "late-fix brief must name failing test tests/p1.test.js");

    // Verify watch event recorded attribution to Phase 1
    const events = readJsonl(path.join(missionDir, "watch-events.jsonl"));
    const lateFailEv = events.find((e) => e.type === "fast_gate_late_failure");
    assert.ok(lateFailEv, "expected fast_gate_late_failure watch event");
    assert.ok(lateFailEv.attributedPhases.some((p) => p.phaseNumber === 1), JSON.stringify(lateFailEv.attributedPhases));

    // Verify mechanical code_reviewer + verifier ran AFTER late-fix implementer!
    const runResults = readMissionRunResults(missionDir);
    const lateImplIdx = runResults.findIndex((e) => e.role === "implementer" && String(e.task_ref || e.taskRef || "").startsWith(`fast-gate-fix-${framework}-round-1`));
    const lateRevIdx = runResults.findIndex((e) => e.role === "code_reviewer" && String(e.task_ref || e.taskRef || "").startsWith(`fast-gate-fix-${framework}-r1-review`));
    const lateVerIdx = runResults.findIndex((e) => e.role === "verifier" && String(e.task_ref || e.taskRef || "").startsWith(`fast-gate-fix-${framework}-r1-verify`));
    assert.ok(lateImplIdx !== -1, `expected late-fix implementer run in ${JSON.stringify(runResults.map((e) => [e.role, e.task_ref || e.taskRef]))}`);
    assert.ok(lateRevIdx > lateImplIdx, `expected mechanical code_reviewer after late-fix implementer (impl=${lateImplIdx}, rev=${lateRevIdx})`);
    assert.ok(lateVerIdx > lateRevIdx, `expected mechanical verifier after mechanical code_reviewer (rev=${lateRevIdx}, ver=${lateVerIdx})`);

    // Final FULL failed once, then re-ran and passed!
    const fullRuns = readJsonl(path.join(repo, ".autopilot", "test-invocations.jsonl")).filter((i) => i.mode === "full");
    // baseline (pass) + Phase 2 FULL (fail) + re-run FULL after late fix (pass) = 3
    assert.equal(fullRuns.length, 3, JSON.stringify(fullRuns));
    assert.equal(fullRuns[1].ok, false);
    assert.equal(fullRuns[2].ok, true);
  });

  // Scenario 5: Exhausted fast_gate_final_fix_rounds escalates cleanly with failing tests & candidate owner phase(s)
  await test(`[${framework}] 5: exhausted fast_gate_final_fix_rounds escalates cleanly with failing tests and owner phase`, async () => {
    const { repo, missionDir, requestText } = makeFixtureRepo({
      framework,
      scenario: "exhaust_late_fix",
      phasesCount: 2,
      fastGateFinalFixRounds: 2,
      finalCommands: [],
    });
    const res = await runAutopilot(repo, binDir, requestText);
    assert.notEqual(res.status, 0, "expected non-zero exit when fast_gate_final_fix_rounds is exhausted");

    const state = readJson(path.join(repo, ".autopilot", "state.json"));
    assert.equal(state.phase, "escalated");
    assert.equal(state.step, "fast_gate_final_fix_exhausted");
    assert.equal(state.fastGate.finalFixRoundsUsed, 2);
    assert.ok(state.fastGate.lastEscalation, "expected lastEscalation diagnostic on state.fastGate");
    assert.match(state.fastGate.lastEscalation.message, /tests\/p1\.test\.js/);
    assert.match(state.fastGate.lastEscalation.message, /Phase 1/);

    const combinedOut = `${res.stdout}\n${res.stderr}`;
    assert.match(combinedOut, /tests\/p1\.test\.js/, combinedOut);
    assert.match(combinedOut, /Phase 1/, combinedOut);

    const events = readJsonl(path.join(missionDir, "watch-events.jsonl"));
    const escEv = events.find((e) => e.type === "escalation" && e.reason === "fast_gate_final_fix_exhausted");
    assert.ok(escEv, "expected escalation watch event");
    assert.ok(escEv.attributedPhases.some((p) => p.phaseNumber === 1), JSON.stringify(escEv));
  });

  // Scenario 6: Mid-mission config switch back to "per_phase" resumes per-phase FULL cleanly
  await test(`[${framework}] 6: mid-mission config switch back to per_phase resumes per-phase FULL cleanly`, async () => {
    const { repo, missionDir, requestText } = makeFixtureRepo({
      framework,
      scenario: "switch_to_per_phase",
      phasesCount: 3,
      finalCommands: [],
    });
    const res = await runAutopilot(repo, binDir, requestText);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);

    const state = readJson(path.join(repo, ".autopilot", "state.json"));
    assert.equal(state.phase, "complete");
    assert.equal(state.fastGate.cadence, "per_phase");

    // Phase 1 skipped FULL (risk_or_final), Phase 2 & Phase 3 BOTH ran FULL after config switch to per_phase!
    const cp1 = readJson(path.join(missionDir, "checkpoints", "phase-1.json"));
    assert.equal(cp1.fullConfirmed, false);

    const fullRuns = readJsonl(path.join(repo, ".autopilot", "test-invocations.jsonl")).filter((i) => i.mode === "full");
    // 1 baseline + Phase 2 FULL + Phase 3 FULL = 3
    assert.equal(fullRuns.length, 3, `expected 1 baseline + Phase 2 FULL + Phase 3 FULL (total 3), got ${fullRuns.length}: ${JSON.stringify(fullRuns)}`);
  });

  // Scenario 7: Post-final code change (final-review fix round) invalidates lastGreenFullTreeDigest
  // and forces another FULL before mission completion
  await test(`[${framework}] 7: post-final code change in final-review fix round invalidates treeDigest and forces another FULL`, async () => {
    const { repo, missionDir, requestText } = makeFixtureRepo({
      framework,
      scenario: "post_final_invalidation",
      phasesCount: 2,
      finalCommands: [],
    });
    const res = await runAutopilot(repo, binDir, requestText);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);

    const state = readJson(path.join(repo, ".autopilot", "state.json"));
    assert.equal(state.phase, "complete");

    const cp2 = readJson(path.join(missionDir, "checkpoints", "phase-2.json"));
    assert.notEqual(state.fastGate.lastGreenFullTreeDigest, cp2.treeDigest, "treeDigest must advance after post-final-review fix");

    // 1 baseline + 1 final phase FULL + 1 post-final-review FULL (after fix round changed src/p2.js) = 3!
    const fullRuns = readJsonl(path.join(repo, ".autopilot", "test-invocations.jsonl")).filter((i) => i.mode === "full");
    assert.equal(fullRuns.length, 3, `expected baseline + final phase FULL + post-final-review FULL (total 3), got ${fullRuns.length}`);

    const events = readJsonl(path.join(missionDir, "watch-events.jsonl"));
    const postFinalEv = events.find((e) => e.type === "fast_gate_final" && e.postFinalReview === true && e.required === true);
    assert.ok(postFinalEv, `expected postFinalReview required fast_gate_final event in ${JSON.stringify(events.filter((e) => e.type === "fast_gate_final"))}`);
    assert.equal(postFinalEv.reason, "tree_changed_since_full");
  });

  // Scenario 8: Corrupt manifest in checkpoints/ is surfaced loudly during late-failure attribution
  await test(`[${framework}] 8: corrupt manifest in checkpoints/ is surfaced loudly during late-failure attribution`, async () => {
    const { repo, missionDir, requestText } = makeFixtureRepo({
      framework,
      scenario: "corrupt_manifest",
      phasesCount: 2,
      fastGateFinalFixRounds: 2,
      finalCommands: [],
    });
    const res = await runAutopilot(repo, binDir, requestText);
    assert.equal(res.status, 0, `expected exit 0, got ${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);

    const combinedOut = `${res.stdout}\n${res.stderr}`;
    assert.match(combinedOut, /phase-9\.json/, "corrupt manifest filename must be logged loudly");
    assert.match(combinedOut, /Corrupt phase checkpoint manifest/i, "warning text must surface corruption loudly");

    const state = readJson(path.join(repo, ".autopilot", "state.json"));
    assert.ok(Array.isArray(state.fastGate.corruptManifestWarnings) && state.fastGate.corruptManifestWarnings.some((w) => w.file === "phase-9.json"), JSON.stringify(state.fastGate.corruptManifestWarnings));

    const events = readJsonl(path.join(missionDir, "watch-events.jsonl"));
    const corruptEv = events.find((e) => e.type === "fast_gate_corrupt_manifest");
    assert.ok(corruptEv && corruptEv.corrupt.some((c) => c.file === "phase-9.json"), JSON.stringify(corruptEv));

    const latePromptLog = fs.readFileSync(path.join(repo, ".autopilot", "late-fix-prompts.log"), "utf8");
    assert.match(latePromptLog, /phase-9\.json/, "corrupt manifest warning must also be included in late-fix prompt");
  });
}));

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
