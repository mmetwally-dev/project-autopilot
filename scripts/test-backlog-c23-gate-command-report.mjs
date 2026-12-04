import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gateCommandsRun } from "./autopilot.mjs";
import { formatGateResult } from "./standalone-handoff.mjs";
import { buildReportModel, renderReport, buildGateEntries, gateRow } from "./watch-report.mjs";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-gate-report-"));
try {
  const runner = path.join(tmp, "run.cjs");
  const calls = path.join(tmp, "calls");
  fs.writeFileSync(runner, `const fs=require('fs');
const mode=process.argv[2]; fs.appendFileSync(${JSON.stringify(calls)},mode+'\\n');
if(mode==='vitest') fs.writeSync(1, 'Test Files  754 passed (754)\\nTests  1200 passed (1200)\\n');
if(mode==='type-fail') { fs.writeSync(1, "src/app.ts(5,2): error TS2339: Property 'x' does not exist\\n"); process.exitCode=2; }
if(mode==='first-fail') { fs.writeSync(1, 'Error: first command broke\\n'); process.exitCode=1; }
`);
  const command = mode => `node '${runner}' ${mode}`;
  async function run(modes) {
    fs.writeFileSync(calls, "");
    const commands = modes.map(command);
    const logged = [];
    const original = console.log;
    console.log = (...args) => logged.push(args.join(" "));
    let result;
    try { result = await gateCommandsRun({gates:{commands, network_isolation:false}}, {}, null, tmp, null); }
    finally { console.log = original; }
    const events = [
      {type:"gate_start", phase:1, commands, at:"2026-01-01T00:00:00Z"},
      ...result.results.map(r => ({type:"gate_progress", phase:1, ...r, at:"2026-01-01T00:00:01Z"})),
      {type:"gate_result", phase:1, commands, results:result.results, ok:result.ok, at:"2026-01-01T00:00:02Z"},
    ];
    const model = buildReportModel({state:{phase:"implementing",step:"gate",phaseIndex:0}, runs:[], phases:[{number:1,name:"Phase 1",tasks:[{text:"T1.1"}]}],events,policy:{},now:"2026-01-01T00:01:00Z"});
    return {result, report:renderReport(model) + "\n" + gateRow(buildGateEntries(events)[0], {}, null).note, brief:formatGateResult(result), live:logged.join("\n"), calls:fs.readFileSync(calls,"utf8").trim().split("\n")};
  }
  const failed = await run(["vitest", "type-fail", "lint"]);
  assert.deepEqual(failed.calls, ["vitest", "type-fail"]);
  for (const output of [failed.report, failed.brief, failed.live]) {
    assert.match(output, /PASS .* vitest.*1200\/1200 tests passed/);
    assert.match(output, /FAIL \(exit 2\) .* type-fail.*TS2339/);
    assert.match(output, /NOT RUN .* lint/);
    assert.doesNotMatch(output, /type-fail[^\n·]*1200\/1200/);
  }
  const pass = await run(["vitest", "type-pass", "lint"]);
  assert.equal(pass.result.ok, true);
  assert.deepEqual(pass.calls, ["vitest", "type-pass", "lint"]);
  for (const output of [pass.report, pass.brief, pass.live]) {
    assert.match(output, /PASS .* vitest/);
    assert.match(output, /PASS .* type-pass/);
    assert.match(output, /PASS .* lint/);
    assert.doesNotMatch(output, /NOT RUN|FAIL \(exit/);
  }
  const first = await run(["first-fail", "type-pass", "lint"]);
  assert.deepEqual(first.calls, ["first-fail"]);
  for (const output of [first.report, first.brief, first.live]) {
    assert.match(output, /FAIL \(exit 1\) .* first-fail.*first command broke/);
    assert.match(output, /NOT RUN .* type-pass/);
    assert.match(output, /NOT RUN .* lint/);
  }
  console.log("Gate command reporting regression tests passed");
} finally { fs.rmSync(tmp, {recursive:true, force:true}); }
