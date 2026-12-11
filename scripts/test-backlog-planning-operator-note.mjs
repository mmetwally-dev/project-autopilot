#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { operatorPhaseNoteLineForTests } from "./autopilot.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const autopilotPath = path.join(root, "scripts", "autopilot.mjs");
const autopilotSrc = fs.readFileSync(autopilotPath, "utf8");

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`PASS ${name}`);
    return true;
  }
  failures += 1;
  console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
  return false;
}

// ---------------------------------------------------------------------------
// 1. CLI `ap rebase --yes --note` during phase="planning" persists & carries
//    across the whole mission (planning + every implementation/review phase)
// ---------------------------------------------------------------------------
const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "ap-planning-op-note-"));
try {
  const git = (args) => {
    const r = spawnSync("git", args, { cwd: tmpRepo, encoding: "utf8", shell: false });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  };
  git(["init", "-q"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(tmpRepo, "README.md"), "init\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "init"]);

  fs.mkdirSync(path.join(tmpRepo, ".autopilot"), { recursive: true });
  fs.writeFileSync(path.join(tmpRepo, ".autopilot", "config.json"), JSON.stringify({
    schema_version: "4.0",
    project: { planning_framework: "speckit" },
  }, null, 2));
  fs.writeFileSync(path.join(tmpRepo, ".autopilot", "state.json"), JSON.stringify({
    version: 1,
    phase: "planning",
    step: "review-plan",
    phaseIndex: 0,
    mission: "011-test",
  }, null, 2));

  const res = spawnSync(process.execPath, [autopilotPath, "rebase", "--yes", "--note", "use 5-minute read lag"], {
    cwd: tmpRepo,
    encoding: "utf8",
    shell: false,
  });
  check("ap rebase --yes --note during planning exits 0", res.status === 0, `${res.stdout}${res.stderr}`.slice(-500));

  const saved = JSON.parse(fs.readFileSync(path.join(tmpRepo, ".autopilot", "state.json"), "utf8"));
  check("stored operatorPhaseNote records text, phaseIndex:null, phase:'planning'",
    saved.operatorPhaseNote?.text === "use 5-minute read lag"
      && saved.operatorPhaseNote?.phaseIndex === null
      && saved.operatorPhaseNote?.phase === "planning",
    saved.operatorPhaseNote);

  // Role-specific wording during planning
  check("planner wording matches owner-decision override contract",
    operatorPhaseNoteLineForTests(saved, "planner") ===
      "Owner decision (ap rebase note) — overrides earlier review findings; revise the spec/plan to follow it: use 5-minute read lag",
    operatorPhaseNoteLineForTests(saved, "planner"));

  const expectedReviewLine =
    "Owner decision (ap rebase note): use 5-minute read lag. Findings that contradict it or ask for more than it requires are out of scope — do not raise them.";
  check("plan_reviewer wording marks contradicting findings out of scope",
    operatorPhaseNoteLineForTests(saved, "plan_reviewer") === expectedReviewLine,
    operatorPhaseNoteLineForTests(saved, "plan_reviewer"));

  // Planning-time note stays valid across every implementation/review/final phase
  for (const phaseIdx of [0, 1, 2]) {
    const phaseState = { ...saved, phase: "implementing", phaseIndex: phaseIdx };
    check(`implementer gets planning note in phase ${phaseIdx}`,
      operatorPhaseNoteLineForTests(phaseState, "implementer") === "Owner decision (ap rebase note): use 5-minute read lag",
      operatorPhaseNoteLineForTests(phaseState, "implementer"));
    for (const r of ["code_reviewer", "verifier", "final_review"]) {
      check(`${r} gets planning note in phase ${phaseIdx}`,
        operatorPhaseNoteLineForTests(phaseState, r) === expectedReviewLine,
        operatorPhaseNoteLineForTests(phaseState, r));
    }
  }

  // A newer `ap rebase --yes --note` replaces the old note
  const res2 = spawnSync(process.execPath, [autopilotPath, "rebase", "--yes", "--note", "use 10-minute read lag"], {
    cwd: tmpRepo,
    encoding: "utf8",
    shell: false,
  });
  check("second ap rebase --yes --note exits 0", res2.status === 0);
  const saved2 = JSON.parse(fs.readFileSync(path.join(tmpRepo, ".autopilot", "state.json"), "utf8"));
  check("newer note replaces the old note",
    operatorPhaseNoteLineForTests(saved2, "planner").includes("use 10-minute read lag")
      && !operatorPhaseNoteLineForTests(saved2, "planner").includes("5-minute"),
    saved2.operatorPhaseNote);

  // Escalated-during-planning rebase (e.g. SpecKit tasks write-boundary violation)
  // stores phase:'planning', phaseIndex:null and appears in planner & plan_reviewer after resume
  fs.writeFileSync(path.join(tmpRepo, ".autopilot", "state.json"), JSON.stringify({
    version: 1,
    phase: "escalated",
    step: "planning-write-boundary-violation",
    phaseIndex: 0,
    mission: "011-test",
    speckitFeatureDir: "011-test",
    planningWriteBoundaryViolation: { step: "tasks", violations: ["specs/011-test/spec.md"] },
    speckitPlanningCheckpoint: { step: "tasks", index: 4 },
  }, null, 2));
  const resEscPlan = spawnSync(process.execPath, [autopilotPath, "rebase", "--yes", "--note", "allow spec amendment in tasks"], {
    cwd: tmpRepo,
    encoding: "utf8",
    shell: false,
  });
  check("ap rebase --yes --note while escalated during planning exits 0",
    resEscPlan.status === 0, `${resEscPlan.stdout}${resEscPlan.stderr}`.slice(-500));
  const savedEscPlan = JSON.parse(fs.readFileSync(path.join(tmpRepo, ".autopilot", "state.json"), "utf8"));
  check("escalated-during-planning rebase stores phase:'planning', phaseIndex:null",
    savedEscPlan.operatorPhaseNote?.text === "allow spec amendment in tasks"
      && savedEscPlan.operatorPhaseNote?.phase === "planning"
      && savedEscPlan.operatorPhaseNote?.phaseIndex === null,
    savedEscPlan.operatorPhaseNote);
  const resumedPlanningState = { ...savedEscPlan, phase: "planning", step: "tasks" };
  check("escalated-during-planning note appears for planner after resume",
    operatorPhaseNoteLineForTests(resumedPlanningState, "planner") ===
      "Owner decision (ap rebase note) — overrides earlier review findings; revise the spec/plan to follow it: allow spec amendment in tasks",
    operatorPhaseNoteLineForTests(resumedPlanningState, "planner"));
  check("escalated-during-planning note appears for plan_reviewer after resume",
    operatorPhaseNoteLineForTests(resumedPlanningState, "plan_reviewer") ===
      "Owner decision (ap rebase note): allow spec amendment in tasks. Findings that contradict it or ask for more than it requires are out of scope — do not raise them.",
    operatorPhaseNoteLineForTests(resumedPlanningState, "plan_reviewer"));

  // Escalated-during-implementation rebase stays scoped to its phaseIndex
  fs.writeFileSync(path.join(tmpRepo, ".autopilot", "state.json"), JSON.stringify({
    version: 1,
    phase: "escalated",
    step: "speckit_task_not_converging",
    phaseIndex: 0,
    mission: "011-test",
    phaseExecutionCheckpoint: { framework: "speckit", mission: "011-test", phaseIndex: 0, stage: "implementer" },
  }, null, 2));
  const resEscImpl = spawnSync(process.execPath, [autopilotPath, "rebase", "--yes", "--note", "phase 0 impl only"], {
    cwd: tmpRepo,
    encoding: "utf8",
    shell: false,
  });
  check("ap rebase --yes --note while escalated during implementation exits 0",
    resEscImpl.status === 0, `${resEscImpl.stdout}${resEscImpl.stderr}`.slice(-500));
  const savedEscImpl = JSON.parse(fs.readFileSync(path.join(tmpRepo, ".autopilot", "state.json"), "utf8"));
  check("escalated-during-implementation rebase keeps phase:'escalated', phaseIndex:0",
    savedEscImpl.operatorPhaseNote?.phase === "escalated"
      && savedEscImpl.operatorPhaseNote?.phaseIndex === 0,
    savedEscImpl.operatorPhaseNote);
  check("escalated-during-implementation note renders for phase 0 implementer",
    operatorPhaseNoteLineForTests({ ...savedEscImpl, phase: "implementing", phaseIndex: 0 }, "implementer") ===
      "Owner decision (ap rebase note): phase 0 impl only");
  check("escalated-during-implementation note does not render for phase 1 implementer",
    operatorPhaseNoteLineForTests({ ...savedEscImpl, phase: "implementing", phaseIndex: 1 }, "implementer") === "");
} finally {
  fs.rmSync(tmpRepo, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------
// 2. Absent when no note; phase-scoped implementation note stays phase-scoped
// ---------------------------------------------------------------------------
{
  for (const r of ["planner", "plan_reviewer", "implementer", "code_reviewer", "verifier", "final_review"]) {
    check(`no note -> empty string for ${r}`,
      operatorPhaseNoteLineForTests({ phase: "planning" }, r) === "");
  }

  // Legacy note already stored as {phaseIndex:0, phase:"planning"} also works in planning & phase 2
  const legacyNote = { text: "legacy planning decision", phaseIndex: 0, phase: "planning" };
  check("legacy {phaseIndex:0, phase:'planning'} appears in planning for planner",
    operatorPhaseNoteLineForTests({ phase: "planning", phaseIndex: 0, operatorPhaseNote: legacyNote }, "planner").includes("legacy planning decision"));
  check("legacy {phaseIndex:0, phase:'planning'} appears in planning for plan_reviewer",
    operatorPhaseNoteLineForTests({ phase: "planning", phaseIndex: 0, operatorPhaseNote: legacyNote }, "plan_reviewer").includes("legacy planning decision"));
  check("legacy {phaseIndex:0, phase:'planning'} appears in phase 2 for implementer",
    operatorPhaseNoteLineForTests({ phase: "implementing", phaseIndex: 2, operatorPhaseNote: legacyNote }, "implementer").includes("legacy planning decision"));
  check("legacy {phaseIndex:0, phase:'planning'} appears in phase 2 for code_reviewer",
    operatorPhaseNoteLineForTests({ phase: "implementing", phaseIndex: 2, operatorPhaseNote: legacyNote }, "code_reviewer").includes("legacy planning decision"));

  // Legacy note already stored as {phaseIndex:0, phase:"escalated"} while planning had not finished
  const legacyEscalatedNote = { text: "legacy escalated planning decision", phaseIndex: 0, phase: "escalated" };
  check("legacy {phase:'escalated', phaseIndex:0} appears in planning for planner when no impl started",
    operatorPhaseNoteLineForTests({ phase: "planning", phaseIndex: 0, operatorPhaseNote: legacyEscalatedNote }, "planner")
      .includes("legacy escalated planning decision"));
  check("legacy {phase:'escalated', phaseIndex:0} appears in planning for plan_reviewer when no impl started",
    operatorPhaseNoteLineForTests({ phase: "planning", phaseIndex: 0, operatorPhaseNote: legacyEscalatedNote }, "plan_reviewer")
      .includes("legacy escalated planning decision"));
  check("legacy {phase:'escalated', phaseIndex:0} stays hidden in planning if phaseExecutionCheckpoint exists",
    operatorPhaseNoteLineForTests({
      phase: "planning",
      phaseIndex: 0,
      phaseExecutionCheckpoint: { framework: "speckit", phaseIndex: 0 },
      operatorPhaseNote: legacyEscalatedNote,
    }, "planner") === "");

  // Implementation-phase note (phase:"implementation", phaseIndex:1) stays limited to phase 1
  const implNoteState = {
    phase: "implementing",
    phaseIndex: 1,
    operatorPhaseNote: { text: "operator committed during pause", phaseIndex: 1, phase: "implementation" },
  };
  check("implementation-phase note renders for matching phaseIndex (1)",
    operatorPhaseNoteLineForTests(implNoteState, "implementer") === "Owner decision (ap rebase note): operator committed during pause",
    operatorPhaseNoteLineForTests(implNoteState, "implementer"));
  check("implementation-phase note does not render for phaseIndex 0",
    operatorPhaseNoteLineForTests({ ...implNoteState, phaseIndex: 0 }, "implementer") === "");
  check("implementation-phase note does not render for phaseIndex 2",
    operatorPhaseNoteLineForTests({ ...implNoteState, phaseIndex: 2 }, "implementer") === "");
  check("implementation-phase note does not render during planning",
    operatorPhaseNoteLineForTests({ ...implNoteState, phase: "planning", phaseIndex: 0 }, "planner") === "");
}

// ---------------------------------------------------------------------------
// 3. Wiring across SpecKit, Standalone, GSD, and runFinalReviewSessions
// ---------------------------------------------------------------------------
{
  const plannerCalls = [...autopilotSrc.matchAll(/operatorPhaseNoteLine\([^,]+,\s*"planner"\)/g)].length;
  const planRevCalls = [...autopilotSrc.matchAll(/operatorPhaseNoteLine\([^,]+,\s*"plan_reviewer"\)/g)].length;
  const codeRevCalls = [...autopilotSrc.matchAll(/operatorPhaseNoteLine\([^,]+,\s*"code_reviewer"\)/g)].length;
  const verifierCalls = [...autopilotSrc.matchAll(/operatorPhaseNoteLine\([^,]+,\s*"verifier"\)/g)].length;
  const finalRevCalls = [...autopilotSrc.matchAll(/operatorPhaseNoteLine\([^,]+,\s*"final_review"\)/g)].length;
  const implCalls = [...autopilotSrc.matchAll(/operatorPhaseNoteLine\((?:s|localState)\)/g)].length;

  check("planner wired (>=5 sites: SpecKit, Standalone spec+plan x2, GSD)", plannerCalls >= 5, { plannerCalls });
  check("plan_reviewer wired (>=5 sites: SpecKit, Standalone spec+plan, GSD, reviewExistingPlanning)", planRevCalls >= 5, { planRevCalls });
  check("code_reviewer wired (>=4 sites: Standalone, SpecKit, GSD wave+phase)", codeRevCalls >= 4, { codeRevCalls });
  check("verifier wired (>=3 sites: Standalone, SpecKit, GSD)", verifierCalls >= 3, { verifierCalls });
  check("final_review wired in runFinalReviewSessions", finalRevCalls >= 1, { finalRevCalls });
  check("implementer wired (>=5 sites: Standalone x2, SpecKit x2, GSD)", implCalls >= 5, { implCalls });

  // Verify SpecKit + Standalone planning functions explicitly
  const runPlanningPhaseSlice = autopilotSrc.slice(
    autopilotSrc.indexOf("async function runPlanningPhase("),
    autopilotSrc.indexOf("async function runPlanningPhase(") + 8000
  );
  check("SpecKit runPlanningPhase (planner) includes operatorPhaseNoteLine",
    runPlanningPhaseSlice.includes('operatorPhaseNoteLine(s,"planner")'));

  const runSpecKitPlanningSlice = autopilotSrc.slice(
    autopilotSrc.indexOf("async function runSpecKitPlanning("),
    autopilotSrc.indexOf("async function gsdPlanningStage(")
  );
  check("SpecKit runSpecKitPlanning (plan_reviewer) includes operatorPhaseNoteLine",
    runSpecKitPlanningSlice.includes('operatorPhaseNoteLine(s,"plan_reviewer")'));

  const standaloneSpecSlice = autopilotSrc.slice(
    autopilotSrc.indexOf("async function runStandaloneSpecStage("),
    autopilotSrc.indexOf("async function runStandalonePlanning(")
  );
  check("Standalone runStandaloneSpecStage includes planner & plan_reviewer operatorPhaseNoteLine",
    standaloneSpecSlice.includes('operatorPhaseNoteLine(s, "planner")')
      && standaloneSpecSlice.includes('operatorPhaseNoteLine(s, "plan_reviewer")'));

  const standalonePlanSlice = autopilotSrc.slice(
    autopilotSrc.indexOf("async function runStandalonePlanning("),
    autopilotSrc.indexOf("async function runSpecKitPlanning(")
  );
  check("Standalone runStandalonePlanning includes planner & plan_reviewer operatorPhaseNoteLine",
    standalonePlanSlice.includes('operatorPhaseNoteLine(s,"planner")')
      && standalonePlanSlice.includes('operatorPhaseNoteLine(s,"plan_reviewer")'));
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll backlog planning operator-note tests passed.");
