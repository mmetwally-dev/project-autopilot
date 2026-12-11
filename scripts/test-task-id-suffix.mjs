#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {taskDisplayRef, taskRefRange} from './role-progress-prompt.mjs';
import {parseNaturalTaskRef, compareNaturalTaskRef, phaseTaskRefs} from './watch-report.mjs';
import {handoffNoteRelPath, readTaskHandoffNote} from './per-task-budget.mjs';
import {extractCitedTaskIds} from './plan-review-rounds.mjs';

assert.deepEqual(extractCitedTaskIds('Fix T108c1 and T1.2'), ['T108c1', 'T1.2']);
const refs = ['T108', 'T108a', 'T108c1', 'T1.2'];
for (const ref of refs) assert.equal(taskDisplayRef({text: `${ref} Render`}, 6), ref);
assert.equal(taskRefRange(['T108a', 'T108c1'], ['T108a', 'T108c1']), 'T108a > T108c1');
const ordered = ['T108c10', 'T108c1', 'T108a', 'T108', 'T1.2'].map(parseNaturalTaskRef).sort(compareNaturalTaskRef).map(ref => ref.raw);
assert.deepEqual(ordered, ['T1.2', 'T108', 'T108a', 'T108c1', 'T108c10']);
assert.deepEqual(phaseTaskRefs({tasks: refs.map(text => ({text: `${text} Render`}))}), refs);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-task-suffix-'));
try {
  const oldPath = path.join(root, handoffNoteRelPath('mission', 'T7'));
  const newPath = path.join(root, handoffNoteRelPath('mission', 'T108c1'));
  fs.mkdirSync(path.dirname(oldPath), {recursive: true});
  fs.writeFileSync(oldPath, 'old note');
  assert.equal(readTaskHandoffNote(root, 'mission', 'T108c1', 6), 'old note');
  assert.equal(readTaskHandoffNote(root, 'mission', 'T108a', 6), '');
  fs.writeFileSync(newPath, 'new note');
  assert.equal(readTaskHandoffNote(root, 'mission', 'T108c1', 6), 'new note');
  fs.writeFileSync(newPath, '');
  assert.equal(readTaskHandoffNote(root, 'mission', 'T108c1', 6), '');
} finally { fs.rmSync(root, {recursive: true, force: true}); }
console.log('PASS task ID suffix');
