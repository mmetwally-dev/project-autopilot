import assert from 'node:assert/strict';
import { buildQuickRecheckChunks } from './quick-recheck-chunks.mjs';
import { deriveTestResumeRunner, buildPartialTestResumePlanWithReason } from './gate-resume.mjs';
import { withAutopilotExclude } from './gate-autopilot-exclude.mjs';

const files = Array.from({length: 100}, (_, i) => `tests/${String(i).padStart(3, '0')}-${'x'.repeat(100)}.test.ts`);
const chunks = buildQuickRecheckChunks('npx vitest run {files}', files, withAutopilotExclude);
assert.ok(chunks.length > 1);
assert.deepEqual(chunks.flatMap(c => c.files), [...files].sort());
assert.deepEqual(chunks, buildQuickRecheckChunks('npx vitest run {files}', [...files].reverse(), withAutopilotExclude));
assert.ok(chunks.every(c => Buffer.byteLength(withAutopilotExclude(c.command)) <= 7000));
assert.equal(buildQuickRecheckChunks('npx vitest run {files}', [...files, 'bad;path']), null);
assert.equal(buildQuickRecheckChunks('npx vitest run {files}', ['a'.repeat(7001)]), null);
const cmd = 'npx vitest related --run --reporter=default --reporter=json --outputFile.json=/tmp/report.json src/foo.ts';
const runner = deriveTestResumeRunner(cmd);
assert.equal(runner?.related, true);
assert.doesNotMatch(runner.listCommand, /reporter|outputFile/);
const {plan} = buildPartialTestResumePlanWithReason({command: cmd, priorPassedDetails: {'tests/a.test.ts': {tests: 1}}, allTestFiles: ['tests/a.test.ts', 'tests/b.test.ts']});
assert.match(plan.resumedCommand, /vitest related/);
assert.match(plan.resumedCommand, /--exclude "tests\/a.test.ts"/);
assert.match(plan.resumedCommand, /--outputFile\.json=\/tmp\/report.json/);
const run = deriveTestResumeRunner('npx vitest run --reporter=default --reporter=json --outputFile.json=/tmp/report.json');
assert.ok(run);
assert.doesNotMatch(run.listCommand, /reporter|outputFile/);
console.log('Part 1 chunking and resume flag checks passed');

import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectGateArtifactCommand, readGateArtifact } from './gate-artifact.mjs';
import { classifyRedGate } from './red-gate-classifier.mjs';
import { preflightGateArtifacts } from './fast-gate.mjs';
import { runGateQuickRecheckForTests } from './autopilot.mjs';

for (const file of ['tests/bad;file.test.ts', `tests/${'a'.repeat(7001)}.test.ts`]) {
  const failedGate = {failedCommands:['npx vitest run'],failures:[{file}],signature:'original'};
  const state = {failedGate:structuredClone(failedGate)};
  const result = await runGateQuickRecheckForTests({c:{gates:{}},s:state,failedGate});
  assert.equal(result.skipped, true);
  assert.equal(result.ok, false);
  assert.match(result.reason, /safe/);
  assert.deepEqual(state.failedGate, failedGate);
}

