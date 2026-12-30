// Backlog #4: gates.final_commands (tests.final_gate_commands) runs once after
// the last phase and before final review, not per phase. Failure returns to
// the implementer with command + log tail, then reruns; empty = no-op;
// unchanged digest after a pass = not rerun on resume.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-final-gate-"));
const tools = fs.mkdtempSync(path.join(os.tmpdir(), "ap-final-gate-tools-"));

function git(cwd, args) {
  const r = spawnSync("git", args, {cwd, encoding: "utf8"});
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout;
}

git(tmp, ["init", "-q"]);
git(tmp, ["config", "user.email", "test@example.invalid"]);
git(tmp, ["config", "user.name", "Test"]);
fs.writeFileSync(path.join(tmp, "app.js"), "export const ok = true;\n");
git(tmp, ["add", "-A"]);
git(tmp, ["commit", "-q", "-m", "init"]);

process.argv.push("--repo", tmp);
const {DEFAULTS, toRuntimeConfig} = await import("./config-layout.mjs");
const {validateNewConfig} = await import("./config-validation.mjs");
const {gates, runFinalGateBeforeReview} = await import("./autopilot.mjs");
const {buildGateEntries, gateRow, decodeLiveProgress, renderFinalReviewStage} = await import("./watch-report.mjs");

