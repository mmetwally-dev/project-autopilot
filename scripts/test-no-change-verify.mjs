#!/usr/bin/env node
// Bug B (#9): no-change session with a task Verify: command runs verify in orchestrator
// before counting no-progress or starting another session.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  extractTaskVerifyCommand,
  evaluateNoChangeTaskVerify,
  handoffNextIsEmptyOrNone,
} from "./phase-precheck.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name}: ${err?.message || err}`);
    failed += 1;
  }
}

// 1. extractTaskVerifyCommand handles Standalone, SpecKit, backticks, and sentinels
check("extractTaskVerifyCommand extracts Verify: commands and ignores sentinels", () => {
  assert.equal(
    extractTaskVerifyCommand({ text: "- [ ] **1.2** Build widget — accept: works ; verify: node scripts/test-widget.mjs" }),
    "node scripts/test-widget.mjs",
  );
  assert.equal(
    extractTaskVerifyCommand({ text: "- [ ] **1.2** Build widget — accept: works ; verify: node scripts/test-widget.mjs <!-- autopilot-requires: db -->" }),
    "node scripts/test-widget.mjs",
  );
  assert.equal(
    extractTaskVerifyCommand({ text: "- [ ] T101 Implement KpiTiles. Verify: `pnpm --filter web test -- KpiTiles.test.tsx`" }),
    "pnpm --filter web test -- KpiTiles.test.tsx",
  );
  assert.equal(
    extractTaskVerifyCommand({ text: "T101 Implement KpiTiles", verify: "npx vitest run KpiTiles.test.tsx" }),
    "npx vitest run KpiTiles.test.tsx",
  );
  assert.equal(extractTaskVerifyCommand({ text: "- [ ] T102 No verify clause" }), null);
  assert.equal(extractTaskVerifyCommand({ text: "- [ ] T103 ; verify: none" }), null);
  assert.equal(extractTaskVerifyCommand({ text: "- [ ] T104 ; verify: n/a" }), null);
});

// 2. No change + verify pass -> completed
check("decision: no file changes + Verify exits 0 -> action=completed", () => {
  const calls = [];
  const res = evaluateNoChangeTaskVerify({
    task: { text: "- [ ] T101 KpiTiles — Verify: npx vitest run KpiTiles.test.tsx" },
    touchedFiles: [],
    cwd: "/repo",
    env: { TEST: "1" },
    shellGuard: { mode: "test" },
    excludeFn: (cmd) => cmd,
    runCommand: (cwd, cmd, env, guard, opts) => {
      calls.push({ cwd, cmd, env, guard, opts });
      return { status: 0, stdout: "2 passed (19 tests)\n", stderr: "" };
    },
  });

  assert.equal(res.action, "completed");
  assert.equal(res.command, "npx vitest run KpiTiles.test.tsx");
  assert.equal(res.exitCode, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cwd, "/repo");
  assert.equal(calls[0].opts.untrusted, true);
  assert.equal(calls[0].opts.pipe, true);
});

// 3. No change + verify fail -> continue/no-progress as today + trimmed output
check("decision: no file changes + Verify exits non-zero -> action=continue with trimmed output", () => {
  const longStderr = "x".repeat(5000);
  const res = evaluateNoChangeTaskVerify({
    task: { text: "- [ ] T101 KpiTiles ; verify: npx vitest run KpiTiles.test.tsx" },
    touchedFiles: [],
    cwd: "/repo",
    env: {},
    shellGuard: {},
    runCommand: () => ({ status: 1, stdout: "", stderr: longStderr }),
  });

  assert.equal(res.action, "continue");
  assert.equal(res.reason, "verify_failed");
  assert.equal(res.exitCode, 1);
  assert.equal(res.command, "npx vitest run KpiTiles.test.tsx");
  assert.ok(res.output.startsWith("... (truncated)\n"));
  assert.ok(res.output.length <= 4020);
});

// 4. Files changed -> unchanged path (never runs Verify)
check("decision: files changed -> action=unchanged without running Verify", () => {
  let called = false;
  const res = evaluateNoChangeTaskVerify({
    task: { text: "- [ ] T101 KpiTiles ; verify: npx vitest run KpiTiles.test.tsx" },
    touchedFiles: ["src/KpiTiles.tsx"],
    cwd: "/repo",
    runCommand: () => {
      called = true;
      return { status: 0, stdout: "", stderr: "" };
    },
  });

  assert.equal(res.action, "unchanged");
  assert.equal(res.reason, "files_changed");
  assert.equal(called, false);
});

// 5. No Verify command -> unchanged path (never runs Verify)
check("decision: no Verify command -> action=unchanged without running command", () => {
  let called = false;
  const res = evaluateNoChangeTaskVerify({
    task: { text: "- [ ] T101 KpiTiles without verify" },
    touchedFiles: [],
    cwd: "/repo",
    runCommand: () => {
      called = true;
      return { status: 0, stdout: "", stderr: "" };
    },
  });

  assert.equal(res.action, "unchanged");
  assert.equal(res.reason, "no_verify_command");
  assert.equal(called, false);
});

