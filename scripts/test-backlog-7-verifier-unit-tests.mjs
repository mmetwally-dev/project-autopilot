import assert from "node:assert/strict";
import fs from "node:fs";
import {verifierTask} from "./verifier-brief.mjs";
import {buildStandaloneHandoff, REVIEW_EFFICIENCY_INSTRUCTIONS} from "./standalone-handoff.mjs";

const task = {text: "Build a widget; verify: npx vitest run widget.test.js", file: "TASKS.md", line: 2};
const options = {kind: "PHASE_VERIFY", phaseName: "Fixture", phaseIndex: 0, phaseTotal: 1, attempt: 1, phaseTasks: [task], deltaChunks: [], baselineKey: "fixture"};
const handoff = buildStandaloneHandoff({...options, gateResult: {command: "npm test", ok: true, exitCode: 0, tail: "passed"}});
assert.doesNotMatch(handoff.text, /npx vitest/);
assert.doesNotMatch(handoff.text, /run the full test suite yourself/i);
assert.ok(!handoff.text.includes(REVIEW_EFFICIENCY_INSTRUCTIONS));
const brief = verifierTask(handoff.text, null, null, {gates: {commands: ["npx vitest run widget.test.js"]}});
assert.doesNotMatch(brief, /npx vitest/);
assert.match(brief, /do not run vitest or other unit-test commands/i);
assert.match(brief, /judge test results from the recorded gate log/i);
assert.match(brief, /environment limitations? (?:are|is) notes?, never findings/i);
const noGateHandoff = buildStandaloneHandoff(options);
assert.ok(noGateHandoff.text.startsWith("Verify this phase after implementation and code review. Run the full test suite yourself end-to-end; do not rely solely on the implementer's or code_reviewer's report."));
assert.ok(noGateHandoff.text.includes(task.text));
assert.ok(noGateHandoff.text.includes(REVIEW_EFFICIENCY_INSTRUCTIONS));
for (const config of [null, {}, {gates: {commands: []}}]) {
  const noGateBrief = verifierTask(noGateHandoff.text, null, null, config);
  assert.doesNotMatch(noGateBrief, /do not run vitest or other unit-test commands/i);
  assert.match(noGateBrief, /environment limitations? (?:are|is) notes?, never findings/i);
}
const src = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
const gsd = src.slice(src.indexOf('const verifier=await relayAsync("verifier",['), src.indexOf('const verificationPass=gate.ok'));
assert.match(gsd, /formatGateResult\(gate\)/);
assert.match(gsd, /\(c\.gates\?\.commands\|\|\[\]\)\.length\?formatGateResult\(gate\):""/);
assert.ok(src.lastIndexOf('const gate=await runLocalVerificationCommands(c,s);', src.indexOf('const verifier=await relayAsync("verifier",[')) > src.indexOf('// Only after Code Review PASS'));
assert.match(src, /Tasks:\\n\$\{verifierScope\}/);
assert.match(src, /const verifierScope=gateSection\?phaseTasks\.map\([\s\S]*?\):scope;/);
console.log("PASS backlog 7 verifier unit-test policy");
