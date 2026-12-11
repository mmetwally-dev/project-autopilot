import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  isBaselineCheckEnabled,
  shouldRunBaselineCheck,
} from "./baseline-check.mjs";
import { DEFAULTS, toRuntimeConfig, toNewLayoutConfig } from "./config-layout.mjs";
import { validateNewConfig } from "./config-validation.mjs";
import { buildEffectiveConfig, renderConfigShow } from "./config-show.mjs";
import { buildReportModel, renderBaselineCheckStage } from "./watch-report.mjs";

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

function makeTempDir(prefix = "ap-baseline-sw-") {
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

// 1. Config layout, validation, schema, docs, and config-show for tests.baseline_check
await test("config layout, validation, schema, docs, and config-show support tests.baseline_check", () => {
  assert.equal(DEFAULTS.tests.baseline_check, true);

  const rtOff = toRuntimeConfig({ tests: { baseline_check: false } });
  assert.equal(rtOff.gates.baseline_check, false);
  const backOff = toNewLayoutConfig(rtOff);
  assert.equal(backOff.tests.baseline_check, false);

  const rtDefault = toRuntimeConfig({ tests: {} });
  assert.equal(isBaselineCheckEnabled(rtDefault), true);

  assert.equal(validateNewConfig({ tests: { baseline_check: true } }).valid, true);
  assert.equal(validateNewConfig({ tests: { baseline_check: false } }).valid, true);
  assert.equal(validateNewConfig({ tests: { baseline_check: "false" } }).valid, false);
  assert.equal(validateNewConfig({ tests: { baseline_check: 0 } }).valid, false);
  assert.equal(validateNewConfig({ tests: { baseline_check: null } }).valid, false);

  const eff = buildEffectiveConfig({ tests: { baseline_check: false } });
  const shown = renderConfigShow(eff, { showOnly: "tests.baseline_check" });
  assert.ok(shown.includes("tests.baseline_check: false [from config.json]"), shown);

  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const schema = JSON.parse(fs.readFileSync(path.join(root, "config.schema.json"), "utf8"));
  assert.equal(schema.properties.tests.properties.baseline_check.type, "boolean");
  const docs = fs.readFileSync(path.join(root, "docs", "configuration.md"), "utf8");
  assert.ok(docs.includes("`tests.baseline_check`"));
});

// 2. Pure helpers: isBaselineCheckEnabled & shouldRunBaselineCheck
await test("isBaselineCheckEnabled and shouldRunBaselineCheck handle true, missing, false, and re-enable after implementation started", () => {
  assert.equal(isBaselineCheckEnabled({}), true);
  assert.equal(isBaselineCheckEnabled({ gates: {} }), true);
  assert.equal(isBaselineCheckEnabled({ gates: { baseline_check: true } }), true);
  assert.equal(isBaselineCheckEnabled({ gates: { baseline_check: false } }), false);
  assert.equal(isBaselineCheckEnabled({ tests: { baseline_check: false } }), false);

  // Switch off -> disabled
  assert.deepEqual(
    shouldRunBaselineCheck({ command: { name: "run", stopAfter: null }, baselineCheck: { status: "pending" } }, { config: { gates: { baseline_check: false } } }),
    { run: false, reason: "disabled" }
  );

  // Turned back on later for same mission after implementation started -> implementation_started
  assert.deepEqual(
    shouldRunBaselineCheck(
      { command: { name: "run", stopAfter: null }, phaseIndex: 1, baselineCheck: { status: "skipped", skipped: true, reason: "disabled" } },
      { config: { gates: { baseline_check: true } }, site: "pre_implementation" }
    ),
    { run: false, reason: "implementation_started" }
  );
});

// 3. WATCH-REPORT stage renders disabled skip reason (from event and from state)
await test("WATCH-REPORT renders SKIPPED (baseline_check is off in config) from event and from state", () => {
  const fromEvent = buildReportModel({
    state: { mission: "001-off", phase: "planning" },
    events: [{ type: "baseline_result", at: "2026-12-11T16:30:00+03:00", ok: true, skipped: true, reason: "disabled" }],
  });
  assert.equal(
    renderBaselineCheckStage(fromEvent),
    "=== BASELINE CHECK STAGE ===  – SKIPPED (baseline_check is off in config)"
  );

  const fromState = buildReportModel({
    state: {
      mission: "001-off",
      phase: "planning",
      baselineCheck: { status: "skipped", skipped: true, reason: "disabled", checkedAt: "2026-12-11T16:30:00+03:00" },
    },
    events: [],
  });
  assert.equal(
    renderBaselineCheckStage(fromState),
    "=== BASELINE CHECK STAGE ===  – SKIPPED (baseline_check is off in config)"
  );
});

// 4. End-to-end runMissionBaselineCheck:
//    - false -> no gate command runs, log line, state status=skipped reason=disabled
//    - --accept-baseline with false -> error "baseline check is off in config", no state change
//    - true / missing -> runs normally
await test("runMissionBaselineCheck honours baseline_check=false, refuses --accept-baseline without state change, and runs when true/missing", () => {
  const dir = makeTempDir();
  try {
    initGitRepo(dir);
    const scriptFile = path.join(dir, ".tmp-switch-driver.mjs");
    const autopilotUrl = new URL("./autopilot.mjs", import.meta.url).href;
    fs.writeFileSync(scriptFile, `
      import fs from "node:fs";
      import path from "node:path";
      import assert from "node:assert/strict";
      import { runMissionBaselineCheck } from ${JSON.stringify(autopilotUrl)};

      const repo = process.cwd();
      const missionDir = path.join(repo, ".autopilot", "missions", "001-sw");
      fs.mkdirSync(missionDir, { recursive: true });

      // 4a. --accept-baseline while switch is off -> error + NO state change
      let acceptErr = null;
      let savedCount = 0;
      let gatesCalled = 0;
      const sAccept = {
        mission: "001-sw",
        missionDir,
        phase: "planning",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };
      const beforeSnapshot = JSON.stringify(sAccept);
      const rAccept = await runMissionBaselineCheck(
        { gates: { baseline_check: false, commands: ["node -e 'process.exit(1)'"] } },
        sAccept,
        {
          resumePhase: "planning",
          stage: null,
          acceptBaseline: true,
          gatesFn: async () => { gatesCalled++; return { ok: true, results: [] }; },
          saveStateFn: () => { savedCount++; },
          refreshFn: () => {},
          failFn: (m) => { acceptErr = m; },
        }
      );
      assert.equal(rAccept.ok, false);
      assert.equal(acceptErr, "baseline check is off in config");
      assert.equal(gatesCalled, 0);
      assert.equal(savedCount, 0);
      assert.equal(JSON.stringify(sAccept), beforeSnapshot, "state must not change when --accept-baseline fails with switch off");

      // 4b. Normal run with baseline_check=false -> runs nothing, state status=skipped reason=disabled
      const sOff = {
        mission: "001-sw",
        missionDir,
        phase: "planning",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };
      const rOff = await runMissionBaselineCheck(
        { gates: { baseline_check: false, commands: ["node -e 'process.exit(1)'"] } },
        sOff,
        {
          resumePhase: "planning",
          stage: null,
          gatesFn: async () => { gatesCalled++; return { ok: true, results: [] }; },
          saveStateFn: () => {},
          refreshFn: () => {},
          failFn: (m) => { throw new Error(m); },
        }
      );
      assert.equal(rOff.ok, true);
      assert.equal(rOff.skipped, true);
      assert.equal(rOff.reason, "disabled");
      assert.equal(gatesCalled, 0);
      assert.equal(sOff.baselineCheck.status, "skipped");
      assert.equal(sOff.baselineCheck.reason, "disabled");

      // 4c. Turning switch back on after implementation started (phaseIndex > 0) -> skipped implementation_started
      sOff.phaseIndex = 2;
      const rReenabled = await runMissionBaselineCheck(
        { gates: { baseline_check: true, commands: ["node -e 'process.exit(1)'"] } },
        sOff,
        {
          resumePhase: "tasks_ready",
          site: "pre_implementation",
          stage: null,
          gatesFn: async () => { gatesCalled++; return { ok: true, results: [] }; },
          saveStateFn: () => {},
          refreshFn: () => {},
        }
      );
      assert.equal(rReenabled.skipped, true);
      assert.equal(rReenabled.reason, "implementation_started");
      assert.equal(gatesCalled, 0);

      // 4d. Default (missing) and true -> runs gate commands
      for (const cfg of [
        { gates: { commands: ["npm test"] } },
        { gates: { baseline_check: true, commands: ["npm test"] } },
      ]) {
        const sOn = {
          mission: "001-sw",
          missionDir,
          phase: "planning",
          command: { name: "run", stopAfter: null },
          baselineCheck: { status: "pending" },
        };
        let ran = false;
        const rOn = await runMissionBaselineCheck(cfg, sOn, {
          resumePhase: "planning",
          stage: null,
          gatesFn: async (_c, _s, opts) => {
            ran = true;
            return { ok: true, commands: opts.commands, results: [{ command: "npm test", ok: true, exitCode: 0, durationMs: 5, tail: "" }] };
          },
          saveStateFn: () => {},
          refreshFn: () => {},
        });
        assert.equal(ran, true);
        assert.equal(rOn.ok, true);
        assert.equal(sOn.baselineCheck.status, "passed");
      }
    `);

    try {
      const out = execFileSync(process.execPath, [scriptFile, "--repo", dir], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      assert.ok(out.includes("[baseline] skipped: baseline_check is off in config"), out);
    } finally {
      try { fs.unlinkSync(scriptFile); } catch {}
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
