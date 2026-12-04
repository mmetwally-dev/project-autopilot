#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  effectiveVerifyDenylist,
  fullSuiteTaskEntries,
  mergeTaskFindings,
  speckitTaskDenylistFindings,
  speckitTaskTextFullSuiteFindings,
  taskTextFullSuiteFindings,
  verifyDenylistFindings,
} from "./verify-denylist.mjs";
import {
  feedbackText,
  loadReviewFeedback,
  loadReviewFeedbackSource,
  saveReviewFeedback,
} from "./review-feedback.mjs";
import {
  speckitGateNote,
  standalonePlanFeedbackNote,
  standaloneSpecFeedbackNote,
} from "./revision-files-changed.mjs";
import { formatExhaustedSkipLog } from "./role-fallback.mjs";
import { isRevisionRelayTask } from "./autopilot.mjs";

const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-c5-"));
try {
  // 1. Denylist-only rejection -> automatic-check wording + triggers revision mode
  {
    const s = {};
    saveReviewFeedback(
      s,
      "speckit-stage:tasks",
      [{ location: "tasks.md \"Phase 2\" T028r", problem: "names denied entry", correction: "remove it" }],
      { reviewer: false },
    );
    assert.equal(loadReviewFeedbackSource(s, "speckit-stage:tasks"), "automatic");
    const gateNote = speckitGateNote(s, "tasks", tmpRepo, {});
    assert.ok(
      gateNote.includes("The automatic task check REJECTED the previous attempt at this stage (no reviewer ran)"),
      `speckitGateNote must use automatic-check wording, got: ${gateNote}`,
    );
    assert.ok(
      !gateNote.includes("The plan reviewer REJECTED"),
      `speckitGateNote must not blame the plan reviewer, got: ${gateNote}`,
    );
    assert.equal(
      isRevisionRelayTask("planner", false, gateNote, 0),
      true,
      "automatic-check rejection must still trigger planner revision mode",
    );

    const sPlan = {};
    saveReviewFeedback(
      sPlan,
      "standalone-plan",
      [{ location: "TASKS.md 2.1", problem: "verify names denied entry", correction: "use unit test" }],
      { reviewer: false },
    );
    const planNote = standalonePlanFeedbackNote(sPlan, tmpRepo, "m1", {});
    assert.ok(
      planNote.includes("The automatic task check REJECTED the previous attempt at this stage (no reviewer ran)"),
      `standalonePlanFeedbackNote must use automatic-check wording, got: ${planNote}`,
    );
    assert.ok(!planNote.includes("Plan reviewer feedback"), `standalonePlanFeedbackNote must not blame reviewer, got: ${planNote}`);
    assert.equal(isRevisionRelayTask("planner", false, planNote, 0), true);

    const sSpec = {};
    saveReviewFeedback(
      sSpec,
      "standalone-spec",
      [{ location: "CODEMAP.md", problem: "CODEMAP.md is missing or empty", correction: "write the code map file" }],
      { reviewer: false },
    );
    const specNote = standaloneSpecFeedbackNote(sSpec, tmpRepo, "m1", {});
    assert.ok(
      specNote.includes("The automatic task check REJECTED the previous attempt at this stage (no reviewer ran)"),
      `standaloneSpecFeedbackNote must use automatic-check wording, got: ${specNote}`,
    );
    assert.ok(!specNote.includes("Spec reviewer feedback"), `standaloneSpecFeedbackNote must not blame reviewer, got: ${specNote}`);
    assert.equal(isRevisionRelayTask("planner", false, specNote, 0), true);
  }

  // 2. Mixed reviewer + automatic findings -> reviewer wording + "(automatic task check)" mark
  {
    const s = {};
    saveReviewFeedback(s, "speckit-stage:tasks", [
      { location: "tasks.md T001", problem: "missing edge case", correction: "add edge case" },
      { location: "tasks.md T028r", problem: "names denied entry", correction: "remove it", automatic: true },
    ]);
    assert.equal(loadReviewFeedbackSource(s, "speckit-stage:tasks"), "mixed");
    const loaded = loadReviewFeedback(s, "speckit-stage:tasks");
    assert.equal(loaded.length, 2);
    assert.ok(!loaded[0].includes("(automatic task check)"), "reviewer finding must not be marked automatic");
    assert.ok(loaded[1].includes("(automatic task check)"), "automatic finding must be marked (automatic task check)");

    const gateNote = speckitGateNote(s, "tasks", tmpRepo, {});
    assert.ok(gateNote.includes("The plan reviewer REJECTED the previous attempt at this stage"));
    assert.ok(gateNote.includes("(automatic task check)"));

    const sPlan = {};
    saveReviewFeedback(sPlan, "standalone-plan", [
      { location: "TASKS.md 1.1", problem: "ambiguous accept", correction: "clarify" },
      { location: "TASKS.md 1.2", problem: "verify names denied entry", correction: "scope test", automatic: true },
    ]);
    const planNote = standalonePlanFeedbackNote(sPlan, tmpRepo, "m1", {});
    assert.ok(planNote.includes("Plan reviewer feedback that MUST be addressed"));
    assert.ok(planNote.includes("(automatic task check)"));
  }

  // 3. One task line hit by both denylist rules -> exactly ONE merged finding listing both problems
  {
    const cfg = { gates: { commands: ["npm run type-check"] } };
    const tasksMd = [
      "## Phase 2",
      "- [ ] T028r [P] Run `npm run type-check` across the repo",
      "- [ ] T029 [P] Run `npm test` across the repo",
    ].join("\n");
    const rawSpeckit = [
      ...speckitTaskDenylistFindings(tasksMd, effectiveVerifyDenylist(cfg)),
      ...speckitTaskTextFullSuiteFindings(tasksMd, fullSuiteTaskEntries(cfg)),
    ];
    assert.ok(rawSpeckit.length >= 3, "unmerged findings should have duplicate hits on T028r");
    const mergedSpeckit = mergeTaskFindings(rawSpeckit);
    assert.equal(mergedSpeckit.length, 2, "merged findings must have 1 entry per offending line (T028r and T029)");
    assert.ok(mergedSpeckit[0].problem.includes("task line names the denied entry"), mergedSpeckit[0].problem);
    assert.ok(mergedSpeckit[0].problem.includes("task text runs the full suite or a gate command"), mergedSpeckit[0].problem);

    const entries = [
      { file: "TASKS.md", taskLabel: "2.1", text: "Run `npm run type-check`", verify: "npm run type-check" },
    ];
    const rawStandalone = [
      ...verifyDenylistFindings(entries, effectiveVerifyDenylist(cfg)),
      ...taskTextFullSuiteFindings(entries, fullSuiteTaskEntries(cfg)),
    ];
    assert.equal(rawStandalone.length, 2);
    const mergedStandalone = mergeTaskFindings(rawStandalone);
    assert.equal(mergedStandalone.length, 1);
    assert.ok(mergedStandalone[0].problem.includes("verify names the denied entry"));
    assert.ok(mergedStandalone[0].problem.includes("task text runs the full suite or a gate command"));
    const rendered = feedbackText(mergedStandalone);
    assert.ok(rendered.startsWith("1. TASKS.md 2.1:"), rendered);
  }

  // 4. Exhausted primary fallback log line
  {
    const line = formatExhaustedSkipLog({
      role: "plan_reviewer",
      from: { adapter: "codex", model: "gpt-5.6-sol" },
      to: { adapter: "claude", model: "opus" },
      reason: "RATE_LIMITED",
      by: "plan_reviewer",
      ago: 70,
    });
    assert.equal(
      line,
      "fallback: plan_reviewer codex/gpt-5.6-sol → claude/opus (RATE_LIMITED) — codex/gpt-5.6-sol not run: still rate-limited (hit by plan_reviewer 70 min ago); running claude/opus",
    );
  }

  console.log("PASS test-backlog-c5-wordings");
} finally {
  fs.rmSync(tmpRepo, { recursive: true, force: true });
}
