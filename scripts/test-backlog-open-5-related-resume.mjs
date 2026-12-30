import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fixtureGit } from './test-fixtures/fixture-git.mjs';
import { makeFixtureRepo, makeSpecKitWorkflowOnly, writeConfig, runAutopilotUntilMarker, readObservedEvents, cleanup } from './test-fixtures/workflow-order-harness.mjs';
import { parseVitestGateLog } from './gate-log-parser.mjs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { buildPartialTestResumePlanWithReason, parseListedTestFiles, mergeResumedTestLog } from './gate-resume.mjs';
import { buildReportModel, renderCurrentRun } from './watch-report.mjs';

const require = createRequire(import.meta.url);
function findVitestPackageDir() {
  if (process.env.VITEST_PACKAGE_DIR && fs.existsSync(path.join(process.env.VITEST_PACKAGE_DIR, 'package.json'))) {
    return process.env.VITEST_PACKAGE_DIR;
  }
  if (process.env.AP_TEST_VITEST_HOME) {
    const p = path.join(process.env.AP_TEST_VITEST_HOME, 'node_modules', 'vitest');
    if (fs.existsSync(path.join(p, 'package.json'))) return p;
  }
  try {
    return path.dirname(require.resolve('vitest/package.json'));
  } catch {}
  const npxDir = path.join(os.homedir(), '.npm', '_npx');
  if (fs.existsSync(npxDir)) {
    for (const entry of fs.readdirSync(npxDir)) {
      const p = path.join(npxDir, entry, 'node_modules', 'vitest');
      if (fs.existsSync(path.join(p, 'package.json'))) return p;
    }
  }
  return null;
}
const pkg = findVitestPackageDir();
if (!pkg) throw new Error('vitest package not found (set VITEST_PACKAGE_DIR or AP_TEST_VITEST_HOME)');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-related-'));
const script = fileURLToPath(new URL('./vitest-related-list.mjs', import.meta.url));
try {
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
  fs.symlinkSync(pkg, path.join(root, 'node_modules/vitest'), 'dir');
  fs.mkdirSync(path.join(root, 'tests'));
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  fs.writeFileSync(path.join(root, 'source.js'), 'export const value = 1;');
  for (let i = 1; i <= 50; i++) {
    fs.writeFileSync(path.join(root, `tests/t${i}.test.js`), `${i <= 5 ? 'import {value} from "../source.js";\n' : ''}import {test,expect} from 'vitest'; test('case',()=>expect(${i <= 5 ? 'value' : '1'}).toBe(1));`);
  }
  const command = './node_modules/.bin/vitest related --run source.js';
  const run = (args) => {
    const output = path.join(root, 'command-output.txt');
    const fd = fs.openSync(output, 'w');
    let result;
    try {
      result = spawnSync(process.execPath, args, { cwd: root, shell: false, stdio: ['ignore', fd, fd], encoding: 'utf8', timeout: 60000, env: {...process.env, NO_COLOR:'1'} });
    } finally { fs.closeSync(fd); }
    result.stdout = fs.readFileSync(output, 'utf8');
    return result;
  };
  const list = run([script, '--run', 'source.js']);
  assert.equal(list.status, 0, list.stderr);
  const selected = parseListedTestFiles(list.stdout, root, {preserveDuplicates:true});
  assert.equal(selected.length, 5, list.stdout + list.stderr);
  const execution = run([path.join(pkg, 'vitest.mjs'), 'related', '--run', 'source.js', '--maxWorkers=1', '--reporter=verbose']);
  assert.equal(execution.status, 0, execution.stderr + execution.stdout);
  for (const f of selected) assert.ok((execution.stdout + execution.stderr).includes(f), f + execution.stdout + execution.stderr);
  assert.match(execution.stdout, /Test Files\s+5 passed/);
  const details = Object.fromEntries(selected.slice(0, 2).map(file => [file, {file, tests:1, lines:[` ✓ ${file} (1 test)`]}]));
  const planFor = (opts = {}) => buildPartialTestResumePlanWithReason({command, allTestFiles:selected, priorPassedDetails:details, ...opts}).plan;
  const plan = planFor();
  assert.equal(plan.remainingFiles.length, 3);
  const resumed = run([path.join(pkg, 'vitest.mjs'), ...Array.from(plan.resumedCommand.matchAll(/"([^"]*)"|(\S+)/g), m => m[1] ?? m[2]).slice(1), '--maxWorkers=1', '--reporter=verbose']);
  assert.equal(resumed.status, 0, resumed.stderr + resumed.stdout);
  assert.match(resumed.stdout, /Test Files\s+3 passed/);
  for (const f of selected.slice(0,2)) assert.ok(!resumed.stdout.includes(f));
  assert.equal(mergeResumedTestLog(resumed.stdout, details).files.total, 5);
  const liveLog = path.join(root, 'gate.log');
  fs.writeFileSync(liveLog, ' ✓ tests/t3.test.js (1 test)\n');
  fs.writeFileSync(`${liveLog}.resume.json`, JSON.stringify({skipped:2,total:5,command}));
  const model = buildReportModel({state:{phase:'implementing',step:'gate',phaseIndex:0,attempt:1}, runs:[], phases:[{number:1,name:'Phase 1',done:false,tasks:[{text:'T1'}]}],policy:{},events:[{type:'gate_start',phase:1,command,relatedGate:{fileCount:1,files:['source.js']},at:'2026-12-28T10:00:00Z'}],gateLog:fs.readFileSync(liveLog,'utf8'),gateLogFile:liveLog,now:'2026-12-28T10:05:00Z'});
  assert.match(renderCurrentRun(model), /3\/~5 test files/);
  assert.equal(planFor({allTestFiles:[...selected, selected[0]]}), null);
  assert.equal(planFor({allTestFiles:[]}), null);
  assert.equal(planFor({priorPassedDetails:Object.fromEntries(selected.map(file=>[file,{}]))}), null);
  assert.equal(planFor({priorPassedDetails:{'missing.test.js':{}}}), null);
  assert.equal(planFor({allTestFiles:['tests/a[1].test.js','tests/b.test.js'],priorPassedDetails:{'tests/a[1].test.js':{}}}), null);
  assert.equal(planFor({command:command + ' ' + 'x'.repeat(7000)}), null);
  assert.equal(planFor({command:command + ' --unknown'}), null);
  const carried = run([script, '--run', 'source.js', 'tests/t6.test.js', '--exclude', 'tests/t5.test.js']);
  const carriedFiles = parseListedTestFiles(carried.stdout, root, {preserveDuplicates:true});
  assert.equal(carried.status, 0, carried.stdout);
  assert.equal(carriedFiles.length, 5);
  assert.ok(carriedFiles.includes('tests/t6.test.js'));
  assert.ok(!carriedFiles.includes('tests/t5.test.js'));
  fs.writeFileSync(path.join(root, 'vitest.config.js'), "export default {test:{projects:[{test:{name:'one',include:['tests/t1.test.js']}},{test:{name:'two',include:['tests/t1.test.js']}}]}};");
  const projects = run([script, '--run', '--config', 'vitest.config.js', 'source.js']);
  const projectFiles = parseListedTestFiles(projects.stdout, root, {preserveDuplicates:true});
  assert.equal(projects.status, 0, projects.stdout);
  assert.deepEqual(projectFiles, ['tests/t1.test.js', 'tests/t1.test.js']);
  assert.equal(planFor({command:command + ' --config vitest.config.js',allTestFiles:projectFiles,priorPassedDetails:{'tests/t1.test.js':{}}}), null);
  console.log('PASS actual Vitest related lister, execution, resume and safety guards');
} finally { fs.rmSync(root, {recursive:true, force:true}); }

// Exercise both real orchestrator loops with a controlled, interruptible gate.
const FILES = Array.from({ length: 20 }, (_, i) => `src/f${String(i + 1).padStart(2, "0")}.ts`);
function agentScript(loop) {
  const planner = loop === "standalone"
    ? `  planner)
    MDIR=$(ls -d .autopilot/missions/* 2>/dev/null | head -n 1 || true)
    if [ -z "$MDIR" ]; then MDIR=".autopilot/missions/001-sr-sa"; fi
    mkdir -p "$MDIR"
    printf '# Plan\\n\\nStandalone selected-ratio e2e.\\n' > "$MDIR/PLAN.md"
    printf '## Phase 1: Impl\\n\\n- [ ] T1.1 Create the twenty source files — files: ${FILES.join(", ")}, src/f01.ts ; accept: files exist ; verify: true\\n' > "$MDIR/TASKS.md"
    printf 'planner ok\\n'
    ;;`
    : `  planner)
    STEP=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Planning phase: \\(.*\\)\\.$/\\1/p' | head -n 1)
    mkdir -p .specify specs/001-sr-sk
    case "$STEP" in
      specify)
        printf '{"feature_directory":"specs/001-sr-sk"}' > .specify/feature.json
        printf '# Spec\\n\\nSelected ratio speckit.\\n' > specs/001-sr-sk/spec.md
        ;;
      plan)
        printf '# Plan\\n\\nSelected ratio speckit plan.\\n' > specs/001-sr-sk/plan.md
        ;;
      tasks)
        printf '## Phase 1: Setup\\n\\n- [ ] Create src/p1.ts\\n\\n## Phase 2: Feature\\n\\n- [ ] Create the twenty source files ${FILES.join(" ")}\\n' > specs/001-sr-sk/tasks.md
        ;;
    esac
    printf 'planner ok\\n'
    ;;`;
  const phase1 = loop === "speckit"
    ? `    if printf '%s\\n' "$PROMPT" | grep -q 'Create src/p1.ts'; then
      printf 'export const p1 = 1;\\n' > src/p1.ts
      printf 'implementer ok\\nAUTOPILOT_TASK_RESULT={"summary":"ok","taskLocalCheck":{"command":"true","status":"passed","exitCode":0,"summary":"ok"}}\\n'
      exit 0
    fi
`
    : "";
  return `#!/bin/sh
set -eu
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
SC=.autopilot/scenario.json
knob() { node -e 'const s=JSON.parse(require("fs").readFileSync(".autopilot/scenario.json","utf8"));const v=s[process.argv[1]];process.stdout.write(v===undefined?"":String(v))' "$1"; }
bump() { N=$(cat ".autopilot/$1" 2>/dev/null || echo 0); N=$((N+1)); echo "$N" > ".autopilot/$1"; echo "$N"; }
case "$ROLE" in
${planner}
  plan_reviewer|code_reviewer)
    PREV=$(printf '%s\\n' "$PROMPT" | node -e 'const t=require("fs").readFileSync(0,"utf8");const i=t.indexOf("Previous findings from all earlier review rounds");const out=[];if(i>=0){for(const l of t.slice(i).split("\\n")){const m=/^\\d+\\. (.*)$/.exec(l);if(m)out.push({finding:m[1],status:"fixed"});}}console.log(JSON.stringify(out))')
    printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[],"previous":%s}\\n' "$PREV"
    ;;
  verifier)
    N=$(( $(grep -l '"role": *"verifier"' .autopilot/missions/*/runs/*/result.json 2>/dev/null | wc -l) + 1 ))
    DENY=$(knob denyRuns)
    PREV=$(printf '%s\\n' "$PROMPT" | node -e 'const t=require("fs").readFileSync(0,"utf8");const i=t.indexOf("Previous findings from all earlier review rounds");const out=[];if(i>=0){for(const l of t.slice(i).split("\\n")){const m=/^\\d+\\. (.*)$/.exec(l);if(m)out.push({finding:m[1],status:"fixed"});}}console.log(JSON.stringify(out))')
    # The verifier is read-only: the test itself drops .autopilot/hung-once after killing the run.
    if [ "$N" = "$(knob hangRun)" ] && [ ! -f .autopilot/hung-once ]; then
      sleep 120
    fi
    case ",$DENY," in *",$N,"*) DENYNOW=1 ;; *) DENYNOW=0 ;; esac
    if [ "$DENYNOW" = "1" ]; then
      printf 'AUTOPILOT_REVIEW={"decision":"FAIL","findings":[{"tasks":["T1.1"],"location":"src/f01.ts","problem":"DENYMARK src/f01.ts is incomplete.","correction":"Complete src/f01.ts."}],"previous":%s}\\n' "$PREV"
    else
      printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[],"previous":%s}\\n' "$PREV"
    fi
    ;;
  implementer)
    mkdir -p src tests .autopilot
${phase1}    N=$(bump impl-count)
    if [ "$N" = "1" ]; then
      for i in $(seq -w 1 20); do printf "export const f$i = $i;\\n" > "src/f$i.ts"; done
      if [ "$(knob red)" = "true" ]; then touch .autopilot/red; fi
    else
      case "$(knob retry)" in
        changed) printf 'export const f01 = 1001; // DENYMARK fixed\\n' > src/f01.ts ;;
        identical) : ;;
        fix) touch .autopilot/test-fixed; printf 'export const f02 = 2002; // fixed\\n' > src/f02.ts ;;
      esac
    fi
    printf 'implementer ok\\nAUTOPILOT_TASK_RESULT={"summary":"ok","taskLocalCheck":{"command":"true","status":"passed","exitCode":0,"summary":"ok"}}\\n'
    ;;
  *)
    printf 'ok\\n'
    ;;
esac
`;
}


const gateStub = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const related = args[0] === 'related';
const files = Array.from({length: related ? 5 : 50}, (_, i) => 'tests/t' + (i + 1) + '.test.js');
const excluded = args.flatMap((a, i) => a === '--exclude' ? [args[i + 1]] : []);
const selected = files.filter(f => !excluded.includes(f));
fs.appendFileSync('.autopilot/calls.jsonl', JSON.stringify({related, args, selected}) + '\\n');
if (related && !fs.existsSync('.autopilot/interrupted')) {
  for (const f of selected.slice(0, 2)) console.log(' ✓ ' + f + ' (1 test)');
  fs.writeFileSync('.autopilot/interrupted', 'yes');
  setInterval(() => {}, 1000);
} else {
  for (const f of selected) console.log(' ✓ ' + f + ' (1 test)');
  if (related) {
    fs.writeFileSync('.autopilot/resumed', 'yes');
    const timer = setInterval(() => {
      if (fs.existsSync('.autopilot/release')) { clearInterval(timer); finish(); }
    }, 100);
  } else finish();
}
function finish() {
  console.log(' Test Files  ' + selected.length + ' passed (' + selected.length + ')');
  console.log(' Tests  ' + selected.length + ' passed (' + selected.length + ')');
}
`;

async function waitFor(predicate, timeout = 120000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for fixture state');
}

for (const loop of ['standalone', 'speckit']) {
  const repo = makeFixtureRepo(`related-resume-${loop}`);
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-related-agent-'));
  try {
    if (loop === 'speckit') makeSpecKitWorkflowOnly(repo);
    fs.writeFileSync(path.join(repo, 'package.json'), '{"type":"module"}');
    fs.mkdirSync(path.join(repo, 'node_modules', '.bin'), {recursive:true});
    fs.symlinkSync(pkg, path.join(repo, 'node_modules', 'vitest'), 'dir');
    fs.writeFileSync(path.join(repo, 'node_modules', '.bin', 'vitest'), gateStub, {mode:0o755});
    fs.mkdirSync(path.join(repo, 'tests'));
    for (let i = 1; i <= 50; i++) {
      fs.writeFileSync(path.join(repo, `tests/t${i}.test.js`), `${i <= 5 ? 'import "../src/f01.ts";\n' : ''}import {test} from 'vitest'; test('case',()=>{});\n`);
    }
    // The tests are present at the anchor; the implementer changes their source.
    fixtureGit(['add', '-A'], {cwd:repo});
    fixtureGit(['commit', '-q', '-m', 'fixture tests'], {cwd:repo});
    writeConfig(repo, {planningFramework:loop, gatesCommands:['./node_modules/.bin/vitest run'], networkIsolation:false, baselineCheck:loop === 'standalone'});
    const cfgPath = path.join(repo, '.autopilot/config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.gates.retry_gate = 'related';
    cfg.workflow.finalReview = false;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg));
    fs.writeFileSync(path.join(repo, '.autopilot/scenario.json'), '{}');
    fs.writeFileSync(path.join(bin, 'cursor-agent'), agentScript(loop), {mode:0o755});
    const request = `related resume ${loop}`;
    const first = await runAutopilotUntilMarker(repo, bin, {request, markerFile:path.join(repo, '.autopilot/interrupted'), timeoutMs:180000});
    assert.ok(first.markerObserved && first.killed, JSON.stringify(first));
    const missions = path.join(repo, '.autopilot/missions');
    const mission = path.join(missions, fs.readdirSync(missions)[0]);
    const record = JSON.parse(fs.readFileSync(path.join(mission, 'gates/gate-resume.json'), 'utf8'));
    const interruptedLog = fs.readFileSync(record.activeCommand.logFile, 'utf8');
    assert.match(interruptedLog, /t1\.test\.js/);
    assert.match(interruptedLog, /t2\.test\.js/);
    const events = () => fs.readFileSync(path.join(mission, 'watch-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(events().some(e => e.type === 'gate_start' && e.relatedGate && !e.fullConfirmation));
    const child = spawn(process.execPath, [fileURLToPath(new URL('./autopilot.mjs', import.meta.url)), 'run', request, '--repo', repo], {cwd:repo, env:{...process.env, PATH:`${bin}:${process.env.PATH}`, AP_WATCH_REFRESH_MIN_MS:'0'}, detached:true, stdio:['ignore','pipe','pipe']});
    let output = '';
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    const done = new Promise(resolve => child.on('close', (code, signal) => resolve({code, signal})));
    try {
      await waitFor(() => fs.existsSync(path.join(repo, '.autopilot/resumed')));
      const calls = fs.readFileSync(path.join(repo, '.autopilot/calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      const relatedCalls = calls.filter(c => c.related);
      assert.equal(relatedCalls.length, 2, JSON.stringify(calls));
      assert.deepEqual(relatedCalls[1].selected, ['tests/t3.test.js','tests/t4.test.js','tests/t5.test.js']);
      const reportPath = path.join(mission, 'WATCH-REPORT.md');
      const report = await waitFor(() => {
        try { const text = fs.readFileSync(reportPath, 'utf8'); return /5\/~5 test files/.test(text) && /includes 2 passed files skipped from the interrupted run/.test(text) ? text : null; } catch { return null; }
      }, 30000);
      assert.match(report, /RELATED GATE.*full confirmation pending/);
      assert.match(report, /5\/~5 test files/);
      const resumedRecord = JSON.parse(fs.readFileSync(path.join(mission, 'gates/gate-resume.json'), 'utf8'));
      const sidecar = JSON.parse(fs.readFileSync(`${resumedRecord.activeCommand.logFile}.resume.json`, 'utf8'));
      assert.equal(sidecar.total, 5);
      assert.equal(sidecar.skipped, 2);
      fs.writeFileSync(path.join(repo, '.autopilot/release'), 'yes');
      const result = await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error('resume timed out')), 180000).unref())]);
      assert.equal(result.code, 0, output);
      const allEvents = events();
      const relatedResults = allEvents.filter(e => e.type === 'gate_result' && e.relatedGate);
      assert.ok(relatedResults.length, JSON.stringify(allEvents));
      const relatedResult = relatedResults.at(-1);
      assert.equal(relatedResult.files.total, 5);
      assert.equal(relatedResult.files.passed, 5);
      const log = fs.readFileSync(relatedResult.results[0].logFile, 'utf8');
      assert.equal(parseVitestGateLog(log).passedFiles.length, 5, log);
      assert.match(log, /Gate resumed: reused 2 previously passed test file/);
      const confirmation = allEvents.find(e => e.type === 'gate_start' && e.fullConfirmation && e.phase === relatedResult.phase && Date.parse(e.at) >= Date.parse(relatedResult.at));
      assert.ok(confirmation, JSON.stringify(allEvents));
      const approved = readObservedEvents(repo).find(e => e.role === 'verifier' && e.decision === 'PASS' && Date.parse(e.startedAt) >= Date.parse(relatedResult.at) && Date.parse(e.finishedAt) <= Date.parse(confirmation.at));
      assert.ok(approved, 'verifier approval must follow the RELATED result and precede FULL CONFIRMATION');
      const completedCalls = fs.readFileSync(path.join(repo, '.autopilot/calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      assert.equal(completedCalls.at(-1).related, false);
      assert.equal(completedCalls.at(-1).selected.length, 50);
      console.log(`PASS ${loop} interrupted RELATED gate resumes 3 of 5 and runs full confirmation`);
    } finally {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      await done;
    }
  } finally { cleanup(repo, bin); }
}
