#!/usr/bin/env node
// Bug A (#10): pre-check failure output -> per-file findings + finding-task locality.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parsePrecheckFailureFindings } from "./phase-precheck.mjs";
import {
  recordFindingTasks,
  loadFindingTasks,
  carryDecision,
  classifyUnlinkedReviewFindings,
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

// 1. tsc format: path(line,col): error TS..., including Next.js [locale]/(admin) paths & continuations
check("parser: tsc output produces one finding per file with Next.js paths and continuations", () => {
  const output = [
    "\x1b[31mapps/web/src/app/[locale]/(admin)/admin/dashboard-links.test.ts(21,5): error TS2322: Type 'string' is not assignable to type 'number'.\x1b[0m",
    "  Property 'href' is missing in type '{}'.",
    "apps/web/src/app/[locale]/(admin)/admin/dashboard-links.test.ts(27,3): error TS2345: Argument of type 'null' is not assignable.",
    "src/lib/admin/dashboard/index.ts(51,12): error TS7006: Parameter 'x' implicitly has an 'any' type.",
  ].join("\n");

  const findings = parsePrecheckFailureFindings({ command: "npm run type-check", output });
  assert.equal(findings.length, 2);
  assert.equal(findings[0].location, "apps/web/src/app/[locale]/(admin)/admin/dashboard-links.test.ts");
  assert.ok(findings[0].text.startsWith("apps/web/src/app/[locale]/(admin)/admin/dashboard-links.test.ts: Pre-check npm run type-check failed:\n"));
  assert.ok(findings[0].text.includes("error TS2322"));
  assert.ok(findings[0].text.includes("Property 'href' is missing"));
  assert.ok(findings[0].text.includes("error TS2345"));

  assert.equal(findings[1].location, "src/lib/admin/dashboard/index.ts");
  assert.ok(findings[1].text.startsWith("src/lib/admin/dashboard/index.ts: Pre-check npm run type-check failed:\n"));
  assert.ok(findings[1].text.includes("error TS7006"));
});

// 2. eslint format: absolute header paths normalized via repo + indented diagnostics
check("parser: eslint output normalizes absolute paths to repo-relative per-file findings", () => {
  const repo = "/workspace/my-app";
  const output = [
    "",
    "/workspace/my-app/src/components/Card.tsx",
    "  12:5   error    Unexpected any  @typescript-eslint/no-explicit-any",
    "  18:10  warning  Unused var      no-unused-vars",
    "",
    "/workspace/my-app/src/utils/format.ts",
    "   3:1   error    Missing semicolon  semi",
    "",
    "✖ 3 problems (2 errors, 1 warning)",
  ].join("\n");

  const findings = parsePrecheckFailureFindings({ command: "npm run lint", output, repo });
  assert.equal(findings.length, 2);
  assert.equal(findings[0].location, "src/components/Card.tsx");
  assert.ok(findings[0].text.includes("12:5   error    Unexpected any"));
  assert.ok(findings[0].text.includes("18:10  warning  Unused var"));
  assert.equal(findings[1].location, "src/utils/format.ts");
  assert.ok(findings[1].text.includes("Missing semicolon"));
});

// 3. generic path:line:col format (and skips stack frames / node_modules)
check("parser: generic path:line:col output extracts repo-relative files and ignores node_modules/stack frames", () => {
  const output = [
    "./src/api/client.ts:42:10: error: cannot resolve symbol",
    "  at fetchJson (src/api/other.ts:10:2)",
    "node_modules/pkg/index.js:1:1: error: ignored",
    "src/api/server.ts:7:3 - error TS2304: Cannot find name 'Foo'.",
  ].join("\n");

  const findings = parsePrecheckFailureFindings({ command: "pnpm check", output });
  assert.equal(findings.length, 2);
  assert.equal(findings[0].location, "src/api/client.ts");
  assert.equal(findings[1].location, "src/api/server.ts");
});

// 4. none-found fallback: keeps single whole-output string finding
check("parser: output with no extractable file falls back to single whole-output finding", () => {
  const output = "Command failed: heap out of memory\nFATAL ERROR: Reached heap limit";
  const findings = parsePrecheckFailureFindings({ command: "npm run type-check", output });
  assert.equal(findings.length, 1);
  assert.equal(typeof findings[0], "string");
  assert.equal(findings[0], `Pre-check failed (npm run type-check):\n${output}`);
});

// 5. per-file line cap (~40 lines)
check("parser: caps each file finding to maxLinesPerFile (default 40)", () => {
  const lines = Array.from({ length: 65 }, (_, i) => `src/big.ts(${i + 1},1): error TS2322: bad line ${i + 1}`);
  const findings = parsePrecheckFailureFindings({ command: "tsc --noEmit", output: lines.join("\n") });
  assert.equal(findings.length, 1);
  const bodyLines = findings[0].problem.split("\n").slice(1);
  assert.equal(bodyLines.length, 40);
  assert.ok(bodyLines[39].includes("+26 more lines"));
});

// 6. Locality integration: 3 tasks, tsc error in task 2's file only -> only task 2 re-runs
check("locality: 3 tasks + tsc error in task 2's file -> tasks 1 & 3 carried, only task 2 re-runs", () => {
  const state = {};
  const key = "phase-0";
  const digest = "digest-3-tasks";
  const taskIds = ["T1", "T2", "T3"];
  const factsByTask = {
    T1: { summary: "implemented a", files: ["src/a.ts"] },
    T2: { summary: "implemented b", files: ["src/b.ts"] },
    T3: { summary: "implemented c", files: ["src/c.ts"] },
  };
  const precheckFindings = parsePrecheckFailureFindings({
    command: "npm run type-check",
    output: "src/b.ts(14,3): error TS2322: Type 'string' is not assignable to type 'number'.",
  });

  saveReviewFeedback(state, key, precheckFindings);
  recordFindingTasks(state, key, {
    phaseTaskDigest: digest,
    findings: precheckFindings,
    taskIds,
    factsByTask,
    revision: 1,
    carryAllowed: true,
  });

  const savedFindings = loadReviewFeedback(state, key);
  const record = loadFindingTasks(state, key, { phaseTaskDigest: digest });
  assert.equal(record?.allMapped, true);
  assert.deepEqual(record?.affected, ["T2"]);
  assert.equal(classifyUnlinkedReviewFindings({ findings: savedFindings, record, revision: 2 }).eligible, false);

  const emptyProgress = { implementer: { completedTaskIds: [], factsByTask: {} } };
  const reran = [];
  const carried = [];
  for (const id of taskIds) {
    const decision = carryDecision({ record, taskId: id, revision: 2, progress: emptyProgress });
    if (decision.carry) carried.push(id);
    else reran.push(id);
  }
  assert.deepEqual(carried, ["T1", "T3"]);
  assert.deepEqual(reran, ["T2"]);
});

// 7. Locality integration: file owned by NO task -> routes to single phase task (other tasks carried), never all tasks
check("locality: precheck error in file owned by no task -> single task runs, others carried", () => {
  const state = {};
  const key = "phase-0";
  const digest = "digest-3-tasks";
  const taskIds = ["T1", "T2", "T3"];
  const factsByTask = {
    T1: { summary: "implemented a", files: ["src/a.ts"] },
    T2: { summary: "implemented b", files: ["src/b.ts"] },
    T3: { summary: "implemented c", files: ["src/c.ts"] },
  };
  const precheckFindings = parsePrecheckFailureFindings({
    command: "npm run type-check",
    output: "src/unowned.ts(9,1): error TS2304: Cannot find name 'X'.",
  });

  saveReviewFeedback(state, key, precheckFindings);
  recordFindingTasks(state, key, {
    phaseTaskDigest: digest,
    findings: precheckFindings,
    taskIds,
    factsByTask,
    revision: 1,
    carryAllowed: true,
  });

  const record = loadFindingTasks(state, key, { phaseTaskDigest: digest });
  assert.equal(record?.entries?.[0]?.source, "phase");
  assert.equal(record?.allMapped, true);
  assert.deepEqual(record?.affected, ["T1"]);
  const emptyProgress = { implementer: { completedTaskIds: [], factsByTask: {} } };
  const reran = taskIds.filter((id) => !carryDecision({ record, taskId: id, revision: 2, progress: emptyProgress }).carry);
  assert.equal(reran.length, 1);
});

// 8. Locality integration: no file extracted -> unlinked single whole-phase pass
check("locality: precheck error with no extractable file -> eligible for single unlinked whole-phase pass", () => {
  const state = {};
  const key = "phase-0";
  const digest = "digest-3-tasks";
  const taskIds = ["T1", "T2", "T3"];
  const factsByTask = {
    T1: { summary: "implemented a", files: ["src/a.ts"] },
    T2: { summary: "implemented b", files: ["src/b.ts"] },
    T3: { summary: "implemented c", files: ["src/c.ts"] },
  };
  const precheckFindings = parsePrecheckFailureFindings({
    command: "npm run type-check",
    output: "FATAL ERROR: JavaScript heap out of memory",
  });

  saveReviewFeedback(state, key, precheckFindings);
  recordFindingTasks(state, key, {
    phaseTaskDigest: digest,
    findings: precheckFindings,
    taskIds,
    factsByTask,
    revision: 1,
    carryAllowed: true,
  });

  const savedFindings = loadReviewFeedback(state, key);
  const record = loadFindingTasks(state, key, { phaseTaskDigest: digest });
  assert.equal(record?.entries?.[0]?.source, "none");
  const unlinked = classifyUnlinkedReviewFindings({ findings: savedFindings, record, revision: 2 });
  assert.equal(unlinked.eligible, true);
  assert.equal(unlinked.unlinkedFindings.length, 1);
});

// 8. Source/wiring check: both loops call shared handlePhasePrecheckFailure which calls recordPhaseFindingTasks
check("wiring: autopilot.mjs calls shared handlePhasePrecheckFailure + recordPhaseFindingTasks in BOTH loops", () => {
  const auto = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
  const helperIdx = auto.indexOf("function handlePhasePrecheckFailure(");
  assert.ok(helperIdx > 0, "handlePhasePrecheckFailure helper missing");
  const helperEnd = auto.indexOf("\nfunction ", helperIdx + 1);
  assert.ok(helperEnd > helperIdx, "could not locate end of handlePhasePrecheckFailure");
  const helperBody = auto.slice(helperIdx, helperEnd);

  assert.ok(helperBody.includes("parsePrecheckFailureFindings("), "helper must call parsePrecheckFailureFindings(");
  assert.ok(helperBody.includes("saveReviewFeedback("), "helper must call saveReviewFeedback(");
  assert.ok(helperBody.includes("recordPhaseFindingTasks(key, precheckFindings, true)"), "helper must call recordPhaseFindingTasks(key, precheckFindings, true)");
  assert.ok(
    helperBody.indexOf("recordPhaseFindingTasks(") < helperBody.indexOf("applyCheckpointTransition("),
    "recordPhaseFindingTasks must run before applyCheckpointTransition wipes roleProgress",
  );

  const calls = auto.match(/=handlePhasePrecheckFailure\(\{/g) || [];
  assert.equal(calls.length, 2, "both Standalone and SpecKit loops must call handlePhasePrecheckFailure");
  assert.ok(auto.includes('scope:`standalone:phase-${s.phaseIndex}`,precheck,impl,checkpoint,recordPhaseFindingTasks,applyCheckpointTransition'), "Standalone loop wiring missing");
  assert.ok(auto.includes('scope:`speckit:${phase.name}`,precheck,impl,checkpoint,recordPhaseFindingTasks,applyCheckpointTransition'), "SpecKit loop wiring missing");
});

function withWorkspaceFixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-precheck-ws-"));
  try {
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "monorepo", workspaces: ["apps/*"] }, null, 2));
    fs.mkdirSync(path.join(dir, "apps/web/src"), { recursive: true });
    fs.writeFileSync(path.join(dir, "apps/web/src/a.test.ts"), "export const a = 1;\n");
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 9a. Workspace normalization: npm `at location:` case
check("workspace: resolves relative tsc path via npm `at location:` inside repo", () => {
  withWorkspaceFixture((repoDir) => {
    const output = [
      "src/a.test.ts(10,3): error TS2322: Type 'string' is not assignable to type 'number'.",
      "npm ERR!   in workspace: sample-web@0.1.0",
      `npm ERR!   at location: ${path.join(repoDir, "apps/web")}`,
    ].join("\n");
    const findings = parsePrecheckFailureFindings({ command: "npm run type-check --workspace=apps/web", output, repo: repoDir });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].location, "apps/web/src/a.test.ts");
    assert.equal(findings[0].errors, 1);
  });
});