const tmp = mkdtempSync(path.join(os.tmpdir(), 'gate-artifact-'));
try {
  const a = inspectGateArtifactCommand('npx vitest run', tmp);
  const b = inspectGateArtifactCommand('npx vitest run --reporter=verbose', tmp);
  assert.ok(a.supported && b.supported);
  assert.match(a.command, /--reporter=default --reporter=json/);
  assert.doesNotMatch(b.command, /--reporter=default/);
  assert.notEqual(a.artifactPath, b.artifactPath);
  assert.equal(path.dirname(a.artifactPath), path.join(tmp, 'logs'));
  for (const cmd of ['npx vitest run --reporter=json', 'npx vitest run --outputFile=x', 'npm test']) assert.equal(inspectGateArtifactCommand(cmd, tmp).supported, false);
  assert.equal(preflightGateArtifacts({gates:{full_confirmation_cadence:'risk_or_final',commands:['npm test']}}).ok, false);
  mkdirSync(path.dirname(a.artifactPath), {recursive:true});
  const suites = Array.from({length:24}, (_, i) => ({name:`tests/f${i}.test.ts`,status:'failed',assertionResults:Array.from({length:i < 21 ? 4 : 3}, (_, j) => ({status:'failed',fullName:`test ${j}`,failureMessages:['stack']}))}));
  const passedSuites = Array.from({length:76}, (_, i) => ({name:`tests/p${i}.test.ts`,status:'passed',assertionResults:Array.from({length:i < 71 ? 12 : 11}, () => ({status:'passed'}))}));
  const report = {testResults:[...suites,...passedSuites],numFailedTestSuites:24,numFailedTests:93,numTotalTestSuites:100,numTotalTests:1000,success:false};
  const log = `${suites.slice(0,19).map(s=>` ❯ ${s.name} (4 tests | 4 failed)`).join('\n')}\nTest Files  24 failed | 76 passed (100)\nTests  93 failed | 907 passed (1000)\n`;
  writeFileSync(a.artifactPath, JSON.stringify(report));
  const inventory = readGateArtifact({artifactPath:a.artifactPath,command:'npx vitest run',logText:log});
  assert.equal(inventory.inventoryComplete, true);
  assert.equal(inventory.failures.length, 24);
  const duplicate = {...report,testResults:[...report.testResults]};
  duplicate.testResults[1] = {...duplicate.testResults[0], name:'tests/./f0.test.ts'};
  writeFileSync(b.artifactPath, JSON.stringify(duplicate));
  assert.match(readGateArtifact({artifactPath:b.artifactPath,logText:log}).inventoryReason, /duplicate/);
  writeFileSync(b.artifactPath, JSON.stringify({...report,testResults:report.testResults.slice(1)}));
  assert.match(readGateArtifact({artifactPath:b.artifactPath,logText:log}).inventoryReason, /disagree/);
  // Vitest reports nested describe suites in suite totals, but one result per file.
  const nested = {testResults:[{name:'tests/nested.test.ts',status:'failed',assertionResults:Array.from({length:25},(_, i)=>({status:i===0?'failed':'passed',fullName:`suite test ${i}`,failureMessages:i===0?['assertion']:[]}))}],numFailedTestSuites:2,numFailedTests:1,numTotalTestSuites:8,numTotalTests:25,success:false};
  const nestedLog = 'Test Files  1 failed (1)\nTests  1 failed | 24 passed (25)\n';
  writeFileSync(b.artifactPath, JSON.stringify(nested));
  const nestedInventory = readGateArtifact({artifactPath:b.artifactPath,command:'npx vitest run',logText:nestedLog});
  assert.equal(nestedInventory.inventoryComplete,true,nestedInventory.inventoryReason);
  assert.deepEqual(nestedInventory.totals,{failedFiles:1,failedTests:1,totalFiles:1,totalTests:25,success:false});
  const nestedClass = classifyRedGate({gate:{ok:false,results:[{command:'npx vitest run',ok:false,inventory:nestedInventory}]},logText:nestedLog});
  assert.equal(nestedClass.inventoryComplete,true);
  assert.equal(nestedClass.failures.length,1);
  // ANSI-colored Vitest summary lines (Backlog #5).
  const ansiLog = '\x1b[2m Test Files \x1b[22m \x1b[1m\x1b[31m1 failed\x1b[39m\x1b[22m\x1b[90m (1)\x1b[39m\n\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[31m1 failed\x1b[39m\x1b[22m\x1b[2m | \x1b[22m\x1b[1m\x1b[32m24 passed\x1b[39m\x1b[22m\x1b[90m (25)\x1b[39m';
  const ansiInventory = readGateArtifact({artifactPath:b.artifactPath,command:'npx vitest run',logText:ansiLog});
  assert.equal(ansiInventory.inventoryComplete,true,ansiInventory.inventoryReason);
  assert.equal(ansiInventory.inventoryReason,null);
  writeFileSync(b.artifactPath, JSON.stringify({...nested,testResults:[]}));
  assert.equal(readGateArtifact({artifactPath:b.artifactPath,logText:nestedLog}).inventoryComplete,false);
  const classified = classifyRedGate({gate:{ok:false,results:[{command:'npx vitest run',ok:false,inventory}]},logText:log});
  assert.equal(classified.failures.length, 24);
  assert.deepEqual(buildQuickRecheckChunks('npx vitest run {files}', classified.failures.map(f=>f.file), withAutopilotExclude).flatMap(c=>c.files).sort(), suites.map(s=>s.name).sort());
  rmSync(b.artifactPath);
  assert.equal(readGateArtifact({artifactPath:b.artifactPath,logText:log}).inventoryReason, 'artifact missing');
  writeFileSync(b.artifactPath, '{');
  assert.match(readGateArtifact({artifactPath:b.artifactPath,logText:log}).inventoryReason, /corrupt/);
  report.numFailedTests = 92;
  writeFileSync(b.artifactPath, JSON.stringify(report));
  assert.match(readGateArtifact({artifactPath:b.artifactPath,logText:log}).inventoryReason, /disagree/);
} finally { rmSync(tmp, {recursive:true,force:true}); }
console.log('Part 1 artifact inspection and reconciliation checks passed');

import { mergeResumedGateInventory } from './gate-artifact.mjs';
import { collectPriorPassedForCommand } from './gate-resume.mjs';
import { buildReportModel, renderReport } from './watch-report.mjs';

