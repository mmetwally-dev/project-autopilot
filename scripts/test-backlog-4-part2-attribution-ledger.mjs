import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  candidateGatePhases,
  gateFailureImpactPaths,
  loadGateRepairLedger,
  ensureGateRepairLedger,
  resetGateRepairProgress,
  recordGateTaskRepair,
  shouldSkipRepairedTask,
  recordBroadFallbackSignature,
  hasBroadFallbackForSignature,
  clearGateRepairLedger,
  decideGateRepairStrategy,
  recordScopedGateDiagnosis,
  groupScopedGateRepairs,
  buildStructuredGateFindings,
  matchGateFailuresForFinding,
} from "./gate-failure-routing.mjs";
import { prepareFixFindingBatch, findingRecordForBatch } from "./finding-batches.mjs";
import { recordFindingTasks, loadFindingTasks, carryDecision, findingsForTask } from "./finding-task-locality.mjs";
import { saveReviewFeedback, loadReviewFeedback, MAX_TOTAL_CHARS } from "./review-feedback.mjs";
import { classifyRedGate, buildRedGateFindings, isUnlinkedGateFailure, gateFailureSignature } from "./red-gate-classifier.mjs";
import {
  recordBlockingGateFailureOrEscalateForTests,
  recordIsolatedGateFindingsForTests,
  mergeCompleteIsolatedGateFindings,
  runScopedGateRepairsForTests,
  gateTaskRepairContextForTests,
  isBroadGateFallbackActiveForTests,
  syncFailedQuickRecheckFeedbackAndTasksForTests,
} from "./autopilot.mjs";

