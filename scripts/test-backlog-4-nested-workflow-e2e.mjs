#!/usr/bin/env node
// Complete Vitest JSON inventory through the actual standalone and SpecKit loops.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {makeFixtureRepo,makeFixtureBin,makeSpecKitPhaseFixture,setScenario,writeConfig,runAutopilot,readObservedEvents,cleanup} from './test-fixtures/workflow-order-harness.mjs';

try {
  for (const framework of ['standalone','speckit']) for (const ownership of ['owned','unowned']) {
    const repo=makeFixtureRepo(`nested-json-${framework}-${ownership}`), bin=makeFixtureBin(`nested-json-${framework}-${ownership}`);
    if (ownership==='unowned') fs.writeFileSync(path.join(repo,'feature.test.mjs'),'pre-existing test\n');
    if (framework==='speckit') makeSpecKitPhaseFixture(repo);
    let adapter=fs.readFileSync(path.join(bin,'cursor-agent'),'utf8');
    // Reuse the established three-task fixture and its per-task implementer.
    for (let i=0; i<2; i++) {
      const needle='elif [ "$SCENARIO" = "carry_forward_tagged"';
      const offset=i===0 ? 0 : adapter.indexOf('TASK-20: two tasks in the reviewed phase — see the twin');
      const at=adapter.indexOf(needle,offset);
      assert.ok(at>=0);
      adapter=adapter.slice(0,at)+adapter.slice(at).replace(needle,'elif [ "$SCENARIO" = "nested_json_gate" ] || [ "$SCENARIO" = "carry_forward_tagged"');
    }
    const branch='    if [ "$SCENARIO" = "finding_task_locality" ]; then\n      # TASK-20: the first Implementer call';
    assert.ok(adapter.includes(branch));
    adapter=adapter.replace(branch, `    if [ "$SCENARIO" = "nested_json_gate" ]; then
      TID=$(printf '%s\\n' "$PROMPT" | sed -n 's/^currentTaskId: //p' | head -n 1)
      ORD=$(printf '%s' "$TID" | sed -n 's/.*:T\\([0-9][0-9]*\\):.*/\\1/p')
      mkdir -p output .autopilot
      ${ownership === 'owned' ? '[ "$ORD" = 0 ] && printf "fixture test\\n" > feature.test.mjs' : ':'}
      printf 'task run\\n' >> "output/task-\${ORD:-scoped}.txt"
      printf '%s\\n' "\${ORD:-scoped}" >> .autopilot/impl-runs.log
      emit_task_result
      exit 0
    fi
${branch}`);
    const verifier='    elif [ "$SCENARIO" = "red_gate_isolated" ]; then';
    assert.ok(adapter.includes(verifier));
    adapter=adapter.replace(verifier,`    elif [ "$SCENARIO" = "nested_json_gate" ]; then
      if printf '%s\\n' "$PROMPT" | grep -q 'Gate failures (already recorded as findings'; then
        printf 'AUTOPILOT_REVIEW={"decision":"FAIL","findings":[]}\\n'
      else
        review_output PASS ""
      fi
${verifier}`);
    fs.writeFileSync(path.join(bin,'cursor-agent'),adapter);
    fs.writeFileSync(path.join(bin,'vitest'),`#!${process.execPath}
const fs=require('node:fs');
const p=process.argv.find(x=>x.startsWith('--outputFile.json='))?.split('=').slice(1).join('=');
const count=fs.existsSync('.autopilot/impl-runs.log')?fs.readFileSync('.autopilot/impl-runs.log','utf8').trim().split('\\n').length:0;
const fail=fs.existsSync('output/task-0.txt') && count<=3;
const assertionResults=Array.from({length:25},(_,i)=>({status:fail&&i===0?'failed':'passed',fullName:'suite test '+i,failureMessages:fail&&i===0?['assertion failed']:[]}));
if(p)fs.writeFileSync(p,JSON.stringify({testResults:[{name:process.cwd()+'/feature.test.mjs',status:fail?'failed':'passed',assertionResults}],numFailedTestSuites:fail?2:0,numFailedTests:fail?1:0,numTotalTestSuites:8,numTotalTests:25,success:!fail}));
console.log(fail?' FAIL  feature.test.mjs > suite > test 0\\nAssertionError: assertion failed\\nTest Files  1 failed (1)\\nTests  1 failed | 24 passed (25)':'Test Files  1 passed (1)\\nTests  25 passed (25)');
process.exit(fail?1:0);
`,{mode:0o755});
    writeConfig(repo,{planningFramework:framework,gatesCommands:['vitest run'],baselineCheck:false,networkIsolation:false});
    setScenario(repo,'nested_json_gate');
    const run=runAutopilot(repo,bin,{request:'implement the fixture task',timeoutMs:90000});
    if (run.status!==0) {
      const mroot=path.join(repo,'.autopilot','missions');
      if (fs.existsSync(mroot)) {
        const name=fs.readdirSync(mroot).sort().at(-1);
        const dir=name && path.join(mroot,name);
        for (const file of [dir && path.join(dir,'WATCH-REPORT.md'),dir && path.join(dir,'orchestrator.log')]) {
          if (file && fs.existsSync(file)) console.error(`${file}:\n${fs.readFileSync(file,'utf8').slice(-5000)}`);
        }
      }
    }
    assert.equal(run.status,0,`${framework}: timedOut=${run.timedOut} ${run.stdout.slice(-4000)} ${run.stderr.slice(-1000)}`);
    const impl=readObservedEvents(repo).filter(e=>e.role==='implementer');
    if (impl.length!==4) console.error(`implementer ordinals: ${fs.readFileSync(path.join(repo,'.autopilot','impl-runs.log'),'utf8')}`);
    assert.equal(impl.length,4,`${framework}/${ownership}: expected three initial tasks and one scoped repair, got ${impl.length}`);
    const logs=fs.readFileSync(path.join(repo,'.autopilot','impl-runs.log'),'utf8').trim().split('\n');
    assert.equal(logs.length,4,`${framework}/${ownership}: ${logs}`);
    if (ownership==='unowned') assert.equal(logs[3],'scoped',`${framework}: unowned failure must use scoped repair: ${logs}`);
    const missions=path.join(repo,'.autopilot','missions');
    const mission=path.join(missions,fs.readdirSync(missions).sort().at(-1));
    const artifacts=fs.readdirSync(path.join(mission,'logs')).filter(f=>/^gate-result-.*\.json$/.test(f));
    assert.ok(artifacts.some(f=>{const data=JSON.parse(fs.readFileSync(path.join(mission,'logs',f)));return data.numTotalTestSuites===8&&data.numFailedTestSuites===2&&data.testResults.length===1;}),`${framework}: missing nested failure artifact`);
    console.log(`PASS ${framework}/${ownership}: nested JSON failure scoped to one repair`);
  }
} finally { cleanup(); }
