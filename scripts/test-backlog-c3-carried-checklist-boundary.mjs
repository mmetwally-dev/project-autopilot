#!/usr/bin/env node
// Backlog #3 regression tests: spec-stage checklists (specs/<feature>/checklists/**)
// are allowed during plan carried-forward rounds, plan revisions, and tasks
// revisions in the same feature directory, while plain (non-revision,
// non-carried) plan rounds reject them as wrong_stage_artifact, and
// .specify/feature.json and other feature directories remain rejected.
import {
  evaluatePlanningWriteBoundary,
  isSpecStageArtifact
} from "./planning-boundary.mjs";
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

const featureDir = "015-expiry-renewal-lifecycle";
const base = `specs/${featureDir}/`;
const checklistRel = `${base}checklists/x.md`;
const nestedChecklistRel = `${base}checklists/nested/d2-sidebar-checklist.md`;

// 0. Helper check: isSpecStageArtifact accepts spec.md and checklists/<name>, rejects directory-only or feature.json
check("isSpecStageArtifact: accepts spec.md", isSpecStageArtifact(`${base}spec.md`, featureDir) === true);
check("isSpecStageArtifact: accepts checklists/x.md", isSpecStageArtifact(checklistRel, featureDir) === true);
check("isSpecStageArtifact: rejects bare checklists/ without file name", isSpecStageArtifact(`${base}checklists/`, featureDir) === false);
check("isSpecStageArtifact: rejects .specify/feature.json", isSpecStageArtifact(".specify/feature.json", featureDir) === false);

// 1. Plan carried-forward round accepts checklists/x.md (and nested checklists)
for (const rel of [checklistRel, nestedChecklistRel]) {
  const res = evaluatePlanningWriteBoundary({
    stage: "plan",
    touchedFiles: [`${base}plan.md`, rel],
    resolvedFeatureDir: featureDir,
    preexistingFeatureDirs: [],
    allowCarriedEarlierStage: true
  });
  check(`plan (carried): allows ${rel}`, res.ok === true && res.violations.length === 0);
}

// 2. Plan revision accepts checklists/x.md
{
  const res = evaluatePlanningWriteBoundary({
    stage: "plan",
    touchedFiles: [`${base}plan.md`, checklistRel],
    resolvedFeatureDir: featureDir,
    preexistingFeatureDirs: [],
    revision: true
  });
  check("plan (revision): allows checklists/x.md", res.ok === true && res.violations.length === 0);
}

// 3. Plain (non-revision, non-carried) plan round rejects checklists/x.md as wrong_stage_artifact
{
  const res = evaluatePlanningWriteBoundary({
    stage: "plan",
    touchedFiles: [`${base}plan.md`, checklistRel],
    resolvedFeatureDir: featureDir,
    preexistingFeatureDirs: [],
    revision: false,
    allowCarriedEarlierStage: false
  });
  const v = res.violations.find((item) => item.path === checklistRel);
  check("plan (plain): rejects checklists/x.md as wrong_stage_artifact",
    res.ok === false && v?.reason === "wrong_stage_artifact");
}

// 4. Tasks revision accepts checklists/x.md
{
  const res = evaluatePlanningWriteBoundary({
    stage: "tasks",
    touchedFiles: [`${base}tasks.md`, checklistRel],
    resolvedFeatureDir: featureDir,
    preexistingFeatureDirs: [],
    revision: true
  });
  check("tasks (revision): allows checklists/x.md", res.ok === true && res.violations.length === 0);
}

// 5. .specify/feature.json is still rejected across plan carried, plan revision, and tasks revision
for (const [label, opts] of [
  ["plan (carried)", { stage: "plan", touchedFiles: [`${base}plan.md`, ".specify/feature.json"], allowCarriedEarlierStage: true }],
  ["plan (revision)", { stage: "plan", touchedFiles: [`${base}plan.md`, ".specify/feature.json"], revision: true }],
  ["tasks (revision)", { stage: "tasks", touchedFiles: [`${base}tasks.md`, ".specify/feature.json"], revision: true }]
]) {
  const res = evaluatePlanningWriteBoundary({
    ...opts,
    resolvedFeatureDir: featureDir,
    preexistingFeatureDirs: [],
    readFile: (p) => p === ".specify/feature.json" ? JSON.stringify({ feature_directory: `specs/${featureDir}` }) : null
  });
  const v = res.violations.find((item) => item.path === ".specify/feature.json");
  check(`${label}: rejects .specify/feature.json as wrong_stage_artifact`,
    res.ok === false && v?.reason === "wrong_stage_artifact");
}

// 6. Different feature dir's checklist is still rejected (preexisting and non-preexisting)
{
  const preexistingOther = evaluatePlanningWriteBoundary({
    stage: "plan",
    touchedFiles: [`${base}plan.md`, "specs/001-existing/checklists/x.md"],
    resolvedFeatureDir: featureDir,
    preexistingFeatureDirs: ["001-existing"],
    allowCarriedEarlierStage: true
  });
  const v = preexistingOther.violations.find((item) => item.path === "specs/001-existing/checklists/x.md");
  check("plan (carried): rejects checklist in a preexisting other feature dir",
    preexistingOther.ok === false && v?.reason === "preexisting_feature_directory");

  const otherFeature = evaluatePlanningWriteBoundary({
    stage: "plan",
    touchedFiles: [`${base}plan.md`, "specs/016-other/checklists/x.md"],
    resolvedFeatureDir: featureDir,
    preexistingFeatureDirs: [],
    revision: true
  });
  const v2 = otherFeature.violations.find((item) => item.path === "specs/016-other/checklists/x.md");
  check("plan (revision): rejects checklist in a different feature dir",
    otherFeature.ok === false && v2?.reason === "different_feature_directory");
}

// 7. Carried-findings brief text for spec -> plan mentions spec.md or spec-stage file (e.g. checklists/)
{
  const s = {};
  recordSpeckitCarriedFindings(s, "specify", ["[DOC] fix checklists/d2-sidebar-checklist.md"]);
  const note = speckitCarriedFindingsPlannerNote(s, "plan");
  check("carried brief (spec -> plan): instructs fixing in spec.md or cited spec-stage file (e.g. checklists/)",
    note.includes("fix them in spec.md or the spec-stage file each finding cites (e.g. checklists/) as part of this round"));
}

if (failures) {
  console.error(`${failures} backlog-c3 carried-checklist-boundary check(s) failed.`);
  process.exit(1);
}
console.log(`backlog-c3 carried-checklist-boundary tests: PASS (${passed}/${passed} checks)`);
