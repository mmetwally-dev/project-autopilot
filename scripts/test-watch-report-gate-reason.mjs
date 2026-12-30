#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  formatFullGateReasonLabel,
  formatRelatedGateLabel,
  captureAnchorTree,
  relatedGateConfigDigest,
  RELATED_GATE_STATE_KEY,
} from "./related-gate.mjs";
import { formatRedGateReportLine } from "./red-gate-classifier.mjs";
import {
  buildGateEntries,
  buildVerifierSkippedEntries,
  buildReportModel,
  gateRow,
  verifierSkippedRow,
  nextStepsLine,
  renderReport,
  renderCurrentRun,
  renderImplementationStage,
} from "./watch-report.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name}: ${err?.stack || err}`);
    failed += 1;
  }
}

const makeRun = (overrides = {}) => ({
  id: "01-implementer-aaaaaaaa",
  dirName: "01-implementer-aaaaaaaa",
  role: "implementer",
  phase: "1",
  attempt: "1",
  taskRef: "T1.1",
  status: "completed",
  resolvedModel: "gpt-5",
  started_at: "2026-12-20T10:00:00.000Z",
  finished_at: "2026-12-20T10:01:00.000Z",
  durationMs: 60000,
  ...overrides,
});

// 1. Every fullReason variant renders its expected label before command results
test("every fullReason variant renders expected label before command results in GATE row", () => {
  const cases = [
    [{ reason: "missing_anchor" }, "FULL (no anchor)"],
    [{ reason: "non_code_file", file: "docs/readme.md" }, "FULL (non-code file: docs/readme.md)"],
    [{ reason: "shared_or_config_path", file: "package.json" }, "FULL (shared/config file: package.json)"],
    [{ reason: "deleted_or_renamed", file: "src/old.ts", count: 1 }, "FULL (deleted/renamed: src/old.ts)"],
    [{ reason: "deleted_or_renamed", file: "src/a.ts", count: 3 }, "FULL (deleted/renamed: src/a.ts +2 more)"],
    [{ reason: "too_many_files", count: 52, maxFiles: 40 }, "FULL (52 files > 40)"],
    [{ reason: "head_changed" }, "FULL (HEAD moved)"],
    [{ reason: "empty_selection" }, "FULL (no related tests)"],
    [{ reason: "config_digest_changed" }, "FULL (gate config changed)"],
    [{ reason: "tree_capture_failed" }, "FULL (tree_capture_failed)"],
    [{ reason: "diff_error" }, "FULL (diff_error)"],
    [{ reason: "cannot_derive_command" }, "FULL (cannot_derive_command)"],
    [{ reason: "forced_full" }, "FULL (forced_full)"],
    [{ reason: "other_unknown_reason" }, "FULL (other_unknown_reason)"],
  ];

  for (const [fullReason, expected] of cases) {
    assert.equal(formatFullGateReasonLabel(fullReason), expected);

    const events = [
      {
        type: "gate_start",
        phase: 1,
        fullReason,
        commands: ["npx vitest run"],
        at: "2026-12-20T10:02:00.000Z",
      },
      {
        type: "gate_result",
        phase: 1,
        ok: true,
        fullReason,
        commands: ["npx vitest run"],
        results: [{ command: "npx vitest run", ok: true, exitCode: 0, tail: "Test Files  3 passed (3)\nTests  12 passed (12)" }],
        durationMs: 5000,
        at: "2026-12-20T10:02:05.000Z",
      },
    ];
    const gates = buildGateEntries(events);
    assert.equal(gates.length, 1);
    assert.deepEqual(gates[0].fullReason, fullReason);

    const row = gateRow(gates[0], {}, "T1.1 > T1.2");
    assert.ok(row.note.startsWith(`${expected} · PASS npx vitest run`), `unexpected note for ${fullReason.reason}: ${row.note}`);

    const model = buildReportModel({
      state: { mission: "m-full-reason", phase: "implementing", phaseIndex: 0, attempt: 1 },
      runs: [makeRun()],
      phases: [{ number: 1, name: "Phase 1", done: false, tasks: [{ text: "T1.1" }, { text: "T1.2" }] }],
      events,
    });
    const rendered = renderImplementationStage(model);
    assert.ok(rendered.includes(expected), `missing ${expected} in rendered output:\n${rendered}`);
  }
});

