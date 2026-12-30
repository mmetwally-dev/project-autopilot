#!/usr/bin/env node
// Backlog #7: a test worker killed by the OOM killer (0 failed tests) is an
// infrastructure crash: continue once with only the not-run files and fewer
// workers; a second crash stops with GATE_INFRA_CRASH and keeps the resume
// record; resume runs only the remaining files; real failures are unchanged.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { detectTestInfraCrash, withReducedWorkers, infraCrashStopMessage } from "./gate-infra-crash.mjs";

let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (e) { failures++; console.log(`FAIL ${name} ${e.message}`); }
};

const CRASH = ` ✓ tests/a.test.ts (2 tests) 5ms
 ✓ tests/b.test.ts (3 tests) 5ms

 Test Files  2 passed (4)
      Tests  5 passed (5)
 ⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯
Vitest caught 1 unhandled error during the test run.
Error: [vitest-pool]: Worker forks emitted error.
Caused by: Error: Worker exited unexpectedly
`;
const ALL = ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts", "tests/d.test.ts"];

// (a) classification
await check("a: worker crash with 0 failed is infra", () => {
  const r = detectTestInfraCrash({ logText: CRASH, exitCode: 1 });
  assert.equal(r.infra, true);
  assert.match(r.reason, /worker crashed/);
});
await check("a: SIGKILL with 0 failed is infra; exit 0 and plain failure are not", () => {
  assert.equal(detectTestInfraCrash({ logText: " ✓ tests/a.test.ts (2 tests)\n", exitCode: 137 }).infra, true);
  assert.equal(detectTestInfraCrash({ logText: " ✓ tests/a.test.ts (2 tests)\n", exitCode: null, signal: "SIGKILL" }).infra, true);
  assert.equal(detectTestInfraCrash({ logText: CRASH, exitCode: 0 }).infra, false);
  assert.equal(detectTestInfraCrash({ logText: " ✓ tests/a.test.ts (2 tests)\nsomething odd\n", exitCode: 1 }).infra, false);
});
await check("a: crash text WITH a failed test is not infra", () => {
  const withFail = CRASH + "\n FAIL  tests/c.test.ts > case\nAssertionError: x\n Test Files  1 failed | 2 passed (4)\n      Tests  1 failed | 5 passed (6)\n";
  assert.equal(detectTestInfraCrash({ logText: withFail, exitCode: 1 }).infra, false);
});
await check("b: reduced-workers flag added once, only for vitest/jest", () => {
  assert.equal(withReducedWorkers("npx vitest run --x {files}").command, "npx vitest run --x --maxWorkers=2 {files}");
  assert.equal(withReducedWorkers("npx vitest run").command, "npx vitest run --maxWorkers=2");
  assert.equal(withReducedWorkers("npx vitest run --maxWorkers=4").added, false);
  assert.equal(withReducedWorkers("npx vitest run --max-workers 1").added, false);
  assert.equal(withReducedWorkers("npm test").added, false);
  assert.match(infraCrashStopMessage(7), /^gate infrastructure crash \(out of memory\?\): 7 test files not run — resume with ap run/);
});

// ---- gateCommandsRun scenarios with a fake vitest in a temp repo ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-b7-"));
const here = path.dirname(new URL(import.meta.url).pathname);
process.chdir(tmp);
fs.mkdirSync(path.join(tmp, "node_modules/.bin"), { recursive: true });
const callsFile = path.join(tmp, "calls.jsonl");
const planFile = path.join(tmp, "plan.json");
const bin = path.join(tmp, "node_modules/.bin/vitest");
fs.writeFileSync(bin, `#!/usr/bin/env node
const fs=require("fs");
const args=process.argv.slice(2);
if(args[0]==="list"){ console.log(${JSON.stringify(ALL.join("\\n"))}.replace(/\\\\n/g,"\\n")); process.exit(0); }
fs.appendFileSync(${JSON.stringify(callsFile)},JSON.stringify(args)+"\\n");
const plan=JSON.parse(fs.readFileSync(${JSON.stringify(planFile)},"utf8"));
const n=fs.readFileSync(${JSON.stringify(callsFile)},"utf8").trim().split("\\n").length-1;
const step=plan[Math.min(n,plan.length-1)];
const files=args.filter(a=>a.endsWith(".test.ts"));
const pass=step.pass==="args"?(files.length?files:${JSON.stringify(ALL)}):step.pass;
for(const f of pass) console.log(" ✓ "+f+" (2 tests) 5ms");
if(step.mode==="crash"){ console.log("\\n Test Files  "+pass.length+" passed (4)\\n      Tests  "+pass.length*2+" passed ("+pass.length*2+")\\n ⎯⎯ Unhandled Errors ⎯⎯\\nVitest caught 1 unhandled error\\nError: [vitest-pool]: Worker forks emitted error.\\nCaused by: Error: Worker exited unexpectedly"); process.exit(1); }
if(step.mode==="fail"){ console.log(" ❯ tests/c.test.ts (2 tests | 1 failed)\\n\\n FAIL  tests/c.test.ts > case\\nAssertionError: nope\\n\\n Test Files  1 failed | "+pass.length+" passed (4)\\n      Tests  1 failed | "+pass.length*2+" passed ("+(pass.length*2+1)+")"); process.exit(1); }
console.log("\\n Test Files  "+pass.length+" passed ("+pass.length+")\\n      Tests  "+pass.length*2+" passed ("+pass.length*2+")");
process.exit(0);
`, { mode: 0o755 });
const { gateCommandsRun, handleFailedGateBeforeImplementer, lastGateKeyOf } = await import(path.join(here, "autopilot.mjs"));
const { ensureBaseline, scopedDelta } = await import(path.join(here, "implementation-baseline.mjs"));
const { deltaDigest } = await import(path.join(here, "phase-stage-checkpoint.mjs"));
const { spawnSync } = await import("node:child_process");