const dir = mkdtempSync(path.join(os.tmpdir(), 'gate-resumed-'));
try {
  mkdirSync(path.join(dir, 'logs'));
  const makeChunk = (names, failed) => {
    const run = inspectGateArtifactCommand('npx vitest run', dir);
    const testResults = names.map(name => ({name, status:failed.includes(name)?'failed':'passed', assertionResults:[{status:failed.includes(name)?'failed':'passed',fullName:`check ${name}`,failureMessages:['failure']}]}));
    writeFileSync(run.artifactPath, JSON.stringify({testResults,numFailedTestSuites:failed.length,numFailedTests:failed.length,numTotalTestSuites:names.length,numTotalTests:names.length,success:failed.length===0}));
    const log = `Test Files  ${failed.length} failed | ${names.length-failed.length} passed (${names.length})\nTests  ${failed.length} failed | ${names.length-failed.length} passed (${names.length})\n`;
    return readGateArtifact({artifactPath:run.artifactPath,command:'npx vitest run',logText:log});
  };
  const prior=makeChunk(['tests/a.test.ts','tests/b.test.ts'],['tests/a.test.ts']);
  const resumed=makeChunk(['tests/c.test.ts'],['tests/c.test.ts']);
  const merged=mergeResumedGateInventory({prior,resumed,expectedFiles:['tests/a.test.ts','tests/b.test.ts','tests/c.test.ts']});
  assert.equal(merged.inventoryComplete,true,merged.inventoryReason);
  assert.deepEqual(merged.failures.map(f=>f.file),['tests/a.test.ts','tests/c.test.ts']);
  assert.deepEqual(merged.totals,{failedFiles:2,failedTests:2,totalFiles:3,totalTests:3,success:false});
  assert.equal(new Set(merged.artifactPaths).size,2);
  assert.ok(merged.artifactPaths.every(p=>path.dirname(p)===path.join(dir,'logs')));
  const logFile=path.join(dir,'interrupted.log');
  writeFileSync(logFile,' ❯ tests/lost.test.ts (1 test | 1 failed)\n ✓ tests/b.test.ts (1 test)\n');
  const evidence=collectPriorPassedForCommand({activeCommand:{index:0,command:'npx vitest run',logFile}},0,'npx vitest run');
  assert.deepEqual(evidence.failedFiles,['tests/lost.test.ts']);
  const missing=readGateArtifact({artifactPath:path.join(dir,'logs','missing.json'),logText:''});
  const incomplete=mergeResumedGateInventory({prior:missing,resumed,priorFailedFiles:evidence.failedFiles});
  assert.equal(incomplete.inventoryComplete,false);
  assert.match(incomplete.inventoryReason,/artifact missing/);
  assert.deepEqual(incomplete.failures.map(f=>f.file).sort(),['tests/c.test.ts','tests/lost.test.ts']);
  const cls=classifyRedGate({gate:{ok:false,results:[{command:'npx vitest run',ok:false,inventory:incomplete}]},logText:''});
  assert.ok(cls.failures.some(f=>f.file==='tests/lost.test.ts'));

  assert.match(preflightGateArtifacts({gates:{full_confirmation_cadence:'risk_or_final',commands:['npx vitest run --reporter=json']}}).reason,/conflicting reporter/);
  const many=Array.from({length:180},(_,i)=>`tests/${String(i).padStart(3,'0')}-${'x'.repeat(100)}.test.ts`);
  const quick=buildQuickRecheckChunks('npx vitest run {files}',many,withAutopilotExclude);
  assert.ok(quick.length>=3 && quick.every(c=>Buffer.byteLength(withAutopilotExclude(c.command))<=7000));
  const results=quick.map((chunk,i)=>({command:chunk.command,ok:i===0,inventory:makeChunk(chunk.files,i===0?[]:chunk.files.filter((_,n)=>n%2===0))}));
  const quickCls=classifyRedGate({gate:{ok:false,results}});
  const expected=results.filter(r=>!r.ok).flatMap(r=>r.inventory.failures.map(f=>f.file)).sort();
  assert.deepEqual(quickCls.failures.map(f=>f.file).sort(),expected);
  assert.equal(quickCls.checkCount,expected.length);

  const reportInventory={artifactPath:path.join(dir,'logs','full.json'),totals:{failedFiles:24,failedTests:93},inventoryComplete:true};
  const at='2026-12-27T10:02:00.000Z';
  const events=[{type:'gate_start',phase:1,commands:['npx vitest run'],at},{type:'gate_result',phase:1,ok:false,commands:['npx vitest run'],results:[{command:'npx vitest run',ok:false,inventory:reportInventory}],at}];
  const model=buildReportModel({state:{mission:'test',phase:'implementing',phaseIndex:0,attempt:1},runs:[{id:'01-impl',dirName:'01-impl',role:'implementer',phase:'1',attempt:'1',taskRef:'T1.1',status:'completed',started_at:at,finished_at:at}],events,phases:[{number:1,name:'Phase 1',done:false,tasks:[{text:'T1.1 Test',done:false}]}],policy:{},now:at});
  const report=renderReport(model,{stamp:at});
  assert.match(report,/24 failed files \/ 93 failed tests/);
  assert.match(report,/\[logs\/full\.json\]\(logs\/full\.json\)/);
  assert.ok(report.length<20000);
} finally { rmSync(dir,{recursive:true,force:true}); }
console.log('Part 1 resumed inventory, re-check, preflight and report checks passed');
