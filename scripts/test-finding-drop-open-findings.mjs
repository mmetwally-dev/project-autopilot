#!/usr/bin/env node
// Regression test for Bug #4: `ap finding drop` removes the finding from
// reviewOpenFindings and prevents later updateReviewOpenFindings merges from
// re-adding it via "previous" or "remainingEarlier".
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  formatReviewOpenFindingsBrief,
  loadReviewOpenFindings,
  updateReviewOpenFindings,
} from "./review-feedback.mjs";
import {
  makeFixtureRepo,
  writeConfig,
  withoutOuterGitGuard,
} from "./test-fixtures/workflow-order-harness.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const autopilot = path.join(here, "autopilot.mjs");
const cleanEnv = withoutOuterGitGuard(process.env);

const repo = makeFixtureRepo("finding-drop-open-");
try {
  writeConfig(repo, { planningFramework: "standalone" });
  const statePath = path.join(repo, ".autopilot", "state.json");

  const f1Text = "src/keep.mjs:10: Keep this finding open Required correction: fix keep.mjs";
  const f3Raw = {
    location: "src/drop.mjs:42",
    problem: "Drop this false-positive finding",
    correction: "No change needed",
  };
  const f3Text = "src/drop.mjs:42: Drop this false-positive finding Required correction: No change needed";
  const phaseKey = "standalone-phase:7";

  const initialState = {
    version: 1,
    phase: "implementing",
    step: "implementer",
    phaseIndex: 7,
    attempt: 2,
    mission: "011-sample-app",
    reviewFeedback: {
      [phaseKey]: { findings: [f1Text, f3Text], at: new Date().toISOString() },
    },
    reviewOpenFindings: {
      [phaseKey]: [
        { id: "F1", text: f1Text, raw: f1Text, tasks: [] },
        { id: "F3", text: f3Text, raw: f3Raw, tasks: [] },
      ],
    },
    codeReviewHistory: {
      [phaseKey]: [
        {
          round: 1,
          findings: [f1Text, f3Text],
          previous: [{ finding: `F3: ${f3Text}`, status: "not_fixed" }],
        },
      ],
    },
  };
  fs.writeFileSync(statePath, JSON.stringify(initialState, null, 2));

  const res = spawnSync(
    process.execPath,
    [autopilot, "finding", "drop", "2", "--note", "operator rejected", "--yes", "--repo", repo],
    { cwd: repo, encoding: "utf8", env: cleanEnv, timeout: 60000, shell: false },
  );
  assert.equal(res.status, 0, `ap finding drop failed: ${res.stdout}\n${res.stderr}`);
  // 1 reviewFeedback + 1 reviewOpenFindings + 1 history.findings + 1 history.previous = 4 occurrences
  assert.match(res.stdout, /4 occurrence\(s\) removed/, `expected 4 occurrences removed, got: ${res.stdout}`);

  const after = JSON.parse(fs.readFileSync(statePath, "utf8"));

  // (a) open-findings store no longer has F3
  const openAfterDrop = loadReviewOpenFindings(after, phaseKey);
  assert.equal(openAfterDrop.length, 1, `expected 1 open finding left, got ${JSON.stringify(openAfterDrop)}`);
  assert.equal(openAfterDrop[0].id, "F1");
  assert.ok(!openAfterDrop.some((e) => e.id === "F3" || e.text.includes("Drop this false-positive finding")));

  // (b) formatReviewOpenFindingsBrief output has no F3
  const briefAfterDrop = formatReviewOpenFindingsBrief(openAfterDrop);
  assert.ok(!briefAfterDrop.includes("F3"), `brief should not mention F3: ${briefAfterDrop}`);
  assert.ok(!briefAfterDrop.includes("Drop this false-positive finding"), `brief should not mention F3 text: ${briefAfterDrop}`);
  assert.ok(briefAfterDrop.includes("F1: "), `brief should still include F1: ${briefAfterDrop}`);

  // (c) a following merge with a reviewer "previous" list mentioning F3 as not_fixed does not re-add it
  const mergeResult = updateReviewOpenFindings(after, phaseKey, {
    newFindings: [],
    previous: [
      { finding: `F3: ${f3Text}`, status: "not_fixed" },
      { finding: `F1: ${f1Text}`, status: "not_fixed" },
    ],
  });
  assert.equal(mergeResult.openFindings.length, 1, `merge should keep only F1, got ${JSON.stringify(mergeResult.openFindings)}`);
  assert.equal(mergeResult.openFindings[0].id, "F1");
  assert.ok(!mergeResult.openFindings.some((e) => e.id === "F3" || e.text.includes("Drop this false-positive finding")));

  // Also ensure re-raising F3 in newFindings does not re-add it
  const reRaiseResult = updateReviewOpenFindings(after, phaseKey, {
    newFindings: [f3Raw],
    previous: [{ finding: "F3", status: "not_fixed" }],
  });
  assert.equal(reRaiseResult.openFindings.length, 1);
  assert.equal(reRaiseResult.openFindings[0].id, "F1");

  // (d) a different finding (F1) is unaffected
  const briefAfterMerge = formatReviewOpenFindingsBrief(loadReviewOpenFindings(after, phaseKey));
  assert.ok(briefAfterMerge.includes("F1: "), `F1 should remain in brief: ${briefAfterMerge}`);
  assert.ok(briefAfterMerge.includes("Keep this finding open"), `F1 text should remain in brief: ${briefAfterMerge}`);

  console.log("PASS test-finding-drop-open-findings");
} finally {
  fs.rmSync(repo, { recursive: true, force: true });
}
