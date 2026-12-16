// Backlog #4 (follow-up to #576): a task must not run more than once per fix
// round. Two paths are covered together so the repeat cannot come back:
//   A. an unlinked (source "none") finding is assigned ONE owner instead of
//      reaching every task's brief;
//   B. fix-batch packing skips a group that does not fit and keeps packing
//      later groups that do.
import assert from "node:assert/strict";
import {
  prepareFixFindingBatch,
  completeFixFindingBatch,
  resetFixFindingBatch,
} from "./finding-batches.mjs";
import {
  findingsForTask,
  carryDecision,
} from "./finding-task-locality.mjs";

let passed = 0;
let failed = 0;

function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
    passed += 1;
  } catch (error) {
    console.error(`FAIL ${name} :: ${error?.message || error}`);
    failed += 1;
  }
}

const ids = ["opaque-a", "opaque-b", "opaque-c", "opaque-d", "opaque-e"];
const tasks = [
  {text: "T5.1 Admin PATCH"},
  {text: "T5.2 Audit snapshots"},
  {text: "T5.3 DTO plan code"},
  {text: "T5.4 Legacy PATCH"},
  {text: "T5.5 Projection"},
];

function collectBatches({findings, record, key, max = 4}) {
  const state = {};
  resetFixFindingBatch(state, key, findings.length);
  const batches = [];
  for (;;) {
    const context = prepareFixFindingBatch({
      state,
      key,
      findings,
      record,
      policy: {max_findings_per_fix_run: max},
    });
    assert.ok(context.batch.indexes.length > 0, "a batch must make progress");
    assert.ok(context.batch.findings.length <= Math.max(max, 1));
    batches.push(context);
    const completion = completeFixFindingBatch({
      state,
      key,
      context,
      checkpoint: {roleProgress: {implementer: {factsByTask: record.factsByTask}}},
      emptyProgress: () => ({}),
    });
    if (!completion.continueImplementation) break;
  }
  return batches;
}

// One finding for T5.2, five for T5.3, two for T5.4. With cap 4 the old code
// stopped at T5.3 (did not fit) and gave T5.2 a batch on its own.
const packingFindings = [
  "src/one.js:1: one",
  "src/five.js:1: five 1",
  "src/five.js:2: five 2",
  "src/five.js:3: five 3",
  "src/five.js:4: five 4",
  "src/five.js:5: five 5",
  "src/two.js:1: two 1",
  "src/two.js:2: two 2",
];
const packingEntries = [
  {source: "file", taskIds: [ids[1]]},
  ...Array.from({length: 5}, () => ({source: "file", taskIds: [ids[2]]})),
  ...Array.from({length: 2}, () => ({source: "file", taskIds: [ids[3]]})),
];
const packingFacts = Object.fromEntries(ids.map((id, index) => [id, {
  summary: id,
  files: [`src/${index}.js`],
}]));
const packingRecord = {
  taskIds: ids,
  revision: 1,
  phaseTaskDigest: "digest",
  factsByTask: packingFacts,
  entries: packingEntries,
};

check("packing: groups 1, 5, 2 with cap 4 -> 1+2, then 4 of 5, then the last 1", () => {
  const batches = collectBatches({findings: packingFindings, record: packingRecord, key: "packing"});
  assert.deepEqual(batches.map(batch => batch.batch.indexes), [[0, 6, 7], [1, 2, 3, 4], [5]]);
  assert.deepEqual(batches.map(batch => batch.batch.findings.length), [3, 4, 1]);
  assert.equal(batches[0].record.affected.length, 2);
  assert.ok(batches[0].record.affected.includes(ids[1]));
  assert.ok(batches[0].record.affected.includes(ids[3]));
});

check("packing: the oversized owner group is the only group split across batches", () => {
  const batches = collectBatches({findings: packingFindings, record: packingRecord, key: "packing-2"});
  const ownersPerBatch = batches.map(batch => batch.batch.indexes.map(index => packingEntries[index].taskIds[0]));
  assert.deepEqual(ownersPerBatch[0], [ids[1], ids[3], ids[3]]);
  assert.deepEqual(ownersPerBatch[1], [ids[2], ids[2], ids[2], ids[2]]);
  assert.deepEqual(ownersPerBatch[2], [ids[2]]);
});

// Combined case: 1 unlinked gate failure + owner groups 1, 5, 2 (cap 4).
const unlinkedFinding =
  "Phase gate FAIL (npx vitest run --exclude \"tests/integration/**\" " +
  "--exclude \"tests/unit/record-duplicates.test.ts\"): " +
  "tests/unit/account-access.docs.test.ts > docs/API-SPECIFICATION.md + docs/DATABASE-SCHEMA.md " +
  "(T117, FR-067) — AssertionError: expected the docs contract to match the response projection";
