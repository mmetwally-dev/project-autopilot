#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildRelayArgsForTests,
  readOnlyContinuationNoteForTests,
} from "./autopilot.mjs";
import {
  buildWrapUpPrompt,
  carriedScratchDir,
  copyWrapUpSessionStore,
  REVIEW_HANDOFF_NOTE_LINES,
  SCRATCH_HANDOFF_NOTE_DEFAULT_DIR,
  scratchHandoffNotePath,
  seedPreviousScratch,
  wrapUpSessionStoreSubpath,
} from "./per-task-budget.mjs";
import { readOnlyHandoffNoteReminder } from "./role-progress-prompt.mjs";
import { REVIEW_CONTINUATION_LINE } from "./plan-review-rounds.mjs";
import { storedSessionMatches } from "./session-reset.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const agents = JSON.parse(fs.readFileSync(path.join(root, "adapters", "agents.json"), "utf8")).adapters;
const autopilotSrc = fs.readFileSync(path.join(root, "scripts", "autopilot.mjs"), "utf8");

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
// (a) Codex wrap-up turn is resumable and builds the resume argv
// ---------------------------------------------------------------------------
{
  const codex = agents.codex;
  check("agents.json: codex declares resume_session ['exec', 'resume']",
    Array.isArray(codex.resume_session) && codex.resume_session[0] === "exec" && codex.resume_session[1] === "resume",
    codex.resume_session);

  const role = { adapter: "codex", model: "gpt-6-sol", reasoning: "high", resume: true };
  const state = {
    __relayRoleName: "plan_reviewer",
    sessions: {
      plan_reviewer: { sessionId: "thread-abc-123", cli: "codex", model: "gpt-6-sol" },
    },
  };

  // Normal continuation (resume: false) must stay fresh even when role.resume is true
  const normalArgs = buildRelayArgsForTests(role, codex, true, false, state, { trustedEnvelope: true });
  check("codex normal continuation (resume:false) starts fresh without 'resume'",
    normalArgs[0] === "exec" && !normalArgs.includes("resume") && normalArgs.includes("danger-full-access"),
    normalArgs);
  const normDisableIdx = normalArgs.indexOf("--disable");
  check("codex normal exec passes --disable unified_exec",
    normDisableIdx >= 0 && normalArgs[normDisableIdx + 1] === "unified_exec",
    normalArgs);

  // Wrap-up turn inside trustedEnvelope (bwrap)
  const wrapArgsEnv = buildRelayArgsForTests(role, codex, true, true, state, { trustedEnvelope: true, forceResume: true });
  check("codex wrap-up (trustedEnvelope): starts with exec resume",
    wrapArgsEnv[0] === "exec" && wrapArgsEnv[1] === "resume",
    wrapArgsEnv);
  const envDisableIdx = wrapArgsEnv.indexOf("--disable");
  check("codex wrap-up (trustedEnvelope): passes --disable unified_exec before sessionId",
    envDisableIdx >= 0 && wrapArgsEnv[envDisableIdx + 1] === "unified_exec" && envDisableIdx < wrapArgsEnv.length - 1,
    wrapArgsEnv);
  check("codex wrap-up (trustedEnvelope): drops --sandbox and sandbox_mode, adds --dangerously-bypass-approvals-and-sandbox",
    !wrapArgsEnv.includes("--sandbox")
      && !wrapArgsEnv.some(arg => /^sandbox_mode=/.test(arg))
      && wrapArgsEnv.includes("--dangerously-bypass-approvals-and-sandbox"),
    wrapArgsEnv);
  check("codex wrap-up (trustedEnvelope): preserves --json, --model, --config and appends sessionId",
    wrapArgsEnv.includes("--json")
      && wrapArgsEnv.includes("--model")
      && wrapArgsEnv.includes("gpt-6-sol")
      && wrapArgsEnv[wrapArgsEnv.length - 1] === "thread-abc-123",
    wrapArgsEnv);

  // Wrap-up turn outside trustedEnvelope: preserves requested sandbox mode via -c sandbox_mode=...
  const wrapArgsPlain = buildRelayArgsForTests(role, codex, true, true, state, { trustedEnvelope: false, forceResume: true });
  const cIdx = wrapArgsPlain.indexOf("-c");
  check("codex wrap-up (non-envelope, readOnly): starts with exec resume, has -c sandbox_mode=\"read-only\", no --sandbox, ends with sessionId",
    wrapArgsPlain[0] === "exec"
      && wrapArgsPlain[1] === "resume"
      && !wrapArgsPlain.includes("--sandbox")
      && !wrapArgsPlain.includes("--dangerously-bypass-approvals-and-sandbox")
      && cIdx >= 0 && wrapArgsPlain[cIdx + 1] === 'sandbox_mode="read-only"'
      && wrapArgsPlain[wrapArgsPlain.length - 1] === "thread-abc-123",
    wrapArgsPlain);

  const wrapArgsWritePlain = buildRelayArgsForTests(role, codex, false, true, state, { trustedEnvelope: false, forceResume: true });
  const cwIdx = wrapArgsWritePlain.indexOf("-c");
  check("codex wrap-up (non-envelope, write): has -c sandbox_mode=\"workspace-write\" and no --sandbox",
    wrapArgsWritePlain[0] === "exec"
      && wrapArgsWritePlain[1] === "resume"
      && !wrapArgsWritePlain.includes("--sandbox")
      && cwIdx >= 0 && wrapArgsWritePlain[cwIdx + 1] === 'sandbox_mode="workspace-write"',
    wrapArgsWritePlain);

  // session-reset.mjs: resumable only by same adapter CLI and model
  check("storedSessionMatches rejects different CLI",
    !storedSessionMatches(state.sessions.plan_reviewer, "claude", "gpt-6-sol"));
  check("storedSessionMatches rejects different model",
    !storedSessionMatches(state.sessions.plan_reviewer, "codex", "gpt-5"));
  check("storedSessionMatches accepts matching CLI + model",
    storedSessionMatches(state.sessions.plan_reviewer, "codex", "gpt-6-sol"));

  // wrapUpSessionStoreSubpath + copyWrapUpSessionStore for codex
  check("wrapUpSessionStoreSubpath('codex') is '.codex'",
    wrapUpSessionStoreSubpath("codex") === ".codex",
    wrapUpSessionStoreSubpath("codex"));

  const tmpStore = fs.mkdtempSync(path.join(os.tmpdir(), "ap-codex-wrap-store-"));
  try {
    const fromDir = path.join(tmpStore, "from", ".codex");
    const toDir = path.join(tmpStore, "to", ".codex");
    fs.mkdirSync(path.join(fromDir, "sessions", "2026", "12", "05"), { recursive: true });
    fs.writeFileSync(path.join(fromDir, "auth.json"), "secret");
    fs.writeFileSync(path.join(fromDir, "sessions", "2026", "12", "05", "rollout-thread-abc-123.jsonl"), "{\"type\":\"thread.started\"}\n");
    const copied = copyWrapUpSessionStore({ fromDir, toDir, adapterId: "codex" });
    check("copyWrapUpSessionStore('codex') copies rollout and skips auth.json",
      copied === true
        && fs.existsSync(path.join(toDir, "sessions", "2026", "12", "05", "rollout-thread-abc-123.jsonl"))
        && !fs.existsSync(path.join(toDir, "auth.json")));
  } finally {
    fs.rmSync(tmpStore, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// (b) Continuation brief & note format: no-re-read rules + partial results
// ---------------------------------------------------------------------------
{
  for (const role of ["plan_reviewer", "code_reviewer", "verifier"]) {
    const wrapPrompt = buildWrapUpPrompt(`/workspace/scratch/${role}.md`, 4000, { role });
    check(`buildWrapUpPrompt(${role}) instructs Remaining partial results`,
      wrapPrompt.includes("3. Remaining")
        && wrapPrompt.includes("file:range read")
        && wrapPrompt.includes("what it showed")
        && wrapPrompt.includes("what is left"),
      wrapPrompt);
  }

  const reminder = readOnlyHandoffNoteReminder({ mission: "011-test", ref: "T1.1" });
  check("readOnlyHandoffNoteReminder includes Remaining partial results instruction",
    reminder.includes("3. Remaining")
      && reminder.includes("file:range read")
      && reminder.includes("what it showed"),
    reminder);

  check("REVIEW_HANDOFF_NOTE_LINES[2] carries partial-results instruction",
    REVIEW_HANDOFF_NOTE_LINES[2].includes("file:range read") && REVIEW_HANDOFF_NOTE_LINES[2].includes("what it showed"));

  check("REVIEW_CONTINUATION_LINE includes no-re-read rules for ranges, partial results, and spec",
    REVIEW_CONTINUATION_LINE.includes("do not re-read ranges listed under Checked and clear or already-recorded partial results under Remaining unless a finding needs it")
      && REVIEW_CONTINUATION_LINE.includes("do not re-read the whole spec within the same review round unless it changed"),
    REVIEW_CONTINUATION_LINE);

  const noteBody = "1. Checked and clear — spec.md:1-90\n3. Remaining — audit.ts:1-200 read (schema OK), 201-620 left";
  for (const [label, ref, roleLabel] of [
    ["standalone plan_reviewer", "standalone-planning-plan_reviewer", "reviewer"],
    ["speckit plan_reviewer", "speckit-plan_reviewer", "reviewer"],
    ["code_reviewer", "T1.1-code_reviewer", "reviewer"],
    ["verifier", "T1.1-verifier", "verifier"],
  ]) {
    const unknownSpec = readOnlyContinuationNoteForTests(noteBody, "/nonexistent-repo", "011-test", ref, roleLabel, { specUnchangedInRound: null });
    check(`${label} (spec digest unknown): includes no-re-read rules + rule-only spec line`,
      unknownSpec.includes("do not reopen files/sections listed under Checked and clear")
        && unknownSpec.includes("do not re-read ranges listed under Checked and clear or already-recorded partial results under Remaining unless a finding needs it")
        && unknownSpec.includes("Do not re-read the whole spec within the same review round unless it changed.")
        && !unknownSpec.includes("Spec is unchanged since the previous session in this round"),
      unknownSpec);

    const unchangedSpec = readOnlyContinuationNoteForTests(noteBody, "/nonexistent-repo", "011-test", ref, roleLabel, { specUnchangedInRound: true });
    check(`${label} (spec digest unchanged): explicitly states spec is unchanged in this round`,
      unchangedSpec.includes("Spec is unchanged since the previous session in this round")
        && unchangedSpec.includes("do not re-read ranges listed under Checked and clear or already-recorded partial results under Remaining unless a finding needs it"),
      unchangedSpec);
  }

  const plannerCont = readOnlyContinuationNoteForTests("1. Done — plan.md", "/nonexistent-repo", "011-test", "speckit-planner", "planner");
  check("planner continuation omits review-only no-re-read rules",
    !plannerCont.includes("Checked and clear") && !plannerCont.includes("whole spec"),
    plannerCont);

  // Wiring: standalone + SpecKit review sites pass specUnchangedInRound or state
  check("autopilot.mjs passes specUnchangedInRound or state at standalone & speckit review sites",
    ((autopilotSrc.match(/specUnchangedInRound:/g) || []).length + (autopilotSrc.match(/\{state:s\}/g) || []).length) >= 7);
}

// ---------------------------------------------------------------------------
// (c) Fallback note is carried to exactly the briefed path
// ---------------------------------------------------------------------------
{
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "ap-fallback-path-"));
  try {
    const mission = "011-test";
    const ref = "speckit-plan_reviewer";
    const carriedDir = carriedScratchDir(tmpRepo, mission, ref);
    // Simulate prior session having left a stale nested previous-session/ note
    fs.mkdirSync(path.join(carriedDir, "previous-session"), { recursive: true });
    fs.writeFileSync(path.join(carriedDir, "previous-session", `${ref}.md`), "stale run 03 note");

    // Simulate run 04 orchestrator_fallback writing the carried note
    const fallbackNote = "Orchestrator fallback note from run 04\n3. Remaining — audit.ts";
    const carriedNoteDest = scratchHandoffNotePath(carriedDir, ref);
    fs.mkdirSync(path.dirname(carriedNoteDest), { recursive: true });
    fs.writeFileSync(carriedNoteDest, fallbackNote);

    // Run 05 seeds its scratch dir from carriedDir
    const nextScratch = path.join(tmpRepo, "run-05-scratch");
    const seeded = seedPreviousScratch(carriedDir, nextScratch);
    check("seedPreviousScratch returns true", seeded === true);

    const briefedPath = scratchHandoffNotePath(`${SCRATCH_HANDOFF_NOTE_DEFAULT_DIR}/previous-session`, ref);
    const relFromScratch = path.posix.relative(SCRATCH_HANDOFF_NOTE_DEFAULT_DIR, briefedPath);
    const actualHostPath = path.join(nextScratch, relFromScratch);
    check("fallback note lands at exact briefed path (previous-session/<ref>.md, not one dir deeper)",
      fs.existsSync(actualHostPath) && fs.readFileSync(actualHostPath, "utf8") === fallbackNote,
      { briefedPath, actualHostPath });

    // Also verify autopilot.mjs runWrapUp() contains the carriedNoteDest write for fallback & model_wrote
    check("autopilot.mjs runWrapUp() writes fallbackNote and model_wrote note to carriedScratchDir",
      autopilotSrc.includes("const carriedNoteDest=scratchHandoffNotePath(carriedScratchDir(repo,wrapMission,taskRef),taskRef);")
        && autopilotSrc.includes("fs.writeFileSync(carriedNoteDest,fallbackNote);"));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll backlog revcont tests passed.");