// 6. Voluntary stop widening (#9 widen): files changed + empty/none Next -> runs Verify
check("handoffNextIsEmptyOrNone detects empty and 'none' Next sections and rejects real work", () => {
  assert.equal(handoffNextIsEmptyOrNone(""), false);
  assert.equal(handoffNextIsEmptyOrNone("1. Done: edited foo.ts\n3. Next:\n4. Dead ends: none"), true);
  assert.equal(handoffNextIsEmptyOrNone("1. Done: edited foo.ts\n3. Next: none"), true);
  assert.equal(handoffNextIsEmptyOrNone("1. Done: edited foo.ts\n3. Next: None."), true);
  assert.equal(handoffNextIsEmptyOrNone("## Done\n- edited foo.ts\n## Next\n- none — all edits complete, verify output was lost"), true);
  assert.equal(handoffNextIsEmptyOrNone("## Next\n\n## Dead ends\nnone"), true);
  assert.equal(handoffNextIsEmptyOrNone("1. Done: edited foo.ts\n3. Next: edit src/foo.ts:42 to add validation"), false);
  assert.equal(handoffNextIsEmptyOrNone("1. Done: edited foo.ts\n3. Next: run tests and fix remaining failures"), false);
  assert.equal(handoffNextIsEmptyOrNone("(orchestrator fallback note)\n3. Next: none"), false);
});

check("voluntary stop with files changed + Next: none + Verify passes -> completed", () => {
  let called = 0;
  const res = evaluateNoChangeTaskVerify({
    task: { text: "- [ ] T101 KpiTiles ; verify: npx vitest run KpiTiles.test.tsx" },
    touchedFiles: ["src/KpiTiles.tsx"],
    voluntaryStop: true,
    handoffNote: "1. Done: edited src/KpiTiles.tsx\n2. Found: ok\n3. Next: none\n4. Dead ends: none",
    cwd: "/repo",
    env: {},
    shellGuard: {},
    runCommand: () => {
      called += 1;
      return { status: 0, stdout: "passed\n", stderr: "" };
    },
  });
  assert.equal(res.action, "completed");
  assert.equal(res.trigger, "voluntary_stop");
  assert.equal(res.command, "npx vitest run KpiTiles.test.tsx");
  assert.equal(called, 1);
});

check("voluntary stop with files changed + empty Next + Verify fails -> continue with output", () => {
  const res = evaluateNoChangeTaskVerify({
    task: { text: "- [ ] T101 KpiTiles ; verify: npx vitest run KpiTiles.test.tsx" },
    touchedFiles: ["src/KpiTiles.tsx"],
    voluntaryStop: true,
    handoffNote: "## Done\n- edited\n## Next\n\n## Dead ends\nnone",
    cwd: "/repo",
    env: {},
    shellGuard: {},
    runCommand: () => ({ status: 1, stdout: "", stderr: "FAIL KpiTiles.test.tsx" }),
  });
  assert.equal(res.action, "continue");
  assert.equal(res.reason, "verify_failed");
  assert.equal(res.trigger, "voluntary_stop");
  assert.ok(res.output.includes("FAIL KpiTiles.test.tsx"));
});

check("voluntary stop with files changed + Next lists real work -> unchanged (does not run Verify)", () => {
  let called = false;
  const res = evaluateNoChangeTaskVerify({
    task: { text: "- [ ] T101 KpiTiles ; verify: npx vitest run KpiTiles.test.tsx" },
    touchedFiles: ["src/KpiTiles.tsx"],
    voluntaryStop: true,
    handoffNote: "1. Done: edited src/KpiTiles.tsx\n3. Next: wire up click handler in src/KpiTiles.tsx:88",
    cwd: "/repo",
    runCommand: () => {
      called = true;
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  assert.equal(res.action, "unchanged");
  assert.equal(res.reason, "handoff_next_has_work");
  assert.equal(called, false);
});

// 7. Wiring check: both Standalone and SpecKit loops wire runNoChangeTaskVerify before continuation/no-progress
check("wiring: autopilot.mjs wires runNoChangeTaskVerify in BOTH standalone and SpecKit loops", () => {
  const auto = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");

  assert.ok(auto.includes("function runNoChangeTaskVerify("), "runNoChangeTaskVerify helper missing");
  assert.ok(auto.includes("evaluateNoChangeTaskVerify("), "runNoChangeTaskVerify must delegate to evaluateNoChangeTaskVerify");

  const cappedCalls = auto.match(/runNoChangeTaskVerify\(c,s,\{task:phaseTasks\[taskIndex\],touchedFiles:taskImpl\.touchedFiles,cwd:repo\}\)/g) || [];
  assert.equal(cappedCalls.length, 2, "expected 2 capped call sites (Standalone + SpecKit)");

  const voluntaryCalls = auto.match(/runNoChangeTaskVerify\(c,s,\{task:phaseTasks\[taskIndex\],touchedFiles:taskImpl\.touchedFiles,voluntaryStop:true,handoffNote:readHandoffNote\((?:mission|missionIdentity),taskDisplayRef\(phaseTasks\[taskIndex\],taskIndex\),taskIndex\),cwd:repo\}\)/g) || [];
  assert.equal(voluntaryCalls.length, 2, "expected 2 voluntary-stop call sites passing voluntaryStop:true + readHandoffNote (Standalone + SpecKit)");

  const logs = auto.match(/Task \$\{taskId\}: no file changes; orchestrator ran its Verify command — passed, task done/g) || [];
  assert.equal(logs.length, 4, "expected exact pass log line at all 4 call sites");

  const volLogs = auto.match(/Task \$\{taskId\}: voluntary stop with empty hand-off Next; orchestrator ran its Verify command — passed, task done/g) || [];
  assert.equal(volLogs.length, 2, "expected voluntary-stop pass log line at both attempted sites");

  const briefNotes = auto.match(/formatTaskVerifyFailureNote\(s,taskContScope\)/g) || [];
  assert.equal(briefNotes.length, 2, "both loops must append verify failure output to next session brief");

  const setNotes = auto.match(/setTaskVerifyFailureNote\(s,taskContScope,ncVerify\)/g) || [];
  assert.equal(setNotes.length, 4, "both loops must record verify failure output at capped and attempted sites");
});

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
