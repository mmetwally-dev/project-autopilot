// Backlog #4: the phase gate skips the full suite when only docs changed since
// the last GREEN full-suite run, and runs the changed doc tests + the phase's
// verify commands instead.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-docs-skip-"));
const tools = fs.mkdtempSync(path.join(os.tmpdir(), "ap-docs-skip-tools-"));
spawnSync("git", ["init", "-q"], {cwd: tmp});
process.argv.push("--repo", tmp);
const {gatesSkippingDocsOnly} = await import("./autopilot.mjs");
const {isDocPath, docsOnlyGateCommands} = await import("./gate-docs-only.mjs");
const {buildGateEntries, gateRow} = await import("./watch-report.mjs");

try {
  const runner = path.join(tools, "run.cjs");
  const calls = path.join(tools, "calls");
  const failFlag = path.join(tools, "fail-full");
  fs.writeFileSync(runner, `const fs=require('fs');
fs.appendFileSync(${JSON.stringify(calls)},process.argv.slice(2).join(' ')+'\\n');
if(process.argv[2]==='full'&&fs.existsSync(${JSON.stringify(failFlag)})){ fs.writeSync(1,'Error: full suite broke\\n'); process.exitCode=1; }
`);
  const cmd = (...args) => `node '${runner}' ${args.join(" ")}`;
  const FULL = cmd("full");
  const phaseTasks = [
    {text: `**1.1** Fix the API spec paragraph — accept: spec updated; verify: ${cmd("verify-doc")}`},
    {text: "**1.2** Doc test scripts/test-docs-x.mjs — accept: passes; verify: none"},
  ];
  const config = (extra = {}) => ({gates: {commands: [FULL], timeout_rerun_command: cmd("doctest", "{files}"), network_isolation: false, ...extra}});
  const code1 = {path: "src/a.ts", text: "+code one"};
  const code2 = {path: "src/b.ts", text: "+code two"};
  const docMd = {path: "docs/API-SPECIFICATION.md", text: "+doc paragraph"};
  const docTest = {path: "scripts/test-docs-x.mjs", text: "+doc test"};

  async function gate(c, checkpoint, chunks, s = {}) {
    fs.writeFileSync(calls, "");
    const logged = [];
    const original = console.log;
    console.log = (...args) => logged.push(args.join(" "));
    let g;
    try { g = await gatesSkippingDocsOnly(c, s, checkpoint, phaseTasks, () => chunks); }
    finally { console.log = original; }
    return {g, ran: fs.readFileSync(calls, "utf8").trim().split("\n").filter(Boolean), live: logged.join("\n")};
  }

  // No prior green run -> full suite, and it records the green reference.
  const cp = {};
  const first = await gate(config(), cp, [code1]);
  assert.deepEqual(first.ran, ["full"]);
  assert.equal(first.g.docsOnlySkip, undefined);
  assert.equal(first.g.ok, true);
  assert.match(cp.greenFullSuite.ref, /^sha256:[0-9a-f]{12}@/);
  const greenRef = cp.greenFullSuite.ref;

  // Docs-only after green -> skipped; only the changed doc test + Verify command run.
  const skipped = await gate(config(), cp, [code1, docMd, docTest]);
  assert.deepEqual(skipped.ran, ["doctest scripts/test-docs-x.mjs", "verify-doc"]);
  assert.equal(skipped.g.ok, true);
  assert.equal(skipped.g.docsOnlySkip, true);
  assert.equal(skipped.g.greenRef, greenRef);
  assert.deepEqual(skipped.g.results.map((r) => r.command), [cmd(`doctest "scripts/test-docs-x.mjs"`), cmd("verify-doc")]);
  assert.match(skipped.live, /full suite skipped: docs-only change since last green run/);
  assert.equal(cp.greenFullSuite.ref, greenRef, "a skipped gate must not move the green reference");

  // The WATCH-REPORT gate line states the skip and the green reference.
  const events = [
    {type: "gate_start", phase: 1, commands: skipped.g.commands, at: "2026-01-01T00:00:00Z"},
    ...skipped.g.results.map((r) => ({type: "gate_progress", phase: 1, ...r, at: "2026-01-01T00:00:01Z"})),
    {type: "gate_result", phase: 1, commands: skipped.g.commands, results: skipped.g.results, ok: true, docsOnlySkip: true, greenRef, at: "2026-01-01T00:00:02Z"},
  ];
  const note = gateRow(buildGateEntries(events)[0], {}, null).note;
  assert.match(note, /full suite skipped: docs-only change since last green run/);
  assert.ok(note.includes(greenRef), note);

  // Code and docs changed in the same attempt -> full suite.
  const mixed = await gate(config(), cp, [code1, code2, docMd]);
  assert.deepEqual(mixed.ran, ["full"]);
  assert.equal(mixed.g.docsOnlySkip, undefined);
  assert.notEqual(cp.greenFullSuite.ref, greenRef, "the new green full run moves the reference");

  // Code changed in a RED attempt, then a docs-only attempt -> full (compared to last green).
  const cp2 = {};
  await gate(config(), cp2, [code1]);
  const green2 = cp2.greenFullSuite.ref;
  fs.writeFileSync(failFlag, "");
  const red = await gate(config(), cp2, [code1, code2]);
  assert.equal(red.g.ok, false);
  assert.equal(cp2.greenFullSuite.ref, green2, "a red run must not move the green reference");
  fs.rmSync(failFlag);
  const afterRed = await gate(config(), cp2, [code1, code2, docMd]);
  assert.deepEqual(afterRed.ran, ["full"]);
  assert.equal(afterRed.g.docsOnlySkip, undefined);

  // docs_only_skip=false -> old behaviour exactly.
  const cp3 = {};
  await gate(config(), cp3, [code1]);
  const off = await gate(config({docs_only_skip: false}), cp3, [code1, docMd]);
  assert.deepEqual(off.ran, ["full"]);
  assert.equal(off.g.docsOnlySkip, undefined);

  // First gate of a later phase: the previous phase ended green on exactly this non-doc tree.
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(tmp, file)), {recursive: true}); fs.writeFileSync(path.join(tmp, file), text); };
  write("src/a.ts", "code one");
  write("docs/API-SPECIFICATION.md", "doc paragraph");
  write("scripts/test-docs-x.mjs", "doc test");
  const previousGreenPhase = async (c = config()) => {
    const s = {phaseIndex: 0};
    const done = await gate(c, {}, [code1], s);
    assert.deepEqual(done.ran, ["full"]);
    assert.equal(s.lastGreenFullSuite.phase, 1);
    return s;
  };
  const docsPhase = [docMd, docTest];

  // (a) docs-only phase after a green previous phase -> skipped on its first gate.
  const sA = await previousGreenPhase();
  write("docs/API-SPECIFICATION.md", "doc paragraph, edited");
  const cpA = {};
  const a = await gate(config(), cpA, docsPhase, {...sA, phaseIndex: 1});
  assert.deepEqual(a.ran, ["doctest scripts/test-docs-x.mjs", "verify-doc"]);
  assert.equal(a.g.docsOnlySkip, true);
  assert.equal(a.g.greenRef, sA.lastGreenFullSuite.ref);
  assert.equal(cpA.greenFullSuite, undefined, "a skipped gate records no green reference");

  // (b) a non-doc file changed between the phases (hand fix after the green run) -> full.
  write("src/a.ts", "code one, hand-fixed");
  const b = await gate(config(), {}, docsPhase, {...sA, phaseIndex: 1});
  assert.deepEqual(b.ran, ["full"]);
  assert.equal(b.g.docsOnlySkip, undefined);

  // (c) gate commands changed -> full.
  const sC = await previousGreenPhase();
  const c = await gate(config({commands: [FULL, cmd("extra")]}), {}, docsPhase, {...sC, phaseIndex: 1});
  assert.deepEqual(c.ran, ["full", "extra"]);
  assert.equal(c.g.docsOnlySkip, undefined);

  // (d) the phase changes code -> full even though the tree matched the last green run.
  const sD = await previousGreenPhase();
  const d = await gate(config(), {}, [code2, docMd], {...sD, phaseIndex: 1});
  assert.deepEqual(d.ran, ["full"]);
  assert.equal(d.g.docsOnlySkip, undefined);

  // docs_only_skip=false -> full on the first gate too.
  const sE = await previousGreenPhase();
  const e = await gate(config({docs_only_skip: false}), {}, docsPhase, {...sE, phaseIndex: 1});
  assert.deepEqual(e.ran, ["full"]);

  // Decision rules: unsure -> full suite.
  const green = (await import("./gate-docs-only.mjs")).greenFingerprint([code1], phaseTasks);
  const base = {green, phaseTasks, gateCommands: [FULL], timeoutRerunCommand: cmd("doctest", "{files}")};
  assert.equal(docsOnlyGateCommands({...base, chunks: [code1, docTest], timeoutRerunCommand: null}), null, "no way to run a changed doc test alone");
  assert.equal(docsOnlyGateCommands({...base, chunks: [code1, {path: "src/docs/gen.ts", text: "+x"}]}), null, "a source file under a docs-named folder is code");
  assert.equal(docsOnlyGateCommands({...base, chunks: [code1, {path: "scripts/test-other.mjs", text: "+x"}]}), null, "a test that is not a doc test is code");
  assert.equal(docsOnlyGateCommands({...base, chunks: [code1, docMd], phaseTasks: [{text: "**1.1** T — accept: ok; verify: none"}]}), null, "nothing to run instead of the suite");
  for (const p of ["README.md", "docs/a/b.txt", "CHANGELOG", "CHANGELOG-2026.txt", "pkg/CHANGELOG.md"]) assert.equal(isDocPath(p), true, p);
  for (const p of ["src/docs.ts", "docsify/x.ts", "src/changelog-parser.ts"]) assert.equal(isDocPath(p), false, p);
  console.log("PASS gate docs-only skip");
} finally {
  fs.rmSync(tmp, {recursive: true, force: true});
  fs.rmSync(tools, {recursive: true, force: true});
}