// 9b. Workspace normalization: package.json workspaces glob case (no `at location:`)
check("workspace: resolves relative tsc path via unique package.json workspaces glob", () => {
  withWorkspaceFixture((repoDir) => {
    const output = "src/a.test.ts(12,5): error TS2345: Argument of type 'null' is not assignable.";
    const findings = parsePrecheckFailureFindings({ command: "npm run type-check", output, repo: repoDir });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].location, "apps/web/src/a.test.ts");
  });
});

// 9c. Workspace normalization: ambiguous (same relative file in two workspaces) -> unchanged
check("workspace: ambiguous relative path in two workspaces stays unchanged", () => {
  withWorkspaceFixture((repoDir) => {
    fs.mkdirSync(path.join(repoDir, "apps/api/src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "apps/api/src/a.test.ts"), "export const a = 2;\n");
    const output = "src/a.test.ts(4,1): error TS2304: Cannot find name 'X'.";
    const findings = parsePrecheckFailureFindings({ command: "npm run type-check", output, repo: repoDir });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].location, "src/a.test.ts");
  });
});

// 9d. Workspace normalization: file existing at repo root -> unchanged
check("workspace: relative path existing at repo root stays unchanged", () => {
  withWorkspaceFixture((repoDir) => {
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src/a.test.ts"), "export const rootA = 1;\n");
    const output = "src/a.test.ts(2,1): error TS2304: Cannot find name 'RootX'.";
    const findings = parsePrecheckFailureFindings({ command: "npm run type-check", output, repo: repoDir });
    assert.equal(findings.length, 1);
    assert.equal(findings[0].location, "src/a.test.ts");
  });
});