try {
  // 1. Config mapping, default, and validation.
  assert.deepEqual(DEFAULTS.tests.final_gate_commands, []);
  const rtDefault = toRuntimeConfig(DEFAULTS);
  assert.deepEqual(rtDefault.gates.final_commands, []);
  const rtSet = toRuntimeConfig({tests: {final_gate_commands: ["npm run build"]}});
  assert.deepEqual(rtSet.gates.final_commands, ["npm run build"]);
  const valid = validateNewConfig({tests: {final_gate_commands: ["npm run build"]}});
  assert.equal(valid.errors.length, 0, `expected valid config, got: ${JSON.stringify(valid.errors)}`);
  const invalidType = validateNewConfig({tests: {final_gate_commands: "npm run build"}});
  assert.ok(invalidType.errors.length > 0);
  const invalidElem = validateNewConfig({tests: {final_gate_commands: [123]}});
  assert.ok(invalidElem.errors.length > 0);

  const runner = path.join(tools, "run.cjs");
  const callsFile = path.join(tools, "calls.log");
  const failFlag = path.join(tools, "fail-final");
  fs.writeFileSync(runner, `const fs = require("fs");
fs.appendFileSync(${JSON.stringify(callsFile)}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv[2] === "final" && fs.existsSync(${JSON.stringify(failFlag)})) {
  console.error("FINAL_GATE_TAIL_MARKER: invalid Next.js route export");
  process.exitCode = 1;
} else {
  console.log("GATE_OK:" + process.argv[2]);
}
`);
  const phaseCmd = `node '${runner}' phase`;
  const finalCmd = `node '${runner}' final`;

  const mission = "mission-001";
  const missionDir = path.join(tmp, ".autopilot", "missions", mission);
  fs.mkdirSync(missionDir, {recursive: true});

  const makeConfig = (finalCommands, verificationFailureBudget = 2) => ({
    gates: {
      commands: [phaseCmd],
      final_commands: finalCommands,
      network_isolation: false,
      env_allowlist: [],
    },
    policy: {
      failure_budgets: {
        implementationFailureBudget: 2,
        verificationFailureBudget,
        adapterRetryBudget: 1,
        infrastructureRetryBudget: 1,
      },
    },
  });

  const makeState = () => ({
    mission,
    missionDir,
    phase: "implementing",
    step: "implement",
    phaseIndex: 0,
    attempt: 1,
  });

  // 2. Empty final_commands -> no-op; final review starts as before.
  {
    fs.writeFileSync(callsFile, "");
    const s = makeState();
    await runFinalGateBeforeReview(makeConfig([]), s, {
      framework: "standalone",
      missionBaselineKey: "HEAD",
      mission,
      phaseList: [{name: "Phase 1", tasks: [{file: "TASKS.md", text: "Task 1"}]}],
    });
    assert.equal(fs.readFileSync(callsFile, "utf8").trim(), "");
    assert.equal(s.finalGate, undefined);
  }

  // 3. Non-empty final_commands -> phase gate runs ONLY phaseCmd; final gate runs finalCmd once.
  {
    fs.writeFileSync(callsFile, "");
    const s = makeState();
    const cfg = makeConfig([finalCmd]);
    const phaseRes = await gates(cfg, s);
    assert.equal(phaseRes.ok, true);
    assert.deepEqual(fs.readFileSync(callsFile, "utf8").trim().split("\n"), ["phase"]);

    // Modify working tree so mission delta is non-empty, then run final gate.
    fs.writeFileSync(path.join(tmp, "app.js"), "export const ok = 2;\n");
    s.phaseIndex = 1;
    await runFinalGateBeforeReview(cfg, s, {
      framework: "standalone",
      missionBaselineKey: "HEAD",
      mission,
      phaseList: [{name: "Phase 1", tasks: [{file: "TASKS.md", text: "Task 1"}]}],
    });
    assert.deepEqual(fs.readFileSync(callsFile, "utf8").trim().split("\n"), ["phase", "final"]);
    assert.equal(s.finalGate?.ok, true);
    assert.equal(typeof s.finalGate?.digest, "string");

    // Watch events and WATCH-REPORT show "final gate".
    const eventsPath = path.join(missionDir, "watch-events.jsonl");
    const events = fs.readFileSync(eventsPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const finalStart = events.find((e) => e.type === "gate_start" && e.label === "final gate");
    const finalResult = events.find((e) => e.type === "gate_result" && e.label === "final gate");
    assert.ok(finalStart, "gate_start should carry label: 'final gate'");
    assert.equal(finalStart.phase, null);
    assert.ok(finalResult, "gate_result should carry label: 'final gate'");
    assert.equal(finalResult.phase, null);
    assert.equal(finalResult.ok, true);

    const gateEntries = buildGateEntries(events);
    const finalEntry = gateEntries.find((g) => g.label === "final gate");
    assert.ok(finalEntry, "buildGateEntries should preserve final gate label");
    const row = gateRow(finalEntry, {}, "T1");
    assert.match(row.note, /final gate/);
    const live = decodeLiveProgress({events, limit: 20});
    assert.ok(live.some((e) => e.kind === "GATE" && e.text.includes("final gate")), "live progress should show 'final gate'");
    const frSection = renderFinalReviewStage({
      finalReview: {status: "in_progress", rounds: []},
      gates: gateEntries,
      policy: {},
      tasks: [{id: "T1"}],
    });
    assert.match(frSection, /final gate/);

    // 4. Unchanged digest after a pass -> not rerun on resume.
    fs.writeFileSync(callsFile, "");
    await runFinalGateBeforeReview(cfg, s, {
      framework: "standalone",
      missionBaselineKey: "HEAD",
      mission,
      phaseList: [{name: "Phase 1", tasks: [{file: "TASKS.md", text: "Task 1"}]}],
    });
    assert.equal(fs.readFileSync(callsFile, "utf8").trim(), "", "final gate must not rerun when digest is unchanged");

    // Changing code invalidates digest and reruns final gate once.
    fs.writeFileSync(path.join(tmp, "app.js"), "export const ok = 3;\n");
    await runFinalGateBeforeReview(cfg, s, {
      framework: "standalone",
      missionBaselineKey: "HEAD",
      mission,
      phaseList: [{name: "Phase 1", tasks: [{file: "TASKS.md", text: "Task 1"}]}],
    });
    assert.deepEqual(fs.readFileSync(callsFile, "utf8").trim().split("\n"), ["final"]);
  }

  // 5. Failure -> implementer hand-off contains command + log tail, then reruns and passes.
  {
    fs.writeFileSync(callsFile, "");
    fs.writeFileSync(failFlag, "1");
    const s = makeState();
    const cfg = makeConfig([finalCmd], 2);
    const handoffs = [];
    await runFinalGateBeforeReview(cfg, s, {
      framework: "speckit",
      missionBaselineKey: "HEAD",
      mission,
      phaseList: [{name: "Phase 1", tasks: [{file: "specs/001/tasks.md", text: "Task 1"}]}],
      runImplementer: async ({prompt}) => {
        handoffs.push(prompt);
        fs.rmSync(failFlag, {force: true});
        return {status: "completed", role: "implementer"};
      },
    });
    assert.equal(handoffs.length, 1);
    assert.ok(handoffs[0].includes(finalCmd), "implementer hand-off must name the failing command");
    assert.ok(handoffs[0].includes("FINAL_GATE_TAIL_MARKER"), "implementer hand-off must include the log tail");
    assert.deepEqual(fs.readFileSync(callsFile, "utf8").trim().split("\n"), ["final", "final"]);
    assert.equal(s.finalGate?.ok, true);
  }

  // 6. Repeated failure respects existing attempt limits / escalation.
  {
    fs.writeFileSync(failFlag, "1");
    const s = makeState();
    const cfg = makeConfig([finalCmd], 1);
    let escalatedErr = null;
    try {
      await runFinalGateBeforeReview(cfg, s, {
        framework: "standalone",
        missionBaselineKey: "HEAD",
        mission,
        phaseList: [{name: "Phase 1", tasks: [{file: "TASKS.md", text: "Task 1"}]}],
        runImplementer: async () => ({status: "completed", role: "implementer"}),
        failFn: (m) => { throw new Error(m); },
      });
    } catch (err) {
      escalatedErr = err;
    } finally {
      fs.rmSync(failFlag, {force: true});
    }
    assert.ok(escalatedErr, "expected escalation when verificationFailureBudget is exhausted");
    assert.equal(s.phase, "escalated");
  }

  // 7. Wiring check: both loops call runFinalGateBeforeReview before finalReviewStarted=true,
  // and MISSION_SCOPED_STATE_KEYS includes finalGate.
  const autopilotSrc = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
  const callMatches = autopilotSrc.match(/await runFinalGateBeforeReview\(/g) || [];
  assert.equal(callMatches.length, 7, "expected 7 runFinalGateBeforeReview call sites (standalone/speckit pre-review + post-final-review + fast-gate recursion)");
  assert.ok(autopilotSrc.includes('"finalGate"'), "MISSION_SCOPED_STATE_KEYS must include finalGate");

  console.log("PASS test-final-gate-commands");
} finally {
  fs.rmSync(tmp, {recursive: true, force: true});
  fs.rmSync(tools, {recursive: true, force: true});
}
