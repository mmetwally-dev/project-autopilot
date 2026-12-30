#!/usr/bin/env node
// Item 9: an unlinked code-review/verifier finding ("Findings not linked to a
// specific task") must get ONE whole-phase implementer run for the phase,
// not one fresh run per task (e.g. 1 run instead of 5 for T059-T063).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  recordFindingTasks,
  loadFindingTasks,
  classifyUnlinkedReviewFindings,
  recordTaskOwnership,
} from "./finding-task-locality.mjs";
import { saveReviewFeedback, loadReviewFeedback } from "./review-feedback.mjs";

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

const FIVE_TASKS = ["T059", "T060", "T061", "T062", "T063"];
const DIGEST = "digest-phase-5-tasks";
const FACTS = {
  T059: { summary: "implemented T059", files: ["src/a.ts"] },
  T060: { summary: "implemented T060", files: ["src/b.ts"] },
  T061: { summary: "implemented T061", files: ["src/c.ts"] },
  T062: { summary: "implemented T062", files: ["src/d.ts"] },
  T063: { summary: "implemented T063", files: ["src/e.ts"] },
};

function recordScenario(rawFindings, { extraSetup = null } = {}) {
  const state = {};
  if (extraSetup) extraSetup(state);
  const key = "phase-0";
  saveReviewFeedback(state, key, rawFindings);
  recordFindingTasks(state, key, {
    phaseTaskDigest: DIGEST,
    findings: rawFindings,
    taskIds: FIVE_TASKS,
    factsByTask: FACTS,
    revision: 1,
    carryAllowed: true,
  });
  const findings = loadReviewFeedback(state, key);
  const record = loadFindingTasks(state, key, { phaseTaskDigest: DIGEST });
  return { state, findings, record };
}

// 1. One unlinked reviewer finding + 5 phase tasks -> eligible for single whole-phase run
check("1 unlinked reviewer finding + 5 phase tasks -> eligible, exactly 1 implementer run", () => {
  const { findings, record } = recordScenario([
    "Exported helper is missing a return type annotation",
  ]);
  assert.equal(findings.length, 1);
  assert.equal(record?.entries?.length, 1);
  assert.equal(record.entries[0].source, "none");

  const res = classifyUnlinkedReviewFindings({ findings, record, revision: 2 });
  assert.equal(res.eligible, true);
  assert.equal(res.hasCrossPhase, false);
  assert.deepEqual(res.unlinkedFindings, findings);

  // Simulate retry dispatch: 1 whole-phase pass instead of 5 per-task runs.
  let implementerRuns = 0;
  let unlinkedReviewHandled = false;
  if (res.eligible) {
    implementerRuns += 1;
    unlinkedReviewHandled = true;
  }
  if (!unlinkedReviewHandled) {
    for (const _taskId of FIVE_TASKS) {
      implementerRuns += 1;
    }
  }
  assert.equal(implementerRuns, 1, "must launch exactly 1 implementer run, not 5");
});

// 2. Multiple unlinked findings -> still 1 whole-phase run carrying all of them
check("2 unlinked findings + 5 phase tasks -> eligible with both findings in 1 run", () => {
  const { findings, record } = recordScenario([
    "Missing error handling for empty payload",
    "Retry backoff cap is not enforced",
  ]);
  const res = classifyUnlinkedReviewFindings({ findings, record, revision: 2 });
  assert.equal(res.eligible, true);
  assert.equal(res.unlinkedFindings.length, 2);
});

// 3. Task-linked finding (declared) -> NOT eligible (uses normal per-task carry path)
check("declared task-linked finding -> not eligible for unlinked pass", () => {
  const { findings, record } = recordScenario([
    { tasks: ["T059"], location: "src/a.ts:10", problem: "Off-by-one bug" },
  ]);
  const res = classifyUnlinkedReviewFindings({ findings, record, revision: 2 });
  assert.equal(res.eligible, false);
  assert.deepEqual(res.unlinkedFindings, []);
});

// 4. File-linked finding -> NOT eligible
check("file-linked finding -> not eligible for unlinked pass", () => {
  const { findings, record } = recordScenario([
    { location: "src/b.ts:22", problem: "Unhandled null value" },
  ]);
  const res = classifyUnlinkedReviewFindings({ findings, record, revision: 2 });
  assert.equal(res.eligible, false);
});

// 5. Mixed (1 declared + 1 unlinked) -> NOT eligible (do not skip linked task work)
check("mixed declared + unlinked findings -> not eligible", () => {
  const { findings, record } = recordScenario([
    { tasks: ["T059"], location: "src/a.ts:10", problem: "Off-by-one bug" },
    "General unlinked finding without file or task",
  ]);
  const res = classifyUnlinkedReviewFindings({ findings, record, revision: 2 });
  assert.equal(res.eligible, false);
  assert.equal(res.unlinkedFindings.length, 1);
});

// 6. Explicit phase-wide finding (tasks: []) -> NOT eligible
check("explicit phase-wide finding -> not eligible", () => {
  const { findings, record } = recordScenario([
    { tasks: [], problem: "All phase tasks violate naming convention" },
  ]);
  const res = classifyUnlinkedReviewFindings({ findings, record, revision: 2 });
  assert.equal(res.eligible, false);
});