const combinedFindings = [
  unlinkedFinding,
  "src/one.js:1: one",
  "src/five.js:1: five 1",
  "src/five.js:2: five 2",
  "src/five.js:3: five 3",
  "src/five.js:4: five 4",
  "src/five.js:5: five 5",
  "src/two.js:1: two 1",
  "src/two.js:2: two 2",
];
const combinedEntries = [
  {source: "none", taskIds: []},
  {source: "file", taskIds: [ids[1]]},
  ...Array.from({length: 5}, () => ({source: "file", taskIds: [ids[2]]})),
  ...Array.from({length: 2}, () => ({source: "file", taskIds: [ids[3]]})),
];
const combinedFacts = {
  ...packingFacts,
  [ids[0]]: {summary: "docs contract", files: ["tests/unit/account-access.docs.test.ts"]},
};
const combinedRecord = {
  taskIds: ids,
  revision: 1,
  phaseTaskDigest: "digest",
  factsByTask: combinedFacts,
  entries: combinedEntries,
};

check("combined: unlinked failure reaches exactly one run, every finding-bearing task runs once per batch", () => {
  const batches = collectBatches({findings: combinedFindings, record: combinedRecord, key: "combined"});
  assert.deepEqual(batches.map(batch => batch.batch.indexes), [[0, 1, 7, 8], [2, 3, 4, 5], [6]]);

  const runsByTask = new Map(ids.map(id => [id, 0]));
  const unlinkedRuns = [];
  for (const context of batches) {
    const progress = {implementer: {completedTaskIds: [], factsByTask: {}}};
    const ranThisBatch = [];
    for (const taskId of ids) {
      const decision = carryDecision({
        record: context.record,
        taskId,
        revision: 2,
        phaseTaskDigest: "digest",
        progress,
      });
      if (decision.carry) {
        progress.implementer.completedTaskIds.push(taskId);
        progress.implementer.factsByTask[taskId] = combinedFacts[taskId];
        continue;
      }
      const grouped = findingsForTask({
        findings: context.findings,
        record: context.record,
        taskId,
        revision: 2,
        phaseTasks: tasks,
      });
      assert.equal(grouped.fallback, false);
      // A task may only be launched when it has real work in this batch.
      assert.ok(
        grouped.own.length + grouped.phaseWide.length + grouped.unlinked.length > 0,
        `${taskId} ran only to check whether a finding concerns it`,
      );
      // No brief ever carries the legacy "not linked to a specific task" group
      // for a fix batch.
      assert.equal(grouped.unlinked.length, 0);
      if (grouped.own.includes(unlinkedFinding)) unlinkedRuns.push(taskId);
      ranThisBatch.push(taskId);
      runsByTask.set(taskId, runsByTask.get(taskId) + 1);
      progress.implementer.completedTaskIds.push(taskId);
      progress.implementer.factsByTask[taskId] = combinedFacts[taskId];
    }
    assert.deepEqual(
      [...ranThisBatch].sort(),
      [...context.record.affected].sort(),
      "exactly the batch's affected tasks run, once each",
    );
  }

  assert.deepEqual(unlinkedRuns, [ids[0]]);
  assert.deepEqual(Object.fromEntries(runsByTask), {
    [ids[0]]: 1,
    [ids[1]]: 1,
    [ids[2]]: 2,
    [ids[3]]: 1,
    [ids[4]]: 0,
  });
});

check("routing: an unlinked gate failure goes to the task that owns the cited test file", () => {
  const facts = {
    ...packingFacts,
    [ids[0]]: {summary: "admin", files: ["src/0.js", "tests/unit/record-duplicates.test.ts"]},
    [ids[3]]: {summary: "legacy", files: ["tests/unit/account-access.docs.test.ts"]},
  };
  const record = {
    taskIds: ids,
    revision: 1,
    phaseTaskDigest: "digest",
    factsByTask: facts,
    entries: [{source: "none", taskIds: []}],
  };
  const batches = collectBatches({findings: [unlinkedFinding], record, key: "routing"});
  assert.equal(batches.length, 1);
  assert.equal(batches[0].record.entries[0].source, "phase");
  assert.deepEqual(batches[0].record.entries[0].taskIds, [ids[3]]);

  const owner = findingsForTask({
    findings: batches[0].findings,
    record: batches[0].record,
    taskId: ids[3],
    revision: 2,
    phaseTasks: tasks,
  });
  assert.deepEqual(owner.own, [unlinkedFinding]);
  assert.equal(owner.unlinked.length, 0);

  const nonOwner = findingsForTask({
    findings: batches[0].findings,
    record: batches[0].record,
    taskId: ids[0],
    revision: 2,
    phaseTasks: tasks,
  });
  assert.equal(nonOwner.own.length, 0);
  assert.equal(nonOwner.unlinked.length, 0);
  assert.equal(nonOwner.handled.length, 1);
});

check("routing: an unlinked failure with no owner falls back to one task, never every task", () => {
  const record = {
    taskIds: ids,
    revision: 1,
    phaseTaskDigest: "digest",
    factsByTask: packingFacts,
    entries: [{source: "none", taskIds: []}],
  };
  const batches = collectBatches({
    findings: ["Phase gate FAIL: no file path and no task tag"],
    record,
    key: "routing-fallback",
  });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].record.entries[0].source, "phase");
  assert.deepEqual(batches[0].record.entries[0].taskIds, [ids[0]]);
  assert.deepEqual(batches[0].record.affected, [ids[0]]);
  assert.ok(batches[0].record.carry[ids[1]]);
  assert.ok(batches[0].record.carry[ids[4]]);
});

console.log(`\n${passed} passed, ${failed} failed.`);
process.exit(failed ? 1 : 0);