const cmd = "./node_modules/.bin/vitest run";
const gatesDir = path.join(tmp, "gates");
fs.mkdirSync(gatesDir, { recursive: true });
const resumeFile = path.join(gatesDir, "gate-resume.json");
const setPlan = (p) => { fs.writeFileSync(planFile, JSON.stringify(p)); fs.writeFileSync(callsFile, ""); };
const readCalls = () => fs.readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
const dieErr = (m) => { throw Object.assign(new Error(m), { infraDie: true }); };
const run = async (s, key = "k1") => {
  const orig = console.log; console.log = () => {};
  try {
    return await gateCommandsRun({ gates: { commands: [cmd], network_isolation: false } }, s, null, gatesDir, null, null, { resumeKey: key, resumeFile, infraCrashDie: dieErr });
  } finally { console.log = orig; }
};

await check("b: crash then continuation runs only not-run files with --maxWorkers=2", async () => {
  fs.rmSync(resumeFile, { force: true });
  setPlan([{ mode: "crash", pass: ["tests/a.test.ts", "tests/b.test.ts"] }, { mode: "ok", pass: "args" }]);
  const s = {};
  const g = await run(s);
  assert.equal(g.ok, true);
  const calls = readCalls();
  assert.equal(calls.length, 2);
  assert.ok(!calls[0].includes("--maxWorkers=2") && !calls[0].some((a) => a.endsWith(".test.ts")));
  assert.ok(calls[1].includes("--maxWorkers=2"));
  assert.deepEqual(calls[1].filter((a) => a.endsWith(".test.ts")), ["tests/c.test.ts", "tests/d.test.ts"]);
  assert.match(g.tail, /Test Files\s+(?:0 failed \| )?4 passed/);
  assert.equal(fs.existsSync(resumeFile), false, "record cleared after a finished gate");
  assert.equal(s.phaseCheckpointError, undefined);
});

await check("c: second crash escalates GATE_INFRA_CRASH, keeps record with passed files", async () => {
  fs.rmSync(resumeFile, { force: true });
  setPlan([{ mode: "crash", pass: ["tests/a.test.ts", "tests/b.test.ts"] }, { mode: "crash", pass: ["tests/c.test.ts"] }]);
  const s = {};
  await assert.rejects(() => run(s), (e) => e.infraDie && /1 test files not run — resume with ap run/.test(e.message));
  assert.equal(s.phase, "escalated");
  assert.equal(s.phaseCheckpointError.code, "GATE_INFRA_CRASH");
  assert.notEqual(s.phaseCheckpointError.code, "GATE_NO_PROGRESS");
  const rec = JSON.parse(fs.readFileSync(resumeFile, "utf8"));
  assert.equal(rec.completed, false);
  assert.deepEqual(rec.commandResults["0"].passedFiles.sort(), ["tests/a.test.ts", "tests/b.test.ts", "tests/c.test.ts"]);
  assert.equal(rec.commandResults["0"].ok, false);
});

const keepRecord = fs.existsSync(resumeFile) ? fs.readFileSync(resumeFile, "utf8") : null;

await check("d: resume runs ONLY the remaining files, then clears the record", async () => {
  fs.writeFileSync(resumeFile, keepRecord);
  setPlan([{ mode: "ok", pass: "args" }]);
  const g = await run({});
  assert.equal(g.ok, true);
  const calls = readCalls();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].filter((a) => a.endsWith(".test.ts")), ["tests/d.test.ts"]);
  assert.match(g.tail, /Test Files\s+(?:0 failed \| )?4 passed/);
  assert.equal(fs.existsSync(resumeFile), false);
});

