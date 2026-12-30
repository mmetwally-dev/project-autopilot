#!/usr/bin/env node
// Backlog #8 (verifier finding re-runs every task): a gate failure wipes the
// per-task facts (clearApprovals -> emptyRoleProgress) and saves them as
// failedGate.preWipeFactsByTask. After GATE_NO_PROGRESS the resume re-runs the
// phase gate; when it passes, the facts must be restored, otherwise the next
// verifier FAIL records carry:{} and every unaffected task re-runs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`PASS ${name}`); }
  catch (e) { failures++; console.log(`FAIL ${name} ${e.message}`); }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-b8b-"));
const here = path.dirname(new URL(import.meta.url).pathname);
process.chdir(tmp);
fs.mkdirSync(path.join(tmp, "node_modules/.bin"), { recursive: true });
const bin = path.join(tmp, "node_modules/.bin/vitest");
fs.writeFileSync(bin, `#!/usr/bin/env node
const a=process.argv.slice(2);
if(a[0]==="list"){ console.log("tests/a.test.ts"); process.exit(0); }
console.log(" ✓ tests/a.test.ts (2 tests) 5ms\\n\\n Test Files  1 passed (1)\\n      Tests  2 passed (2)");
process.exit(0);
`, { mode: 0o755 });

const { handleFailedGateBeforeImplementer } = await import(path.join(here, "autopilot.mjs"));
const { ensureBaseline } = await import(path.join(here, "implementation-baseline.mjs"));
const { emptyRoleProgress } = await import(path.join(here, "phase-stage-checkpoint.mjs"));
const { recordFindingTasks, carryDecision } = await import(path.join(here, "finding-task-locality.mjs"));

const sh = (...a) => spawnSync("git", a, { cwd: tmp });
sh("init", "-q"); sh("config", "user.email", "t@e.invalid"); sh("config", "user.name", "T");
fs.writeFileSync(path.join(tmp, ".gitignore"), "node_modules\n.autopilot\ngates\n");
fs.writeFileSync(path.join(tmp, "README.md"), "x\n"); sh("add", "-A"); sh("commit", "-q", "-m", "init");
const baseKey = "phase-key";
ensureBaseline(tmp, baseKey, { mission: "001-m1" });
for (const f of ["a.ts", "b.ts", "c.ts", "d.ts"]) fs.writeFileSync(path.join(tmp, f), `${f}\n`);

const IDS = ["P:T0:a", "P:T1:b", "P:T2:c", "P:T3:d"];
const FACTS = Object.fromEntries(IDS.map((id, i) => [id, { files: [["a.ts", "b.ts", "c.ts", "d.ts"][i]], summary: `t${i}` }]));
const key = "standalone:phase-0";
const c = { gates: { commands: ["./node_modules/.bin/vitest run"], network_isolation: false }, policy: {} };
const digests = Object.fromEntries(["a.ts", "b.ts", "c.ts", "d.ts"].map((f) => [f, null]));
const { createHash } = await import("node:crypto");
void createHash; // digests are recomputed below through the module's own snapshot (see preWipeFileDigests=null: files unchecked)

await check("gate FAIL -> GATE_NO_PROGRESS -> resume, gate passes -> verifier FAIL on 1 task re-runs only that task", async () => {
  // state as left by the failed gate + no-change gate fix + GATE_NO_PROGRESS stop
  const s = {
    mission: "001-m1", phase: "escalated", step: "standalone_gate_no_progress",
    phaseCheckpointError: { code: "GATE_NO_PROGRESS" },
    failedGate: { [key]: { unlinked: true, unlinkedFixAttempted: true, beforeFixSignature: "sig", signature: "sig", deltaDigest: "old", failedCommands: ["./node_modules/.bin/vitest run"], failures: [], gateFindings: [], preWipeFactsByTask: FACTS, preWipeFileDigests: null } },
  };
  // checkpoint after the gate failure: facts wiped by clearApprovals -> emptyRoleProgress()
  const checkpoint = { framework: "standalone", mission: "001-m1", phaseIndex: 0, revision: 3, attempts: { implementer: 0 }, nextStage: "implementer", deltaDigest: null, roleProgress: emptyRoleProgress() };
  assert.deepEqual(checkpoint.roleProgress.implementer.factsByTask, {});
  const orig = console.log; console.log = () => {};
  let r;
  try {
    r = await handleFailedGateBeforeImplementer({ framework: "standalone", key, phase: { name: "P1", tasks: [] }, phaseIndex: 0, phaseTotal: 1, phaseBaselineKey: baseKey, deltaOpts: { mission: "001-m1" }, c, s, checkpoint, mission: "001-m1", phaseTasks: [], applyCheckpointTransition: (t) => ({ ...checkpoint, ...t }), isResumeCheck: true });
  } finally { console.log = orig; }
  assert.equal(r.action, "recheck_passed");
  const cp = r.checkpoint;
  const facts = cp.roleProgress?.implementer?.factsByTask ?? {};
  // verifier FAIL linked to T1 only (finding cites b.ts)
  const rec = recordFindingTasks(s, key, { phaseTaskDigest: "dg", findings: [{ location: "b.ts", problem: "wrong" }], taskIds: IDS, factsByTask: facts, revision: 4, carryAllowed: true });
  const progress = { implementer: { completedTaskIds: [...IDS], factsByTask: facts } };
  const rerun = IDS.filter((id) => !carryDecision({ record: rec, taskId: id, progress, revision: 5, phaseTaskDigest: "dg" }).carry);
  console.log(`   re-run tasks: ${JSON.stringify(rerun)} (facts restored: ${Object.keys(facts).length})`);
  assert.deepEqual(rerun, [IDS[1]]);
});

process.chdir(os.tmpdir());
if (!process.env.KEEP_TMP) fs.rmSync(tmp, { recursive: true, force: true });
if (failures) { console.log(`${failures} check(s) failed`); process.exit(1); }
console.log("All backlog-8b checks passed.");
