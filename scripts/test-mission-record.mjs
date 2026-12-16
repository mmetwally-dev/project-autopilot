#!/usr/bin/env node
// Backlog #3: Mission record in git (autopilot-missions/).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_MISSION_RECORD_DIR,
  resolveMissionRecordDir,
  recordFilesForFramework,
  redactMissionRecordText,
  missionRecordPlannerNote,
  buildDecisionsMarkdown,
  upsertMissionIndex,
  writeMissionRecord,
} from "./mission-record.mjs";
import { DEFAULTS, toRuntimeConfig, toNewLayoutConfig } from "./config-layout.mjs";
import { validateNewConfig } from "./config-validation.mjs";
import { buildEffectiveConfig, renderConfigShow } from "./config-show.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

function makeTempRepo() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ap-mission-record-"));
}

// 1. Config layout, validation, schema, example, docs, config-show, setup
test("config layout, validation, schema, example, docs, and config-show support workflow.mission_record_dir", () => {
  assert.equal(DEFAULTS.workflow.mission_record_dir, "autopilot-missions");

  const rtDefault = toRuntimeConfig({ workflow: { mission_record_dir: "autopilot-missions" } });
  assert.equal(rtDefault.workflow.mission_record_dir, "autopilot-missions");
  assert.equal(toNewLayoutConfig(rtDefault).workflow.mission_record_dir, "autopilot-missions");

  const rtOff = toRuntimeConfig({ workflow: { mission_record_dir: false } });
  assert.equal(rtOff.workflow.mission_record_dir, false);
  assert.equal(toNewLayoutConfig(rtOff).workflow.mission_record_dir, false);

  const rtEmpty = toRuntimeConfig({ workflow: { mission_record_dir: "" } });
  assert.equal(rtEmpty.workflow.mission_record_dir, "");
  assert.equal(toNewLayoutConfig(rtEmpty).workflow.mission_record_dir, "");

  assert.equal(validateNewConfig({ workflow: { mission_record_dir: "autopilot-missions" } }).valid, true);
  assert.equal(validateNewConfig({ workflow: { mission_record_dir: "docs/missions" } }).valid, true);
  assert.equal(validateNewConfig({ workflow: { mission_record_dir: "" } }).valid, true);
  assert.equal(validateNewConfig({ workflow: { mission_record_dir: false } }).valid, true);
  assert.equal(validateNewConfig({ workflow: { mission_record_dir: true } }).valid, false);
  assert.equal(validateNewConfig({ workflow: { mission_record_dir: 123 } }).valid, false);
  assert.equal(validateNewConfig({ workflow: { mission_record_dir: null } }).valid, false);
  assert.equal(validateNewConfig({ workflow: { mission_record_dir: "../escape" } }).valid, false);
  assert.equal(validateNewConfig({ workflow: { mission_record_dir: "/abs/path" } }).valid, false);

  const eff = buildEffectiveConfig({ workflow: { mission_record_dir: false } });
  const shown = renderConfigShow(eff, { showOnly: "workflow.mission_record_dir" });
  assert.ok(shown.includes("workflow.mission_record_dir: false [from config.json]"), shown);

  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, "config.schema.json"), "utf8"));
  const prop = schema.properties.workflow.properties.mission_record_dir;
  assert.deepEqual(prop.type, ["string", "boolean"]);
  assert.equal(prop.default, "autopilot-missions");

  const example = JSON.parse(fs.readFileSync(path.join(ROOT, "config.example.json"), "utf8"));
  assert.equal(example.workflow.mission_record_dir, "autopilot-missions");

  const configDocs = fs.readFileSync(path.join(ROOT, "docs", "configuration.md"), "utf8");
  assert.ok(configDocs.includes("`workflow.mission_record_dir`"));

  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.ok(readme.includes("workflow.mission_record_dir"));
  assert.ok(readme.includes("autopilot-missions/"));

  const skill = fs.readFileSync(path.join(ROOT, "SKILL.md"), "utf8");
  assert.ok(skill.includes("workflow.mission_record_dir"));
  assert.ok(skill.includes("autopilot-missions/"));

  const setupSrc = fs.readFileSync(path.join(ROOT, "scripts", "setup.mjs"), "utf8");
  assert.ok(setupSrc.includes("workflow.mission_record_dir"));
});