// 2. FULL CONFIRMATION gates keep their own label and never show fullReason
test("FULL CONFIRMATION keeps its own label even if fullReason were present", () => {
  const row = gateRow({
    status: "completed",
    ok: true,
    fullConfirmation: true,
    fullReason: { reason: "missing_anchor" },
    commands: ["npx vitest run"],
    results: [{ command: "npx vitest run", ok: true, exitCode: 0 }],
    at: "2026-12-20T10:03:00.000Z",
  }, {}, "T1.1");
  assert.ok(row.note.startsWith("FULL CONFIRMATION PASS · PASS npx vitest run"), row.note);
  assert.ok(!row.note.includes("FULL (no anchor)"), row.note);
});

// 3. Related gate with carriedFrom (previous phase vs baseline)
test("related gate appends carried anchor origin for previous phase and baseline", () => {
  assert.equal(
    formatRelatedGateLabel(3, { pendingConfirmation: true, carriedFrom: "015:standalone:phase-0" }),
    "RELATED GATE (3 files) — full confirmation pending · anchor from previous phase"
  );
  assert.equal(
    formatRelatedGateLabel(2, { pendingConfirmation: true, carriedFrom: "015:standalone:baseline" }),
    "RELATED GATE (2 files) — full confirmation pending · anchor from baseline"
  );
  assert.equal(
    formatRelatedGateLabel(2, { pendingConfirmation: false, carriedFrom: null }),
    "RELATED GATE (2 files)"
  );

  const prevEvents = [
    {
      type: "gate_start",
      phase: 2,
      label: "RELATED GATE (3 files) — full confirmation pending",
      relatedGate: { fileCount: 3, files: ["a.ts", "b.ts", "c.ts"], carriedFrom: "015:standalone:phase-0" },
      commands: ["npx vitest related --run a.ts b.ts c.ts"],
      at: "2026-12-20T10:04:00.000Z",
    },
    {
      type: "gate_result",
      phase: 2,
      ok: true,
      label: "RELATED GATE (3 files) — full confirmation pending",
      relatedGate: { fileCount: 3, files: ["a.ts", "b.ts", "c.ts"], carriedFrom: "015:standalone:phase-0" },
      commands: ["npx vitest related --run a.ts b.ts c.ts"],
      results: [{ command: "npx vitest related --run a.ts b.ts c.ts", ok: true, exitCode: 0 }],
      durationMs: 2000,
      at: "2026-12-20T10:04:02.000Z",
    },
  ];
  const prevRow = gateRow(buildGateEntries(prevEvents)[0], {}, "T2.1");
  assert.ok(
    prevRow.note.startsWith("RELATED GATE (3 files) — full confirmation pending · anchor from previous phase · PASS"),
    prevRow.note
  );

  const baseEvents = [
    {
      type: "gate_start",
      phase: 1,
      label: "RELATED GATE (1 files) — full confirmation pending",
      relatedGate: { fileCount: 1, files: ["a.ts"], carriedFrom: "015:standalone:baseline" },
      commands: ["npx vitest related --run a.ts"],
      at: "2026-12-20T10:04:00.000Z",
    },
    {
      type: "gate_result",
      phase: 1,
      ok: true,
      label: "RELATED GATE (1 files) — full confirmation pending",
      relatedGate: { fileCount: 1, files: ["a.ts"], carriedFrom: "015:standalone:baseline" },
      commands: ["npx vitest related --run a.ts"],
      results: [{ command: "npx vitest related --run a.ts", ok: true, exitCode: 0 }],
      durationMs: 2000,
      at: "2026-12-20T10:04:02.000Z",
    },
  ];
  const baseRow = gateRow(buildGateEntries(baseEvents)[0], {}, "T1.1");
  assert.ok(
    baseRow.note.startsWith("RELATED GATE (1 files) — full confirmation pending · anchor from baseline · PASS"),
    baseRow.note
  );
});

// 4. Old events without fullReason render unchanged
test("old gate events without fullReason render unchanged", () => {
  const row = gateRow({
    status: "completed",
    ok: true,
    commands: ["npm test"],
    results: [{ command: "npm test", ok: true, exitCode: 0 }],
    at: "2026-12-20T10:05:00.000Z",
  }, {}, "T1.1");
  assert.equal(row.note, "PASS npm test");
  assert.ok(!row.note.includes("FULL ("));
});

