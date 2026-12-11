#!/usr/bin/env node
// Unit tests for mission-level known gate failures (scripts/mission-known-failures.mjs)
// and cross-phase repair filtering (scripts/finding-task-locality.mjs).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MISSION_KNOWN_FAILURES_KEY,
  loadMissionKnownFailures,
  recordMissionKnownFailures,
  seedMissionKnownFailuresFromPhaseBaseline,
  classifyFailuresByMissionKnownList,
  isKnownFailure,
  isKnownFailureEntry,
  isKnownFailureFinding,
  filterFailedGateByKnownList,
  pruneKnownFailuresFromSavedState,
  formatMissionKnownFailuresNotice,
  formatGateKnownFailuresLine,
  formatGateFlakyLine,
  formatGateKnownErrorChangedLine,
  collectGateTimeoutRerunFiles,
  rerunUnknownFailuresForFlakyGuard,
  normalizeErrorMessage,
  isKnownFailureErrorChanged,
} from "./mission-known-failures.mjs";
import {
  classifyRedGate,
  extractGateTestFailures,
  filterMissionDeltaFromBaselineSplit,
} from "./red-gate-classifier.mjs";
import { parseFailingTestErrors } from "./gate-log-parser.mjs";
import {
  executePendingCrossPhaseRepairs,
  FINDING_TASKS_STATE_KEY,
} from "./finding-task-locality.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
let failed = 0;

