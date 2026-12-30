import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {DEFAULTS, ROLE_NAMES, toRuntimeConfig, toNewLayoutConfig} from './config-layout.mjs';
import {validateNewConfig} from './config-validation.mjs';
import {migrateConfig} from './config-migration.mjs';
import {resolveFinalReviewMaxTurns} from './per-task-budget.mjs';

const expected = {
  'caps.max_phase_tasks': 15, 'caps.min_phase_tasks': 6, 'caps.final_review_max_turns': 50,
  'caps.planner.extra_sessions': 4, 'caps.implementer.extra_sessions': 4,
  'caps.code_reviewer.extra_sessions': 4, 'caps.verifier.max_tokens': 250000,
  'caps.verifier.wrap_up_at_tokens': 225000, 'caps.verifier.extra_sessions': 4,
  'retries.plan_revisions': 10, 'retries.spec_revisions': 5, 'retries.final_review_fix_rounds': 5,
};
const legacyPaths = ['retries.extra_sessions_per_task', 'advanced.handoff_wrapup_tokens', 'workflow.gsd_planning_review'];
const get = (obj, key) => key.split('.').reduce((v, k) => v?.[k], obj);
function checkConfig(config) {
  for (const [key, value] of Object.entries(expected)) assert.equal(get(config, key), value, key);
  for (const key of legacyPaths) assert.equal(get(config, key), undefined, key);
}
checkConfig(DEFAULTS);
checkConfig(toNewLayoutConfig(toRuntimeConfig(DEFAULTS)));
checkConfig(JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url))));
const runtime = toRuntimeConfig(DEFAULTS);
assert.deepEqual([runtime.policy.max_phase_tasks, runtime.policy.min_phase_tasks, runtime.policy.final_review_max_turns, runtime.policy.caps.planner.extra_sessions, runtime.policy.continuation_allowance, runtime.policy.caps.code_reviewer.extra_sessions, runtime.policy.caps.verifier.max_tokens, runtime.policy.caps.verifier.wrap_up_tokens_threshold, runtime.policy.caps.verifier.extra_sessions, runtime.policy.max_plan_revisions, runtime.policy.max_spec_revisions, runtime.policy.final_review_fix_rounds], Object.values(expected));
assert.equal(resolveFinalReviewMaxTurns({final_review_max_turns: null}), 50);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap10-defaults-'));
try {
  const file = path.join(tmp, '.autopilot', 'config.json');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify({schema_version: '4.0'}));
  const fill = spawnSync(process.execPath, ['bin/ap.cjs', 'config', 'fill', '--repo', tmp], {encoding: 'utf8'});
  assert.equal(fill.status, 0, fill.stderr + fill.stdout);
  checkConfig(JSON.parse(fs.readFileSync(file)));
  const old = {schema_version: '4.0', retries: {extra_sessions_per_task: 7}, advanced: {handoff_wrapup_tokens: 120000}, workflow: {gsd_planning_review: true}};
  assert.deepEqual(validateNewConfig(old).errors, []);
  const migrated = migrateConfig(old).config;
  for (const key of legacyPaths) assert.equal(get(migrated, key), undefined);
  assert.equal(migrated.caps.implementer.extra_sessions, 7);
  assert.equal(migrated.frameworks.gsd.planning_review.enabled, true);
  const rt = toRuntimeConfig(old);
  assert.equal(rt.policy.continuation_allowance, 7);
  for (const role of ROLE_NAMES.filter(r => r !== 'implementer')) assert.equal(rt.policy.caps[role].wrap_up_tokens_threshold, 120000);
  assert.equal(rt.policy.handoff_wrapup_tokens, 120000);
  assert.equal(rt.planning.gsd.planning_review.enabled, true);
  const layout = toNewLayoutConfig(rt);
  for (const role of ROLE_NAMES) assert.equal(layout.caps[role].wrap_up_at_tokens, 120000);
  assert.equal(layout.frameworks.gsd.planning_review.enabled, true);
  for (const key of legacyPaths) assert.equal(get(layout, key), undefined);
  const both = structuredClone(old);
  both.caps = {implementer: {extra_sessions: 2, wrap_up_at_tokens: 130000}, planner: {wrap_up_at_tokens: 140000}};
  both.frameworks = {gsd: {planning_review: {enabled: false}}};
  assert.deepEqual(validateNewConfig(both).errors, []);
  const newer = toNewLayoutConfig(toRuntimeConfig(both));
  assert.equal(newer.caps.implementer.extra_sessions, 2);
  assert.equal(newer.caps.implementer.wrap_up_at_tokens, 130000);
  assert.equal(newer.caps.planner.wrap_up_at_tokens, 140000);
  assert.equal(newer.frameworks.gsd.planning_review.enabled, false);
  fs.writeFileSync(file, JSON.stringify(both));
  const legacyFill = spawnSync(process.execPath, ['bin/ap.cjs', 'config', 'fill', '--repo', tmp], {encoding: 'utf8'});
  assert.equal(legacyFill.status, 0, legacyFill.stderr + legacyFill.stdout);
  const filled = JSON.parse(fs.readFileSync(file));
  for (const key of legacyPaths) assert.equal(get(filled, key), undefined);
  assert.equal(filled.caps.implementer.extra_sessions, 2);
  assert.equal(filled.frameworks.gsd.planning_review.enabled, false);
} finally { fs.rmSync(tmp, {recursive: true, force: true}); }
console.log('backlog 10 defaults and legacy keys passed');