// 5. verifier_skipped row renders after GATE row, and next:/CURRENT RUN do not show verifier running
test("verifier_skipped row renders after GATE row and next:/CURRENT RUN stay clean", () => {
  const events = [
    {
      type: "gate_start",
      phase: 1,
      label: "RELATED GATE (2 files) — full confirmation pending",
      relatedGate: { fileCount: 2, files: ["tests/a.test.ts", "tests/b.test.ts"], carriedFrom: "m-skip:standalone:baseline" },
      commands: ["npx vitest related --run tests/a.test.ts tests/b.test.ts"],
      at: "2026-12-20T10:06:00.000Z",
    },
    {
      type: "gate_result",
      phase: 1,
      ok: true,
      label: "RELATED GATE (2 files) — full confirmation pending",
      relatedGate: { fileCount: 2, files: ["tests/a.test.ts", "tests/b.test.ts"], carriedFrom: "m-skip:standalone:baseline" },
      commands: ["npx vitest related --run tests/a.test.ts tests/b.test.ts"],
      results: [{ command: "npx vitest related --run tests/a.test.ts tests/b.test.ts", ok: true, exitCode: 0 }],
      durationMs: 1200,
      at: "2026-12-20T10:06:01.000Z",
    },
    {
      type: "verifier_skipped",
      phase: 1,
      files: 2,
      reason: "test_only_fix_after_confirmation_fail",
      verifierRunId: "04-verifier-deadbeef",
      at: "2026-12-20T10:06:02.000Z",
    },
    {
      type: "gate_start",
      phase: 1,
      label: "FULL CONFIRMATION",
      fullConfirmation: true,
      commands: ["npx vitest run"],
      at: "2026-12-20T10:06:03.000Z",
    },
  ];

  const skippedList = buildVerifierSkippedEntries(events);
  assert.equal(skippedList.length, 1);
  const directRow = verifierSkippedRow(skippedList[0], {}, "T1.1 > T1.2");
  assert.equal(directRow.role, "VERIFIER (skipped)");
  assert.equal(directRow.model, "-");
  assert.equal(directRow.task, "T1.1 > T1.2");
  assert.equal(directRow.status, "SKIPPED");
  assert.equal(directRow.note, "test-only fix after FULL CONFIRMATION FAIL (2 files) · reused approval 04-verifier-deadbeef");

  const runs = [
    makeRun({
      id: "05-implementer-11111111",
      dirName: "05-implementer-11111111",
      role: "implementer",
      phase: "1",
      attempt: "2",
      taskRef: "T1.1",
      started_at: "2026-12-20T10:05:00.000Z",
      finished_at: "2026-12-20T10:05:30.000Z",
    }),
    makeRun({
      id: "06-code_reviewer-22222222",
      dirName: "06-code_reviewer-22222222",
      role: "code_reviewer",
      phase: "1",
      attempt: "2",
      taskRef: "T1.1 > T1.2",
      decision: "PASS",
      started_at: "2026-12-20T10:05:35.000Z",
      finished_at: "2026-12-20T10:05:55.000Z",
    }),
  ];

  const model = buildReportModel({
    state: { mission: "m-skip", phase: "verifying", step: "confirm_gate", phaseIndex: 0, attempt: 2 },
    runs,
    phases: [{ number: 1, name: "Phase 1", done: false, tasks: [{ text: "T1.1" }, { text: "T1.2" }] }],
    events,
    ownerAlive: true,
    now: "2026-12-20T10:06:10.000Z",
  });

  const report = renderReport(model);
  const lines = report.split("\n");
  const idxRelGate = lines.findIndex((l) => l.includes("GATE (orchestrator)") && l.includes("RELATED GATE"));
  const idxSkipVer = lines.findIndex((l) => l.includes("VERIFIER (skipped)"));
  const idxConfGate = lines.findIndex((l) => l.includes("GATE (orchestrator)") && l.includes("FULL CONFIRMATION"));

  assert.ok(idxRelGate >= 0, report);
  assert.ok(idxSkipVer > idxRelGate, `expected VERIFIER (skipped) after RELATED GATE:\n${report}`);
  assert.ok(idxConfGate > idxSkipVer, `expected FULL CONFIRMATION after VERIFIER (skipped):\n${report}`);
  assert.ok(lines[idxSkipVer].includes("SKIPPED"), lines[idxSkipVer]);
  assert.ok(lines[idxSkipVer].includes("T1.1 > T1.2"), lines[idxSkipVer]);
  assert.ok(lines[idxSkipVer].includes("test-only fix after FULL CONFIRMATION FAIL (2 files) · reused approval 04-verifier-deadbeef"), lines[idxSkipVer]);

  assert.equal(nextStepsLine(model, model.phases[0], model.phases[0].attempts[0]), null);
  assert.ok(!report.includes("next: phase verify"), report);

  const cur = renderCurrentRun(model);
  assert.ok(cur.includes("GATE (orchestrator, no agent) · FULL CONFIRMATION"), cur);
  assert.ok(!cur.includes("role:           verifier"), cur);
});

