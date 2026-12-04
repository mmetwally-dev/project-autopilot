#!/usr/bin/env node
// Backlog #4 regression tests: SpecKit tasks stage carrying plan-review
// findings may edit spec-stage artifacts (spec.md, checklists/**) in addition
// to plan-stage artifacts in the same feature directory, while plain (non-revision,
// non-carried) tasks rounds still reject spec.md as wrong_stage_artifact, and
// .specify/feature.json, CLAUDE.md, and other feature directories remain rejected.
import fs from "node:fs";
import { evaluatePlanningWriteBoundary } from "./planning-boundary.mjs";
import {
  recordSpeckitCarriedFindings,
  speckitCarriedFindingsPlannerNote
} from "./plan-review-rounds.mjs";

let passed = 0;
let failures = 0;
function check(name, condition) {
  if (condition) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL ${name}`);
  }
}

const featureDir = "015-sampleapp-010";
const base = `specs/${featureDir}/`;
const specRel = `${base}spec.md`;
const checklistRel = `${base}checklists/x.md`;
const dataModelRel = `${base}data-model.md`;
const tasksRel = `${base}tasks.md`;

// 1. Tasks carried-forward round accepts spec.md, checklists/x.md, and data-model.md
for (const rel of [specRel, checklistRel, dataModelRel]) {
  const res = evaluatePlanningWriteBoundary({
    stage: "tasks",
    touchedFiles: [tasksRel, rel],
    resolvedFeatureDir: featureDir,
    preexistingFeatureDirs: [],
    allowCarriedEarlierStage: true
  });
  check(`tasks (carried): allows ${rel}`, res.ok === true && res.violations.length === 0);
}

{
  const res = evaluatePlanningWriteBoundary({
    stage: "tasks",
    touchedFiles: [tasksRel, specRel, checklistRel, dataModelRel],
    resolvedFeatureDir: featureDir,
    preexistingFeatureDirs: [],
    allowCarriedEarlierStage: true
  });
  check("tasks (carried): allows spec.md, checklists/x.md, and data-model.md together",
    res.ok === true && res.violations.length === 0);
}

// 2. Plain (non-revision, non-carried) tasks round rejects spec.md as wrong_stage_artifact
{
  const res = evaluatePlanningWriteBoundary({
    stage: "tasks",
    touchedFiles: [tasksRel, specRel],
    resolvedFeatureDir: featureDir,
    preexistingFeatureDirs: [],
    revision: false,
    allowCarriedEarlierStage: false
  });
  const v = res.violations.find((item) => item.path === specRel);
  check("tasks (plain): rejects spec.md as wrong_stage_artifact",
    res.ok === false && v?.reason === "wrong_stage_artifact");
}

// 3. .specify/feature.json and CLAUDE.md are still rejected in tasks carried mode
for (const forbidden of [".specify/feature.json", "CLAUDE.md"]) {
  const res = evaluatePlanningWriteBoundary({
    stage: "tasks",
    touchedFiles: [tasksRel, forbidden],
    resolvedFeatureDir: featureDir,
    preexistingFeatureDirs: [],
    allowCarriedEarlierStage: true,
    readFile: (p) => p === ".specify/feature.json" ? JSON.stringify({ feature_directory: `specs/${featureDir}` }) : null
  });
  const v = res.violations.find((item) => item.path === forbidden);
  check(`tasks (carried): rejects ${forbidden} as wrong_stage_artifact`,
    res.ok === false && v?.reason === "wrong_stage_artifact");
}

// 4. Another feature's spec.md is still rejected (preexisting and non-preexisting)
{
  const preexistingOther = evaluatePlanningWriteBoundary({
    stage: "tasks",
    touchedFiles: [tasksRel, "specs/001-existing/spec.md"],
    resolvedFeatureDir: featureDir,
    preexistingFeatureDirs: ["001-existing"],
    allowCarriedEarlierStage: true
  });
  const v = preexistingOther.violations.find((item) => item.path === "specs/001-existing/spec.md");
  check("tasks (carried): rejects spec.md in a preexisting other feature dir",
    preexistingOther.ok === false && v?.reason === "preexisting_feature_directory");

  const otherFeature = evaluatePlanningWriteBoundary({
    stage: "tasks",
    touchedFiles: [tasksRel, "specs/016-other/spec.md"],
    resolvedFeatureDir: featureDir,
    preexistingFeatureDirs: [],
    allowCarriedEarlierStage: true
  });
  const v2 = otherFeature.violations.find((item) => item.path === "specs/016-other/spec.md");
  check("tasks (carried): rejects spec.md in a different feature dir",
    otherFeature.ok === false && v2?.reason === "different_feature_directory");
}

// 5. Planner note for a carried plan finding contains the new wording
{
  const s = {};
  recordSpeckitCarriedFindings(s, "plan", ["Record it in data-model §3, plan WP2/WP6 and spec.md:327 (drop 'no migration')"]);
  const note = speckitCarriedFindingsPlannerNote(s, "tasks");
  check("carried brief (plan -> tasks): instructs fixing in plan.md or cited plan/spec-stage file",
    note.includes("fix them in plan.md or the plan/spec-stage file each finding cites (e.g. data-model.md, spec.md) as part of this round"));
}

// 6. boundaryNoteFor (tasks, carried) mentions spec.md and checklists/**
{
  const src = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
  const start = src.indexOf("function boundaryNoteFor(");
  if (start < 0) throw new Error("function boundaryNoteFor not found in autopilot.mjs");
  let depth = 0;
  let i = src.indexOf("{", src.indexOf(")", start));
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) break;
  }
  const fnText = src.slice(start, i + 1);
  const boundaryNoteFor = new Function(
    "CLAUDE_MD_MARKER_BEGIN",
    "CLAUDE_MD_MARKER_END",
    `${fnText}; return boundaryNoteFor;`
  )("<!-- BEGIN -->", "<!-- END -->");
  const carriedNote = boundaryNoteFor("tasks", featureDir, { allowCarriedEarlierStage: true });
  check("boundaryNoteFor (tasks, carried): mentions spec.md and checklists/**",
    carriedNote.includes("Carried-findings mode:") && carriedNote.includes("spec.md") && carriedNote.includes("checklists/**"));
}

if (failures) {
  console.error(`${failures} backlog-c4 tasks-carried-spec-boundary check(s) failed.`);
  process.exit(1);
}
console.log(`backlog-c4 tasks-carried-spec-boundary tests: PASS (${passed}/${passed} checks)`);
