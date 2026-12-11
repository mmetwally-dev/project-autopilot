#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { carryReadOnlyScratchAndNote } from "./autopilot.mjs";
import {
  carriedScratchDir,
  handoffNoteRelPath,
  scratchHandoffNotePath,
  seedPreviousScratch,
} from "./per-task-budget.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let failures = 0;
const tmpDirs = [];

function check(label, cond, detail) {
  if (cond) {
    console.log(`PASS ${label}`);
  } else {
    failures++;
    console.error(`FAIL ${label}`, detail !== undefined ? detail : "");
  }
}

function makeTmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function setTimes(filePath, ms) {
  const t = new Date(ms);
  fs.utimesSync(filePath, t, t);
}

try {
  const now = Date.now();
  const repo = makeTmpDir("test-failed-carry-repo-");
  const projectFile = path.join(repo, "src", "app.ts");
  fs.mkdirSync(path.dirname(projectFile), { recursive: true });
  fs.writeFileSync(projectFile, "export const ok = true;\n");
  setTimes(projectFile, now - 60_000);

  const mission = "011-test";
  const taskRef = "speckit-spec-plan_reviewer";
  const noteRel = handoffNoteRelPath(mission, taskRef);
  const repoNoteAbs = path.join(repo, noteRel);
  const carriedDir = carriedScratchDir(repo, mission, taskRef);
  const carriedNoteAbs = scratchHandoffNotePath(carriedDir, taskRef);

  const run43Note = "Found: prior #3\nRemaining: dashboard sections\n";
  fs.mkdirSync(path.dirname(repoNoteAbs), { recursive: true });
  fs.writeFileSync(repoNoteAbs, run43Note);
  setTimes(repoNoteAbs, now - 30_000);
  fs.mkdirSync(path.dirname(carriedNoteAbs), { recursive: true });
  fs.writeFileSync(carriedNoteAbs, run43Note);
  setTimes(carriedNoteAbs, now - 30_000);

  // 1. Failed run (RATE_LIMITED) with a fresher scratch note -> carried dir + repo note updated
  const run44Scratch = makeTmpDir("test-failed-carry-run44-");
  seedPreviousScratch(carriedDir, run44Scratch);
  const run44Note = "Found: dashboard sections vs DB-clock asOf failure; prior #3 partially fixed\nRemaining: test-pin audit\n";
  const run44NoteAbs = scratchHandoffNotePath(run44Scratch, taskRef);
  fs.mkdirSync(path.dirname(run44NoteAbs), { recursive: true });
  fs.writeFileSync(run44NoteAbs, run44Note);
  setTimes(run44NoteAbs, now - 5_000);

  const res44 = carryReadOnlyScratchAndNote({
    repoRoot: repo,
    missionName: mission,
    taskRef,
    roleName: "plan_reviewer",
    result: { status: "failed", failure: { class: "RATE_LIMITED" } },
    effectiveScratchDir: run44Scratch,
    sessionStartedAtMs: now - 20_000,
    onlyWhenScratchFresher: true,
  });
  check("(1) failed rate-limited run with fresher scratch note returns carried=true", res44.carried === true, res44);
  check("(1) carried scratch note updated to run 44 note",
    fs.existsSync(carriedNoteAbs) && fs.readFileSync(carriedNoteAbs, "utf8") === run44Note);
  check("(1) repo handoff note updated to run 44 note",
    fs.existsSync(repoNoteAbs) && fs.readFileSync(repoNoteAbs, "utf8") === run44Note);

  // 2. Fallback run 45 fails at turn 1 (missing scratch note) -> carried note unchanged
  const run45Scratch = makeTmpDir("test-failed-carry-run45-");
  seedPreviousScratch(carriedDir, run45Scratch);
  const res45 = carryReadOnlyScratchAndNote({
    repoRoot: repo,
    missionName: mission,
    taskRef,
    roleName: "plan_reviewer",
    result: { status: "failed", failure: { class: "RATE_LIMITED" } },
    effectiveScratchDir: run45Scratch,
    sessionStartedAtMs: now - 2_000,
    onlyWhenScratchFresher: true,
  });
  check("(2) failed run with missing scratch note returns carried=false", res45.carried === false, res45);
  check("(2) carried scratch note remains run 44 note",
    fs.readFileSync(carriedNoteAbs, "utf8") === run44Note);
  check("(2) repo handoff note remains run 44 note",
    fs.readFileSync(repoNoteAbs, "utf8") === run44Note);

  // Next session (run 46) gets run 44's note in /workspace/scratch/previous-session/
  const run46Scratch = makeTmpDir("test-failed-carry-run46-");
  const seeded46 = seedPreviousScratch(carriedDir, run46Scratch);
  const seeded46NoteAbs = scratchHandoffNotePath(path.join(run46Scratch, "previous-session"), taskRef);
  check("(2) next session previous-session/ gets run 44 note",
    seeded46 === true && fs.existsSync(seeded46NoteAbs) && fs.readFileSync(seeded46NoteAbs, "utf8") === run44Note);

  // 3. Failed run with an older scratch note -> carried note unchanged
  const runOldScratch = makeTmpDir("test-failed-carry-old-");
  const oldNote = "Old stale note\n";
  const oldNoteAbs = scratchHandoffNotePath(runOldScratch, taskRef);
  fs.mkdirSync(path.dirname(oldNoteAbs), { recursive: true });
  fs.writeFileSync(oldNoteAbs, oldNote);
  setTimes(oldNoteAbs, now - 40_000);

  const resOld = carryReadOnlyScratchAndNote({
    repoRoot: repo,
    missionName: mission,
    taskRef,
    roleName: "plan_reviewer",
    result: { status: "failed", failure: { class: "INTERRUPTED" } },
    effectiveScratchDir: runOldScratch,
    sessionStartedAtMs: now - 2_000,
    onlyWhenScratchFresher: true,
  });
  check("(3) failed run with older scratch note returns carried=false", resOld.carried === false, resOld);
  check("(3) carried scratch note unchanged after older scratch note",
    fs.readFileSync(carriedNoteAbs, "utf8") === run44Note);
  check("(3) repo handoff note unchanged after older scratch note",
    fs.readFileSync(repoNoteAbs, "utf8") === run44Note);

  // 4. code_reviewer and verifier also carry on failed run; implementer and verdict runs do not
  for (const roleName of ["code_reviewer", "verifier"]) {
    const roleRef = `T1-${roleName}`;
    const roleScratch = makeTmpDir(`test-failed-carry-${roleName}-`);
    const roleNote = `Fresh note for ${roleName}\n`;
    const roleNoteAbs = scratchHandoffNotePath(roleScratch, roleRef);
    fs.mkdirSync(path.dirname(roleNoteAbs), { recursive: true });
    fs.writeFileSync(roleNoteAbs, roleNote);
    setTimes(roleNoteAbs, now - 3_000);

    const roleRes = carryReadOnlyScratchAndNote({
      repoRoot: repo,
      missionName: mission,
      taskRef: roleRef,
      roleName,
      result: { status: "failed", failure: { class: "NETWORK_ERROR" } },
      effectiveScratchDir: roleScratch,
      sessionStartedAtMs: now - 10_000,
      onlyWhenScratchFresher: true,
    });
    const roleCarriedAbs = scratchHandoffNotePath(carriedScratchDir(repo, mission, roleRef), roleRef);
    const roleRepoAbs = path.join(repo, handoffNoteRelPath(mission, roleRef));
    check(`(4) ${roleName} failed run carries fresher scratch note`,
      roleRes.carried === true
      && fs.readFileSync(roleCarriedAbs, "utf8") === roleNote
      && fs.readFileSync(roleRepoAbs, "utf8") === roleNote);
  }

  const implRes = carryReadOnlyScratchAndNote({
    repoRoot: repo,
    missionName: mission,
    taskRef: "T1",
    roleName: "implementer",
    result: { status: "failed" },
    effectiveScratchDir: run44Scratch,
    sessionStartedAtMs: now - 20_000,
    onlyWhenScratchFresher: true,
  });
  check("(4) implementer is not carried by read-only scratch helper", implRes.carried === false, implRes);

  const verdictRes = carryReadOnlyScratchAndNote({
    repoRoot: repo,
    missionName: mission,
    taskRef,
    roleName: "plan_reviewer",
    result: { status: "completed", review: { decision: "PASS" } },
    effectiveScratchDir: run44Scratch,
    sessionStartedAtMs: now - 20_000,
    onlyWhenScratchFresher: true,
  });
  check("(4) completed run with PASS verdict does not overwrite carried note", verdictRes.carried === false, verdictRes);

  // 5. Capped path unchanged (onlyWhenScratchFresher=false carries scratch even without a scratch note)
  const cappedRef = "T2-capped";
  const cappedScratch = makeTmpDir("test-capped-carry-");
  fs.writeFileSync(path.join(cappedScratch, "report.md"), "partial report\n");
  const cappedRes = carryReadOnlyScratchAndNote({
    repoRoot: repo,
    missionName: mission,
    taskRef: cappedRef,
    roleName: "code_reviewer",
    result: { status: "failed", capped: { type: "turns", used: 31, limit: 31 } },
    effectiveScratchDir: cappedScratch,
    sessionStartedAtMs: now - 20_000,
    onlyWhenScratchFresher: false,
  });
  const cappedReportAbs = path.join(carriedScratchDir(repo, mission, cappedRef), "report.md");
  check("(5) capped path still carries scratch artifacts without requiring a scratch note",
    cappedRes.carried === true && fs.existsSync(cappedReportAbs) && fs.readFileSync(cappedReportAbs, "utf8") === "partial report\n");

  // 6. Wiring check in autopilot.mjs: shared helper used in both capped and failed/interrupted paths
  const autopilotSrc = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
  const cappedCallIdx = autopilotSrc.indexOf("onlyWhenScratchFresher:false");
  const failedCallIdx = autopilotSrc.indexOf("onlyWhenScratchFresher:true");
  const backlog116Idx = autopilotSrc.indexOf("// Backlog #116:");
  check("(6) autopilot.mjs calls carryReadOnlyScratchAndNote on capped path (onlyWhenScratchFresher:false)", cappedCallIdx !== -1);
  check("(6) autopilot.mjs calls carryReadOnlyScratchAndNote on failed/interrupted path before Backlog #116",
    failedCallIdx !== -1 && backlog116Idx !== -1 && failedCallIdx < backlog116Idx);

  if (failures > 0) {
    console.error(`\n${failures} test(s) failed.`);
    process.exit(1);
  }
  console.log("\nAll backlog failed-run note carry tests passed!");
} finally {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
}
