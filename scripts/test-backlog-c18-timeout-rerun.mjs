import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gateCommandsRun, runGatesInCwd } from "./autopilot.mjs";
import { formatGateResult } from "./standalone-handoff.mjs";
import { parseVitestGateLog } from "./watch-report.mjs";
import { redGateFindings } from "./verifier-red-gate-override.mjs";
import { createShellGuard } from "./shell-guard.mjs";
import { runGuardedCommand } from "./guarded-command.mjs";
import { timeoutRerunTemplate } from "./gate-timeout-rerun.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-timeout-"));
try {
  const fixture = path.join(tmp, "runner.cjs");
  const calls = path.join(tmp, "calls");
  fs.writeFileSync(fixture, `const fs=require('fs');
const [scenario,file]=process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)},(file||'FULL')+'\\n');
if(file){ process.exit(file==='slow3.test.ts'?1:0); }
if(scenario==='large'){ fs.writeSync(1,'x'.repeat(3 * 1024 * 1024)); process.exit(0); }
const entries=scenario==='pass'?[['slow1.test.ts','Hook timed out in 60000 ms']]:scenario==='mixed'?[['real1.test.ts','expected true to be false'],['real2.test.ts','boom'],['slow1.test.ts','Test timed out in 60000 ms'],['slow2.test.ts','Hook timed out in 60000 ms'],['slow3.test.ts','Hook timed out in 60000 ms']]:[['real1.test.ts','expected true to be false']];
for(const [f] of entries) fs.writeSync(1,' ❯ '+f+' (1 test | 1 failed)\\n');
fs.writeSync(1,' FAIL  '+entries.map(([f,e])=>f+' > case\\n'+(e==='boom'?'TypeError: ':'Error: ')+e).join('\\n FAIL  ')+'\\n');
fs.writeSync(1,' Test Files  '+entries.length+' failed ('+entries.length+')\\n Tests  '+entries.length+' failed ('+entries.length+')\\n');
process.exitCode=1;
`);
  const run = async scenario => {
    fs.writeFileSync(calls, "");
    const command = `node '${fixture}' ${scenario}`;
    const c = {gates:{commands:[command], timeout_rerun_command:`${command} {files}`, network_isolation:false}};
    const result = await gateCommandsRun(c, {}, null, tmp, null);
    return {result, calls:fs.readFileSync(calls,"utf8").trim().split("\n"), c};
  };
  const pass = await run("pass");
  assert.equal(pass.result.ok, true);
  assert.deepEqual(pass.calls, ["FULL", "slow1.test.ts"]);
  assert.match(formatGateResult(pass.result), /slow1\.test\.ts: slow under load \(passed on isolated rerun\)/);
  const mixed = await run("mixed");
  assert.equal(mixed.result.ok, false);
  assert.deepEqual(mixed.calls, ["FULL", "slow1.test.ts", "slow2.test.ts", "slow3.test.ts"]);
  assert.deepEqual(parseVitestGateLog(mixed.result.tail).failureDetails.map(d=>d.file), ["real1.test.ts", "real2.test.ts", "slow3.test.ts"]);
  assert.equal(redGateFindings(mixed.result).length, 3);
  assert.match(formatGateResult(mixed.result), /slow2\.test\.ts: slow under load/);
  assert.doesNotMatch(mixed.result.tail, /FAIL\s+slow[12]\.test/);
  const assertion = await run("assertion");
  assert.equal(assertion.result.ok, false);
  assert.deepEqual(assertion.calls, ["FULL"]);
  const mixedFile = ` ❯ same.test.ts (2 tests | 2 failed)\n FAIL  same.test.ts > timeout\nError: Test timed out in 60000 ms\n FAIL  same.test.ts > assertion\nAssertionError: wrong\n Test Files  1 failed (1)\n Tests  2 failed (2)`;
  assert.deepEqual(parseVitestGateLog(mixedFile).timeoutFiles, []);
  assert.equal(timeoutRerunTemplate("npx vitest run --reporter=default", null), "npx vitest run --reporter=default {files}");
  const exactExcludeCmd = 'npx vitest run --exclude "tests/integration/**" --exclude "tests/unit/patient-duplicates.test.ts"';
  assert.equal(timeoutRerunTemplate(exactExcludeCmd, null), `${exactExcludeCmd} {files}`);
  assert.equal(timeoutRerunTemplate("npx vitest run --exclude 'tests/e2e/**' --reporter dot -t name", null), "npx vitest run --exclude 'tests/e2e/**' --reporter dot -t name {files}");
  assert.equal(timeoutRerunTemplate("npx vitest run | tee out.log", null), null);
  assert.equal(timeoutRerunTemplate("npx vitest run && echo ok", null), null);
  assert.equal(timeoutRerunTemplate("npx vitest run; echo ok", null), null);
  assert.equal(timeoutRerunTemplate("npx vitest run > out.log", null), null);
  assert.equal(timeoutRerunTemplate("npx vitest run tests/unit/foo.test.ts", null), null);
  assert.equal(timeoutRerunTemplate("npm test", null), null);
  assert.equal(timeoutRerunTemplate("npx vitest run", ""), null);
  {
    const logs = [];
    const origLog = console.log;
    console.log = (...args) => logs.push(args.join(" "));
    try {
      await gateCommandsRun({gates:{commands:[`node '${fixture}' pass`], network_isolation:false}}, {}, null, tmp, null);
    } finally {
      console.log = origLog;
    }
    const hintLines = logs.filter(line => line.includes("tests.timeout_rerun_command"));
    assert.equal(hintLines.length, 1);
  }
  fs.writeFileSync(calls, "");
  const guard = createShellGuard(tmp);
  guard.networkIsolationEnabled = false;
  const largeOutput = runGuardedCommand(tmp, `node '${fixture}' large`, process.env, guard, {label:"large-piped-gate", pipe:true});
  assert.equal(largeOutput.status, 0);
  assert.ok(Buffer.byteLength(largeOutput.stdout) > 2 * 1024 * 1024);
  fs.writeFileSync(calls, "");
  const sync = runGatesInCwd(pass.c, tmp, process.env, guard);
  assert.equal(sync.ok, true);
  assert.deepEqual(fs.readFileSync(calls,"utf8").trim().split("\n"), ["FULL", "slow1.test.ts"]);
  console.log("timeout rerun regression tests passed");
} finally { fs.rmSync(tmp, {recursive:true, force:true}); }