async function runCase(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name} :: ${err?.stack || err}`);
    failed += 1;
  }
}

// Build a scrubbed 25-entry fixture modeled on real multi-file vitest failures
// (7 files, 25 test titles, including titles containing em-dashes).
function build25KnownEntries() {
  const entries = [];
  for (let i = 1; i <= 7; i += 1) {
    entries.push({
      file: "tests/unit/auth-server.access.test.ts",
      title: `getServerUser — server-render access gate > case ${i}`,
      firstCheck: "AssertionError: expected null not to be null",
    });
  }
  entries.push({
    file: "tests/unit/access.blocked-redirect.test.ts",
    title: "blocked-session chain > keeps read-only working — shell renders, writes refused",
    firstCheck: "RedirectError: NEXT_REDIRECT:/en/access-blocked",
  });
  entries.push({
    file: "tests/unit/access.channel-login.test.ts",
    title: "login check on POST /api/v1/auth/login > admits login once reactivated",
    firstCheck: "AssertionError: expected 500 to be 200",
  });
  for (let i = 1; i <= 12; i += 1) {
    entries.push({
      file: "tests/unit/access.claim-refresh.test.ts",
      title: `claim-minting routes > POST /api/v1/users/refresh > scenario ${i}`,
      firstCheck: "AssertionError: expected 404 to be 200",
    });
  }
  entries.push({
    file: "tests/unit/access.docs.test.ts",
    title: "docs/adr/ADR-025.md > is registered in the ADR log",
    firstCheck: "AssertionError: expected ADR log to contain entry",
  });
  entries.push({
    file: "tests/unit/access.gate-hygiene.test.ts",
    title: "FR-066 — no vi.mock of the guard > never mocks the guard module",
    firstCheck: "AssertionError: expected [ ...(2) ] to deeply equal []",
  });
  for (let i = 1; i <= 2; i += 1) {
    entries.push({
      file: "tests/unit/access.guard-exceptions.test.ts",
      title: `guard exception matrix > login exception ${i}`,
      firstCheck: "AssertionError: expected 500 to be 200",
    });
  }
  assert.equal(entries.length, 25);
  return entries;
}

function buildVitestLogFromFailures(entries) {
  const byFile = new Map();
  for (const e of entries) {
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push(e);
  }
  const lines = [];
  for (const [file, list] of byFile.entries()) {
    lines.push(` ❯ ${file} (${list.length} tests | ${list.length} failed) 12ms`);
    for (const e of list) {
      lines.push(` FAIL  ${file} > ${e.title}`);
      lines.push(e.firstCheck || "AssertionError: failed");
    }
  }
  lines.push(` Test Files  ${byFile.size} failed | 10 passed (${byFile.size + 10})`);
  lines.push(` Tests  ${entries.length} failed | 100 passed (${entries.length + 100})`);
  return lines.join("\n");
}

// ── (a) First red gate records missionKnownFailures (once, never replaced) ──
await runCase("(a) first red gate records missionKnownFailures after mission-delta filter and never replaces it", async () => {
  const known25 = build25KnownEntries();
  const missionChangedEntry = {
    file: "tests/unit/mission-new.test.ts",
    title: "new feature > should pass",
    firstCheck: "AssertionError: expected false to be true",
  };

  // Simulate first red gate baseline split including a mission-delta file
  const rawSplit = {
    outcome: "ok",
    preExisting: [...known25, missionChangedEntry],
    newFailures: [],
    attempts: [],
  };
  const filtered = filterMissionDeltaFromBaselineSplit({
    baselineSplit: rawSplit,
    missionDeltaFiles: new Set(["tests/unit/mission-new.test.ts"]),
  });
  assert.equal(filtered.preExisting.length, 25);
  assert.equal(filtered.newFailures.length, 1);

  const state = { mission: "011-sample-mission", phaseIndex: 0 };
  const recorded = recordMissionKnownFailures(state, {
    mission: state.mission,
    phaseIndex: state.phaseIndex,
    entries: filtered.preExisting,
    recordedAt: "2026-01-01T00:00:00.000Z",
  });

  assert.equal(state[MISSION_KNOWN_FAILURES_KEY], recorded);
  assert.equal(recorded.mission, "011-sample-mission");
  assert.equal(recorded.recordedAt, "2026-01-01T00:00:00.000Z");
  assert.equal(recorded.phaseIndex, 0);
  assert.equal(recorded.entries.length, 25);
  assert.ok(!recorded.entries.some((e) => e.file === "tests/unit/mission-new.test.ts"));
  assert.deepEqual(Object.keys(recorded.entries[0]).sort(), ["file", "firstCheck", "title"]);

  // Attempting to record again later in the mission must NOT extend or replace it
  const second = recordMissionKnownFailures(state, {
    mission: state.mission,
    phaseIndex: 4,
    entries: [{ file: "tests/unit/later.test.ts", title: "later", firstCheck: "err" }],
  });
  assert.equal(second.entries.length, 25);
  assert.equal(second.phaseIndex, 0);
  assert.ok(!second.entries.some((e) => e.file === "tests/unit/later.test.ts"));

  // Once-per-mission notice text
  const notice = formatMissionKnownFailuresNotice(recorded);
  assert.equal(
    notice,
    "Known old gate failures (recorded at phase 1): 7 file(s), 25 test(s) — never blocking; any other failure is new.",
  );
});

// ── (b) Later gate with 25 known + 2 unknown -> 2 new, 25 pre-existing, no baseline split ──
await runCase("(b) later gate with 25 known + 2 unknown -> 2 new, 25 pre-existing, no baseline split called", async () => {
  const known25 = build25KnownEntries();
  const state = { mission: "011-sample-mission", phaseIndex: 5 };
  recordMissionKnownFailures(state, {
    mission: state.mission,
    phaseIndex: 0,
    entries: known25,
  });

  const twoNew = [
    {
      file: "tests/unit/capacity-audit.test.ts",
      title: "capacity audit > commits denied event in second tx",
      firstCheck: "AssertionError: relation does not exist",
    },
    {
      file: "apps/web/src/app/api/v1/admin/audit-logs/route.test.ts",
      title: "GET /api/v1/admin/audit-logs > ignores malformed header on page 2",
      firstCheck: "AssertionError: expected length 2 got 1",
    },
  ];

  // Build grouped failure objects like extractTestFailuresForBaseline produces
  const allEntries = [...known25, ...twoNew];
  const byFile = new Map();
  for (const e of allEntries) {
    if (!byFile.has(e.file)) {
      byFile.set(e.file, { file: e.file, firstCheck: e.firstCheck, checks: 0, testTitles: [] });
    }
    const bucket = byFile.get(e.file);
    bucket.checks += 1;
    bucket.testTitles.push(e.title);
  }
  const parsedFailures = [...byFile.values()];

  let baselineSplitCalls = 0;
  const runBaselineSplitShouldNotBeCalled = () => {
    baselineSplitCalls += 1;
    throw new Error("splitGateFailuresByBaseline must NOT be called when missionKnownFailures exists");
  };

  const knownRecord = loadMissionKnownFailures(state, state.mission);
  assert.ok(knownRecord);
  const split = knownRecord
    ? classifyFailuresByMissionKnownList({ failures: parsedFailures, knownEntries: knownRecord.entries })
    : runBaselineSplitShouldNotBeCalled();

  assert.equal(baselineSplitCalls, 0);
  assert.equal(split.outcome, "ok");
  assert.equal(split.fromMissionKnownList, true);
  assert.equal(split.preExisting.length, 25);
  assert.equal(split.newFailures.length, 2);

  const logText = buildVitestLogFromFailures(allEntries);
  const gate = {
    ok: false,
    command: "npx vitest run",
    results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: logText }],
    tail: logText,
  };
  const cls = classifyRedGate({ gate, logText, baselineSplit: split });
  assert.equal(cls.classification, "ISOLATED");
  assert.equal(cls.checkCount, 2);
  assert.equal(cls.fileCount, 2);
  assert.equal(cls.failures.length, 2);
  assert.equal(cls.preExistingCheckCount, 25);
  assert.equal(cls.preExistingFailures.length, 25);
  assert.equal(
    formatGateKnownFailuresLine(cls.preExistingCheckCount, cls.checkCount),
    "[gate] known old failures: 25 matched, 2 new",
  );

  // Also verify 25 known + 0 unknown -> BASELINE_EXONERATED
  const onlyKnownParsed = parsedFailures.filter((f) => !twoNew.some((n) => n.file === f.file));
  const splitOnlyKnown = classifyFailuresByMissionKnownList({
    failures: onlyKnownParsed,
    knownEntries: knownRecord.entries,
  });
  const logOnlyKnown = buildVitestLogFromFailures(known25);
  const gateOnlyKnown = {
    ok: false,
    command: "npx vitest run",
    results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: logOnlyKnown }],
    tail: logOnlyKnown,
  };
  const clsOnlyKnown = classifyRedGate({ gate: gateOnlyKnown, logText: logOnlyKnown, baselineSplit: splitOnlyKnown });
  assert.equal(clsOnlyKnown.classification, "BASELINE_EXONERATED");
  assert.equal(clsOnlyKnown.checkCount, 0);
  assert.equal(clsOnlyKnown.preExistingCheckCount, 25);
  assert.equal(
    formatGateKnownFailuresLine(clsOnlyKnown.preExistingCheckCount, clsOnlyKnown.checkCount),
    "[gate] known old failures: 25 matched, 0 new",
  );
});

// ── (c) Seeding from phaseBaselinePreExisting lowest phase key ──
await runCase("(c) seeding from phaseBaselinePreExisting lowest phase key when missionKnownFailures is missing", async () => {
  const known25 = build25KnownEntries();
  const lateCreep = {
    file: "apps/web/src/app/api/v1/admin/audit-logs/route.test.ts",
    title: "GET /api/v1/admin/audit-logs > ignores malformed header on page 2",
    firstCheck: "AssertionError: expected length 2 got 1",
    checks: 1,
  };

  // Deliberately insert higher phase keys BEFORE phase-1 to ensure numeric lowest wins
  const state = {
    mission: "011-sample-mission",
    phaseBaselinePreExisting: {
      "mission-011-sample-mission-phase-10": [...known25, lateCreep],
      "mission-011-sample-mission-phase-5": [...known25, lateCreep],
      "mission-011-sample-mission-phase-2": [...known25],
      "mission-011-sample-mission-phase-1": [...known25],
    },
  };

  const res = seedMissionKnownFailuresFromPhaseBaseline(state, { mission: state.mission });
  assert.equal(res.seeded, true);
  assert.equal(res.sourceKey, "mission-011-sample-mission-phase-1");
  assert.equal(state.missionKnownFailures.phaseIndex, 1);
  assert.equal(state.missionKnownFailures.entries.length, 25);
  assert.ok(
    !state.missionKnownFailures.entries.some((e) => e.file.includes("audit-logs/route.test.ts")),
    "late-phase failure from phase-5 must not enter the migrated known list",
  );
});

// ── (d) Saved failedGate / reviewFeedback / fixFindingBatches / cross-phase repair drop known entries ──
await runCase("(d) saved failedGate, reviewFeedback, fixFindingBatches, and cross-phase repair drop known entries on resume", async () => {
  const known25 = build25KnownEntries();
  const key = "speckit-phase:6";
  const auditFile = "apps/web/src/app/api/v1/admin/audit-logs/route.test.ts";
  const capacityFile = "tests/unit/capacity-audit.test.ts";

  const finding0Capacity = `Phase gate FAIL (npx vitest run): ${capacityFile} > capacity audit > commits denied event — AssertionError: relation does not exist`;
  const finding1AuthMulti = `Phase gate FAIL (npx vitest run): tests/unit/auth-server.access.test.ts — AssertionError: expected null not to be null`;
  const finding2Redirect = `Phase gate FAIL (npx vitest run): tests/unit/access.blocked-redirect.test.ts > blocked-session chain > keeps read-only working — shell renders, writes refused — RedirectError: NEXT_REDIRECT:/en/access-blocked`;
  const finding3ChannelLogin = `Phase gate FAIL (npx vitest run): tests/unit/access.channel-login.test.ts > login check on POST /api/v1/auth/login > admits login once reactivated — AssertionError: expected 500 to be 200`;
  const finding4ClaimRefreshMulti = `Phase gate FAIL (npx vitest run): tests/unit/access.claim-refresh.test.ts — AssertionError: expected 404 to be 200`;
  const finding5Docs = `Phase gate FAIL (npx vitest run): tests/unit/access.docs.test.ts > docs/adr/ADR-025.md > is registered in the ADR log — AssertionError: expected ADR log to contain entry`;
  const finding6Hygiene = `Phase gate FAIL (npx vitest run): tests/unit/access.gate-hygiene.test.ts > FR-066 — no vi.mock of the guard > never mocks the guard module — AssertionError: expected [ ...(2) ] to deeply equal []`;
  const finding7GuardExcMulti = `Phase gate FAIL (npx vitest run): tests/unit/access.guard-exceptions.test.ts — AssertionError: expected 500 to be 200`;
  const finding8AuditLogs = `Phase gate FAIL (npx vitest run): ${auditFile} > GET /api/v1/admin/audit-logs > ignores malformed header on page 2 — AssertionError: expected length 2 got 1`;

  const all9Findings = [
    finding0Capacity,
    finding1AuthMulti,
    finding2Redirect,
    finding3ChannelLogin,
    finding4ClaimRefreshMulti,
    finding5Docs,
    finding6Hygiene,
    finding7GuardExcMulti,
    finding8AuditLogs,
  ];

  // Group failures as stored in failedGate.failures
  const byFile = new Map();
  for (const e of known25) {
    if (!byFile.has(e.file)) byFile.set(e.file, { file: e.file, firstCheck: e.firstCheck, checks: 0, testTitles: [] });
    const b = byFile.get(e.file);
    b.checks += 1;
    b.testTitles.push(e.title);
  }
  const savedFailures = [
    {
      file: capacityFile,
      firstCheck: "AssertionError: relation does not exist",
      checks: 1,
      testTitles: ["capacity audit > commits denied event"],
    },
    ...byFile.values(),
    {
      file: auditFile,
      firstCheck: "AssertionError: expected length 2 got 1",
      checks: 1,
      testTitles: ["GET /api/v1/admin/audit-logs > ignores malformed header on page 2"],
    },
  ];

  const state = {
    mission: "011-sample-mission",
    phaseBaselinePreExisting: {
      "mission-011-sample-mission-phase-1": known25,
      "mission-011-sample-mission-phase-5": [
        ...known25,
        {
          file: auditFile,
          title: "GET /api/v1/admin/audit-logs > ignores malformed header on page 2",
          firstCheck: "AssertionError: expected length 2 got 1",
        },
      ],
    },
    failedGate: {
      [key]: {
        unlinked: false,
        failedCommands: ["npx vitest run"],
        failures: savedFailures,
        preExistingFailures: [],
        gateFindings: [...all9Findings],
        signature: "old-sig",
      },
    },
    reviewFeedback: {
      [key]: { findings: [...all9Findings], at: "2026-01-01T00:00:00.000Z" },
      [`${key}:gate`]: { findings: ["Verification gate failed: npx vitest run"], at: "2026-01-01T00:00:00.000Z" },
    },
    fixFindingBatches: {
      [key]: { total: 9, remainingIndexes: [0, 1, 2, 3, 4, 5, 6, 7, 8] },
    },
    [FINDING_TASKS_STATE_KEY]: {
      [key]: {
        phaseTaskDigest: "digest-p6",
        entries: all9Findings.map((_, idx) =>
          idx === 8
            ? { source: "cross-phase", taskIds: ["speckit:P3:T1:audit"] }
            : { source: "none", taskIds: [] },
        ),
        affected: ["speckit:P3:T1:audit"],
        crossPhase: [
          { taskId: "speckit:P3:T1:audit", file: auditFile },
        ],
      },
    },
  };

  // Prune on resume (should migrate phase-1 -> missionKnownFailures and drop all 7 known findings)
  const pruned = pruneKnownFailuresFromSavedState(state, key, { mission: state.mission });
  assert.equal(pruned.seeded, true);
  assert.equal(pruned.changed, true);
  assert.equal(pruned.droppedFailures, 7);
  assert.equal(pruned.droppedFindings, 7);

  // failedGate keeps ONLY capacityFile and auditFile
  assert.equal(state.failedGate[key].failures.length, 2);
  assert.deepEqual(
    state.failedGate[key].failures.map((f) => f.file).sort(),
    [auditFile, capacityFile],
  );
  assert.equal(state.failedGate[key].gateFindings.length, 2);

  // reviewFeedback keeps ONLY the 2 non-known findings
  assert.equal(state.reviewFeedback[key].findings.length, 2);
  assert.deepEqual(state.reviewFeedback[key].findings, [finding0Capacity, finding8AuditLogs]);

  // fixFindingBatches remapped to [0, 1] with total 2
  assert.deepEqual(state.fixFindingBatches[key], { total: 2, remainingIndexes: [0, 1] });

  // reviewFindingTasks aligned with reviewFeedback length (2)
  assert.equal(state[FINDING_TASKS_STATE_KEY][key].entries.length, 2);
  assert.equal(state[FINDING_TASKS_STATE_KEY][key].entries[1].source, "cross-phase");

  // Now test executePendingCrossPhaseRepairs directly with the audit-logs repair
  // being handed 4 batched findings (3 known old failures + 1 audit-logs finding).
  const capturedPrompts = [];
  const repairState = {
    mission: "011-sample-mission",
    missionKnownFailures: {
      mission: "011-sample-mission",
      recordedAt: "2026-01-01T00:00:00.000Z",
      phaseIndex: 0,
      entries: known25,
    },
    taskOwnership: {
      "speckit:P3:T1:audit": {
        taskId: "speckit:P3:T1:audit",
        phaseIndex: 2,
        phaseNumber: 3,
        phaseName: "Phase 3",
        taskText: "Add audit logs route tests",
        files: [auditFile],
      },
    },
    [FINDING_TASKS_STATE_KEY]: {
      [key]: {
        phaseTaskDigest: "digest-p6",
        entries: [
          { source: "cross-phase", taskIds: ["speckit:P3:T1:audit"] },
          { source: "cross-phase", taskIds: ["speckit:P3:T1:audit"] },
          { source: "cross-phase", taskIds: ["speckit:P3:T1:audit"] },
          { source: "cross-phase", taskIds: ["speckit:P3:T1:audit"] },
        ],
        crossPhase: [
          { taskId: "speckit:P3:T1:audit", file: auditFile },
        ],
      },
    },
  };
  const fourBatchedFindings = [
    finding1AuthMulti,
    finding2Redirect,
    finding3ChannelLogin,
    finding8AuditLogs,
  ];
  const repairRes = await executePendingCrossPhaseRepairs({
    state: repairState,
    key,
    phaseTaskDigest: "digest-p6",
    framework: "speckit",
    feedback: fourBatchedFindings.join("\n"),
    reviewFindings: fourBatchedFindings,
    findingRecord: repairState[FINDING_TASKS_STATE_KEY][key],
    relay: async (_role, prompt) => {
      capturedPrompts.push(prompt);
      return { status: "completed", touchedFiles: [auditFile] };
    },
  });

  assert.equal(repairRes.repaired, true);
  assert.equal(repairRes.count, 1);
  assert.equal(capturedPrompts.length, 1);
  assert.ok(capturedPrompts[0].includes(auditFile), "repair brief must include audit-logs finding");
  assert.ok(!capturedPrompts[0].includes("auth-server.access.test.ts"), "repair brief must drop auth-server known failure");
  assert.ok(!capturedPrompts[0].includes("access.blocked-redirect.test.ts"), "repair brief must drop blocked-redirect known failure");
  assert.ok(!capturedPrompts[0].includes("access.channel-login.test.ts"), "repair brief must drop channel-login known failure");

  // When ALL findings for a cross-phase repair are known old failures, relay must NOT run
  const knownOnlyPrompts = [];
  const knownOnlyState = {
    mission: "011-sample-mission",
    missionKnownFailures: repairState.missionKnownFailures,
    [FINDING_TASKS_STATE_KEY]: {
      [key]: {
        phaseTaskDigest: "digest-p6",
        entries: [{ source: "cross-phase", taskIds: ["speckit:P1:T1:old"] }],
        crossPhase: [{ taskId: "speckit:P1:T1:old", file: "tests/unit/access.channel-login.test.ts" }],
      },
    },
  };
  const skippedRes = await executePendingCrossPhaseRepairs({
    state: knownOnlyState,
    key,
    phaseTaskDigest: "digest-p6",
    framework: "speckit",
    feedback: finding3ChannelLogin,
    reviewFindings: [finding3ChannelLogin],
    findingRecord: knownOnlyState[FINDING_TASKS_STATE_KEY][key],
    relay: async (_role, prompt) => {
      knownOnlyPrompts.push(prompt);
      return { status: "completed", touchedFiles: [] };
    },
  });
  assert.equal(skippedRes.repaired, false);
  assert.equal(skippedRes.count, 0);
  assert.equal(knownOnlyPrompts.length, 0);
});

// ── (e) Failure without title in a listed file whose entry has a title is NEW ──
await runCase("(e) failure without title in a listed file whose entry has a title is NEW", async () => {
  const knownWithTitle = [
    {
      file: "tests/unit/auth-server.access.test.ts",
      title: "getServerUser > case 1",
      firstCheck: "AssertionError: expected null not to be null",
    },
  ];

  // Titleless failure against a titled known entry -> NEW (false)
  assert.equal(isKnownFailure("tests/unit/auth-server.access.test.ts", "", knownWithTitle), false);
  assert.equal(
    isKnownFailureEntry(
      { file: "tests/unit/auth-server.access.test.ts", firstCheck: "SyntaxError: unexpected token" },
      knownWithTitle,
    ),
    false,
  );

  const split = classifyFailuresByMissionKnownList({
    failures: [
      { file: "tests/unit/auth-server.access.test.ts", firstCheck: "SyntaxError: unexpected token", checks: 1 },
    ],
    knownEntries: knownWithTitle,
  });
  assert.equal(split.preExisting.length, 0);
  assert.equal(split.newFailures.length, 1);
  assert.equal(split.newFailures[0].file, "tests/unit/auth-server.access.test.ts");

  // Contrast: if the known entry itself has NO title, a titleless failure in that file IS pre-existing
  const knownWithoutTitle = [
    { file: "tests/unit/legacy-file.test.ts", title: "", firstCheck: "suite crashed" },
  ];
  assert.equal(isKnownFailure("tests/unit/legacy-file.test.ts", "", knownWithoutTitle), true);
  const splitTitleless = classifyFailuresByMissionKnownList({
    failures: [{ file: "tests/unit/legacy-file.test.ts", firstCheck: "suite crashed", checks: 1 }],
    knownEntries: knownWithoutTitle,
  });
  assert.equal(splitTitleless.preExisting.length, 1);
  assert.equal(splitTitleless.newFailures.length, 0);

  // Also check filterFailedGateByKnownList keeps a titleless failure when known entry has a title
  const fgRes = filterFailedGateByKnownList(
    {
      failedCommands: ["npx vitest run"],
      failures: [{ file: "tests/unit/auth-server.access.test.ts", firstCheck: "SyntaxError: crash", checks: 1 }],
      gateFindings: ["Phase gate FAIL (npx vitest run): tests/unit/auth-server.access.test.ts — SyntaxError: crash"],
    },
    knownWithTitle,
  );
  assert.equal(fgRes.droppedFailures, 0);
  assert.equal(fgRes.failedGate.failures.length, 1);
  assert.equal(isKnownFailureFinding(fgRes.failedGate.gateFindings[0], knownWithTitle), false);
});

// ── (f) Flaky-test guard: unknown failure passing alone is flaky & not blocking ──
await runCase("(f) unknown failure passing on single-file rerun is flaky, not blocking, and never enters known list", async () => {
  const known25 = build25KnownEntries();
  const state = { mission: "011-sample-mission", phaseIndex: 3 };
  recordMissionKnownFailures(state, {
    mission: state.mission,
    phaseIndex: 0,
    entries: known25,
  });

  const flakyEntry = {
    file: "tests/unit/flaky-timing.test.ts",
    title: "timing suite > settles within budget",
    firstCheck: "AssertionError: expected 105 to be less than 100",
  };
  const allEntries = [...known25, flakyEntry];
  const byFile = new Map();
  for (const e of allEntries) {
    if (!byFile.has(e.file)) byFile.set(e.file, { file: e.file, firstCheck: e.firstCheck, checks: 0, testTitles: [] });
    const b = byFile.get(e.file);
    b.checks += 1;
    b.testTitles.push(e.title);
  }
  const initialSplit = classifyFailuresByMissionKnownList({
    failures: [...byFile.values()],
    knownEntries: state.missionKnownFailures.entries,
  });
  assert.equal(initialSplit.preExisting.length, 25);
  assert.equal(initialSplit.newFailures.length, 1);

  const rerunCommands = [];
  const flakyRes = await rerunUnknownFailuresForFlakyGuard({
    baselineSplit: initialSplit,
    gateCommand: "npx vitest run",
    timeoutRerunCommand: "npx vitest run {files}",
    alreadyRerunFiles: new Set(),
    runFile: async ({ file, command }) => {
      rerunCommands.push({ file, command });
      return { ok: true, status: 0 };
    },
  });

  assert.equal(rerunCommands.length, 1);
  assert.equal(rerunCommands[0].file, "tests/unit/flaky-timing.test.ts");
  assert.equal(rerunCommands[0].command, 'npx vitest run "tests/unit/flaky-timing.test.ts"');
  assert.deepEqual(flakyRes.flakyFiles, ["tests/unit/flaky-timing.test.ts"]);
  assert.equal(flakyRes.baselineSplit.newFailures.length, 0);
  assert.equal(flakyRes.baselineSplit.preExisting.length, 25);
  assert.equal(
    formatGateFlakyLine(flakyRes.flakyFiles),
    "[gate] flaky (passed alone): tests/unit/flaky-timing.test.ts",
  );

  // Must NOT enter missionKnownFailures
  assert.equal(state.missionKnownFailures.entries.length, 25);
  assert.ok(!state.missionKnownFailures.entries.some((e) => e.file === "tests/unit/flaky-timing.test.ts"));

  // Classification is non-blocking (BASELINE_EXONERATED) with 0 new failures
  const logText = buildVitestLogFromFailures(allEntries);
  const gate = {
    ok: false,
    command: "npx vitest run",
    results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: logText }],
    tail: logText,
  };
  const cls = classifyRedGate({ gate, logText, baselineSplit: flakyRes.baselineSplit });
  assert.equal(cls.classification, "BASELINE_EXONERATED");
  assert.equal(cls.failures.length, 0);
  assert.equal(cls.checkCount, 0);
  assert.equal(cls.preExistingCheckCount, 25);

  // Also verify 0 known + 1 flaky alone is still non-blocking (flaky-only)
  const zeroKnownSplit = classifyFailuresByMissionKnownList({
    failures: [{ file: flakyEntry.file, firstCheck: flakyEntry.firstCheck, checks: 1, testTitles: [flakyEntry.title] }],
    knownEntries: [],
  });
  const zeroFlakyRes = await rerunUnknownFailuresForFlakyGuard({
    baselineSplit: zeroKnownSplit,
    gateCommand: "npx vitest run",
    runFile: async () => ({ ok: true, status: 0 }),
  });
  const zeroLog = buildVitestLogFromFailures([flakyEntry]);
  const zeroGate = {
    ok: false,
    command: "npx vitest run",
    results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: zeroLog }],
    tail: zeroLog,
  };
  const zeroCls = classifyRedGate({ gate: zeroGate, logText: zeroLog, baselineSplit: zeroFlakyRes.baselineSplit });
  assert.equal(zeroCls.classification, "BASELINE_EXONERATED");
  assert.equal(zeroCls.reason, "flaky-only");
  assert.equal(zeroCls.failures.length, 0);
});

// ── (g) Flaky-test guard: unknown failure failing again (or >5 cap / no template) is NEW ──
await runCase("(g) unknown failure that fails again on single-file rerun stays NEW (and respects 5-file cap)", async () => {
  const realNew = {
    file: "tests/unit/real-regression.test.ts",
    title: "regression suite > fails deterministically",
    firstCheck: "AssertionError: expected 1 to be 2",
  };
  const split = classifyFailuresByMissionKnownList({
    failures: [{ file: realNew.file, firstCheck: realNew.firstCheck, checks: 1, testTitles: [realNew.title] }],
    knownEntries: build25KnownEntries(),
  });

  const rerunCalls = [];
  const res = await rerunUnknownFailuresForFlakyGuard({
    baselineSplit: split,
    gateCommand: "npx vitest run",
    timeoutRerunCommand: "npx vitest run {files}",
    runFile: async ({ file }) => {
      rerunCalls.push(file);
      return { ok: false, status: 1 };
    },
  });
  assert.deepEqual(rerunCalls, [realNew.file]);
  assert.deepEqual(res.flakyFiles, []);
  assert.equal(res.baselineSplit.newFailures.length, 1);
  assert.equal(res.baselineSplit.newFailures[0].file, realNew.file);

  const logText = buildVitestLogFromFailures([realNew]);
  const gate = {
    ok: false,
    command: "npx vitest run",
    results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: logText }],
    tail: logText,
  };
  const cls = classifyRedGate({ gate, logText, baselineSplit: res.baselineSplit });
  assert.equal(cls.classification, "ISOLATED");
  assert.equal(cls.failures.length, 1);
  assert.equal(cls.failures[0].file, realNew.file);

  // Respects max 5 files cap: 7 unknown files -> at most 5 rerun, remaining 2 stay NEW
  const sevenFiles = Array.from({ length: 7 }, (_, i) => ({
    file: `tests/unit/new-${i + 1}.test.ts`,
    firstCheck: "AssertionError: failed",
    checks: 1,
    testTitles: [`suite > test ${i + 1}`],
  }));
  const sevenSplit = classifyFailuresByMissionKnownList({ failures: sevenFiles, knownEntries: [] });
  const cappedReruns = [];
  const cappedRes = await rerunUnknownFailuresForFlakyGuard({
    baselineSplit: sevenSplit,
    gateCommand: "npx vitest run",
    runFile: async ({ file }) => {
      cappedReruns.push(file);
      return { ok: true, status: 0 };
    },
  });
  assert.equal(cappedReruns.length, 5);
  assert.equal(cappedRes.flakyFiles.length, 5);
  assert.equal(cappedRes.baselineSplit.newFailures.length, 2);
});

// ── (h) File already rerun by timeout rerun is not rerun again ──
await runCase("(h) file already rerun by timeout rerun in this gate is not rerun again", async () => {
  const alreadyTimedOutFile = "tests/unit/already-rerun.test.ts";
  const otherUnknownFile = "tests/unit/other-unknown.test.ts";
  const fakeGate = {
    ok: false,
    command: "npx vitest run",
    timeoutRerunFiles: [alreadyTimedOutFile],
    results: [{ command: "npx vitest run", ok: false, timeoutRerunFiles: [alreadyTimedOutFile], slowFiles: [] }],
  };
  const alreadySet = collectGateTimeoutRerunFiles(fakeGate);
  assert.ok(alreadySet.has(alreadyTimedOutFile));

  const split = classifyFailuresByMissionKnownList({
    failures: [
      { file: alreadyTimedOutFile, firstCheck: "Error: Test timed out", checks: 1, testTitles: ["suite > slow test"] },
      { file: otherUnknownFile, firstCheck: "AssertionError: flaky", checks: 1, testTitles: ["suite > flaky test"] },
    ],
    knownEntries: [],
  });

  const rerunCalls = [];
  const res = await rerunUnknownFailuresForFlakyGuard({
    baselineSplit: split,
    gateCommand: "npx vitest run",
    timeoutRerunCommand: "npx vitest run {files}",
    alreadyRerunFiles: alreadySet,
    runFile: async ({ file }) => {
      rerunCalls.push(file);
      return { ok: true, status: 0 };
    },
  });

  assert.deepEqual(rerunCalls, [otherUnknownFile], "already-rerun file must NOT be rerun a second time");
  assert.deepEqual(res.skippedAlreadyRerun, [alreadyTimedOutFile]);
  assert.deepEqual(res.flakyFiles, [otherUnknownFile]);
  assert.equal(res.baselineSplit.newFailures.length, 1);
  assert.equal(res.baselineSplit.newFailures[0].file, alreadyTimedOutFile);
});

// ── (i) Changed-error guard: volatile differences (durations/paths/UUIDs/ports/ISO/5+ digits/decimals) stay known ──
await runCase("(i) same title with message differing only in volatile parts (durations/paths/numbers/UUIDs/ports/ISO) stays known", async () => {
  const file = "tests/unit/access.channel-login.test.ts";
  const title = "login check on POST /api/v1/auth/login > admits login once reactivated";
  const storedErr =
    "Error: Request to http://127.0.0.1:41234/api timed out in 30012ms at /tmp/run-111/src/client.ts:12 (req 550e8400-e29b-41d4-a716-446655440000, ts 2026-01-01T10:20:30.123Z, id 987654, ratio 1.25, hex 0xdeadbeef)";
  const currentErr =
    "\x1b[31merror:\x1b[0m   request to http://127.0.0.1:59876/api timed out in 15000ms at /var/builds/ci-99/src/client.ts:99 (req 123e4567-e89b-12d3-a456-426614174000, ts 2026-12-08T18:00:00Z, id 123456, ratio 9.75, hex 0xcafebabe)\n  at secondLineIgnored:42";

  assert.equal(normalizeErrorMessage(storedErr), normalizeErrorMessage(currentErr));
  assert.equal(isKnownFailureErrorChanged(storedErr, currentErr, title), false);

  const knownEntries = [{ file, title, firstCheck: storedErr, error: storedErr, errorSource: "title" }];
  const split = classifyFailuresByMissionKnownList({
    failures: [
      {
        file,
        firstCheck: currentErr,
        checks: 1,
        testTitles: [title],
        titleErrors: { [title]: currentErr },
      },
    ],
    knownEntries,
  });
  assert.equal(split.preExisting.length, 1);
  assert.equal(split.newFailures.length, 0);
  assert.equal(split.changedErrors.length, 0);

  // Saved finding with only volatile differences is still considered known (dropped on resume)
  const finding = `Phase gate FAIL (npx vitest run): ${file} > ${title} — ${currentErr.split("\n")[0]}`;
  assert.equal(isKnownFailureFinding(finding, knownEntries), true);
});

// ── (j) Changed-error guard: same title, different assertion (404 vs 500) -> NEW ──
await runCase("(j) same title with different assertion (expected 404 vs expected 500) is NEW in gate & resume pruning", async () => {
  const file = "tests/unit/access.claim-refresh.test.ts";
  const title = "claim-minting routes > POST /api/v1/users/refresh > scenario 1";
  const storedErr = "AssertionError: expected 404 to be 200 // Object.is equality";
  const changedErr = "AssertionError: expected 500 to be 200 // Object.is equality";

  // Short integers (HTTP status codes 404 vs 500) must stay distinct!
  assert.notEqual(normalizeErrorMessage(storedErr), normalizeErrorMessage(changedErr));
  assert.equal(isKnownFailureErrorChanged(storedErr, changedErr, title), true);

  const knownEntries = [{ file, title, firstCheck: storedErr, error: storedErr, errorSource: "title" }];
  const split = classifyFailuresByMissionKnownList({
    failures: [
      {
        file,
        firstCheck: changedErr,
        checks: 1,
        testTitles: [title],
        titleErrors: { [title]: changedErr },
      },
    ],
    knownEntries,
  });

  assert.equal(split.preExisting.length, 0);
  assert.equal(split.newFailures.length, 1);
  assert.equal(split.newFailures[0].changedFromKnown, true);
  assert.equal(split.changedErrors.length, 1);
  assert.equal(
    formatGateKnownErrorChangedLine(split.changedErrors[0].file, split.changedErrors[0].title),
    `[gate] known old failure changed its error → new: ${file} > ${title}`,
  );

  // Resume pruning keeps saved finding whose error changed vs known list
  const key = "speckit-phase:6";
  const changedFinding = `Phase gate FAIL (npx vitest run): ${file} > ${title} — ${changedErr}`;
  assert.equal(isKnownFailureFinding(changedFinding, knownEntries), false);

  const state = {
    mission: "011-sample-mission",
    missionKnownFailures: {
      mission: "011-sample-mission",
      recordedAt: "2026-01-01T00:00:00.000Z",
      phaseIndex: 0,
      entries: knownEntries,
    },
    failedGate: {
      [key]: {
        failedCommands: ["npx vitest run"],
        failures: [
          {
            file,
            firstCheck: changedErr,
            checks: 1,
            testTitles: [title],
            titleErrors: { [title]: changedErr },
          },
        ],
        gateFindings: [changedFinding],
        signature: "sig",
      },
    },
    reviewFeedback: {
      [key]: { findings: [changedFinding], at: "2026-01-01T00:00:00.000Z" },
    },
  };
  const pruned = pruneKnownFailuresFromSavedState(state, key, { mission: state.mission });
  assert.equal(pruned.droppedFindings, 0);
  assert.equal(pruned.droppedFailures, 0);
  assert.deepEqual(state.reviewFeedback[key].findings, [changedFinding]);
  assert.equal(state.failedGate[key].failures.length, 1);
});

// ── (k) Changed-error guard: no per-title message available (or no stored firstCheck) -> stays known ──
await runCase("(k) no per-title error message available or no stored firstCheck -> stays known", async () => {
  const file = "tests/unit/access.claim-refresh.test.ts";
  const title1 = "claim-minting routes > scenario 1";
  const title2 = "claim-minting routes > scenario 2";
  const knownEntries = [
    { file, title: title1, firstCheck: "AssertionError: expected 404 to be 200", error: "AssertionError: expected 404 to be 200", errorSource: "title" },
    { file, title: title2, firstCheck: "AssertionError: expected 404 to be 200", error: "AssertionError: expected 404 to be 200", errorSource: "title" },
  ];

  // Parser only provided a file-level firstCheck (no titleErrors map) -> do NOT compare, stay known
  const splitNoPerTitle = classifyFailuresByMissionKnownList({
    failures: [
      {
        file,
        firstCheck: "AssertionError: expected 500 to be 200",
        checks: 2,
        testTitles: [title1, title2],
      },
    ],
    knownEntries,
  });
  assert.equal(splitNoPerTitle.preExisting.length, 2);
  assert.equal(splitNoPerTitle.newFailures.length, 0);
  assert.equal(splitNoPerTitle.changedErrors.length, 0);

  // Stored entry has no firstCheck (empty) -> do NOT compare, stay known
  const knownNoStoredCheck = [{ file, title: title1, firstCheck: "" }];
  const splitNoStored = classifyFailuresByMissionKnownList({
    failures: [
      {
        file,
        firstCheck: "AssertionError: expected 500 to be 200",
        checks: 1,
        testTitles: [title1],
        titleErrors: { [title1]: "AssertionError: expected 500 to be 200" },
      },
    ],
    knownEntries: knownNoStoredCheck,
  });
  assert.equal(splitNoStored.preExisting.length, 1);
  assert.equal(splitNoStored.newFailures.length, 0);
});

// ── (l) Parser test: parseFailingTestErrors & extractGateTestFailures capture per-title first error lines ──
await runCase("(l) parseFailingTestErrors and extractGateTestFailures capture per-title first error lines from Vitest output", async () => {
  const vitestLog = [
    " ❯ tests/unit/multi.test.ts (3 tests | 3 failed) 25ms",
    " FAIL  tests/unit/multi.test.ts > suite > case A",
    "\x1b[31mAssertionError: expected 404 to be 200 // Object.is equality\x1b[0m",
    " ❯ tests/unit/multi.test.ts:10:5",
    " FAIL  tests/unit/multi.test.ts > suite > case B",
    "TypeError: Cannot read properties of undefined (reading 'id')",
    " ❯ tests/unit/multi.test.ts:22:9",
    " FAIL  tests/unit/multi.test.ts > hook suite > stacked 1",
    " FAIL  tests/unit/multi.test.ts > hook suite > stacked 2",
    "Error: beforeEach failed to connect",
    " Test Files  1 failed (1)",
    " Tests  4 failed (4)",
  ].join("\n");

  const errMap = parseFailingTestErrors(vitestLog);
  assert.equal(
    errMap.get("tests/unit/multi.test.ts\0suite > case A"),
    "AssertionError: expected 404 to be 200 // Object.is equality",
  );
  assert.equal(
    errMap.get("tests/unit/multi.test.ts\0suite > case B"),
    "TypeError: Cannot read properties of undefined (reading 'id')",
  );
  assert.equal(
    errMap.get("tests/unit/multi.test.ts\0hook suite > stacked 1"),
    "Error: beforeEach failed to connect",
  );
  assert.equal(
    errMap.get("tests/unit/multi.test.ts\0hook suite > stacked 2"),
    "Error: beforeEach failed to connect",
  );

  const extracted = extractGateTestFailures(vitestLog);
  assert.equal(extracted.failures.length, 1);
  const f = extracted.failures[0];
  assert.equal(f.titleErrors["suite > case A"], "AssertionError: expected 404 to be 200 // Object.is equality");
  assert.equal(f.titleErrors["suite > case B"], "TypeError: Cannot read properties of undefined (reading 'id')");
});

// ── (n) Regression: seeded entries with per-file firstCheck + gate with distinct per-title errors -> all known & fill-in once ──
let filledRegressionState = null;
let filledRegressionByFile = null;
await runCase("(n) seeded entries with per-file firstCheck + gate with per-title errors -> all known, 0 changedErrors, fills per-title errors once", async () => {
  const known25 = build25KnownEntries(); // seeded with file-level firstCheck, NO errorSource
  const state = {
    mission: "011-sample-mission",
    phaseBaselinePreExisting: {
      "mission-011-sample-mission-phase-1": known25,
    },
  };
  const seeded = seedMissionKnownFailuresFromPhaseBaseline(state, { mission: state.mission });
  assert.equal(seeded.seeded, true);
  assert.equal(state.missionKnownFailures.entries.length, 25);
  assert.ok(state.missionKnownFailures.entries.every((e) => !e.errorSource && !e.error));

  // Build a gate where each title has its OWN distinct error (different from the copied file-level firstCheck)
  const byFile = new Map();
  const perTitleByKey = new Map();
  for (const [idx, e] of known25.entries()) {
    const distinctErr = idx % 3 === 0
      ? "AssertionError: expected 404 to be 403 // Object.is equality"
      : idx % 3 === 1
        ? "AssertionError: expected undefined to be false"
        : e.firstCheck;
    perTitleByKey.set(`${e.file}\0${e.title}`, distinctErr);
    if (!byFile.has(e.file)) {
      byFile.set(e.file, { file: e.file, firstCheck: e.firstCheck, checks: 0, testTitles: [], titleErrors: {} });
    }
    const b = byFile.get(e.file);
    b.checks += 1;
    b.testTitles.push(e.title);
    b.titleErrors[e.title] = distinctErr;
  }

  // Resume pruning BEFORE fill-in: seeded entries without errorSource must NOT compare -> drop as known
  const legacyFinding = `Phase gate FAIL (npx vitest run): ${known25[0].file} > ${known25[0].title} — AssertionError: expected 404 to be 403`;
  assert.equal(isKnownFailureFinding(legacyFinding, state.missionKnownFailures.entries), true);

  const split1 = classifyFailuresByMissionKnownList({
    failures: [...byFile.values()],
    knownEntries: state.missionKnownFailures.entries,
  });

  assert.equal(split1.preExisting.length, 25, "all 25 seeded entries must stay known on first gate");
  assert.equal(split1.newFailures.length, 0);
  assert.equal(split1.changedErrors.length, 0);
  assert.equal(split1.filledErrors, 25);

  // Every entry now carries its own per-title error with errorSource: "title"
  for (const entry of state.missionKnownFailures.entries) {
    assert.equal(entry.errorSource, "title");
    assert.equal(entry.error, perTitleByKey.get(`${entry.file}\0${entry.title}`));
  }
  filledRegressionState = state;
  filledRegressionByFile = byFile;
});

// ── (o) Regression: next gate with one title's error really changed (403 -> 500) -> that one NEW ──
await runCase("(o) next gate after fill-in with one title's error really changed (403 -> 500) -> that one NEW, never overwrites stored error", async () => {
  assert.ok(filledRegressionState && filledRegressionByFile);
  const target = filledRegressionState.missionKnownFailures.entries[0];
  const originalFilledErr = target.error; // "AssertionError: expected 404 to be 403 // Object.is equality"
  const newChangedErr = "AssertionError: expected 500 to be 403 // Object.is equality";
  filledRegressionByFile.get(target.file).titleErrors[target.title] = newChangedErr;

  const split2 = classifyFailuresByMissionKnownList({
    failures: [...filledRegressionByFile.values()],
    knownEntries: filledRegressionState.missionKnownFailures.entries,
  });

  assert.equal(split2.preExisting.length, 24);
  assert.equal(split2.newFailures.length, 1);
  assert.equal(split2.newFailures[0].file, target.file);
  assert.equal(split2.newFailures[0].title, target.title);
  assert.equal(split2.newFailures[0].changedFromKnown, true);
  assert.equal(split2.changedErrors.length, 1);
  assert.equal(split2.filledErrors, 0, "must never overwrite existing per-title errors");
  assert.equal(target.error, originalFilledErr, "stored per-title error must remain unchanged");

  // Resume pruning AFTER fill-in: saved finding with changed error is kept (not dropped)
  const changedFinding = `Phase gate FAIL (npx vitest run): ${target.file} > ${target.title} — ${newChangedErr}`;
  assert.equal(isKnownFailureFinding(changedFinding, filledRegressionState.missionKnownFailures.entries), false);
});

// ── (m) Both standalone and SpecKit loops share the exact same gate, flaky-guard, changed-error & resume wiring ──
await runCase("(m) both standalone and SpecKit loops wire mission-level known failures, flaky guard, and changed-error notice identically", async () => {
  const auto = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
  assert.ok(auto.includes("classifyFailuresByMissionKnownList("));
  assert.ok(auto.includes("rerunUnknownFailuresForFlakyGuard("));
  assert.ok(auto.includes("collectGateTimeoutRerunFiles("));
  assert.ok(auto.includes("formatGateFlakyLine("));
  assert.ok(auto.includes("formatGateKnownErrorChangedLine("));
  assert.ok(auto.includes("recordMissionKnownFailures("));
  assert.ok(auto.includes("seedMissionKnownFailuresFromPhaseBaseline("));
  assert.ok(auto.includes("pruneKnownFailuresFromSavedState("));
  assert.ok(auto.includes("formatMissionKnownFailuresNotice("));
  assert.ok(auto.includes("formatGateKnownFailuresLine("));

  // Verify both standalone and SpecKit call handleFailedGateBeforeImplementer and evaluateRedGateForVerifier
  const standaloneHandle = auto.indexOf('framework:"standalone",\n          frameworkLabel:"Standalone",');
  const speckitHandle = auto.indexOf('framework:"speckit",\n        frameworkLabel:"SpecKit",');
  assert.ok(standaloneHandle > 0 && speckitHandle > standaloneHandle);
});

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