await check("e: changed resume key runs the full command (no file list)", async () => {
  fs.writeFileSync(resumeFile, keepRecord);
  setPlan([{ mode: "ok", pass: "args" }]);
  const g = await run({}, "other-key");
  assert.equal(g.ok, true);
  const calls = readCalls();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].filter((a) => a.endsWith(".test.ts")), []);
});

await check("f: real failure (failed > 0) keeps old behaviour: one run, no continuation, no escalation", async () => {
  fs.rmSync(resumeFile, { force: true });
  setPlan([{ mode: "fail", pass: ["tests/a.test.ts", "tests/b.test.ts"] }]);
  const s = {};
  const g = await run(s);
  assert.equal(g.ok, false);
  assert.equal(readCalls().length, 1);
  assert.equal(s.phaseCheckpointError, undefined);
  assert.notEqual(s.phase, "escalated");
});

await check("g: ap run resume from GATE_INFRA_CRASH re-runs the phase gate directly (no implementer), same key, only remaining files, reduced workers", async () => {
  const sh = (...a) => spawnSync("git", a, { cwd: tmp });
  sh("init", "-q"); sh("config", "user.email", "t@e.invalid"); sh("config", "user.name", "T");
  fs.writeFileSync(path.join(tmp, ".gitignore"), "node_modules\n.autopilot\ncalls.jsonl\nplan.json\ngates\n");
  fs.writeFileSync(path.join(tmp, "README.md"), "x\n"); sh("add", "-A"); sh("commit", "-q", "-m", "init");
  const key = "phase-key";
  ensureBaseline(tmp, key, { mission: "001-m1" });
  fs.writeFileSync(path.join(tmp, "feature.txt"), "work\n");
  const c = { gates: { commands: [cmd], network_isolation: false }, policy: {} };
  const digest = deltaDigest(scopedDelta(tmp, key, { mission: "001-m1" })) + "|" + deltaDigest(JSON.stringify(c.gates.commands));
  const gateKey = lastGateKeyOf(digest, c);
  const mgates = path.join(tmp, ".autopilot", "missions", "001-m1", "gates");
  fs.mkdirSync(mgates, { recursive: true });
  // crash twice through the real gate so the kept record carries the real key
  setPlan([{ mode: "crash", pass: ["tests/a.test.ts", "tests/b.test.ts"] }, { mode: "crash", pass: ["tests/c.test.ts"] }]);
  const s1 = { mission: "001-m1" };
  const { gates } = await import(path.join(here, "autopilot.mjs"));
  const orig = console.log; console.log = () => {};
  try { await assert.rejects(() => gates(c, s1, { resumeKey: gateKey, infraCrashDie: dieErr }), (e) => e.infraDie); } finally { console.log = orig; }
  assert.equal(s1.phaseCheckpointError.code, "GATE_INFRA_CRASH");
  assert.equal(JSON.parse(fs.readFileSync(path.join(mgates, "gate-resume.json"), "utf8")).key, gateKey);
  // the resumed process: persisted state, then the pre-implementer handler
  setPlan([{ mode: "ok", pass: "args" }]);
  const s2 = { mission: "001-m1", phase: "implementing", step: "implement", phaseCheckpointError: s1.phaseCheckpointError };
  const checkpoint = { framework: "standalone", mission: "001-m1", phaseIndex: 0, attempts: { implementer: 0 }, nextStage: "implementer", deltaDigest: null };
  let r, threw = null;
  console.log = () => {};
  try {
    r = await handleFailedGateBeforeImplementer({ framework: "standalone", key: "standalone:phase-0", phase: { name: "P1", tasks: [] }, phaseIndex: 0, phaseTotal: 1, phaseBaselineKey: key, deltaOpts: { mission: "001-m1" }, c, s: s2, checkpoint, mission: "001-m1", phaseTasks: [], applyCheckpointTransition: (t) => ({ ...checkpoint, ...t }), isResumeCheck: true });
  } catch (e) { threw = e; } finally { console.log = orig; }
  if (threw) throw threw;
  const calls = readCalls();
  assert.equal(calls.length, 1, "one gate run, no implementer/gate-fix");
  assert.deepEqual(calls[0].filter((a) => a.endsWith(".test.ts")), ["tests/d.test.ts"]);
  assert.ok(calls[0].includes("--maxWorkers=2"), "resumed run uses reduced workers");
  assert.equal(r.action, "recheck_passed");
  assert.equal(s2.phaseCheckpointError, undefined);
});

process.chdir(os.tmpdir());
if (!process.env.KEEP_TMP) fs.rmSync(tmp, { recursive: true, force: true });
if (failures) { console.log(`${failures} check(s) failed`); process.exit(1); }
console.log("All backlog-7 checks passed.");