// 2. Pure helpers: resolveMissionRecordDir, recordFilesForFramework, missionRecordPlannerNote, upsertMissionIndex
test("pure helpers resolve dir, framework allowlists, planner note, and index upsert", () => {
  assert.equal(DEFAULT_MISSION_RECORD_DIR, "autopilot-missions");
  assert.equal(resolveMissionRecordDir({}), "autopilot-missions");
  assert.equal(resolveMissionRecordDir({ workflow: { mission_record_dir: "docs/missions/" } }), "docs/missions");
  assert.equal(resolveMissionRecordDir({ workflow: { mission_record_dir: "" } }), null);
  assert.equal(resolveMissionRecordDir({ workflow: { mission_record_dir: false } }), null);
  assert.equal(resolveMissionRecordDir({ workflow: { mission_record_dir: "../outside" } }), null);
  assert.equal(resolveMissionRecordDir({ workflow: { mission_record_dir: "/tmp/abs" } }), null);

  assert.deepEqual(recordFilesForFramework("standalone"), ["SPEC.md", "CODEMAP.md", "PLAN.md", "TASKS.md", "REPORT.md"]);
  assert.deepEqual(recordFilesForFramework("speckit"), ["REPORT.md"]);

  const noteOn = missionRecordPlannerNote({ workflow: { mission_record_dir: "autopilot-missions" } });
  assert.ok(noteOn.includes("autopilot-missions/"));
  assert.ok(noteOn.includes("SPEC.md"));
  assert.ok(noteOn.includes("CODEMAP.md"));
  assert.ok(noteOn.includes("DECISIONS.md"));
  assert.equal(missionRecordPlannerNote({ workflow: { mission_record_dir: false } }), "");
  assert.equal(missionRecordPlannerNote({ workflow: { mission_record_dir: "" } }), "");

  const idx1 = upsertMissionIndex("", {
    number: "001",
    mission: "001-first",
    request: "First mission | with pipe",
    date: "2026-12-10",
    framework: "standalone",
    result: "completed",
  });
  const idx2 = upsertMissionIndex(idx1, {
    number: "002",
    mission: "002-second",
    request: "Second mission",
    date: "2026-12-11",
    framework: "speckit",
    result: "cancelled",
  });
  const rows = idx2.trim().split("\n").filter((l) => l.startsWith("| 00"));
  assert.equal(rows.length, 2);
  assert.ok(rows[0].startsWith("| 002 | Second mission | 2026-12-11 | speckit | cancelled | [002-second](002-second/DECISIONS.md) |"), rows[0]);
  assert.ok(rows[1].startsWith("| 001 | First mission \\| with pipe | 2026-12-10 | standalone | completed | [001-first](001-first/DECISIONS.md) |"), rows[1]);

  // Updating an existing mission replaces its row without duplicating
  const idx3 = upsertMissionIndex(idx2, {
    number: "001",
    mission: "001-first",
    request: "First mission updated",
    date: "2026-12-12",
    framework: "standalone",
    result: "completed",
  });
  const rows3 = idx3.trim().split("\n").filter((l) => l.startsWith("| 00"));
  assert.equal(rows3.length, 2);
  assert.ok(rows3[0].startsWith("| 001 | First mission updated |"));
});

