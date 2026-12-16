import assert from 'node:assert/strict';
import {prepareFixFindingBatch, completeFixFindingBatch, resetFixFindingBatch} from './finding-batches.mjs';
import {findingsForTask, renderHandledFindings, carryDecision, buildOverlapReverifyText, buildCombinedOverlapReverifyBrief, buildImplementerRerunReason} from './finding-task-locality.mjs';

const ids = ['opaque-a', 'opaque-b', 'opaque-c'];
const tasks = [{text:'T2.3 Fix migrations'}, {text:'T2.7 Recheck shared file'}, {text:'T2.6 Fix tests'}];
const findings = ['src/a.sql:1: first', 'src/c.test.js:1: third task', 'src/b.test.js:1: second'];
const facts = {
  'opaque-a': {files:['src/a.sql', 'src/b.test.js']},
  'opaque-b': {files:['src/a.sql']},
  'opaque-c': {files:['src/c.test.js']},
};
const record = {
  taskIds: ids, revision: 1, phaseTaskDigest: 'digest', factsByTask: facts,
  entries: [
    {source:'file', taskIds:[ids[0]]},
    {source:'declared', taskIds:[ids[2]]},
    {source:'declared', taskIds:[ids[0]]},
  ],
};
const state = {};
const key = 'phase';
resetFixFindingBatch(state, key, findings.length);
const batches = [];
let context;
do {
  context = prepareFixFindingBatch({state, key, findings, record, policy:{max_findings_per_fix_run:4}});
  batches.push(context);
  const checkpoint = {roleProgress:{implementer:{factsByTask:facts}}};
  const completion = completeFixFindingBatch({state, key, context, checkpoint, emptyProgress:() => ({})});
  if (!completion.continueImplementation) break;
} while (true);
assert.deepEqual(batches.map(batch => batch.batch.indexes), [[0, 1, 2]]);
assert.deepEqual(findingsForTask({findings:batches[0].findings, record:batches[0].record, taskId:ids[0], revision:2, phaseTasks:tasks}).own, [findings[0], findings[2]]);
assert.deepEqual(batches.map(batch => batch.record.affected), [[ids[0], ids[2]]]);
const runs = [];
for (const batch of batches) {
  const progress = {implementer:{completedTaskIds:[], factsByTask:{}}};
  for (const taskId of ids) {
    const decision = carryDecision({record:batch.record, taskId, revision:2, phaseTaskDigest:'digest', progress});
    if (!decision.carry) runs.push(taskId);
    progress.implementer.completedTaskIds.push(taskId);
    progress.implementer.factsByTask[taskId] = facts[taskId];
  }
}
assert.deepEqual(runs, [ids[0], ids[1], ids[2]]);

const overlap = carryDecision({record:batches[0].record, taskId:ids[1], revision:2, phaseTaskDigest:'digest', progress:{implementer:{completedTaskIds:[ids[0]], factsByTask:{[ids[0]]:facts[ids[0]]}}}});
assert.equal(overlap.reason, 'overlap');
const overlapBrief = buildOverlapReverifyText(overlap.overlap, ids, tasks);
assert.match(overlapBrief, /task\(s\) T2\.3/);
const handled = findingsForTask({findings, record, taskId:ids[1], revision:2, phaseTasks:tasks}).handled;
const handledBrief = renderHandledFindings(handled);
assert.match(handledBrief, /Already handled by T2\.3/);
assert.match(handledBrief, /Already handled by T2\.6/);
const combined = buildCombinedOverlapReverifyBrief({phaseTaskIds:ids, phaseTasks:tasks, overlapTasks:[{taskIndex:1, taskId:ids[1]}], fixingTaskIds:[ids[0]], changedFiles:['src/a.sql'], handledBlock:handledBrief});
assert.match(combined, /task\(s\) T2\.3/);
assert.match(combined, /T2\.7/);
const reason = buildImplementerRerunReason({taskRef:'T2.7', taskId:ids[1], carried:overlap, phaseTaskIds:ids, phaseTasks:tasks});
assert.match(reason, /re-run T2\.7: overlap with T2\.3/);
for (const text of [overlapBrief, handledBrief, combined, reason]) assert.doesNotMatch(text, /opaque-|\bT[1-9]\b(?!\.\d)/);

const cappedFindings = Array.from({length:5}, (_, index) => `src/${index}.js:1: issue`);
const cappedRecord = {taskIds:[ids[0]], entries:cappedFindings.map(() => ({source:'file', taskIds:[ids[0]]})), factsByTask:facts};
const cappedState = {};
const first = prepareFixFindingBatch({state:cappedState, key, findings:cappedFindings, record:cappedRecord, policy:{max_findings_per_fix_run:4}});
assert.equal(first.findings.length, 4);
completeFixFindingBatch({state:cappedState, key, context:first, checkpoint:{roleProgress:{implementer:{factsByTask:facts}}}, emptyProgress:() => ({})});
const second = prepareFixFindingBatch({state:cappedState, key, findings:cappedFindings, record:cappedRecord, policy:{max_findings_per_fix_run:4}});
assert.equal(second.findings.length, 1);

const groupedFindings = Array.from({length:6}, (_, index) => `src/group-${index}.js:1: issue`);
const groupedRecord = {taskIds:ids, entries:groupedFindings.map((_, index) => ({
  source:'file', taskIds:[index % 2 ? ids[2] : ids[0]],
})), factsByTask:facts};
const groupedState = {};
const groupFirst = prepareFixFindingBatch({state:groupedState, key, findings:groupedFindings, record:groupedRecord, policy:{max_findings_per_fix_run:4}});
assert.deepEqual(groupFirst.batch.indexes, [0, 2, 4]);
completeFixFindingBatch({state:groupedState, key, context:groupFirst, checkpoint:{roleProgress:{implementer:{factsByTask:facts}}}, emptyProgress:() => ({})});
const groupSecond = prepareFixFindingBatch({state:groupedState, key, findings:groupedFindings, record:groupedRecord, policy:{max_findings_per_fix_run:4}});
assert.deepEqual(groupSecond.batch.indexes, [1, 3, 5]);
console.log('backlog 4 owner batching and display refs: passed');