// 9e. Integration: resolved workspace finding links to the task naming apps/web/src/...
check("workspace integration: resolved workspace finding links to owning task naming apps/web/src/...", () => {
  withWorkspaceFixture((repoDir) => {
    const state = {};
    const key = "phase-0";
    const digest = "digest-ws-tasks";
    const taskIds = ["T1", "T2", "T3"];
    const factsByTask = {
      T1: { summary: "api work", files: ["apps/api/src/index.ts"] },
      T2: { summary: "web test", files: ["apps/web/src/a.test.ts"] },
      T3: { summary: "docs", files: ["README.md"] },
    };
    const output = [
      "src/a.test.ts(21,5): error TS2322: Type 'string' is not assignable to type 'number'.",
      "npm ERR!   in workspace: sample-web@0.1.0",
      `npm ERR!   at location: ${path.join(repoDir, "apps/web")}`,
    ].join("\n");
    const precheckFindings = parsePrecheckFailureFindings({
      command: "npm run type-check --workspace=apps/web",
      output,
      repo: repoDir,
    });
    assert.equal(precheckFindings[0].location, "apps/web/src/a.test.ts");

    saveReviewFeedback(state, key, precheckFindings);
    recordFindingTasks(state, key, {
      phaseTaskDigest: digest,
      findings: precheckFindings,
      taskIds,
      factsByTask,
      revision: 1,
      carryAllowed: true,
    });

    const record = loadFindingTasks(state, key, { phaseTaskDigest: digest });
    assert.equal(record?.allMapped, true);
    assert.equal(record?.entries?.[0]?.source, "file");
    assert.deepEqual(record?.affected, ["T2"]);
  });
});

console.log(`\n${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
