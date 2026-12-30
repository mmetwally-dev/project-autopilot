import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifierStackDecision } from './verifier-stack-decision.mjs';
import { buildBrowserStatus, DB_PREPARE_FAILED_LINE } from './browser-status.mjs';
import { ensureBaseline } from './implementation-baseline.mjs';
import { fillLayout } from './config-fill.mjs';
import {
  makeFixtureRepo,
  makeSpecKitWorkflowOnly,
  writeConfig,
  withoutOuterGitGuard,
  cleanup,
} from './test-fixtures/workflow-order-harness.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-stack4-'));
const cleanups = [root];

try {
  // ── 1. Unit tests for verifierStackDecision (mechanical positive classifier) ──
  fs.mkdirSync(path.join(root, 'src/lib'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tests/unit'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    type: 'module',
    scripts: {
      'type-check': 'tsc --noEmit',
      lint: 'eslint src/lib/value.js',
      'test:integration': 'vitest run tests/integration/db.test.js',
      unknown: 'node scripts/custom.mjs',
    },
  }, null, 2));
  fs.writeFileSync(path.join(root, 'vitest.config.ts'), `
    import { defineConfig } from 'vitest/config';
    export default defineConfig({
      test: {
        environment: 'node',
        setupFiles: ['./tests/unit/setup.js'],
      },
    });
  `);
  fs.writeFileSync(path.join(root, 'tests/unit/setup.js'), `export const ready = true;\n`);
  fs.writeFileSync(path.join(root, 'src/lib/value.js'), `export const value = 1;\n`);
  fs.writeFileSync(path.join(root, 'tests/unit/value.mjs'), `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { value } from '../../src/lib/value.js';\ntest('value', () => { assert.equal(value, 1); });\n`);
  fs.writeFileSync(path.join(root, 'tests/unit/pricing.test.ts'), `import { describe, it, expect, vi } from 'vitest';\nimport { value } from '../../src/lib/value.js';\nvi.mock('@prisma/client', () => ({ PrismaClient: vi.fn() }));\nimport { PrismaClient } from '@prisma/client';\ndescribe('pricing', () => { it('ok', () => expect(value).toBe(1)); });\n`);
  fs.writeFileSync(path.join(root, 'tests/unit/live-db.test.ts'), `import { it, expect } from 'vitest';\nimport { PrismaClient } from '@prisma/client';\nit('live', async () => { const p = new PrismaClient(); expect(p).toBeTruthy(); });\n`);
  fs.writeFileSync(path.join(root, 'tests/unit/live-http.test.ts'), `import { it, expect } from 'vitest';\nit('http', async () => { const r = await fetch('http://127.0.0.1:3000/api/health'); expect(r.ok).toBe(true); });\n`);
  fs.writeFileSync(path.join(root, 'README.md'), 'docs\n');

  const baseOptions = {
    repo: root,
    deltaPaths: ['src/lib/value.js', 'tests/unit/pricing.test.ts', 'README.md'],
    phaseTasks: [{ text: 'Update pure pricing logic; verify: npx vitest run tests/unit/pricing.test.ts && npm run type-check' }],
    phaseName: 'Phase 1 — Pricing helpers',
    extraContext: [],
    gateCommands: ['npx vitest run --exclude "tests/integration/**"', 'npm run type-check', 'npm run lint'],
    appServerStartFor: 'verifier',
  };
  const decide = (patch = {}) => verifierStackDecision({ ...baseOptions, ...patch });

  // Positive skip cases: Vitest mocked-DB unit test + type-check + lint + node --test
  assert.equal(decide().skip, true, JSON.stringify(decide()));
  for (const cmd of ['eslint .', 'eslint src/lib/value.js']) {
    assert.equal(decide({ phaseTasks: [{ text: `Check logic; verify: ${cmd}` }] }).skip, true, cmd);
  }
  assert.equal(decide({
    deltaPaths: ['src/lib/value.js', 'tests/unit/value.mjs'],
    phaseTasks: [{ text: 'Pure node test; verify: node --test tests/unit/value.mjs' }],
    gateCommands: ['npm run type-check'],
    appServerStartFor: 'both',
  }).skip, true);

  // Broad vitest gate command fails closed when app_server also starts for gate ("both")
  assert.equal(decide({ appServerStartFor: 'both' }).skip, false);

  // Risky / UI / integration / migration / missing paths fail closed
  for (const p of ['src/app/page.tsx', 'src/components/x.js', 'src/styles/a.css', 'public/a.txt', 'tests/integration/a.js', 'tests/e2e/a.js', 'src/i18n/en.js', 'packages/db/migrations/001.sql', 'missing.js']) {
    assert.equal(decide({ deltaPaths: [p] }).skip, false, p);
  }

  // Phase-local live/browser signals fail closed (including Chromium)
  for (const signal of ['browser', 'Chromium', 'Playwright', 'e2e', 'UI', 'visual', 'screenshot', 'localhost', 'live server', 'integration', 'seed', 'migration']) {
    assert.equal(decide({ phaseTasks: [{ text: `Check the form in ${signal}; verify: npx vitest run tests/unit/pricing.test.ts` }] }).skip, false, signal);
  }

  // Unmocked live DB or HTTP fetch in targeted test fails closed
  assert.equal(decide({ phaseTasks: [{ text: 'DB check; verify: npx vitest run tests/unit/live-db.test.ts' }] }).skip, false);
  assert.equal(decide({ phaseTasks: [{ text: 'HTTP check; verify: npx vitest run tests/unit/live-http.test.ts' }] }).skip, false);

  // Unknown scripts / commands / playwright / integration gate commands / unsafe eslint & vitest flags fail closed
  for (const cmd of [
    'npx playwright test',
    'npm run test:integration',
    'npm run unknown',
    'curl http://localhost:3000',
    'npm test',
    'eslint --fix src/lib/value.js',
    'eslint --config missing.js src/lib/value.js',
    'eslint ../outside',
    'eslint /tmp/outside',
    'eslint missing/path',
    'npx vitest run --config missing.config.ts tests/unit/pricing.test.ts',
  ]) {
    assert.equal(decide({ phaseTasks: [{ text: `Check logic; verify: ${cmd}` }] }).skip, false, cmd);
  }
  assert.equal(decide({ gateCommands: ['npx playwright test'] }).skip, false);
  assert.equal(decide({ gateCommands: ['vitest run'] }).skip, false, 'broad vitest run without integration exclude must fail closed');
  assert.equal(decide({ gateCommands: ['vitest run --config missing.config.ts --exclude tests/integration/**'] }).skip, false);
  assert.equal(decide({ extraContext: ['Operator requests a browser check'] }).skip, false);
  for (const patch of [{ deltaPaths: [] }, { deltaPaths: null }, { phaseTasks: [] }]) {
    assert.equal(decide(patch).skip, false);
  }

  // Browser status helper: intentional skip is NOT reported as preparation failed
  const skippedStatus = buildBrowserStatus({ appCfg: { prepare_command: 'x' }, dbPrepare: { state: 'skipped', reason: 'phase verification is self-contained' } });
  assert.equal(skippedStatus.state, 'skipped');
  assert.notEqual(skippedStatus.line, DB_PREPARE_FAILED_LINE);

  // Wiring pin: both standalone and SpecKit pass phase context to relayVerifierWithApp
  const autopilotSrc = fs.readFileSync(path.join(here, 'autopilot.mjs'), 'utf8');
  assert.match(autopilotSrc, /stackDeltaPaths:verifyChunks\.map\(\(ch\)=>ch\.path\),stackPhaseTasks:phase\.tasks/);
  assert.match(autopilotSrc, /stackDeltaPaths:speckitVerifyDeltaPaths,stackPhaseTasks:phase\.tasks/);

  // ── 2. Live relayVerifierWithApp wrapper test ──
  const driver = path.join(root, 'driver.mjs');
  const missionDir = path.join(root, '.autopilot/missions/001-check');
  fs.mkdirSync(missionDir, { recursive: true });
  const autopilotUrl = pathToFileURL(path.join(here, 'autopilot.mjs')).href;
  const fakeServer = path.join(here, 'test-fixtures/fake-app-server.mjs');
  fs.writeFileSync(driver, `
    import { relayVerifierWithAppForTests, lastDbPrepareForTests } from ${JSON.stringify(autopilotUrl)};
    const cfg = {
      gates: {
        network_isolation: false,
        app_server: {
          start_for: 'verifier',
          start_command: ${JSON.stringify(`sh -c 'echo start >> events; exec ${process.execPath} ${fakeServer}'`)},
          port: 'auto',
          ready_url: '/',
          ready_timeout_ms: 15000,
          prepare_command: 'echo prepare >> events',
          cleanup_command: 'echo cleanup >> events',
          migration_paths: ['src/**'],
        },
      },
    };
    const base = ${JSON.stringify({ ...baseOptions, repo: undefined })};
    for (const extra of [
      {},
      { stackDeltaPaths: ['src/app/page.tsx'] },
      { stackDeltaPaths: [] },
      { stackPhaseTasks: [{ text: 'Check form in Chromium; verify: npx vitest run tests/unit/pricing.test.ts' }] },
      { stackPhaseTasks: [{ text: 'Live DB check; verify: npx vitest run tests/unit/live-db.test.ts' }] },
    ]) {
      let prompt, envelope;
      await relayVerifierWithAppForTests('Verify', cfg, { phaseIndex: 0, missionDir: ${JSON.stringify(missionDir)} }, {
        readOnly: true,
        review: true,
        requirements: [],
        deltaPaths: base.deltaPaths,
        stackDeltaPaths: base.deltaPaths,
        stackPhaseTasks: base.phaseTasks,
        stackPhaseName: base.phaseName,
        stackExtraContext: [],
        stackGateCommands: base.gateCommands,
        ...extra,
      }, async (_r, t, _c, _s, o) => {
        prompt = t;
        envelope = o;
        return { review: { decision: 'PASS', findings: [] } };
      });
      console.log('RESULT:' + JSON.stringify({ prompt, readOnly: envelope.readOnly, review: envelope.review, prepare: lastDbPrepareForTests() }));
    }
  `);
  const run = spawnSync(process.execPath, [driver], { cwd: root, encoding: 'utf8', timeout: 90000 });
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
  const results = run.stdout.split('\n').filter((x) => x.startsWith('RESULT:')).map((x) => JSON.parse(x.slice(7)));
  assert.equal(results.length, 5, `${run.stdout}\n${run.stderr}`);
  assert.equal(results[0].prepare.state, 'skipped');
  assert.match(results[0].prompt, /No app server or verifier database was started/);
  assert.doesNotMatch(results[0].prompt, /APP_BASE_URL=http|database could not be prepared/i);
  assert.equal(results[0].readOnly, true);
  assert.equal(results[0].review, true);
  for (const r of results.slice(1)) {
    assert.equal(r.prepare.state, 'prepared');
    assert.match(r.prompt, /APP_BASE_URL=http/);
  }
  assert.deepEqual(
    fs.readFileSync(path.join(root, 'events'), 'utf8').trim().split('\n'),
    ['prepare', 'start', 'cleanup', 'prepare', 'start', 'cleanup', 'prepare', 'start', 'cleanup', 'prepare', 'start', 'cleanup'],
  );
  const watchEvents = fs.readFileSync(path.join(missionDir, 'watch-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const skippedWatch = watchEvents.find((e) => e.type === 'browser_status' && e.state === 'skipped');
  assert.ok(skippedWatch);
  assert.doesNotMatch(skippedWatch.line, /preparation failed/i);
  console.log('PASS unit classifier + live relayVerifierWithApp wrapper');

  // ── 3. Complete Standalone AND SpecKit E2E phase tests (accepted skip vs rejected live/UI) ──
  async function runPhaseE2E({ framework, mode }) {
    const repo = makeFixtureRepo(`b4-${framework}-${mode}`);
    if (framework === 'speckit') makeSpecKitWorkflowOnly(repo);
    cleanups.push(repo);
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), `ap-b4-bin-${framework}-${mode}-`));
    cleanups.push(binDir);
    const fakeCli = path.join(binDir, 'cursor-agent');
    fs.writeFileSync(fakeCli, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version') || args.includes('-v')) {
  process.stdout.write('fake-cursor-agent 1.0.0\\n');
  process.exit(0);
}
if (args.includes('models') || args.includes('--list-models')) {
  process.stdout.write('auto\\n');
  process.exit(0);
}
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdin += c; });
process.stdin.on('end', () => {
  const roleLine = (stdin.trimStart().split(/\\r?\\n/, 1)[0] || '');
  const role = roleLine.startsWith('ROLE=') ? roleLine.slice('ROLE='.length).trim() : '';
  const isReview = role === 'code_reviewer' || role === 'verifier';
  if (!isReview) {
    fs.writeFileSync(path.join(process.cwd(), 'src/lib/calc.js'), 'export const add = (a, b) => Number(a) + Number(b);\\n');
    process.stdout.write('Updated calc helper.\\nAUTOPILOT_TASK_RESULT=' + JSON.stringify({
      summary: 'Updated calc helper.',
      taskLocalCheck: { command: 'check', status: 'passed', exitCode: 0, summary: 'ok' },
    }) + '\\n');
    process.exit(0);
  } else {
    process.stdout.write('AUTOPILOT_REVIEW=' + JSON.stringify({ decision: 'PASS', findings: [] }) + '\\n');
    process.exit(0);
  }
});
`, { mode: 0o755 });

    // Seed pure backend files + a fake live-db test
    fs.mkdirSync(path.join(repo, 'src/lib'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'tests/unit'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({
      type: 'module',
      scripts: {
        'type-check': 'node --check src/lib/calc.js',
      },
    }, null, 2));
    fs.writeFileSync(path.join(repo, 'src/lib/calc.js'), 'export const add = (a, b) => a + b;\n');
    fs.writeFileSync(path.join(repo, 'tests/unit/calc.test.mjs'), `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../../src/lib/calc.js';\ntest('add', () => assert.equal(add(1, 2), 3));\n`);
    fs.writeFileSync(path.join(repo, 'tests/unit/live.test.mjs'), `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('live', async () => { const url = process.env.DATABASE_URL || 'http://127.0.0.1:3000'; assert.ok(url); });\n`);
    spawnSync('git', ['add', '-A'], { cwd: repo });
    spawnSync('git', ['commit', '-m', 'seed phase files'], { cwd: repo });

    const eventsLog = path.join(repo, '.autopilot', 'stack-events.log');
    const isSkipCase = mode === 'skip';
    const verifyCmd = isSkipCase
      ? 'node --test tests/unit/calc.test.mjs && npm run type-check'
      : 'node --test tests/unit/live.test.mjs';
    const taskId = framework === 'speckit' ? 'T001' : 'T1.1';
    const taskLine = isSkipCase
      ? `- [ ] ${taskId} Update calc helper in src/lib/calc.js; verify: ${verifyCmd}`
      : `- [ ] ${taskId} Verify live DB endpoint in src/lib/calc.js; verify: ${verifyCmd}`;

    const cfgObj = {
      schema_version: '4.0',
      project: { planning_framework: framework },
      roles: {
        planner: { cli: 'cursor', model: '' },
        plan_reviewer: { cli: 'cursor', model: '' },
        implementer: { cli: 'cursor', model: '' },
        code_reviewer: { cli: 'cursor', model: '' },
        verifier: { cli: 'cursor', model: '' },
      },
      tests: {
        gate_commands: ['npm run type-check'],
        gate_network: false,
        app_server: {
          start_for: 'verifier',
          start_command: `sh -c 'echo start >> "${eventsLog}"; exec ${process.execPath} "${fakeServer}"'`,
          port: 'auto',
          ready_url: '/',
          ready_timeout_ms: 15000,
          prepare_command: `sh -c 'echo prepare >> "${eventsLog}"'`,
          cleanup_command: `sh -c 'echo cleanup >> "${eventsLog}"'`,
          migration_paths: ['src/**'],
        },
      },
      workflow: {
        plan_review: false,
        spec_review: false,
        code_review_per_phase: true,
        final_review: false,
        analysis_after_tasks: false,
      },
    };
    fs.mkdirSync(path.join(repo, '.autopilot'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.autopilot', 'config.json'), JSON.stringify(fillLayout(cfgObj), null, 2));

    if (framework === 'speckit') {
      const featureDir = path.join(repo, 'specs', '001-b4-check');
      fs.mkdirSync(featureDir, { recursive: true });
      fs.writeFileSync(path.join(featureDir, 'spec.md'), '# Spec\nPure backend calc update.\n');
      fs.writeFileSync(path.join(featureDir, 'plan.md'), '# Plan\nUpdate src/lib/calc.js.\n');
      fs.writeFileSync(path.join(featureDir, 'tasks.md'), `# Tasks\n\n## Phase 1: Backend calc\n\n${taskLine}\n`);
      fs.writeFileSync(path.join(repo, '.specify', 'feature.json'), JSON.stringify({ feature_directory: 'specs/001-b4-check' }, null, 2));
      spawnSync('git', ['add', '-A'], { cwd: repo });
      spawnSync('git', ['commit', '-m', 'seed speckit feature'], { cwd: repo });
      fs.writeFileSync(path.join(repo, '.autopilot', 'state.json'), JSON.stringify({
        mission: '001-b4-check',
        framework: 'speckit',
        featureDir: 'specs/001-b4-check',
        phase: 'implementing',
        phaseIndex: 0,
        attempt: 1,
      }, null, 2));
      ensureBaseline(repo, 'mission-001-b4-check');
      ensureBaseline(repo, 'mission-001-b4-check-phase-0');
    } else {
      const mDir = path.join(repo, '.autopilot', 'missions', '001-b4-check');
      fs.mkdirSync(mDir, { recursive: true });
      fs.writeFileSync(path.join(mDir, 'PLAN.md'), '# Plan\nUpdate src/lib/calc.js.\n');
      fs.writeFileSync(path.join(mDir, 'TASKS.md'), `# Tasks\n\n## Phase 1 — Backend calc\n\n${taskLine}\n`);
      fs.writeFileSync(path.join(repo, '.autopilot', 'state.json'), JSON.stringify({
        mission: '001-b4-check',
        framework: 'standalone',
        phase: 'implementing',
        phaseIndex: 0,
        attempt: 1,
      }, null, 2));
      ensureBaseline(repo, 'mission-001-b4-check');
      ensureBaseline(repo, 'mission-001-b4-check-phase-0');
    }

    const res = spawnSync(process.execPath, [path.join(here, 'autopilot.mjs'), 'run'], {
      cwd: repo,
      encoding: 'utf8',
      timeout: 120000,
      env: { ...withoutOuterGitGuard(process.env), PATH: `${binDir}:${process.env.PATH}` },
    });
    assert.equal(res.status, 0, `${framework}/${mode} failed:\n${res.stdout}\n${res.stderr}`);
    const stackEvents = fs.existsSync(eventsLog)
      ? fs.readFileSync(eventsLog, 'utf8').trim().split('\n').filter(Boolean)
      : [];
    if (isSkipCase) {
      assert.deepEqual(stackEvents, [], `${framework}/${mode} must NOT start verifier-db or app_server, got: ${JSON.stringify(stackEvents)}`);
      assert.match(res.stdout, /\[app-server\] verifier stack skipped:/, res.stdout);
    } else {
      assert.deepEqual(stackEvents, ['prepare', 'start', 'cleanup'], `${framework}/${mode} MUST start verifier-db + app_server, got: ${JSON.stringify(stackEvents)}`);
    }
    console.log(`PASS E2E ${framework} (${mode})`);
  }

  await runPhaseE2E({ framework: 'standalone', mode: 'skip' });
  await runPhaseE2E({ framework: 'standalone', mode: 'live' });
  await runPhaseE2E({ framework: 'speckit', mode: 'skip' });
  await runPhaseE2E({ framework: 'speckit', mode: 'live' });
} finally {
  for (const dir of cleanups) {
    try { cleanup(dir); } catch { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  }
}