// 3. Completed standalone mission: right files copied, large/run files never copied, DECISIONS.md & index accurate
test("completed standalone mission writes decision files, DECISIONS.md, and index row, and never copies run/log/brief files", () => {
  const repo = makeTempRepo();
  try {
    const mission = "001-login-flow";
    const srcDir = path.join(repo, ".autopilot", "missions", mission);
    fs.mkdirSync(path.join(srcDir, "runs", "run-1"), { recursive: true });
    fs.mkdirSync(path.join(srcDir, "gates"), { recursive: true });
    fs.mkdirSync(path.join(srcDir, "phase-briefs"), { recursive: true });
    fs.mkdirSync(path.join(srcDir, "handoff"), { recursive: true });

    fs.writeFileSync(path.join(srcDir, "SPEC.md"), "# Spec\nFR-001: Login form\n");
    fs.writeFileSync(path.join(srcDir, "CODEMAP.md"), "# Codemap\nscripts/auth.mjs\n");
    fs.writeFileSync(path.join(srcDir, "PLAN.md"), "# Plan\nPhase 1: auth\n");
    fs.writeFileSync(path.join(srcDir, "TASKS.md"), "## Phase 1\n- [x] **1.1** Build login\n");
    fs.writeFileSync(path.join(srcDir, "REPORT.md"), "# Report\nAll passed.\n");
    // Files that must NEVER be copied:
    fs.writeFileSync(path.join(srcDir, "runs", "run-1", "output.log"), "huge log");
    fs.writeFileSync(path.join(srcDir, "gates", "gate-1.log"), "gate log");
    fs.writeFileSync(path.join(srcDir, "phase-briefs", "phase-1.md"), "brief");
    fs.writeFileSync(path.join(srcDir, "handoff", "task-1.md"), "handoff");
    fs.writeFileSync(path.join(srcDir, "WATCH-REPORT.md"), "watch report");
    fs.writeFileSync(path.join(srcDir, "WATCH-REPORT.txt"), "watch report txt");
    fs.writeFileSync(path.join(srcDir, "orchestrator.log"), "orch log");
    fs.writeFileSync(
      path.join(srcDir, "watch-events.jsonl"),
      [
        JSON.stringify({ type: "operator", reason: "rebase-note", note: "Kept manual edit to auth.mjs", at: "2026-12-11T10:15:00Z" }),
        JSON.stringify({ type: "escalation", reason: "verifier_widening_finding", scope: "standalone-phase:0", at: "2026-12-11T10:20:00Z" }),
        JSON.stringify({ type: "operator", reason: "note", note: "Keep existing error format", at: "2026-12-11T10:25:00Z" }),
      ].join("\n") + "\n"
    );

    const config = {
      workflow: { mission_record_dir: "autopilot-missions" },
      roles: {
        planner: { adapter: "claude", model: "claude-opus-4-6" },
        implementer: { adapter: "codex", model: "gpt-5.4", reasoning: "medium" },
      },
    };
    const state = {
      mission,
      framework: "standalone",
      request: "Add login flow with session cookies",
      activeRoleModels: {
        implementer: { adapter: "codex", model: "gpt-5.4-mini" },
      },
      operatorDecisions: [
        { text: "Keep existing error format", at: "2026-12-11T10:25:00Z" },
      ],
      operatorDroppedFindings: [
        { finding: "Unused helper warning", scope: "standalone-phase:0", note: "Needed by next mission", at: "2026-12-11T10:30:00Z" },
      ],
      baselineCheck: {
        status: "accepted",
        acceptedAt: "2026-12-11T09:00:00Z",
        acceptedTests: ["test/legacy.test.ts"],
        acceptedErrors: [{ file: "src/old.ts", line: 12, code: "TS2322", message: "old mismatch" }],
      },
      escalationSwitches: {
        "standalone-phase:0": {
          role: "implementer",
          reason: "not_fixed",
          to: { adapter: "claude", model: "claude-opus-4-6" },
          at: "2026-12-11T10:18:00Z",
        },
      },
    };

    const res = writeMissionRecord({
      repo,
      config,
      state,
      status: "completed_accepted_baseline",
      date: "2026-12-11",
      env: {},
    });

    assert.equal(res.written, true);
    const outDir = path.join(repo, "autopilot-missions", mission);
    const entries = fs.readdirSync(outDir).sort();
    assert.deepEqual(entries, ["CODEMAP.md", "DECISIONS.md", "PLAN.md", "REPORT.md", "SPEC.md", "TASKS.md"]);

    assert.equal(fs.readFileSync(path.join(outDir, "TASKS.md"), "utf8"), "## Phase 1\n- [x] **1.1** Build login\n");

    const decisions = fs.readFileSync(path.join(outDir, "DECISIONS.md"), "utf8");
    assert.ok(decisions.includes("Add login flow with session cookies"), "includes request");
    assert.ok(decisions.includes("**Framework:** standalone"), "includes framework");
    assert.ok(decisions.includes("**planner:** claude / claude-opus-4-6"), "includes planner model");
    assert.ok(decisions.includes("active fallback: codex / gpt-5.4-mini"), "includes fallback model");
    assert.ok(decisions.includes("[2026-12-11T10:25:00Z] (ap note) Keep existing error format"), "includes ap note with time");
    assert.ok(decisions.includes("[2026-12-11T10:15:00Z] (rebase note) Kept manual edit to auth.mjs"), "includes rebase note with time");
    assert.ok(decisions.includes("Unused helper warning — reason: Needed by next mission"), "includes dropped finding + reason");
    assert.ok(decisions.includes("Test: test/legacy.test.ts"), "includes accepted baseline test");
    assert.ok(decisions.includes("Error (src/old.ts:12 TS2322): old mismatch"), "includes accepted baseline error");
    assert.ok(decisions.includes("verifier_widening_finding"), "includes escalation");
    assert.ok(decisions.includes("operator note: Keep existing error format"), "includes escalation resolution");
    assert.ok(decisions.includes("COMPLETED (ACCEPTED BASELINE FAILURES)"), "includes final status");

    const index = fs.readFileSync(path.join(repo, "autopilot-missions", "README.md"), "utf8");
    assert.ok(index.includes("| 001 | Add login flow with session cookies | 2026-12-11 | standalone | completed (accepted baseline) | [001-login-flow](001-login-flow/DECISIONS.md) |"), index);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// 4. Completed SpecKit mission: only REPORT.md + DECISIONS.md with link to specs/<feature>/, flat shared index
test("completed SpecKit mission writes REPORT.md + DECISIONS.md with specs link (no duplicate spec/plan/tasks) into shared flat folder", () => {
  const repo = makeTempRepo();
  try {
    // Seed an earlier standalone mission in the same flat folder
    const standaloneSrc = path.join(repo, ".autopilot", "missions", "001-alpha");
    fs.mkdirSync(standaloneSrc, { recursive: true });
    fs.writeFileSync(path.join(standaloneSrc, "PLAN.md"), "# Plan\n");
    writeMissionRecord({
      repo,
      config: {},
      state: { mission: "001-alpha", framework: "standalone", request: "Alpha" },
      status: "completed",
      date: "2026-12-10",
      env: {},
    });

    const mission = "002-speckit-billing";
    const srcDir = path.join(repo, ".autopilot", "missions", mission);
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, "SPEC.md"), "should not copy");
    fs.writeFileSync(path.join(srcDir, "PLAN.md"), "should not copy");
    fs.writeFileSync(path.join(srcDir, "TASKS.md"), "should not copy");
    fs.writeFileSync(path.join(srcDir, "REPORT.md"), "# SpecKit Report\nDone.\n");

    const res = writeMissionRecord({
      repo,
      config: {},
      state: {
        mission,
        framework: "speckit",
        speckitFeatureDir: "007-billing",
        request: "Implement billing invoices",
      },
      status: "completed",
      date: "2026-12-11",
      env: {},
    });

    assert.equal(res.written, true);
    const outDir = path.join(repo, "autopilot-missions", mission);
    assert.deepEqual(fs.readdirSync(outDir).sort(), ["DECISIONS.md", "REPORT.md"]);

    const decisions = fs.readFileSync(path.join(outDir, "DECISIONS.md"), "utf8");
    assert.ok(decisions.includes("**Framework:** speckit"));
    assert.ok(decisions.includes("[specs/007-billing/](../../specs/007-billing/)"), decisions);

    // Flat index: both 002 (speckit, newest first) and 001 (standalone) in one README.md
    const index = fs.readFileSync(path.join(repo, "autopilot-missions", "README.md"), "utf8");
    const rows = index.trim().split("\n").filter((l) => l.startsWith("| 00"));
    assert.equal(rows.length, 2);
    assert.ok(rows[0].includes("| 002 | Implement billing invoices | 2026-12-11 | speckit | completed |"), rows[0]);
    assert.ok(rows[1].includes("| 001 | Alpha | 2026-12-10 | standalone | completed |"), rows[1]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// 5. Cancelled mission via `ap cancel --yes` CLI: marked cancelled and retains pre-cancel notes/findings
test("ap cancel --yes writes mission record marked cancelled with preserved notes and reason", () => {
  const repo = makeTempRepo();
  try {
    const mission = "003-cancelled-work";
    const srcDir = path.join(repo, ".autopilot", "missions", mission);
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, "PLAN.md"), "# Partial Plan\n");
    fs.writeFileSync(path.join(srcDir, "TASKS.md"), "- [x] 1.1 Done\n- [ ] 1.2 Pending\n");
    fs.writeFileSync(
      path.join(repo, ".autopilot", "config.json"),
      JSON.stringify({ schema_version: "4.0", workflow: { mission_record_dir: "autopilot-missions" } }, null, 2)
    );
    fs.writeFileSync(
      path.join(repo, ".autopilot", "state.json"),
      JSON.stringify({
        mission,
        framework: "standalone",
        request: "Experimental migration",
        phase: "escalated",
        step: "code_review",
        operatorDecisions: [{ text: "Abort if schema diverges", at: "2026-12-11T11:00:00Z" }],
        operatorDroppedFindings: [{ finding: "Minor naming", scope: "standalone-phase:0", note: "Out of scope", at: "2026-12-11T11:05:00Z" }],
      }, null, 2)
    );

    const run = spawnSync(
      process.execPath,
      [path.join(ROOT, "scripts", "autopilot.mjs"), "cancel", "--yes", "--repo", repo, "Superseded by new design"],
      { encoding: "utf8" }
    );
    assert.equal(run.status, 0, `ap cancel failed: ${run.stdout}\n${run.stderr}`);

    const outDir = path.join(repo, "autopilot-missions", mission);
    assert.ok(fs.existsSync(path.join(outDir, "DECISIONS.md")), "DECISIONS.md written on cancel");
    assert.ok(fs.existsSync(path.join(outDir, "PLAN.md")), "PLAN.md copied on cancel");
    assert.ok(fs.existsSync(path.join(outDir, "TASKS.md")), "TASKS.md copied on cancel");

    const decisions = fs.readFileSync(path.join(outDir, "DECISIONS.md"), "utf8");
    assert.ok(decisions.includes("**Status:** cancelled"), decisions);
    assert.ok(decisions.includes("CANCELLED — reason: Superseded by new design"), decisions);
    assert.ok(decisions.includes("Abort if schema diverges"), "operator note preserved before MISSION_SCOPED_STATE_KEYS clear");
    assert.ok(decisions.includes("Minor naming"), "dropped finding preserved");
    assert.ok(decisions.includes("Escalated at code_review — resolution: cancelled by operator: Superseded by new design"), decisions);

    const index = fs.readFileSync(path.join(repo, "autopilot-missions", "README.md"), "utf8");
    assert.ok(index.includes("| 003 | Experimental migration |") && index.includes("| standalone | cancelled |"), index);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// 6. Option off ("" and false) writes nothing
test("workflow.mission_record_dir false or empty writes nothing", () => {
  for (const offValue of [false, ""]) {
    const repo = makeTempRepo();
    try {
      const mission = "004-disabled";
      const srcDir = path.join(repo, ".autopilot", "missions", mission);
      fs.mkdirSync(srcDir, { recursive: true });
      fs.writeFileSync(path.join(srcDir, "PLAN.md"), "# Plan\n");

      const res = writeMissionRecord({
        repo,
        config: { workflow: { mission_record_dir: offValue } },
        state: { mission, framework: "standalone", request: "Disabled test" },
        status: "completed",
        env: {},
      });
      assert.equal(res.written, false);
      assert.equal(res.reason, "disabled");
      assert.equal(fs.existsSync(path.join(repo, "autopilot-missions")), false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }
});

// 7. Secrets redaction in copied files, DECISIONS.md, and README.md index
test("secrets are redacted across copied files, DECISIONS.md, and README.md index", () => {
  const repo = makeTempRepo();
  try {
    const mission = "005-secrets";
    const srcDir = path.join(repo, ".autopilot", "missions", mission);
    fs.mkdirSync(srcDir, { recursive: true });
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.signaturepart123";
    const envSecret = "super-secret-db-pass-999";
    fs.writeFileSync(
      path.join(srcDir, "REPORT.md"),
      `Token: ${jwt}\nAuthorization: Bearer topsecretbearer\nDB: ${envSecret}\nAPI_KEY=short9\n`
    );

    const res = writeMissionRecord({
      repo,
      config: { workflow: { mission_record_dir: "autopilot-missions" } },
      state: {
        mission,
        framework: "standalone",
        request: `Rotate key ${envSecret}`,
        operatorDecisions: [{ text: `Ignore ${jwt}`, at: "2026-12-11T12:00:00Z" }],
      },
      status: "completed",
      date: "2026-12-11",
      env: { DATABASE_PASSWORD: envSecret },
    });

    assert.equal(res.written, true);
    const outDir = path.join(repo, "autopilot-missions", mission);
    const report = fs.readFileSync(path.join(outDir, "REPORT.md"), "utf8");
    const decisions = fs.readFileSync(path.join(outDir, "DECISIONS.md"), "utf8");
    const index = fs.readFileSync(path.join(repo, "autopilot-missions", "README.md"), "utf8");

    for (const [label, body] of [["REPORT.md", report], ["DECISIONS.md", decisions], ["README.md", index]]) {
      assert.equal(body.includes(envSecret), false, `${label} must not contain env secret`);
      assert.equal(body.includes(jwt), false, `${label} must not contain JWT`);
    }
    assert.equal(report.includes("topsecretbearer"), false, "REPORT.md must redact Authorization header");
    assert.equal(report.includes("short9"), false, "REPORT.md must redact inline short secret");
    assert.ok(report.includes("<JWT>"));
    assert.ok(report.includes("<DATABASE_PASSWORD>"));
    assert.ok(report.includes("<redacted>"));
    assert.ok(report.includes("API_KEY=<API_KEY>"));
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// 8. Error resilience: writeMissionRecord never throws on filesystem errors
test("writeMissionRecord never throws when target directory cannot be created", () => {
  const repo = makeTempRepo();
  try {
    // Block autopilot-missions with a regular file so mkdirSync fails
    fs.writeFileSync(path.join(repo, "autopilot-missions"), "blocker");
    const res = writeMissionRecord({
      repo,
      config: { workflow: { mission_record_dir: "autopilot-missions" } },
      state: { mission: "006-err", framework: "standalone", request: "Err test" },
      status: "completed",
      env: {},
    });
    assert.equal(res.written, false);
    assert.equal(res.reason, "error");
    assert.equal(typeof res.error, "string");
    assert.ok(res.error.length > 0);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// 9. Wiring check in autopilot.mjs (both loops + cancel)
test("autopilot.mjs wires writeMissionRecord at completion and cancel, and missionRecordPlannerNote in both loops", () => {
  const src = fs.readFileSync(path.join(ROOT, "scripts", "autopilot.mjs"), "utf8");
  const finStart = src.indexOf("function finalizeMissionComplete(");
  const finEnd = src.indexOf("function missionControlLiveRun(");
  const finBody = src.slice(finStart, finEnd);
  assert.ok(finBody.includes("writeMissionRecord("), "finalizeMissionComplete calls writeMissionRecord");

  const cancelStart = src.indexOf("function cancelCommand(");
  const cancelEnd = src.indexOf("function uninstallCommand(");
  const cancelBody = src.slice(cancelStart, cancelEnd);
  assert.ok(cancelBody.includes("writeMissionRecord("), "cancelCommand calls writeMissionRecord");
  assert.ok(cancelBody.includes('status:"cancelled"'), "cancelCommand marks record cancelled");

  // Twin planner brief sites: SpecKit (runPlanningPhase) and standalone (spec + plan)
  const speckitStart = src.indexOf("async function runPlanningPhase(");
  const speckitEnd = src.indexOf("const r=finalR;", speckitStart);
  assert.ok(src.slice(speckitStart, speckitEnd).includes("missionRecordPlannerNote(c)"), "SpecKit planner brief mentions mission record folder");

  const standaloneSpecStart = src.indexOf("Write the feature specification for this request");
  const standaloneSpecEnd = src.indexOf("const specMtimeBefore", standaloneSpecStart);
  assert.ok(src.slice(standaloneSpecStart, standaloneSpecEnd).includes("missionRecordPlannerNote(c)"), "Standalone spec planner brief mentions mission record folder");

  const standalonePlanStart = src.indexOf("Create or continue an implementation plan for this project");
  const standalonePlanEnd = src.indexOf("const tasksMtimeBefore", standalonePlanStart);
  const standalonePlanBody = src.slice(standalonePlanStart, standalonePlanEnd);
  const matches = standalonePlanBody.match(/missionRecordPlannerNote\(c\)/g) || [];
  assert.equal(matches.length, 2, "Standalone plan planner mentions mission record folder in both revision and fresh branches");
});

console.log(`\nAll ${passed} mission-record tests passed.`);
