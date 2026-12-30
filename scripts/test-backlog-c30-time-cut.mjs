import assert from 'node:assert/strict';
import {spawnRelayChild} from './subprocess-relay.mjs';
import {agyTimeoutArgs, timeBudgetReminder, lastTimeCutCommand, timeCutSection, timeCutInstruction, isTimeCut, classifyTimeCutContinuation} from './time-cut.mjs';
import {prepareFixFindingBatch, completeFixFindingBatch, resetFixFindingBatch} from './finding-batches.mjs';
import {recordInfrastructureRetryStall, infrastructureRetryStallMessage} from './infrastructure-retry-stall.mjs';
import {DEFAULTS} from './config-layout.mjs';
import {validateNewConfig} from './config-validation.mjs';

assert.deepEqual(agyTimeoutArgs(['--print-timeout', '45m0s'], 90 * 60000), ['--print-timeout', '90m0s']);
assert.deepEqual(agyTimeoutArgs([], 90500), ['--print-timeout', '1m31s']);
assert.match(timeBudgetReminder(45 * 60000), /45 minutes.*minute 40/);
const events = [{step_update:{step_type:'tool',state:'ACTIVE',tool_info:{parameters:{CommandLine:'npx playwright test all.spec.ts'}}}}];
const command = lastTimeCutCommand(events);
assert.equal(command, 'npx playwright test all.spec.ts');
const note = timeCutSection({elapsedMs:2700000,command,files:['app.js']});
assert.match(note, /Minutes run: 45\.0/);
assert.match(note, /Changed files: app\.js/);
assert.match(timeCutInstruction(note), /Do not re-run that command whole/);
assert.equal(isTimeCut({adapter:'antigravity',elapsedMs:2700000,limitMs:2700000,failed:true}), true);
assert.equal(isTimeCut({adapter:'antigravity',elapsedMs:1000,limitMs:2700000,failed:true}), false);
assert.equal(isTimeCut({timedOut:true,limitMs:100,hasResult:true}), false);
assert.equal(isTimeCut({timedOut:true,limitMs:100,policyViolation:true}), false);
assert.equal(isTimeCut({timedOut:true,limitMs:0}), false);
assert.equal(isTimeCut({timedOut:true}), false);
const child = await spawnRelayChild({binary:process.execPath,args:['-e','setTimeout(()=>{}, 5000)'],cwd:process.cwd(),env:process.env,timeoutMs:100});
assert.equal(child.timedOut,true);
assert.equal(isTimeCut({timedOut:child.timedOut,limitMs:100}),true);