// 6. REPORT.md red-gate line includes fullReason when provided and stays unchanged otherwise
test("formatRedGateReportLine includes gateLabel before commands when set and stays unchanged when absent", () => {
  const plain = formatRedGateReportLine({
    classification: "BLOCKING",
    reason: "type-check",
    commands: ["npm run type-check"],
    results: [{ command: "npm run type-check", ok: false, exitCode: 2 }],
  });
  assert.equal(plain, "GATE FAIL — verification skipped (blocking: type-check) · FAIL (exit 2) npm run type-check");

  const withReason = formatRedGateReportLine({
    classification: "BLOCKING",
    reason: "type-check",
    commands: ["npm run type-check"],
    results: [{ command: "npm run type-check", ok: false, exitCode: 2 }],
    gateLabel: formatFullGateReasonLabel({ reason: "non_code_file", file: "README.md" }),
  });
  assert.equal(
    withReason,
    "GATE FAIL — verification skipped (blocking: type-check) · FULL (non-code file: README.md) · FAIL (exit 2) npm run type-check"
  );
});

// 7. Wiring test: gatesSkippingDocsOnly threads fullReason on full fallback into gate_start/gate_result,
//    and passes nothing when retry_gate is not "related" or relatedGatePhaseKey is omitted.
test("wiring: gatesSkippingDocsOnly passes fullReason on fallback into watch events and omits when not related", () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "ap-wire-full-reason-"));
  const runGit = (args) => {
    const r = spawnSync("git", args, { cwd: tmpRepo, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  };
  try {
    runGit(["init", "-q"]);
    runGit(["config", "user.email", "test@example.com"]);
    runGit(["config", "user.name", "Test"]);
    fs.mkdirSync(path.join(tmpRepo, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, "src", "app.ts"), "export const x = 1;\n");
    fs.writeFileSync(path.join(tmpRepo, "src", "old.ts"), "export const old = 1;\n");
    fs.writeFileSync(path.join(tmpRepo, "README.md"), "# initial\n");
    runGit(["add", "."]);
    runGit(["commit", "-m", "init", "-q"]);

    const mission = "001-reason-wire";
    const missionDir = path.join(tmpRepo, ".autopilot", "missions", mission);
    fs.mkdirSync(missionDir, { recursive: true });

    const config = {
      gates: {
        commands: ["true # vitest"],
        retry_gate: "related",
        retry_test_command: "true {files} # vitest",
        network_isolation: false,
      },
      policy: {},
      project: { planning_framework: "standalone" },
    };
    fs.writeFileSync(path.join(tmpRepo, ".autopilot", "config.json"), JSON.stringify(config, null, 2));

    const anchor = { ...captureAnchorTree(tmpRepo), gateId: "full-anchor-0", passed: true };
    const phaseKey = `${mission}:standalone:phase-0`;
    const state = {
      version: 1,
      mission,
      phase: "implementing",
      step: "verify",
      phaseIndex: 0,
      attempt: 1,
      [RELATED_GATE_STATE_KEY]: {
        phaseKey,
        anchor,
        unresolvedTests: [],
        configDigest: relatedGateConfigDigest(config),
      },
    };
    fs.writeFileSync(path.join(tmpRepo, ".autopilot", "state.json"), JSON.stringify(state, null, 2));

    // Modify a non-code file (README.md) -> non_code_file fallback
    fs.writeFileSync(path.join(tmpRepo, "README.md"), "# updated\n");

    const autopilotUrl = new URL("./autopilot.mjs", import.meta.url).href;
    const probeScript = `
      import fs from "node:fs";
      import path from "node:path";
      process.argv.push("--repo", ${JSON.stringify(tmpRepo)});
      const { gatesSkippingDocsOnly } = await import(${JSON.stringify(autopilotUrl)});
      const repo = ${JSON.stringify(tmpRepo)};
      const cfg = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "config.json"), "utf8"));
      const st = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
      const g1 = await gatesSkippingDocsOnly(cfg, st, {}, [], () => [{ path: "README.md", text: "+# updated" }], { relatedGatePhaseKey: ${JSON.stringify(phaseKey)} });
      const g2 = await gatesSkippingDocsOnly(cfg, st, {}, [], () => [{ path: "README.md", text: "+# updated" }], {});
      const cfgFull = { ...cfg, gates: { ...cfg.gates, retry_gate: "full" } };
      const g3 = await gatesSkippingDocsOnly(cfgFull, st, {}, [], () => [{ path: "README.md", text: "+# updated" }], { relatedGatePhaseKey: ${JSON.stringify(phaseKey)} });
      console.log(JSON.stringify({ g1FullReason: g1.fullReason ?? null, g2FullReason: g2.fullReason ?? null, g3FullReason: g3.fullReason ?? null }));
    `;

    const res = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
      cwd: tmpRepo,
      encoding: "utf8",
    });
    // Note: autopilot.mjs runs main() unless command is non-mutating like "status"? Wait: check how test-gate-resume.mjs imports autopilot.mjs!
    // Let's check stderr/stdout cleanly.
    const outLine = (res.stdout || "").trim().split("\n").filter((l) => l.startsWith("{")).pop();
    assert.ok(outLine, `expected JSON line from child, got status=${res.status}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
    const parsed = JSON.parse(outLine);
    assert.deepEqual(parsed.g1FullReason, {
      reason: "non_code_file",
      file: "README.md",
      count: null,
      maxFiles: null,
    });
    assert.equal(parsed.g2FullReason, null);
    assert.equal(parsed.g3FullReason, null);

    const eventsFile = path.join(missionDir, "watch-events.jsonl");
    const events = fs.readFileSync(eventsFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const starts = events.filter((e) => e.type === "gate_start");
    const results = events.filter((e) => e.type === "gate_result");
    assert.equal(starts.length, 3);
    assert.equal(results.length, 3);
    assert.deepEqual(starts[0].fullReason, { reason: "non_code_file", file: "README.md", count: null, maxFiles: null });
    assert.deepEqual(results[0].fullReason, { reason: "non_code_file", file: "README.md", count: null, maxFiles: null });
    assert.equal(starts[1].fullReason, undefined);
    assert.equal(results[1].fullReason, undefined);
    assert.equal(starts[2].fullReason, undefined);
    assert.equal(results[2].fullReason, undefined);

    // Deleted file fallback carries first file + count into fullReason
    fs.unlinkSync(path.join(tmpRepo, "src", "old.ts"));
    fs.writeFileSync(path.join(tmpRepo, "README.md"), "# initial\n");
    const probeDeleted = `
      import fs from "node:fs";
      import path from "node:path";
      process.argv.push("--repo", ${JSON.stringify(tmpRepo)});
      const { gatesSkippingDocsOnly } = await import(${JSON.stringify(autopilotUrl)});
      const repo = ${JSON.stringify(tmpRepo)};
      const cfg = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "config.json"), "utf8"));
      const st = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
      const g = await gatesSkippingDocsOnly(cfg, st, {}, [], () => [{ path: "src/old.ts", text: "-export const old = 1;" }], { relatedGatePhaseKey: ${JSON.stringify(phaseKey)} });
      console.log(JSON.stringify({ fullReason: g.fullReason ?? null }));
    `;
    const resDel = spawnSync(process.execPath, ["--input-type=module", "-e", probeDeleted], {
      cwd: tmpRepo,
      encoding: "utf8",
    });
    const delLine = (resDel.stdout || "").trim().split("\n").filter((l) => l.startsWith("{")).pop();
    assert.ok(delLine, `expected JSON line for deleted test, got status=${resDel.status}\nSTDOUT:\n${resDel.stdout}\nSTDERR:\n${resDel.stderr}`);
    assert.deepEqual(JSON.parse(delLine).fullReason, {
      reason: "deleted_or_renamed",
      file: "src/old.ts",
      count: 1,
      maxFiles: null,
    });
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