// 7. Cross-phase finding + unlinked finding -> eligible (cross-phase handled separately)
check("cross-phase + unlinked finding -> eligible with hasCrossPhase:true", () => {
  const { findings, record } = recordScenario(
    [
      { location: "src/earlier.ts:5", problem: "Earlier phase helper broken" },
      "Unlinked general finding",
    ],
    {
      extraSetup: (state) => {
        recordTaskOwnership(state, {
          taskId: "T001",
          phaseIndex: 0,
          phaseNumber: 1,
          phaseName: "Earlier",
          taskText: "Build earlier helper",
          files: ["src/earlier.ts"],
          summary: "done",
        });
      },
    },
  );
  const res = classifyUnlinkedReviewFindings({ findings, record, revision: 2 });
  assert.equal(res.eligible, true);
  assert.equal(res.hasCrossPhase, true);
  assert.equal(res.unlinkedFindings.length, 1);
});

// 8. Stale revision or missing/misaligned record -> fails closed (eligible: false)
check("stale revision or missing record -> fails closed", () => {
  const { findings, record } = recordScenario(["Unlinked finding"]);
  assert.equal(classifyUnlinkedReviewFindings({ findings, record, revision: 1 }).eligible, false);
  assert.equal(classifyUnlinkedReviewFindings({ findings, record, revision: 3 }).eligible, false);
  assert.equal(classifyUnlinkedReviewFindings({ findings, record: null, revision: 2 }).eligible, false);
  assert.equal(classifyUnlinkedReviewFindings({ findings: [], record, revision: 2 }).eligible, false);
});

// 9. Source wiring in autopilot.mjs: both standalone and SpecKit loops wired identically
check("autopilot.mjs wires runUnlinkedReviewImplementerPass in BOTH standalone and SpecKit loops", () => {
  const auto = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
  const helperIdx = auto.indexOf("async function runUnlinkedReviewImplementerPass(");
  assert.ok(helperIdx > 0, "runUnlinkedReviewImplementerPass helper missing");

  const sharedLauncherIdx = auto.indexOf("async function launchUnlinkedPhaseImplementer(");
  assert.ok(sharedLauncherIdx > 0, "launchUnlinkedPhaseImplementer helper missing");
  const sharedLauncherBody = auto.slice(sharedLauncherIdx, auto.indexOf("async function runUnlinkedGateImplementerPass(", sharedLauncherIdx));
  assert.ok(sharedLauncherBody.includes("wholePhasePass:true"), "shared launcher must use wholePhasePass:true");
  assert.ok(sharedLauncherBody.includes("capEnabled:true"), "shared launcher must pass capEnabled:true");

  const standaloneCall = auto.indexOf('runUnlinkedReviewImplementerPass({\n            framework:"standalone",');
  const speckitCall = auto.indexOf('runUnlinkedReviewImplementerPass({\n          framework:"speckit",');
  assert.ok(standaloneCall > 0, "standalone loop must call runUnlinkedReviewImplementerPass");
  assert.ok(speckitCall > standaloneCall, "SpecKit loop must call runUnlinkedReviewImplementerPass");

  const loopGuards = auto.match(/for\(;!unlinkedPass\.handled&&!unlinkedReviewHandled(?:&&![^;)]+)*;\)/g) || [];
  assert.equal(loopGuards.length, 2, "both standalone and SpecKit per-task loops must skip when unlinkedReviewHandled is true");
});

// 10. Every function called inside runUnlinkedReviewImplementerPass is defined or imported in autopilot.mjs
check("every function called inside runUnlinkedReviewImplementerPass is defined or imported in autopilot.mjs", () => {
  const auto = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
  assert.ok(auto.includes("function snapshotFactsFileDigests("), "autopilot.mjs must define function snapshotFactsFileDigests(");

  const helperIdx = auto.indexOf("async function runUnlinkedReviewImplementerPass(");
  assert.ok(helperIdx > 0, "runUnlinkedReviewImplementerPass helper missing");
  const bodyStart = auto.indexOf("){", helperIdx) + 2;
  const bodyEnd = auto.indexOf("\nfunction ", bodyStart);
  assert.ok(bodyEnd > bodyStart, "could not locate end of runUnlinkedReviewImplementerPass");
  const body = auto.slice(bodyStart, bodyEnd);

  assert.ok(body.includes("snapshotFactsFileDigests("), "runUnlinkedReviewImplementerPass must call snapshotFactsFileDigests(");
  assert.ok(!body.includes("snapshotFactFileDigests("), "runUnlinkedReviewImplementerPass must not call snapshotFactFileDigests(");

  const stripped = body.replace(/\/\/.*$/gm, "").replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
  const keywords = new Set(["if", "for", "while", "switch", "catch", "return", "typeof", "await", "new", "throw"]);
  const called = new Set();
  for (const m of stripped.matchAll(/(^|[^.\w$])([a-zA-Z_$][\w$]*)\s*\(/g)) {
    if (!keywords.has(m[2])) called.add(m[2]);
  }
  assert.ok(called.size > 0, "expected at least one function call in runUnlinkedReviewImplementerPass");
  for (const fn of called) {
    const defOrImport = new RegExp(`(?:(?:async\\s+)?function\\s+${fn}\\b|(?:const|let|var)\\s+${fn}\\b|import\\s+[^;]*\\b${fn}\\b)`);
    assert.ok(defOrImport.test(auto), `called function ${fn}() in runUnlinkedReviewImplementerPass is not defined or imported in autopilot.mjs`);
  }
});

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