// Real deadline -> structured-output failure becomes a continuation, the note
// records the cut, and the next brief carries the command-specific override.
const cutResult = {status:'failed',failure:{class:'STRUCTURED_OUTPUT_MISSING'}};
const capped = classifyTimeCutContinuation(cutResult,{timedOut:child.timedOut,elapsedMs:2700000,limitMs:2700000,failed:true});
assert.equal(capped.type,'time');
assert.equal(cutResult.failure,null);
assert.equal(cutResult.processStatus,'capped');
const appendedNote = `# Handoff\n\nNext: re-run the whole command\n\n${note}`;
const continuationBrief = `${timeCutInstruction(appendedNote)}\nTASK: continue`;
assert.match(appendedNote,/## Cut by time limit/);
assert.match(continuationBrief,/cut by the time limit while running npx playwright test all\.spec\.ts/);
assert.match(continuationBrief,/Do not re-run that command whole/);
assert.doesNotMatch(JSON.stringify(cutResult),/STRUCTURED_OUTPUT_MISSING/);

// Antigravity near-deadline (!timedOut) with a real classified failure must NOT
// be converted to a time-cut or have result.failure erased.
for (const failureClass of ['RATE_LIMITED', 'AUTH_REQUIRED', 'ACCOUNT_ACCESS_REFUSED', 'PERMISSION_DENIED', 'PROVIDER_ERROR', 'NETWORK_UNAVAILABLE', 'CONFIG_ERROR', 'INVOCATION_MISMATCH']) {
  const realFailureResult = {status: 'failed', failure: {class: failureClass, domain: 'infrastructure', retryable: false}};
  const nearDeadline = classifyTimeCutContinuation(realFailureResult, {
    timedOut: false,
    adapter: 'antigravity',
    elapsedMs: 2699500,
    limitMs: 2700000,
    failed: true,
    failureClass,
  });
  assert.equal(nearDeadline, null, `${failureClass} near deadline without timedOut must not become a time-cut`);
  assert.equal(realFailureResult.failure?.class, failureClass, `${failureClass} must remain intact`);
}
// Generic non-timedOut failures (PROCESS_EXIT_NONZERO / TIMEOUT / STRUCTURED_OUTPUT_MISSING / null) near deadline still time-cut for antigravity.
for (const genericClass of [null, 'TIMEOUT', 'PROCESS_EXIT_NONZERO', 'STRUCTURED_OUTPUT_MISSING']) {
  const genericResult = {status: 'failed', failure: genericClass ? {class: genericClass} : null};
  const cut = classifyTimeCutContinuation(genericResult, {
    timedOut: false,
    adapter: 'antigravity',
    elapsedMs: 2699500,
    limitMs: 2700000,
    failed: true,
  });
  assert.equal(cut?.type, 'time', `${genericClass ?? 'null'} near deadline on antigravity must still time-cut`);
  assert.equal(genericResult.failure, null);
}

// The same batching authority drives standalone and SpecKit: six findings
// for one owner produce two implementer runs (4 + 2), then review may resume.
for (const framework of ['standalone','speckit']) {
  const findings = [
    'src/a.js:1: issue 1','src/a.js:2: issue 2','src/a.js:3: issue 3',
    'src/b.js:1: issue 4','src/b.js:2: issue 5','src/b.js:3: issue 6',
  ];
  const state = {};
  const key = `${framework}:phase-0`;
  resetFixFindingBatch(state,key,findings.length);
  const record = {
    taskIds:['T1'], revision:1,
    entries:findings.map(() => ({source:'declared',taskIds:['T1']})),
    factsByTask:{T1:{summary:'previous',files:['src/a.js'],taskLocalCheck:{status:'passed'}}},
  };
  const runSizes=[];
  let reviewReady=false;
  while (!reviewReady) {
    const context=prepareFixFindingBatch({state,key,findings,record,policy:{max_findings_per_fix_run:4}});
    const batch=context.batch;
    assert.ok(batch.findings.length<=4);
    assert.ok(batch.findings.length>0);
    assert.equal(context.record.entries.length,batch.findings.length);
    runSizes.push(batch.findings.length);
    const checkpoint={runningStage:'implementer',roleProgress:{implementer:{factsByTask:record.factsByTask}}};
    const completed=completeFixFindingBatch({state,key,context,checkpoint,emptyProgress:()=>({implementer:{factsByTask:{}}})});
    reviewReady=!completed.continueImplementation;
  }
  assert.deepEqual(runSizes,[4,2]);
  assert.equal(reviewReady,true);
}

// Two unchanged retries are allowed; the third identical failure stops before
// a third retry. Changing the hand-off note resets the streak.
const retryState={};
const retryFailure={domain:'infrastructure',class:'TIMEOUT'};
assert.equal(recordInfrastructureRetryStall(retryState,{failure:retryFailure,taskKey:'task:T1',note:'same'}).stop,false);
assert.equal(recordInfrastructureRetryStall(retryState,{failure:retryFailure,taskKey:'task:T1',note:'same'}).stop,false);
const stalled=recordInfrastructureRetryStall(retryState,{failure:retryFailure,taskKey:'task:T1',note:'same'});
assert.equal(stalled.stop,true);
assert.equal(stalled.retries,2);
assert.match(infrastructureRetryStallMessage({failure:retryFailure,scope:'task:T1',retries:stalled.retries}),/stopped after 2 identical infrastructure retries with an unchanged hand-off note/);
assert.equal(recordInfrastructureRetryStall(retryState,{failure:retryFailure,taskKey:'task:T1',note:'changed'}).stop,false);

const invalidBatchLimit=structuredClone(DEFAULTS);
invalidBatchLimit.retries.max_findings_per_fix_run=0;
const invalidBatchValidation=validateNewConfig(invalidBatchLimit);
assert.equal(invalidBatchValidation.valid,false);
assert.ok(invalidBatchValidation.errors.some(error=>error.includes('retries.max_findings_per_fix_run')));
assert.equal(validateNewConfig(DEFAULTS).valid,true);

console.log('backlog C30 time-cut, finding-batch, and retry-stall regressions passed');
