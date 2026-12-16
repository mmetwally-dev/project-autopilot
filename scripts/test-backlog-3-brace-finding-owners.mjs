// Backlog #3 (sample mission 012 Phase 8, run 241): one finding that brace-names
// seven tasks' verify files used to reach only the first task, while the other
// six were told "Already handled by … — do not fix it here" and left their own
// missing verify file alone. Covers:
//   (a) the brace list expands before owner lookup and reaches EVERY owner;
//   (b) a re-run task whose own verify/test file is cited never sees that
//       finding as read-only "already handled" context;
//   (c) a single-file finding still has one owner, and an unowned finding still
//       falls back to one task.
import assert from "node:assert/strict";
import {
  prepareFixFindingBatch,
  completeFixFindingBatch,
  resetFixFindingBatch,
} from "./finding-batches.mjs";
import {
  findingsForTask,
  renderHandledFindings,
} from "./finding-task-locality.mjs";

const NAMES = [
  "admin",
  "lifecycle-a",
  "legacy-senders",
  "user-flows",
  "alias-rename",
  "different-key-deadlock",
  "interleavings",
];
const ids = NAMES.map((_, index) => `task-t8-${index + 1}`);
const tasks = NAMES.map((name, index) => ({
  text: `T8.${index + 1} Add the static fixture test — accept: the file exists ; verify: npx vitest run tests/unit/integration-fixtures-plan-fk.${name}.test.ts`,
}));

const FIXTURE = "tests/unit/integration-fixtures-plan-fk";
const realFinding =
  `${FIXTURE}.{admin,lifecycle-a,legacy-senders,user-flows,alias-rename,different-key-deadlock,interleavings}.test.ts: ` +
  "The seven verify test files named by T1–T7 do not exist (only " +
  "integration-fixtures-plan-fk.provisioning.test.ts exists), so every verify command " +
  "finds no tests and none of the acceptance criteria are checked. Required correction: " +
  "Add each static test following the provisioning test's pattern.";

function collectBatches({findings, record, key, phaseTasks, max = 4}) {
  const state = {};
  resetFixFindingBatch(state, key, findings.length);
  const batches = [];
  for (;;) {
    const context = prepareFixFindingBatch({
      state,
      key,
      findings,
      record,
      phaseTasks,
      policy: {max_findings_per_fix_run: max},
    });
    assert.ok(context.batch.indexes.length > 0, "a batch must make progress");
    assert.ok(context.batch.findings.length <= max);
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

// (a) The run-241 finding names all seven missing verify files. With no
// recorded facts (the files do not exist yet), the task text/verify lines are
// the ownership evidence that routes it to every task.
{
  const record = {
    taskIds: ids,
    revision: 1,
    phaseTaskDigest: "digest",
    factsByTask: {},
    entries: [{source: "none", taskIds: []}],
  };
  const batches = collectBatches({findings: [realFinding], record, key: "brace", phaseTasks: tasks});
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].batch.indexes, [0]);
  assert.equal(batches[0].record.entries[0].source, "phase");
  assert.deepEqual(batches[0].record.entries[0].taskIds, ids);
  assert.deepEqual(batches[0].record.affected, ids);

  for (const taskId of ids) {
    const grouped = findingsForTask({
      findings: batches[0].findings,
      record: batches[0].record,
      taskId,
      revision: 2,
      phaseTasks: tasks,
    });
    assert.equal(grouped.fallback, false);
    assert.deepEqual(grouped.own, [realFinding], `${taskId} must get the finding as work`);
    assert.equal(grouped.handled.length, 0, `${taskId} must not be told it is already handled`);
    assert.equal(grouped.unlinked.length, 0);
    assert.doesNotMatch(renderHandledFindings(grouped.handled), /Already handled by/);
  }
}

// (c) A single-file finding still goes to exactly one owner.
{
  const single = `${FIXTURE}.admin.test.ts: the verify file is missing`;
  const record = {
    taskIds: ids,
    revision: 1,
    phaseTaskDigest: "digest",
    factsByTask: {},
    entries: [{source: "none", taskIds: []}],
  };
  const batches = collectBatches({findings: [single], record, key: "single", phaseTasks: tasks});
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].record.entries[0].taskIds, [ids[0]]);
  assert.deepEqual(batches[0].record.affected, [ids[0]]);

  const owner = findingsForTask({
    findings: batches[0].findings, record: batches[0].record,
    taskId: ids[0], revision: 2, phaseTasks: tasks,
  });
  assert.deepEqual(owner.own, [single]);
  const nonOwner = findingsForTask({
    findings: batches[0].findings, record: batches[0].record,
    taskId: ids[5], revision: 2, phaseTasks: tasks,
  });
  assert.equal(nonOwner.own.length, 0);
  assert.equal(nonOwner.handled.length, 1);
}