const root = mkdtempSync(path.join(os.tmpdir(), "gate-impact-"));
try {
  mkdirSync(path.join(root, "tests"));
  mkdirSync(path.join(root, "src"));
  writeFileSync(path.join(root, "tests", "old.test.ts"), 'import { validate } from "../src/shared";\n');
  writeFileSync(path.join(root, "tests", "esm.test.ts"), 'import { validate } from "../src/shared.js";\nimport { helper } from "../src/helper.mjs";\nimport { util } from "../src/util.cjs";\n');
  writeFileSync(path.join(root, "src", "shared.ts"), "export const validate = () => true;\n");
  writeFileSync(path.join(root, "src", "helper.mts"), "export const helper = () => true;\n");
  writeFileSync(path.join(root, "src", "util.cts"), "export const util = () => true;\n");

  const source = "src/shared.ts";
  const failure = {file: "tests/old.test.ts", tests: [{errors: [`Error\n    at validate (${path.join(root, source)}:3:4)`]}]};
  assert.deepEqual(gateFailureImpactPaths({failure, repoRoot: root, changedFiles: [source, "src/unrelated.ts"]}), [source]);
  assert.deepEqual(gateFailureImpactPaths({failure: {file: "tests/old.test.ts", error: "at src/not-shared.ts:1:2"}, repoRoot: root, changedFiles: ["shared.ts"]}), []);

  // Finding #7: firstCheck, titleErrors, quoted paths, and TS ESM .js/.mjs/.cjs -> .ts/.mts/.cts imports
  assert.deepEqual(
    gateFailureImpactPaths({
      failure: {file: "tests/unmatched.test.ts", firstCheck: 'AssertionError in "src/shared.ts": mismatch'},
      repoRoot: root,
      changedFiles: [source, "src/unrelated.ts"],
    }),
    [source],
  );
  assert.deepEqual(
    gateFailureImpactPaths({
      failure: {file: "tests/unmatched.test.ts", titleErrors: {"validates payload": "Error in 'src/shared.ts': bad input"}},
      repoRoot: root,
      changedFiles: [source, "src/unrelated.ts"],
    }),
    [source],
  );
  assert.deepEqual(
    gateFailureImpactPaths({
      failure: {file: "tests/esm.test.ts", error: "boom"},
      repoRoot: root,
      changedFiles: ["src/shared.ts", "src/helper.mts", "src/util.cts", "src/unrelated.ts"],
    }).sort(),
    ["src/helper.mts", "src/shared.ts", "src/util.cts"],
  );

  // Both workflow paths use the same isolated gate routing: one identified
  // failure carries the other 14 tasks, while an unowned file gets one repair.
  for (const framework of ["standalone", "speckit"]) {
    const ids = Array.from({length:15}, (_, i) => `T${i+1}`);
    for (const owned of [true, false]) {
      const state = {};
      const findings = ["Phase gate FAIL (npx vitest run): tests/old.test.ts — failed"];
      const failures = [{file:"tests/old.test.ts",firstCheck:"failed"}];
      const facts = Object.fromEntries(ids.map((id,i)=>[id,{files:[owned && i===3 ? "tests/old.test.ts" : `src/${i}.ts`]}]));
      const record = recordIsolatedGateFindingsForTests({key:framework,gate:{redGateFindings:findings,redGateInventory:{inventoryComplete:true,failures}},verifierFindings:[],combinedFindings:findings,
        recordPhaseFindingTasks:(key,raw,carry,origin,complete,opts)=>recordFindingTasks(state,key,{phaseTaskDigest:"d",findings:raw,taskIds:ids,factsByTask:facts,revision:1,carryAllowed:carry,origin,inventoryComplete:complete,repoRoot:root,...opts})});
      assert.equal(record.origin,"gate");
      assert.equal(Object.keys(record.carry).length,owned ? 14 : 15);
      if (!owned) assert.equal(record.scopedGateRepairs.length,1);
    }
  }

  for (const framework of ["standalone", "speckit"]) {
    const ids = Array.from({length:15}, (_, i) => `T${i+1}`);
    const facts = Object.fromEntries(ids.map((id,i)=>[id,{summary:id,files:[i===3 ? "tests/old.test.ts" : `src/${i}.ts`]}]));
    const failures = [{file:"tests/old.test.ts",firstCheck:"failed"}];
    const gateLines = ["Phase gate FAIL (npx vitest run): tests/old.test.ts — failed"];
    const mixedRecord = recordIsolatedGateFindingsForTests({key:framework,gate:{redGateFindings:gateLines,redGateInventory:{inventoryComplete:true,failures}},verifierFindings:[{problem:"independent",tasks:["T9"]}],combinedFindings:[],recordPhaseFindingTasks:(key,raw,carry,origin,complete,opts)=>recordFindingTasks({},key,{phaseTaskDigest:"d",findings:raw,taskIds:ids,factsByTask:facts,revision:1,carryAllowed:carry,origin,inventoryComplete:complete,repoRoot:root,...opts})});
    const echoedVerifier = [{problem:"tests/old.test.ts failed"},{problem:"independent",tasks:["T9"]}];
    const echoedGate = {redGateFindings:gateLines,redGateInventory:{inventoryComplete:true,failures}};
    const mergedEcho = mergeCompleteIsolatedGateFindings(echoedVerifier,echoedGate);
    assert.equal(mergedEcho.length,2);
    assert.equal(mergedEcho[0].gateFailure.file,"tests/old.test.ts");
    const distinctEchoes = mergeCompleteIsolatedGateFindings([{problem:"tests/old.test.ts first issue"},{problem:"tests/old.test.ts second issue"},{problem:"independent",tasks:["T9"]}],echoedGate);
    assert.equal(distinctEchoes.length,3);
    assert.deepEqual(distinctEchoes.slice(0,2).map(f=>f.problem),["tests/old.test.ts first issue","tests/old.test.ts second issue"]);
    assert.ok(distinctEchoes.slice(0,2).every(f=>f.gateFailure.file==="tests/old.test.ts"));
    const echoedRecord = recordIsolatedGateFindingsForTests({key:framework,gate:echoedGate,verifierFindings:echoedVerifier,combinedFindings:[],recordPhaseFindingTasks:(key,raw,carry,origin,complete,opts)=>recordFindingTasks({},key,{phaseTaskDigest:"d",findings:raw,taskIds:ids,factsByTask:facts,revision:1,carryAllowed:carry,origin,inventoryComplete:complete,repoRoot:root,...opts})});
    assert.deepEqual(echoedRecord.affected,["T4","T9"]);
    assert.equal(Object.keys(echoedRecord.carry).length,13);
    assert.deepEqual(mixedRecord.affected,["T4","T9"]);
    assert.equal(Object.keys(mixedRecord.carry).length,13);
    const gateFinding = {problem:"gate",gateFailure:{file:"tests/old.test.ts"}};
    const verifierFinding = {problem:"independent",tasks:["T9"]};
    const rec = recordFindingTasks({},framework,{phaseTaskDigest:"d",findings:[verifierFinding,gateFinding],taskIds:ids,factsByTask:facts,revision:1,carryAllowed:true,origin:"gate",inventoryComplete:true,mixedGateFindings:true,repoRoot:root});
    assert.deepEqual(rec.affected,["T4","T9"]);
    assert.equal(Object.keys(rec.carry).length,13);
    const uncertain = recordFindingTasks({},framework,{phaseTaskDigest:"d",findings:[{problem:"unattributed"},gateFinding],taskIds:ids,factsByTask:facts,revision:1,carryAllowed:true,origin:"gate",inventoryComplete:true,mixedGateFindings:true,repoRoot:root});
    assert.deepEqual(uncertain.carry,{});
  }

  const manifests = [{phaseNumber: 11, changedFiles: [{path: source}]}, {phaseNumber: 14, changedFiles: [{path: source}]}];
  const result = candidateGatePhases({failures: [failure], manifests, repoRoot: root});
  assert.deepEqual(result.affectedPaths, [source]);
  assert.deepEqual(result.candidates.map(candidate => candidate.phaseNumber), [11, 14]);
  const factsByTask = {"T14.1": {summary: "shared code", files: [source]}, "T14.2": {summary: "other code", files: ["src/other.ts"]}};
  const options = {phaseTaskDigest: "digest", findings: [{location: failure.file, problem: "Old test failed", gateFailure: failure}], taskIds: ["T14.1", "T14.2"], factsByTask, revision: 1, carryAllowed: true, repoRoot: root};
  const gateRecord = recordFindingTasks({}, "phase", {...options, origin: "gate"});
  assert.deepEqual(gateRecord.entries[0], {source: "file", taskIds: ["T14.1"]});
  assert.deepEqual(Object.keys(gateRecord.carry), ["T14.2"]);
  const reviewerRecord = recordFindingTasks({}, "phase", {...options, origin: "code_reviewer"});
  assert.equal(reviewerRecord.entries[0].source, "phase");
  assert.deepEqual(gateFailureImpactPaths({failure: {file: "../outside.test.ts"}, repoRoot: root, changedFiles: ["../outside.test.ts"]}), []);
  const groups = groupScopedGateRepairs([{source:"cross-phase"}, {source:"none"}, {source:"phase"}], [
    {gateFailure:{error:'Cannot find module "src/shared"'}},
    {gateFailure:{firstCheck:'Cannot find module "src/shared"'}},
    {problem:"phase-wide"},
  ]);
  assert.deepEqual(groups.map(group => group.indexes), [[0, 1]]);
  const mixed = recordFindingTasks({}, "mixed", {...options, origin:"gate", inventoryComplete:true, findings:[
    {tasks:["T14.1"], problem:"current"}, {location:"tests/prior.test.ts", problem:"old", gateFailure:{error:'Cannot find module "src/shared"'}},
    {location:"tests/unowned-with-location.test.ts", problem:"unowned", gateFailure:{file:"tests/unowned-with-location.test.ts", error:'Cannot find module "src/shared"'}}, {tasks:[], problem:"phase-wide"},
  ], taskOwnership:{old:{taskId:"T11.1", phaseIndex:10, files:["tests/prior.test.ts"]}}});
  assert.deepEqual(mixed.entries.map(entry => entry.source), ["declared", "cross-phase", "none", "phase"]);
  assert.deepEqual(mixed.scopedGateRepairs.map(group => group.indexes), [[1, 2]]);
  assert.deepEqual(Object.keys(mixed.carry), ["T14.2"]);
  const batchState = {};
  const batchFindings = ["current", "old", "unowned"];
  const batchRecord = {...mixed, entries:mixed.entries.slice(0,3)};
  const selected = prepareFixFindingBatch({state:batchState,key:"mixed",findings:batchFindings,record:batchRecord,policy:{max_findings_per_fix_run:4},phaseTasks:[{},{}]});
  assert.deepEqual(selected.record.entries.map(entry=>entry.source), ["declared","cross-phase","none"]);
  assert.deepEqual(selected.record.affected, ["T14.1"]);
  assert.deepEqual(selected.record.scopedGateRepairs.map(group=>group.indexes), [[1,2]]);
  assert.deepEqual(Object.keys(selected.record.carry), ["T14.2"]);
  assert.equal(carryDecision({record:selected.record,taskId:"T14.2",revision:2,phaseTaskDigest:"digest",progress:{implementer:{completedTaskIds:[],factsByTask:{}}}}).carry,true);
  assert.deepEqual(findingsForTask({findings:selected.findings,record:selected.record,taskId:"T14.1",revision:2}).unlinked, []);
  const split = prepareFixFindingBatch({state:{},key:"split",findings:batchFindings,record:batchRecord,policy:{max_findings_per_fix_run:1},phaseTasks:[{},{}]});
  assert.deepEqual(split.record.affected,["T14.1"]);

  // Finding #1 & #2: 24 complete gate failures with mixed current-phase, cross-phase, and unowned locations — zero dropped failures, zero false carry
  {
    const taskIds24 = Array.from({length: 16}, (_, i) => `T14.${i + 1}`);
    const facts24 = {};
    for (let i = 0; i < 8; i++) facts24[`T14.${i + 1}`] = {summary: `owned ${i + 1}`, files: [`tests/cur-${i + 1}.test.ts`]};
    for (let i = 8; i < 14; i++) facts24[`T14.${i + 1}`] = {summary: `owned late ${i + 1}`, files: [`tests/cur-late-${i + 1}.test.ts`]};
    facts24["T14.15"] = {summary: "unaffected 15", files: ["tests/ok-15.test.ts"]};
    facts24["T14.16"] = {summary: "unaffected 16", files: ["tests/ok-16.test.ts"]};
    const ownership24 = {};
    for (let i = 0; i < 4; i++) {
      ownership24[`T11.${i + 1}`] = {taskId: `T11.${i + 1}`, phaseIndex: 10, files: [`tests/cross-${i + 1}.test.ts`]};
    }
    const failures24 = [
      ...Array.from({length: 8}, (_, i) => ({file: `tests/cur-${i + 1}.test.ts`, firstCheck: `cur fail ${i + 1}`, checks: 1})),
      ...Array.from({length: 4}, (_, i) => ({file: `tests/cross-${i + 1}.test.ts`, firstCheck: `cross fail ${i + 1}`, error: 'Cannot find module "src/common.ts"', checks: 1})),
      ...Array.from({length: 6}, (_, i) => ({file: `tests/unowned-${i + 1}.test.ts`, firstCheck: `unowned fail ${i + 1}`, error: 'Cannot find module "src/unowned-cause.ts"', checks: 1})),
      ...Array.from({length: 6}, (_, i) => ({file: `tests/cur-late-${i + 9}.test.ts`, firstCheck: `late cur fail ${i + 9}`, checks: 1})),
    ];
    assert.equal(failures24.length, 24);
    const gate24 = {
      ok: false,
      command: "npx vitest run",
      results: [{
        command: "npx vitest run",
        ok: false,
        exitCode: 1,
        inventory: {inventoryComplete: true, failures: failures24, totals: {failedTests: 24}},
      }],
    };
    const cls24 = classifyRedGate({gate: gate24, logText: ""});
    assert.equal(cls24.inventoryComplete, true);
    assert.equal(cls24.failures.length, 24);
    const findings24 = buildRedGateFindings({gate: gate24, classification: cls24});
    assert.equal(findings24.length, 24, "complete inventory must not slice >10 failures or add summary line");
    assert.ok(!findings24.some(f => f.includes("showing first")), "no truncation summary line for complete inventory");

    const structured24 = buildStructuredGateFindings({gateFindings: findings24, failures: cls24.failures});
    const state24 = {};
    const saved24 = saveReviewFeedback(state24, "p14", structured24, {completeInventory: true});
    assert.equal(saved24.length, 24, "saveReviewFeedback must retain all 24 complete-inventory failures (> MAX_FINDINGS=20)");
    assert.equal(loadReviewFeedback(state24, "p14").length, 24, "loadReviewFeedback must retain all 24 complete-inventory failures");

    const rec24 = recordFindingTasks(state24, "p14", {
      phaseTaskDigest: "digest-24",
      findings: structured24,
      taskIds: taskIds24,
      factsByTask: facts24,
      taskOwnership: ownership24,
      revision: 1,
      carryAllowed: true,
      origin: "gate",
      inventoryComplete: true,
      allGateFailures: cls24.failures,
      repoRoot: root,
    });
    assert.equal(rec24.entries.length, 24);
    const loaded24 = loadFindingTasks(state24, "p14", {phaseTaskDigest: "digest-24"});
    assert.ok(loaded24, "loadFindingTasks must align 1:1 with loadReviewFeedback for 24 failures");
    // Failures #1..#8 and #19..#24 map to T14.1..T14.14; NEVER falsely carried!
    assert.deepEqual(loaded24.affected, taskIds24.slice(0, 14));
    assert.deepEqual(Object.keys(loaded24.carry), ["T14.15", "T14.16"]);
    // Cross-phase #9..#12 -> cross-phase; Unowned #13..#18 -> none (NOT phase on T14.1!)
    assert.deepEqual(loaded24.entries.slice(8, 12).map(e => e.source), ["cross-phase", "cross-phase", "cross-phase", "cross-phase"]);
    assert.deepEqual(loaded24.entries.slice(12, 18).map(e => e.source), ["none", "none", "none", "none", "none", "none"]);
    assert.deepEqual(loaded24.scopedGateRepairs.map(g => g.indexes), [[8, 9, 10, 11], [12, 13, 14, 15, 16, 17]]);

    // Finding #2: empty gate finding list must NEVER allow carry
    const emptyGateRec = recordFindingTasks({}, "empty-gate", {
      phaseTaskDigest: "digest-empty",
      findings: [],
      taskIds: ["T14.1", "T14.2"],
      factsByTask,
      revision: 1,
      carryAllowed: true,
      origin: "gate",
      inventoryComplete: true,
    });
    assert.deepEqual(emptyGateRec.carry, {});

    // Finding #2: malformed/dropped findings must not shift groupScopedGateRepairs indexes
    const withMalformed = recordFindingTasks({}, "malformed", {
      phaseTaskDigest: "digest-malformed",
      findings: [
        {problem: ""}, // dropped by normalization
        {location: "tests/unowned-mal.test.ts", problem: "unowned fail", gateFailure: {file: "tests/unowned-mal.test.ts", error: 'Cannot find module "src/mal-cause.ts"'}},
      ],
      taskIds: ["T14.1", "T14.2"],
      factsByTask,
      revision: 1,
      carryAllowed: true,
      origin: "gate",
      inventoryComplete: true,
    });
    assert.equal(withMalformed.entries.length, 1);
    assert.equal(withMalformed.entries[0].source, "none");
    assert.deepEqual(withMalformed.scopedGateRepairs, [{cause: "src/mal-cause.ts", indexes: [0]}]);

    // Finding #1: buildStructuredGateFindings must not attach failures[10] to summary line or non-test finding
    const nonCompleteFailures = Array.from({length: 12}, (_, i) => ({file: `tests/f-${i + 1}.test.ts`, firstCheck: `fail ${i + 1}`, checks: 1}));
    const nonCompleteGate = {
      ok: false,
      results: [
        {command: "npx vitest run", ok: false, exitCode: 1},
        {command: "npx tsc --noEmit", ok: false, exitCode: 1, tail: "src/app.ts(1,1): error TS2345: type mismatch"},
      ],
    };
    const nonCompleteCls = {classification: "BLOCKING", reason: "too-many-files (12>10)", failures: nonCompleteFailures, failedCommands: ["npx vitest run", "npx tsc --noEmit"], inventoryComplete: false};
    const nonCompleteFindings = buildRedGateFindings({gate: nonCompleteGate, classification: nonCompleteCls});
    const nonCompleteStructured = buildStructuredGateFindings({gateFindings: nonCompleteFindings, failures: nonCompleteFailures});
    const summaryItem = nonCompleteStructured.find(item => String(typeof item === "string" ? item : item.problem).includes("showing first 10"));
    assert.ok(summaryItem, "non-complete gate still has summary line");
    assert.equal(typeof summaryItem === "object" ? summaryItem.gateFailure : undefined, undefined, "summary line must not get failures[10]");
    const tscItem = nonCompleteStructured.find(item => String(typeof item === "string" ? item : item.problem).includes("TS2345"));
    assert.ok(tscItem, "non-test tsc finding present");
    assert.equal(typeof tscItem === "object" ? tscItem.gateFailure : undefined, undefined, "non-test finding must not get a test failure");

    // Finding #1: saveReviewFeedback and recordFindingTasks must truncate identically under MAX_TOTAL_CHARS
    const longFailures = Array.from({length: 15}, (_, i) => ({file: `tests/long-path-name-${i}.test.ts`, firstCheck: "x".repeat(900), checks: 1}));
    const longGateFindings = longFailures.map(f => `Phase gate FAIL (npx vitest run): ${f.file} — ${f.firstCheck}`);
    const longStructured = buildStructuredGateFindings({gateFindings: longGateFindings, failures: longFailures});
    const capState = {};
    const savedCap = saveReviewFeedback(capState, "cap-key", longStructured);
    const recCap = recordFindingTasks(capState, "cap-key", {
      phaseTaskDigest: "cap-digest",
      findings: longStructured,
      taskIds: ["T14.1", "T14.2"],
      factsByTask,
      revision: 1,
      carryAllowed: true,
      origin: "gate",
      inventoryComplete: false,
    });
    assert.ok(savedCap.length < longStructured.length && savedCap.join("").length <= MAX_TOTAL_CHARS);
    assert.equal(recCap.entries.length, savedCap.length);
    assert.ok(loadFindingTasks(capState, "cap-key", {phaseTaskDigest: "cap-digest"}), "loadFindingTasks must not fail closed under MAX_TOTAL_CHARS");
  }

  // Finding #2: unsupported-runner unlinked gate stays unlinked (never routed to taskIds[0])
  {
    const unsupportedGate = {
      inventoryComplete: false,
      artifactUnsupported: true,
      inventoryReason: "unsupported test runner",
      truncated: false,
      reason: "too-many-files (11>10)",
      failures: [{file: "tests/unowned-unsupported.test.ts", firstCheck: "boom"}],
      gateFindings: ["Phase gate FAIL (custom-runner): tests/unowned-unsupported.test.ts — boom"],
    };
    const structured = buildStructuredGateFindings({gateFindings: unsupportedGate.gateFindings, failures: unsupportedGate.failures});
    const rec = recordFindingTasks({}, "unsup", {
      phaseTaskDigest: "d-unsup",
      findings: structured,
      taskIds: ["T14.1", "T14.2"],
      factsByTask,
      revision: 1,
      carryAllowed: true,
      origin: "gate",
      inventoryComplete: false,
      repoRoot: root,
    });
    assert.equal(rec.entries[0].source, "none", "unowned gate file must resolve to source:none, not phase");
    assert.equal(rec.allMapped, false);
    assert.equal(decideGateRepairStrategy({redGate: unsupportedGate, findingRecord: rec, signature: "unsup-sig"}).mode, "scoped_diagnosis");
    assert.equal(isUnlinkedGateFailure({redGate: unsupportedGate, findingRecord: rec, phaseTasks: [], factsByTask}), true);

    // Real recordBlockingGateFailureOrEscalate behavior for unsupported runners:
    // (a) unowned -> unlinked=true; (b) cross-phase-only -> unlinked=true; (c) current-phase owned -> unlinked=false
    const mkRecordPhase = (st, ownership = {}) => (key, findings, carryAllowed, origin, inventoryComplete, opts = {}) =>
      recordFindingTasks(st, key, {
        phaseTaskDigest: "d-unsup-real",
        findings,
        taskIds: ["T14.1", "T14.2"],
        factsByTask: opts.factsByTask ?? factsByTask,
        taskOwnership: ownership,
        revision: opts.revision ?? 1,
        carryAllowed,
        origin,
        inventoryComplete,
        allGateFailures: opts.allGateFailures,
        repoRoot: root,
      });
    const cp1 = {revision: 1, deltaDigest: "d1", roleProgress: {implementer: {factsByTask}}};
    const stUnowned = {};
    recordBlockingGateFailureOrEscalateForTests({
      framework: "standalone", frameworkLabel: "Standalone", key: "k-unowned",
      redGate: unsupportedGate, g: {command: "custom-runner"}, s: stUnowned, checkpoint: cp1,
      phase: {name: "P14"}, phaseTasks: [], recordPhaseFindingTasks: mkRecordPhase(stUnowned),
    });
    assert.equal(stUnowned.failedGate["k-unowned"].unlinked, true, "unsupported unowned gate must stay unlinked");

    const stCross = {};
    const crossOnlyUnsupported = {
      ...unsupportedGate,
      failures: [{file: "tests/earlier.test.ts", firstCheck: "boom"}],
      gateFindings: ["Phase gate FAIL (custom-runner): tests/earlier.test.ts — boom"],
    };
    recordBlockingGateFailureOrEscalateForTests({
      framework: "standalone", frameworkLabel: "Standalone", key: "k-cross",
      redGate: crossOnlyUnsupported, g: {command: "custom-runner"}, s: stCross, checkpoint: cp1,
      phase: {name: "P14"}, phaseTasks: [], recordPhaseFindingTasks: mkRecordPhase(stCross, {old: {taskId: "T11.1", phaseIndex: 10, files: ["tests/earlier.test.ts"]}}),
    });
    assert.equal(stCross.failedGate["k-cross"].unlinked, true, "unsupported cross-phase-only gate with no current-phase mapping must stay unlinked");

    const stOwned = {};
    const ownedUnsupported = {
      ...unsupportedGate,
      failures: [{file: source, firstCheck: "boom"}],
      gateFindings: [`Phase gate FAIL (custom-runner): ${source} — boom`],
    };
    recordBlockingGateFailureOrEscalateForTests({
      framework: "standalone", frameworkLabel: "Standalone", key: "k-owned",
      redGate: ownedUnsupported, g: {command: "custom-runner"}, s: stOwned, checkpoint: cp1,
      phase: {name: "P14"}, phaseTasks: [], recordPhaseFindingTasks: mkRecordPhase(stOwned),
    });
    assert.equal(stOwned.failedGate["k-owned"].unlinked, false, "unsupported gate mapped to current-phase task stays targeted");
  }

  // Finding #3: incomplete inventory -> carryAllowed:false honored in findingRecordForBatch, quick-recheck preserves signature budget, bounded fallback -> exhausted
  {
    const incState = {};
    const incFindings = Array.from({length: 6}, (_, i) => ({
      problem: `Phase gate FAIL (npx vitest run): tests/inc-${i}.test.ts — fail ${i}`,
      gateFailure: {file: `tests/inc-${i}.test.ts`, firstCheck: `fail ${i}`},
    }));
    saveReviewFeedback(incState, "inc-phase", incFindings);
    const incRec = recordFindingTasks(incState, "inc-phase", {
      phaseTaskDigest: "d-inc",
      findings: incFindings,
      taskIds: ["T14.1", "T14.2"],
      factsByTask,
      revision: 1,
      carryAllowed: false,
      origin: "gate",
      inventoryComplete: false,
      repoRoot: root,
    });
    assert.equal(incRec.carryAllowed, false);
    assert.deepEqual(incRec.carry, {});
    const loadedInc = loadFindingTasks(incState, "inc-phase", {phaseTaskDigest: "d-inc"});
    assert.equal(loadedInc.carryAllowed, false);
    const batchRec = findingRecordForBatch(loadedInc, [0, 1], loadedInc.factsByTask, loadReviewFeedback(incState, "inc-phase"), [{}, {}]);
    assert.deepEqual(batchRec.carry, {}, "findingRecordForBatch must never re-enable carry when carryAllowed === false");

    // Bounded lifecycle: scoped_diagnosis -> quick recheck pass preserves signature history -> broad_fallback -> exhausted (escalates!)
    const incRedGate = {
      inventoryComplete: false,
      inventoryReason: "missing artifact",
      truncated: true,
      failedCommands: ["npx vitest run"],
      failures: [{file: "tests/inc-0.test.ts", firstCheck: "fail 0"}],
      gateFindings: ["Phase gate FAIL (npx vitest run): tests/inc-0.test.ts — fail 0"],
    };
    const incSig = gateFailureSignature({redGate: incRedGate, gate: {command: "npx vitest run"}});
    assert.equal(decideGateRepairStrategy({redGate: incRedGate, findingRecord: loadedInc, ledger: loadGateRepairLedger(incState, "inc-phase"), signature: incSig}).mode, "scoped_diagnosis");
    recordScopedGateDiagnosis(incState, "inc-phase", incSig);
    recordGateTaskRepair(incState, "inc-phase", {taskId: "T14.1", signature: incSig, failures: [{file: "tests/inc-0.test.ts"}]});
    // Quick recheck pass resets taskRepairs but preserves scopedDiagnosisSignatures!
    resetGateRepairProgress(incState, "inc-phase");
    assert.deepEqual(loadGateRepairLedger(incState, "inc-phase").taskRepairs, {});
    assert.equal(decideGateRepairStrategy({redGate: incRedGate, findingRecord: loadedInc, ledger: loadGateRepairLedger(incState, "inc-phase"), signature: incSig}).mode, "broad_fallback");
    recordBroadFallbackSignature(incState, "inc-phase", incSig);
    incState.failedGate = {"inc-phase": {unlinked: false, broadFallback: true, incompleteInventory: true, signature: incSig}};
    assert.equal(isBroadGateFallbackActiveForTests(incState, "inc-phase"), true, "broad fallback active prevents multi-batch split");
    resetGateRepairProgress(incState, "inc-phase");
    assert.equal(decideGateRepairStrategy({redGate: incRedGate, findingRecord: loadedInc, ledger: loadGateRepairLedger(incState, "inc-phase"), signature: incSig}).mode, "exhausted");

    // Verify recordBlockingGateFailureOrEscalate actually escalates on strategy.mode === "exhausted" (not silently falling through)
    const escDir = mkdtempSync(path.join(os.tmpdir(), "gate-exhausted-"));
    try {
      mkdirSync(path.join(escDir, ".autopilot"), {recursive: true});
      const autoUrl = pathToFileURL(path.resolve("scripts/autopilot.mjs")).href;
      const routingUrl = pathToFileURL(path.resolve("scripts/gate-failure-routing.mjs")).href;
      const locUrl = pathToFileURL(path.resolve("scripts/finding-task-locality.mjs")).href;
      const script = `
        import { recordBlockingGateFailureOrEscalateForTests } from ${JSON.stringify(autoUrl)};
        import { recordScopedGateDiagnosis, recordBroadFallbackSignature } from ${JSON.stringify(routingUrl)};
        import { recordFindingTasks } from ${JSON.stringify(locUrl)};
        const s = {};
        const redGate = ${JSON.stringify(incRedGate)};
        const sig = ${JSON.stringify(incSig)};
        recordScopedGateDiagnosis(s, "p-esc", sig);
        recordBroadFallbackSignature(s, "p-esc", sig);
        recordBlockingGateFailureOrEscalateForTests({
          framework: "standalone", frameworkLabel: "Standalone", key: "p-esc",
          redGate, g: { command: "npx vitest run" }, s,
          checkpoint: { revision: 2, roleProgress: { implementer: { factsByTask: {} } } },
          phase: { name: "Phase 14" }, phaseTasks: [],
          recordPhaseFindingTasks: (key, findings, carryAllowed, origin, inventoryComplete) =>
            recordFindingTasks(s, key, { phaseTaskDigest: "d", findings, taskIds: ["T1"], factsByTask: {}, revision: 1, carryAllowed, origin, inventoryComplete }),
        });
      `;
      let exitedNonZero = false;
      let errText = "";
      try {
        execFileSync(process.execPath, ["--input-type=module", "-e", script], {cwd: escDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]});
      } catch (err) {
        exitedNonZero = err.status !== 0;
        errText = `${err.stdout || ""}\n${err.stderr || ""}`;
      }
      assert.equal(exitedNonZero, true, "exhausted incomplete-inventory fallback must escalate via die()");
      assert.match(errText, /exhausted bounded fallback/i);
      const savedState = JSON.parse(readFileSync(path.join(escDir, ".autopilot", "state.json"), "utf8"));
      assert.equal(savedState.phase, "escalated");
      assert.equal(savedState.phaseCheckpointError?.code, "GATE_NO_PROGRESS");
      assert.equal(savedState.gateRepairLedger, undefined, "escalateGateNoProgress must clear gateRepairLedger");
      assert.equal(savedState.failedGate, undefined, "escalateGateNoProgress must clear failedGate");
    } finally {
      rmSync(escDir, {recursive: true, force: true});
    }
  }

  // Finding #4: failed quick recheck shrinking failures preserves reviewFindingTasks, carry, and ledger matching
  {
    const qrState = {};
    const qrTaskIds = ["T14.1", "T14.2", "T14.3", "T14.4"];
    const qrFacts = {
      "T14.1": {summary: "t1", files: ["tests/t1.test.ts"]},
      "T14.2": {summary: "t2", files: ["tests/t2.test.ts"]},
      "T14.3": {summary: "t3", files: ["tests/t3.test.ts"]},
      "T14.4": {summary: "t4", files: ["tests/t4.test.ts"]},
    };
    const recordPhaseFn = (key, findings, carryAllowed, origin, inventoryComplete, opts = {}) =>
      recordFindingTasks(qrState, key, {
        phaseTaskDigest: "d-qr",
        findings,
        taskIds: qrTaskIds,
        factsByTask: opts.factsByTask ?? {},
        revision: opts.revision ?? 2,
        carryAllowed,
        origin,
        inventoryComplete,
        allGateFailures: opts.allGateFailures,
        repoRoot: root,
      });
    const failedGate = {
      inventoryComplete: true,
      preWipeFactsByTask: qrFacts,
      signature: "sig-initial-4",
      failures: [
        {file: "tests/t1.test.ts", firstCheck: "f1"},
        {file: "tests/t2.test.ts", firstCheck: "f2"},
        {file: "tests/t3.test.ts", firstCheck: "f3"},
      ],
    };
    const recheck = {
      ok: false,
      inventoryComplete: true,
      truncated: false,
      failedCommands: ["npx vitest run"],
      failures: [{file: "tests/t3.test.ts", firstCheck: "f3"}],
      gateFindings: ["Phase gate FAIL (npx vitest run): tests/t3.test.ts — f3"],
      signature: "sig-shrunk-1",
    };
    // Checkpoint is already at revision 2 (wiped factsByTask)
    const cp = {revision: 2, roleProgress: {implementer: {completedTaskIds: [], factsByTask: {}}}};
    syncFailedQuickRecheckFeedbackAndTasksForTests({
      s: qrState,
      key: "qr-phase",
      failedGate,
      recheck,
      checkpoint: cp,
      recordPhaseFindingTasks: recordPhaseFn,
    });
    const loadedQr = loadFindingTasks(qrState, "qr-phase", {phaseTaskDigest: "d-qr"});
    assert.ok(loadedQr, "reviewFindingTasks must stay aligned with reviewFeedback after quick recheck shrinks failures");
    assert.equal(loadedQr.entries.length, 1);
    assert.equal(loadedQr.revision, 1, "revision must remain N (= checkpoint.revision - 1) so carryDecision accepts revision N+1");
    assert.deepEqual(loadedQr.affected, ["T14.3"]);
    assert.deepEqual(Object.keys(loadedQr.carry), ["T14.1", "T14.2", "T14.4"]);
    assert.equal(carryDecision({record: loadedQr, taskId: "T14.1", revision: 2, phaseTaskDigest: "d-qr", progress: cp.roleProgress}).carry, true);
    assert.equal(carryDecision({record: loadedQr, taskId: "T14.3", revision: 2, phaseTaskDigest: "d-qr", progress: cp.roleProgress}).carry, false);
  }

  // Finding #5: runScopedGateRepairs does not repeat Batch-1 overlap on Batch 2, returns capped/failed results instead of die, uses ensureGateRepairLedger
  {
    const scopedState = {
      failedGate: {"sc-phase": {signature: "sc-sig", inventoryComplete: true, failures: [{file: "tests/unowned-sc.test.ts", error: 'Cannot find module "src/shared.ts"'}]}},
    };
    const fullRec = {
      origin: "gate",
      inventoryComplete: true,
      phaseTaskDigest: "d-sc",
      revision: 1,
      taskIds: ["T14.1", "T14.2"],
      entries: [{source: "none", taskIds: []}, {source: "file", taskIds: ["T14.1"]}],
      affected: ["T14.1"],
      carry: {"T14.2": {summary: "other", files: ["src/other.ts"]}},
      factsByTask,
      scopedGateRepairs: [{cause: "src/shared.ts", indexes: [0]}],
    };
    const batch1Rec = {...fullRec, entries: [fullRec.entries[0]], affected: []};
    const batch2Rec = {...fullRec, entries: [fullRec.entries[1]], affected: ["T14.1"]};
    let relayCalls = 0;
    const cappedRes = await runScopedGateRepairsForTests({
      state: scopedState,
      key: "sc-phase",
      record: batch1Rec,
      fullRecord: fullRec,
      findings: ["f0", "f1"],
      batch: {indexes: [0]},
      framework: "standalone",
      relay: async () => { relayCalls++; return {status: "capped", capped: true, touchedFiles: []}; },
      config: {},
      phaseRequirements: [],
      perTaskLimits: {},
      checkpoint: {},
    });
    assert.equal(cappedRes.status, "capped", "capped scoped repair must return failed result instead of calling die()");
    assert.notEqual(scopedState.phase, "escalated");
    assert.equal(relayCalls, 1);
    assert.equal(Object.hasOwn(loadGateRepairLedger(scopedState, "sc-phase").taskRepairs, "__scoped_init__"), false);

    // Succeed in Batch 1 touching T14.2's owned file -> overlaps in Batch 1, NOT in Batch 2!
    const okRes = await runScopedGateRepairsForTests({
      state: scopedState,
      key: "sc-phase",
      record: batch1Rec,
      fullRecord: fullRec,
      findings: ["f0", "f1"],
      batch: {indexes: [0]},
      framework: "standalone",
      relay: async () => { relayCalls++; return {status: "completed", touchedFiles: ["src/other.ts"]}; },
      config: {},
      phaseRequirements: [],
      perTaskLimits: {},
      checkpoint: {},
    });
    assert.equal(okRes.status, "completed");
    assert.equal(carryDecision({record: batch1Rec, taskId: "T14.2", revision: 2, phaseTaskDigest: "d-sc", progress: {implementer: {completedTaskIds: [], factsByTask: {}}}}).reason, "overlap");
    await runScopedGateRepairsForTests({
      state: scopedState,
      key: "sc-phase",
      record: batch2Rec,
      fullRecord: fullRec,
      findings: ["f0", "f1"],
      batch: {indexes: [1]},
      framework: "standalone",
      relay: async () => { throw new Error("Batch 2 must not re-run completed scoped repair"); },
      config: {},
      phaseRequirements: [],
      perTaskLimits: {},
      checkpoint: {},
    });
    assert.equal(carryDecision({record: batch2Rec, taskId: "T14.2", revision: 2, phaseTaskDigest: "d-sc", progress: {implementer: {completedTaskIds: [], factsByTask: {}}}}).carry, true, "Batch-1 scoped repair must not force T14.2 overlap re-run in Batch 2");
  }

  // Every unowned finding must reach the scoped repair before its group is complete.
  {
    for (const [count, padding] of [[21, 0], [501, 0], [300, 900]]) {
      const key = `sc-inventory-${count}-${padding}`;
      const state = {failedGate: {[key]: {signature: `sig-${count}`, inventoryComplete: true, failures: []}}};
      const findings = Array.from({length: count}, (_, i) => `Unowned failure ${i + 1}: Cannot find module src/shared.ts${padding ? ` ${"x".repeat(padding)}` : ""}`);
      const indexes = findings.map((_, i) => i);
      const record = {origin: "gate", inventoryComplete: true, scopedGateRepairs: [{cause: "src/shared.ts", indexes}]};
      const prompts = [];
      const args = {
        state, key, record, fullRecord: record, findings, batch: {indexes: [0]},
        framework: "standalone", config: {}, phaseRequirements: [], perTaskLimits: {}, checkpoint: {},
        relay: async (_role, prompt) => {
          assert.equal(Object.keys(loadGateRepairLedger(state, key).scopedRepairs).length, 0, "group must remain incomplete while prompts are delivered");
          prompts.push(prompt);
          return {status: "completed", touchedFiles: []};
        },
      };
      const result = await runScopedGateRepairsForTests(args);
      assert.equal(result.status, "completed");
      assert.equal(prompts.length, count > 500 || padding ? 2 : 1);
      for (const finding of findings) assert.ok(prompts.some(prompt => prompt.includes(finding)), `missing ${finding}`);
      assert.equal(Object.keys(loadGateRepairLedger(state, key).scopedRepairs).length, 1);
    }
    const key = "sc-chunk-failure";
    const state = {failedGate: {[key]: {signature: "sig-fail", inventoryComplete: true, failures: []}}};
    const findings = Array.from({length: 501}, (_, i) => `Failure ${i + 1}`);
    const record = {origin: "gate", inventoryComplete: true, scopedGateRepairs: [{cause: "shared", indexes: findings.map((_, i) => i)}]};
    let calls = 0;
    const result = await runScopedGateRepairsForTests({
      state, key, record, fullRecord: record, findings, batch: {indexes: [0]}, framework: "standalone",
      config: {}, phaseRequirements: [], perTaskLimits: {}, checkpoint: {},
      relay: async () => ({status: ++calls === 1 ? "completed" : "failed", touchedFiles: []}),
    });
    assert.equal(result.status, "failed");
    assert.equal(calls, 2);
    assert.equal(Object.keys(loadGateRepairLedger(state, key).scopedRepairs).length, 0, "a failed later chunk must not complete the group");
  }

  // Finding #6: multi-batch ledger merge + batch-normalized & non-index-drifted gateTaskRepairContext
  {
    const mergeState = {};
    const f1 = {file: "tests/m1.test.ts", firstCheck: "m1"};
    const f2 = {file: "tests/m2.test.ts", firstCheck: "m2"};
    const f3 = {file: "tests/m3.test.ts", firstCheck: "m3"};
    recordGateTaskRepair(mergeState, "k-merge", {taskId: "T14.1", signature: "sig-m", failures: [f1, f2], editedFiles: ["src/a.ts"]});
    recordGateTaskRepair(mergeState, "k-merge", {taskId: "T14.1", signature: "sig-m", failures: [f2, f3], editedFiles: ["src/a.ts", "src/b.ts"]});
    const ledger = loadGateRepairLedger(mergeState, "k-merge");
    assert.equal(ledger.taskRepairs["T14.1"].failures.length, 3, "same-signature multi-batch repairs must merge failures");
    assert.deepEqual(ledger.taskRepairs["T14.1"].editedFiles, ["src/a.ts", "src/b.ts"]);
    assert.equal(shouldSkipRepairedTask(ledger, {taskId: "T14.1", signature: "sig-m", targetFailures: [f1, f3]}), true);

    // Non-complete batch normalization + non-test finding before test finding (index shift)
    const ctxState = {
      failedGate: {
        "k-ctx": {
          signature: "sig-ctx",
          failures: [f2],
        },
      },
    };
    const fullRecord = {
      origin: "gate",
      inventoryComplete: false,
      entries: [{source: "none", taskIds: []}, {source: "none", taskIds: []}],
      factsByTask,
    };
    const batchNormalizedRecord = {
      ...fullRecord,
      entries: [{source: "phase", taskIds: ["T14.1"]}, {source: "phase", taskIds: ["T14.1"]}],
    };
    const ctx = gateTaskRepairContextForTests({
      state: ctxState,
      key: "k-ctx",
      record: batchNormalizedRecord,
      fullRecord,
      findings: [
        "Phase gate FAIL (npx tsc --noEmit) [type-check]: src/x.ts(1,1): error TS2345",
        "Phase gate FAIL (npx vitest run): tests/m2.test.ts — m2",
      ],
      taskId: "T14.1",
      batch: {indexes: [0, 1]},
    });
    assert.deepEqual(ctx.targetFailures, [f2], "gateTaskRepairContext must use batch-normalized record.entries and match failures by file path without index drift");
  }

  const auto = readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
  const standalone = auto.slice(auto.indexOf("async function runStandaloneImplementation("),auto.indexOf("async function runImplementation("));
  const speckit = auto.slice(auto.indexOf("async function runImplementation("));
  for (const loop of [standalone,speckit]) {
    for (const wire of ["runScopedGateRepairs(","scopedGateRepairs", "recordGateTaskRepair(","shouldSkipRepairedTask(","clearGateRepairLedger(","isBroadGateFallbackActive("]) assert.ok(loop.includes(wire), `missing ${wire} in implementer loop`);
    assert.ok(loop.includes("recordBlockingGateFailureOrEscalate("));
  }
  assert.ok(auto.includes("decideGateRepairStrategy({redGate,findingRecord:rec"));
  assert.ok(auto.includes('if(strategy.mode==="exhausted")'));
  assert.ok(!auto.includes("__scoped_init__"), "dummy __scoped_init__ hack must be removed");

  assert.deepEqual(decideGateRepairStrategy({redGate:{infraFailure:true}}), {mode:"infra"});
  assert.deepEqual(decideGateRepairStrategy({redGate:{inventoryComplete:true}}), {mode:"targeted"});
  const classified = classifyRedGate({gate:{ok:false, results:[{ok:false, command:"npm test", inventory:{inventoryComplete:false, inventoryReason:"missing artifact", failures:[]}}]}, logText:""});
  assert.equal(classified.inventoryComplete, false);
  assert.equal(classified.inventoryReason, "missing artifact");
  assert.equal(classified.classification, "BLOCKING");
  assert.equal(classified.reason, "truncated-output");
  const unsupportedIsolated = classifyRedGate({
    gate:{ok:false, results:[{ok:false, command:"node .autopilot/carry-gate.mjs # vitest", inventory:{inventoryComplete:false, inventoryReason:"unsupported test runner", artifactUnsupported:true, failures:[]}}]},
    logText:"TEST FAILED: docs/carry-forward.md\n",
  });
  assert.equal(unsupportedIsolated.classification, "ISOLATED");
  assert.equal(unsupportedIsolated.truncated, false);
  assert.equal(unsupportedIsolated.inventoryComplete, false);
  assert.equal(unsupportedIsolated.artifactUnsupported, true);
  assert.deepEqual(
    decideGateRepairStrategy({redGate:{inventoryComplete:false, artifactUnsupported:true, inventoryReason:"unsupported test runner", truncated:false, reason:"too-many-files (11>10)"}, findingRecord:{allMapped:true}, signature:"loc"}),
    {mode:"targeted"},
  );
  assert.deepEqual(
    decideGateRepairStrategy({redGate:{inventoryComplete:false, artifactUnsupported:true, truncated:true, reason:"truncated-output"}, findingRecord:{allMapped:true}, signature:"trunc"}),
    {mode:"scoped_diagnosis"},
  );
  assert.deepEqual(
    decideGateRepairStrategy({redGate:{inventoryComplete:false, inventoryReason:"artifact missing"}, findingRecord:{allMapped:true}, signature:"miss"}),
    {mode:"scoped_diagnosis"},
  );
  assert.deepEqual(
    decideGateRepairStrategy({redGate:{inventoryComplete:false, artifactUnsupported:true, truncated:false, reason:"too-many-files (11>10)"}, findingRecord:{allMapped:false}, signature:"unmap"}),
    {mode:"scoped_diagnosis"},
  );
  const strategyState = {};
  const strategyArgs = {redGate:{inventoryComplete:false}, signature:"a"};
  assert.equal(decideGateRepairStrategy(strategyArgs).mode, "scoped_diagnosis");
  recordScopedGateDiagnosis(strategyState, "p", "a");
  assert.equal(decideGateRepairStrategy({...strategyArgs, ledger:loadGateRepairLedger(strategyState,"p")}).mode, "broad_fallback");
  recordBroadFallbackSignature(strategyState,"p","a");
  assert.equal(decideGateRepairStrategy({...strategyArgs, ledger:loadGateRepairLedger(strategyState,"p")}).mode, "exhausted");
  assert.equal(decideGateRepairStrategy({...strategyArgs, signature:"b", ledger:loadGateRepairLedger(strategyState,"p")}).mode, "scoped_diagnosis");
  for (const key of ["standalone:phase-1", "speckit:phase-1"]) {
    let state = {};
    assert.ok(ensureGateRepairLedger(state, key));
    recordGateTaskRepair(state, key, {taskId: "T14.1", signature: "sig", failures: [failure], editedFiles: [source]});
    recordBroadFallbackSignature(state, key, "sig");
    state = JSON.parse(JSON.stringify(state));
    const ledger = loadGateRepairLedger(state, key);
    const options = {taskId: "T14.1", signature: "sig", targetFailures: [failure], ownedFiles: [source]};
    assert.equal(shouldSkipRepairedTask(ledger, options), true);
    assert.equal(shouldSkipRepairedTask(ledger, {...options, signature: "new"}), false);
    assert.equal(shouldSkipRepairedTask(ledger, {...options, targetFailures: [failure, {file: "tests/new.test.ts"}]}), false);
    assert.equal(shouldSkipRepairedTask(ledger, {...options, recheckFailedFiles: [failure.file]}), false);
    assert.equal(shouldSkipRepairedTask(ledger, {...options, laterEditedFiles: [source]}), false);
    assert.equal(hasBroadFallbackForSignature(ledger, "sig"), true);
    assert.equal(recordBroadFallbackSignature(state, key, "sig"), false);
    assert.equal(recordBroadFallbackSignature(state, key, "new"), true);
    clearGateRepairLedger(state, key);
    assert.equal(loadGateRepairLedger(state, key), null);
  }
  // Defect A: degraded quick recheck updates inventoryComplete: false + incompleteInventory: true and keeps reviewFeedback/reviewFindingTasks aligned
  {
    const degState = {};
    const degTaskIds = ["T14.1", "T14.2"];
    const degFacts = {
      "T14.1": {summary: "t1", files: ["tests/deg-1.test.ts"]},
      "T14.2": {summary: "t2", files: ["tests/deg-2.test.ts"]},
    };
    const degFailures = Array.from({length: 22}, (_, i) => ({file: `tests/deg-${i + 1}.test.ts`, firstCheck: `fail ${i + 1}`}));
    const degGateFindings = degFailures.map(f => `Phase gate FAIL (npx vitest run): ${f.file} — ${f.firstCheck}`);
    const degRecordFn = (key, findings, carryAllowed, origin, inventoryComplete, opts = {}) =>
      recordFindingTasks(degState, key, {
        phaseTaskDigest: "d-deg",
        findings,
        taskIds: degTaskIds,
        factsByTask: opts.factsByTask ?? {},
        revision: opts.revision ?? 1,
        carryAllowed,
        origin,
        inventoryComplete,
        allGateFailures: opts.allGateFailures,
        repoRoot: root,
      });
    const degRes = syncFailedQuickRecheckFeedbackAndTasksForTests({
      s: degState,
      key: "deg-phase",
      failedGate: {inventoryComplete: true, preWipeFactsByTask: degFacts, signature: "sig-deg-0", failures: degFailures.slice(0, 2)},
      recheck: {
        ok: false,
        inventoryComplete: false,
        truncated: true,
        reason: "truncated-output",
        failedCommands: ["npx vitest run"],
        failures: degFailures,
        gateFindings: degGateFindings,
        signature: "sig-deg-1",
      },
      checkpoint: {revision: 2, roleProgress: {implementer: {completedTaskIds: [], factsByTask: {}}}},
      recordPhaseFindingTasks: degRecordFn,
    });
    assert.equal(degRes.inventoryComplete, false, "degraded quick recheck must clear stale inventoryComplete: true");
    assert.equal(degRes.carryAllowed, false, "degraded quick recheck must disable carry");
    assert.deepEqual(degRes.carry, {});
    assert.equal(loadReviewFeedback(degState, "deg-phase").length, 20, "saveReviewFeedback must use completeInventory: false cap (20) on degraded recheck");
    const loadedDeg = loadFindingTasks(degState, "deg-phase", {phaseTaskDigest: "d-deg"});
    assert.ok(loadedDeg, "reviewFindingTasks must stay aligned with reviewFeedback when recheck degrades");
    assert.equal(loadedDeg.entries.length, 20);
    assert.equal(loadedDeg.inventoryComplete, false);

    // End-to-end handleFailedGateBeforeImplementer check: failedGate.inventoryComplete:true -> degraded recheck updates failedGate + feedback/tasks
    const degDir = mkdtempSync(path.join(os.tmpdir(), "gate-defect-a-"));
    try {
      mkdirSync(path.join(degDir, "node_modules/.bin"), {recursive: true});
      mkdirSync(path.join(degDir, "tests"), {recursive: true});
      writeFileSync(path.join(degDir, ".gitignore"), "node_modules\n.autopilot\n");
      writeFileSync(path.join(degDir, "tests/a.test.ts"), "export const a = 1;\n");
      writeFileSync(path.join(degDir, "node_modules/.bin/vitest"), "#!/usr/bin/env node\nconsole.error('unparseable crash output');\nprocess.exit(1);\n", {mode: 0o755});
      execFileSync("git", ["init", "-q"], {cwd: degDir});
      execFileSync("git", ["config", "user.email", "t@e.invalid"], {cwd: degDir});
      execFileSync("git", ["config", "user.name", "T"], {cwd: degDir});
      execFileSync("git", ["add", "-A"], {cwd: degDir});
      execFileSync("git", ["commit", "-q", "-m", "init"], {cwd: degDir});
      writeFileSync(path.join(degDir, "tests/a.test.ts"), "export const a = 2;\n");

      const autoUrl = pathToFileURL(path.resolve("scripts/autopilot.mjs")).href;
      const baseUrl = pathToFileURL(path.resolve("scripts/implementation-baseline.mjs")).href;
      const locUrl = pathToFileURL(path.resolve("scripts/finding-task-locality.mjs")).href;
      const fbUrl = pathToFileURL(path.resolve("scripts/review-feedback.mjs")).href;
      const script = `
        import assert from "node:assert/strict";
        import { handleFailedGateBeforeImplementer } from ${JSON.stringify(autoUrl)};
        import { ensureBaseline } from ${JSON.stringify(baseUrl)};
        import { recordFindingTasks, loadFindingTasks } from ${JSON.stringify(locUrl)};
        import { loadReviewFeedback } from ${JSON.stringify(fbUrl)};
        ensureBaseline(process.cwd(), "p-deg", { mission: "001-deg" });
        const key = "standalone:phase-0";
        const facts = { T1: { summary: "t1", files: ["tests/a.test.ts"] } };
        const s = {
          mission: "001-deg",
          failedGate: {
            [key]: {
              unlinked: false,
              inventoryComplete: true,
              deltaDigest: "old-digest",
              signature: "sig-init",
              failedCommands: ["./node_modules/.bin/vitest run"],
              failures: [{ file: "tests/a.test.ts", firstCheck: "a" }],
              gateFindings: ["Phase gate FAIL (./node_modules/.bin/vitest run): tests/a.test.ts — a"],
              preWipeFactsByTask: facts,
            },
          },
        };
        const checkpoint = { revision: 2, attempts: { implementer: 0 }, nextStage: "implementer", roleProgress: { implementer: { completedTaskIds: [], factsByTask: {} } } };
        const c = { gates: { commands: ["./node_modules/.bin/vitest run"], network_isolation: false }, policy: {} };
        const origLog = console.log; console.log = () => {};
        let res;
        try {
          res = await handleFailedGateBeforeImplementer({
            framework: "standalone", key, phase: { name: "P1", tasks: [] }, phaseIndex: 0, phaseTotal: 1,
            phaseBaselineKey: "p-deg", deltaOpts: { mission: "001-deg" }, c, s, checkpoint, mission: "001-deg",
            phaseTasks: [],
            recordPhaseFindingTasks: (k, findings, carryAllowed, origin, inventoryComplete, opts = {}) =>
              recordFindingTasks(s, k, { phaseTaskDigest: "d-a", findings, taskIds: ["T1"], factsByTask: opts.factsByTask ?? facts, revision: opts.revision ?? 1, carryAllowed, origin, inventoryComplete, allGateFailures: opts.allGateFailures }),
            applyCheckpointTransition: (t) => ({ ...checkpoint, ...t }),
            isResumeCheck: true,
          });
        } finally { console.log = origLog; }
        assert.equal(res.action, "recheck_failed");
        assert.equal(s.failedGate[key].inventoryComplete, false);
        assert.equal(s.failedGate[key].incompleteInventory, true);
        const fb = loadReviewFeedback(s, key);
        const loaded = loadFindingTasks(s, key, { phaseTaskDigest: "d-a" });
        assert.ok(loaded);
        assert.equal(loaded.entries.length, fb.length);
        assert.equal(loaded.inventoryComplete, false);
        assert.equal(loaded.carryAllowed, false);
      `;
      execFileSync(process.execPath, ["--input-type=module", "-e", script], {cwd: degDir, encoding: "utf8"});
    } finally {
      rmSync(degDir, {recursive: true, force: true});
    }
  }

  // Defect B: mid-fallback shrunk quick recheck keeps isBroadGateFallbackActive true so no multi-batch whole-phase fan-out occurs
  {
    const fbState = {
      failedGate: {
        "fb-direct": {unlinked: false, broadFallback: false, incompleteInventory: true, inventoryComplete: false, signature: "sig-shrunk"},
        "fb-unlinked": {unlinked: true, incompleteInventory: true, inventoryComplete: false, signature: "sig-shrunk"},
      },
    };
    assert.equal(isBroadGateFallbackActiveForTests(fbState, "fb-direct"), true, "incompleteInventory without unlinked must keep whole-phase fallback active even on new signature");
    assert.equal(isBroadGateFallbackActiveForTests(fbState, "fb-unlinked"), false, "unlinked gate pass must remain false in isBroadGateFallbackActive");

    const fbDir = mkdtempSync(path.join(os.tmpdir(), "gate-defect-b-"));
    try {
      mkdirSync(path.join(fbDir, "node_modules/.bin"), {recursive: true});
      mkdirSync(path.join(fbDir, "tests"), {recursive: true});
      writeFileSync(path.join(fbDir, ".gitignore"), "node_modules\n.autopilot\n");
      writeFileSync(path.join(fbDir, "tests/a.test.ts"), "export const a = 1;\n");
      writeFileSync(path.join(fbDir, "tests/b.test.ts"), "export const b = 1;\n");
      writeFileSync(
        path.join(fbDir, "node_modules/.bin/vitest"),
        "#!/usr/bin/env node\nconsole.log(' FAIL  tests/b.test.ts > fails\\nAssertionError: boom\\n\\n Test Files  1 failed (1)\\n      Tests  1 failed (1)');\nprocess.exit(1);\n",
        {mode: 0o755},
      );
      execFileSync("git", ["init", "-q"], {cwd: fbDir});
      execFileSync("git", ["config", "user.email", "t@e.invalid"], {cwd: fbDir});
      execFileSync("git", ["config", "user.name", "T"], {cwd: fbDir});
      execFileSync("git", ["add", "-A"], {cwd: fbDir});
      execFileSync("git", ["commit", "-q", "-m", "init"], {cwd: fbDir});
      writeFileSync(path.join(fbDir, "tests/a.test.ts"), "export const a = 2;\n");

      const autoUrl = pathToFileURL(path.resolve("scripts/autopilot.mjs")).href;
      const baseUrl = pathToFileURL(path.resolve("scripts/implementation-baseline.mjs")).href;
      const locUrl = pathToFileURL(path.resolve("scripts/finding-task-locality.mjs")).href;
      const routingUrl = pathToFileURL(path.resolve("scripts/gate-failure-routing.mjs")).href;
      const script = `
        import assert from "node:assert/strict";
        import { handleFailedGateBeforeImplementer, isBroadGateFallbackActiveForTests } from ${JSON.stringify(autoUrl)};
        import { ensureBaseline } from ${JSON.stringify(baseUrl)};
        import { recordFindingTasks } from ${JSON.stringify(locUrl)};
        import { recordBroadFallbackSignature } from ${JSON.stringify(routingUrl)};
        ensureBaseline(process.cwd(), "p-fb", { mission: "001-fb" });
        const key = "standalone:phase-0";
        const s = {
          mission: "001-fb",
          failedGate: {
            [key]: {
              unlinked: false,
              broadFallback: true,
              incompleteInventory: true,
              inventoryComplete: false,
              deltaDigest: "old-digest",
              signature: "sig-2-failures",
              failedCommands: ["./node_modules/.bin/vitest run"],
              failures: [
                { file: "tests/a.test.ts", firstCheck: "a" },
                { file: "tests/b.test.ts", firstCheck: "b" },
              ],
              gateFindings: [
                "Phase gate FAIL (./node_modules/.bin/vitest run): tests/a.test.ts — a",
                "Phase gate FAIL (./node_modules/.bin/vitest run): tests/b.test.ts — b",
              ],
            },
          },
        };
        recordBroadFallbackSignature(s, key, "sig-2-failures");
        const checkpoint = { revision: 2, attempts: { implementer: 0 }, nextStage: "implementer", roleProgress: { implementer: { completedTaskIds: [], factsByTask: {} } } };
        const c = { gates: { commands: ["./node_modules/.bin/vitest run"], network_isolation: false }, policy: {} };
        const origLog = console.log; console.log = () => {};
        let res;
        try {
          res = await handleFailedGateBeforeImplementer({
            framework: "standalone", key, phase: { name: "P1", tasks: [] }, phaseIndex: 0, phaseTotal: 1,
            phaseBaselineKey: "p-fb", deltaOpts: { mission: "001-fb" }, c, s, checkpoint, mission: "001-fb",
            phaseTasks: [],
            recordPhaseFindingTasks: (k, findings, carryAllowed, origin, inventoryComplete, opts = {}) =>
              recordFindingTasks(s, k, { phaseTaskDigest: "d-b", findings, taskIds: ["T1", "T2"], factsByTask: opts.factsByTask ?? {}, revision: opts.revision ?? 1, carryAllowed, origin, inventoryComplete, allGateFailures: opts.allGateFailures }),
            applyCheckpointTransition: (t) => ({ ...checkpoint, ...t }),
            isResumeCheck: true,
          });
        } finally { console.log = origLog; }
        assert.equal(res.action, "recheck_failed");
        assert.notEqual(s.failedGate[key].signature, "sig-2-failures", "quick recheck must shrink signature");
        assert.equal(s.failedGate[key].broadFallback, true, "broadFallback must remain true while incompleteInventory is true");
        assert.equal(s.failedGate[key].incompleteInventory, true);
        assert.equal(isBroadGateFallbackActiveForTests(s, key), true, "isBroadGateFallbackActive must stay true on shrunk mid-fallback signature");
      `;
      execFileSync(process.execPath, ["--input-type=module", "-e", script], {cwd: fbDir, encoding: "utf8"});
    } finally {
      rmSync(fbDir, {recursive: true, force: true});
    }
  }

  console.log("PASS gate failure impact and candidate phases");
} finally {
  rmSync(root, {recursive: true, force: true});
}