// (c) An unowned finding still falls back to exactly one task.
{
  const unowned = "Phase gate FAIL: no file path and no task tag";
  const record = {
    taskIds: ids,
    revision: 1,
    phaseTaskDigest: "digest",
    factsByTask: {},
    entries: [{source: "none", taskIds: []}],
  };
  const batches = collectBatches({findings: [unowned], record, key: "unowned", phaseTasks: tasks});
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].record.entries[0].taskIds, [ids[0]]);
  assert.deepEqual(batches[0].record.affected, [ids[0]]);
}

// (b) A task whose own local check failed and whose verify file is cited must
// get the finding as work, even when the record still routes it to another
// task. A neighbour that does not own the cited file keeps it as read-only.
{
  const interleavingsMissing = `${FIXTURE}.interleavings.test.ts: the verify file is missing`;
  const record = {
    taskIds: ids,
    revision: 1,
    phaseTaskDigest: "digest",
    factsByTask: {},
    entries: [{source: "phase", taskIds: [ids[0]]}],
  };
  const grouped = findingsForTask({
    findings: [interleavingsMissing],
    record,
    taskId: ids[6],
    revision: 2,
    phaseTasks: tasks,
  });
  assert.deepEqual(grouped.own, [interleavingsMissing]);
  assert.equal(grouped.handled.length, 0);
  assert.doesNotMatch(renderHandledFindings(grouped.handled), /Already handled by/);

  const neighbour = findingsForTask({
    findings: [interleavingsMissing],
    record,
    taskId: ids[1],
    revision: 2,
    phaseTasks: tasks,
  });
  assert.equal(neighbour.own.length, 0);
  assert.equal(neighbour.handled.length, 1);
  assert.match(renderHandledFindings(neighbour.handled), /Already handled by T8\.1/);
}

// (a) A single-file finding naming a file TWO tasks both claim still has
// exactly ONE owner: the FIRST task in taskIds order, as before #3.
{
  const shared = "tests/unit/shared-dialog.test.ts";
  const twoOwners = tasks.map((task, index) => {
    if (index === 0) return {text: `T8.1 Add the shared dialog test ; verify: npx vitest run ${shared}`};
    if (index === 1) return {text: `T8.2 extends the shared dialog test ${shared} ; verify: npx vitest run tests/unit/shared-dialog-extras.test.ts`};
    return task;
  });
  const finding = `${shared}: the verify file is missing`;
  const record = {
    taskIds: ids,
    revision: 1,
    phaseTaskDigest: "digest",
    factsByTask: {},
    entries: [{source: "none", taskIds: []}],
  };
  const batches = collectBatches({findings: [finding], record, key: "shared-single", phaseTasks: twoOwners});
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].record.entries[0].taskIds, [ids[0]]);
  assert.deepEqual(batches[0].record.affected, [ids[0]]);
  assert.equal(batches[0].findings.length, 1);

  const first = findingsForTask({
    findings: batches[0].findings, record: batches[0].record,
    taskId: ids[0], revision: 2, phaseTasks: twoOwners,
  });
  assert.deepEqual(first.own, [finding]);
  const second = findingsForTask({
    findings: batches[0].findings, record: batches[0].record,
    taskId: ids[1], revision: 2, phaseTasks: twoOwners,
  });
  assert.equal(second.own.length, 0);
  assert.equal(second.handled.length, 1);
}

// (b) The "own file" exception looks only at the task's verify command. A
// shared SOURCE file merely named in this task's text (not its verify) keeps a
// finding owned by another task in read-only `handled` context.
{
  const sharedSource = "src/components/ItemCreateDialog.tsx";
  const finding = `${sharedSource}: the shared dialog ignores the selected item`;
  const localityTasks = tasks.map((task, index) => {
    if (index === 0) return {text: "T8.1 Add the create dialog ; verify: npx vitest run tests/unit/create-dialog.test.ts"};
    if (index === 1) return {text: `T8.2 Wire the dialog into the item page — edit ${sharedSource} ; verify: npx vitest run tests/unit/wire-dialog.test.ts`};
    return task;
  });
  const record = {
    taskIds: ids,
    revision: 1,
    phaseTaskDigest: "digest",
    factsByTask: {},
    entries: [{source: "file", taskIds: [ids[0]]}],
  };
  const neighbour = findingsForTask({
    findings: [finding], record,
    taskId: ids[1], revision: 2, phaseTasks: localityTasks,
  });
  assert.equal(neighbour.own.length, 0);
  assert.equal(neighbour.handled.length, 1);
  assert.match(renderHandledFindings(neighbour.handled), /Already handled by T8\.1/);

  const owner = findingsForTask({
    findings: [finding], record,
    taskId: ids[0], revision: 2, phaseTasks: localityTasks,
  });
  assert.deepEqual(owner.own, [finding]);
  assert.equal(owner.handled.length, 0);
}

console.log("PASS backlog-3 brace finding owners");
