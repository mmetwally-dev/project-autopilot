#!/usr/bin/env node
// Backlog #3 (operator design) — the plan reviewer must always finish the
// WHOLE review across as many sessions as needed (bounded by extra_sessions).
//
// Runs the real functions (no source greps):
//   1. Exact SampleApp 010 sequence:
//      - Session 1 capped WITH note (4 BLOCKING findings + Checked + Remaining)
//        -> continues (progress does not increment no-progress streak: streak 0).
//      - Session 2 capped WITHOUT fresh note, but read new files/ranges
//        -> orchestrator builds carried review fallback note via
//           buildCarriedReviewFallbackNote (verbatim Findings (final), merged
//           Checked and clear + bounded observed reads, Remaining minus read);
//        -> continues (streak stays 0, NOT converted to FAIL, NOT STOP).
//      - Session 3 emits a final verdict (PASS or FAIL) -> that verdict is used.
//   2. Streak counts ONLY no-progress sessions:
//      - Session 1 made progress (streak 0).
//      - Session 2 alone with NO note and NO new reads -> streak 1 -> continues!
//      - Session 3 ALSO makes no progress -> streak 2 -> last-resort FAIL with
//        all 4 carried BLOCKING findings + unchecked Remaining in review.notes
//        and failure.notes/failure.remaining.
//   3. extra_sessions exhausted:
//      - With carried BLOCKING findings in the chain -> last-resort FAIL with
//        findings + unchecked Remaining in review.notes and failure.notes.
//      - With NO BLOCKING findings anywhere in the chain -> does not convert
//        to FAIL (caller STOPs).
//   4. Two no-progress sessions with no note, no findings, no new reads -> STOP
//      (PLAN_REVIEW_CAPPED_TWICE).
import {
  reviewSessionProgress,
  extractBlockingFindingsFromReviewNote,
  extractCheckedAndClearSection,
  extractRemainingSection,
  extractReviewFindingsSectionRaw,
  buildOrchestratorFallbackNote,
  buildCarriedReviewFallbackNote,
  extractObservedReadEntries,
  FALLBACK_CHECKED_READS_HEADING,
  FALLBACK_READ_NOT_CLEAR_HEADING,
  FALLBACK_CHECKED_READS_MAX_ENTRIES,
  HANDOFF_NOTE_MAX_CHARS_DEFAULT,
} from "./per-task-budget.mjs";
import {
  handleCappedPlanReviewerWithoutVerdict,
  convertCappedPlanReviewerToFailFromNote,
} from "./autopilot.mjs";

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS ${name}`);
    return;
  }
  failures += 1;
  console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
}

const testFatal = (msg) => { throw new Error(msg); };

const SESSION1_NOTE_4_BLOCKING = [
  "# Handoff Note — speckit-review-spec",
  "",
  "## Checked and clear",
  "- specs/010/spec.md:1-120 (overview and actors)",
  "- specs/010/spec.md:121-220 (auth requirements)",
  "",
  "## Findings (final)",
  "- BLOCKING — specs/010/spec.md:45 tenant isolation requirement omits store_id filter on export endpoint.",
  "- BLOCKING — specs/010/spec.md:92 role matrix allows receptionist to delete patient records.",
  "- BLOCKING — specs/010/spec.md:155 audit log retention omits immutable append-only requirement.",
  "- BLOCKING — specs/010/spec.md:208 offline sync conflict resolution is unspecified for prescription edits.",
  "- MINOR — specs/010/spec.md:14 heading capitalization.",
  "",
  "## Remaining",
  "- specs/010/spec.md:221-450",
  "- apps/api/src/routes/export.ts",
  "- apps/api/src/routes/billing.ts",
  "",
  "## Dead ends",
  "- none",
].join("\n");

function codexReadEvent(cmd) {
  return {
    type: "item.completed",
    item: {
      type: "command_execution",
      command: `/bin/bash -lc '${cmd}'`,
      exit_code: 0,
      status: "completed",
    },
  };
}

// ── 1. Exact SampleApp 010 sequence: S1 note -> S2 no-note + reads -> S3 verdict ─
{
  const s = { mission: "010-sampleapp", framework: "speckit", planReviewCappedNoVerdict: {}, planReviewCappedArtifacts: {} };
  const contScope = "task:speckit:review-spec:plan_reviewer";

  // Session 1: capped WITH hand-off note (4 BLOCKING findings + Checked + Remaining)
  const r1 = { capped: { type: "turns", used: 31, limit: 30 }, workDigest: "read: specs/010/spec.md:1-220" };
  const out1 = handleCappedPlanReviewerWithoutVerdict({
    s, framework: "speckit", result: r1,
    subject: "SpecKit gate review-spec plan reviewer",
    contScope, taskRef: "speckit-review-spec-plan_reviewer", mission: "010-sampleapp",
    noteText: SESSION1_NOTE_4_BLOCKING, fatal: testFatal,
  });
  check("010 S1: capped with progress note continues with streak 0 (does not count as no-progress)",
    out1?.convertedToFail === false
    && s.phase !== "escalated"
    && s.planReviewCappedNoVerdict[contScope] === 0
    && Boolean(r1.capped),
    { out1, phase: s.phase, streak: s.planReviewCappedNoVerdict[contScope] });

  // Session 2: capped WITHOUT fresh note, read 2 of the 3 Remaining items
  const s2Events = [
    codexReadEvent("sed -n '221,450p' specs/010/spec.md"),
    codexReadEvent("sed -n '1,90p' apps/api/src/routes/export.ts"),
  ];
  const carriedNoteForS3 = buildCarriedReviewFallbackNote(SESSION1_NOTE_4_BLOCKING, {
    taskRef: "speckit-review-spec-plan_reviewer",
    events: s2Events,
    adapterId: "codex",
    repoRoot: "/repo",
    capBreach: { type: "turns", used: 31, limit: 30 },
    maxChars: HANDOFF_NOTE_MAX_CHARS_DEFAULT,
  });

  // Verify carried note contents for Session 3
  const expectedFindingsRaw = extractReviewFindingsSectionRaw(SESSION1_NOTE_4_BLOCKING);
  const carriedFindingsRaw = extractReviewFindingsSectionRaw(carriedNoteForS3);
  const carriedChecked = extractCheckedAndClearSection(carriedNoteForS3);
  const carriedRemaining = extractRemainingSection(carriedNoteForS3);
  const s1Remaining = extractRemainingSection(SESSION1_NOTE_4_BLOCKING);
  const readSectionIdx = carriedNoteForS3.indexOf(FALLBACK_READ_NOT_CLEAR_HEADING);
  const readSectionSlice = readSectionIdx >= 0
    ? carriedNoteForS3.slice(readSectionIdx, carriedNoteForS3.indexOf("\n## ", readSectionIdx + 1) > 0 ? carriedNoteForS3.indexOf("\n## ", readSectionIdx + 1) : carriedNoteForS3.length)
    : "";

  check("010 S2 carried note: preserves Session 1 Findings (final) verbatim",
    carriedFindingsRaw === expectedFindingsRaw
    && extractBlockingFindingsFromReviewNote(carriedNoteForS3).length === 4,
    { carriedFindingsRaw, expectedFindingsRaw });
  check("010 S2 carried note: Checked and clear keeps ONLY Session 1's own items (never observed reads)",
    carriedChecked.raw.includes("specs/010/spec.md:1-120")
    && carriedChecked.raw.includes("specs/010/spec.md:121-220")
    && !carriedChecked.raw.includes("specs/010/spec.md:221-450")
    && !carriedChecked.raw.includes("apps/api/src/routes/export.ts"),
    carriedChecked);
  check("010 S2 carried note: puts Session 2 observed reads under separate not-confirmed-clear heading",
    readSectionIdx !== -1
    && readSectionSlice.includes("specs/010/spec.md:221-450")
    && readSectionSlice.includes("apps/api/src/routes/export.ts:1-90"),
    { readSectionIdx, readSectionSlice });
  check("010 S2 carried note: carries Remaining verbatim (unchanged, nothing dropped)",
    carriedRemaining.raw === s1Remaining.raw
    && carriedRemaining.items.length === 3
    && carriedRemaining.raw.includes("specs/010/spec.md:221-450")
    && carriedRemaining.raw.includes("apps/api/src/routes/export.ts")
    && carriedRemaining.raw.includes("apps/api/src/routes/billing.ts"),
    { carriedRemaining, s1Remaining });

  // Verify progress detection recognizes reads under the new heading (even with empty workDigest)
  check("010 S2 progress: reviewSessionProgress detects new reads under the separate read heading",
    reviewSessionProgress(
      { reportText: "", noteText: SESSION1_NOTE_4_BLOCKING, workDigest: "" },
      { reportText: "", noteText: carriedNoteForS3, workDigest: "" }
    ) === true);

  // Verify a second consecutive no-note session merges earlier + new reads under the same heading
  const carriedAfterSecondNoNote = buildCarriedReviewFallbackNote(carriedNoteForS3, {
    taskRef: "speckit-review-spec-plan_reviewer",
    events: [codexReadEvent("sed -n '1,60p' apps/api/src/routes/billing.ts")],
    adapterId: "codex",
    repoRoot: "/repo",
    capBreach: { type: "turns", used: 31, limit: 30 },
    maxChars: HANDOFF_NOTE_MAX_CHARS_DEFAULT,
  });
  const readIdx2 = carriedAfterSecondNoNote.indexOf(FALLBACK_READ_NOT_CLEAR_HEADING);
  const readSlice2 = readIdx2 >= 0
    ? carriedAfterSecondNoNote.slice(readIdx2, carriedAfterSecondNoNote.indexOf("\n## ", readIdx2 + 1) > 0 ? carriedAfterSecondNoNote.indexOf("\n## ", readIdx2 + 1) : carriedAfterSecondNoNote.length)
    : "";
  check("010 S2->S2b chain: merges earlier + new reads under the same heading without touching Checked and clear or Remaining",
    readSlice2.includes("specs/010/spec.md:221-450")
    && readSlice2.includes("apps/api/src/routes/export.ts:1-90")
    && readSlice2.includes("apps/api/src/routes/billing.ts:1-60")
    && !extractCheckedAndClearSection(carriedAfterSecondNoNote).raw.includes("billing.ts")
    && extractRemainingSection(carriedAfterSecondNoNote).raw === s1Remaining.raw,
    { readSlice2, checked: extractCheckedAndClearSection(carriedAfterSecondNoNote).raw });

  const r2 = {
    capped: { type: "turns", used: 31, limit: 30 },
    workDigest: "read: specs/010/spec.md:221-450; apps/api/src/routes/export.ts:1-90",
    wrapUp: { status: "orchestrator_fallback", reason: "note_missing_or_stale", fallbackNote: true },
  };
  let diedS2 = false;
  let out2 = null;
  try {
    out2 = handleCappedPlanReviewerWithoutVerdict({
      s, framework: "speckit", result: r2,
      subject: "SpecKit gate review-spec plan reviewer",
      contScope, taskRef: "speckit-review-spec-plan_reviewer", mission: "010-sampleapp",
      noteText: carriedNoteForS3, fatal: testFatal,
    });
  } catch { diedS2 = true; }

  check("010 S2: capped without note but with new reads continues (not STOP, not premature FAIL, streak 0)",
    !diedS2
    && out2?.convertedToFail === false
    && s.phase !== "escalated"
    && s.planReviewCappedNoVerdict[contScope] === 0
    && Boolean(r2.capped),
    { diedS2, out2, phase: s.phase, streak: s.planReviewCappedNoVerdict[contScope] });

  // Session 3: finishes review and emits final verdict (uncapped) -> that verdict is used
  const r3 = {
    status: "completed",
    review: {
      decision: "FAIL",
      findings: [
        "BLOCKING — specs/010/spec.md:45 store_id filter missing",
        "BLOCKING — specs/010/spec.md:92 receptionist delete",
        "BLOCKING — specs/010/spec.md:155 audit log retention",
        "BLOCKING — specs/010/spec.md:208 offline sync conflict",
        "BLOCKING — apps/api/src/routes/billing.ts:30 missing idempotency key",
      ],
      notes: [],
    },
  };
  const out3 = handleCappedPlanReviewerWithoutVerdict({
    s, framework: "speckit", result: r3,
    subject: "SpecKit gate review-spec plan reviewer",
    contScope, taskRef: "speckit-review-spec-plan_reviewer", mission: "010-sampleapp",
    fatal: testFatal,
  });
  check("010 S3: uncapped final verdict is left untouched and used as-is",
    out3 === undefined
    && r3.status === "completed"
    && r3.cappedFailFromNote === undefined
    && r3.review.decision === "FAIL"
    && r3.review.findings.length === 5,
    { out3, r3 });
}

// ── 2. Bounded observed reads (50 reads -> max 40 entries, within char cap) ──
{
  const fiftyEvents = [];
  for (let i = 1; i <= 50; i++) {
    fiftyEvents.push(codexReadEvent(`sed -n '1,80p' apps/api/src/module-${String(i).padStart(2, "0")}.ts`));
  }
  const entries = extractObservedReadEntries("codex", fiftyEvents, "/repo");
  check("bounded reads: extractObservedReadEntries caps at 40 entries",
    entries.length === FALLBACK_CHECKED_READS_MAX_ENTRIES
    && entries[0] === "apps/api/src/module-01.ts:1-80"
    && entries[39] === "apps/api/src/module-40.ts:1-80",
    { count: entries.length, first: entries[0], last: entries[entries.length - 1] });

  const bareFallback = buildOrchestratorFallbackNote(
    "speckit-review-spec-plan_reviewer", fiftyEvents, "codex", "/repo", "",
    { type: "turns", used: 31, limit: 30 }, []
  );
  check("bounded reads: buildOrchestratorFallbackNote includes Checked (from observed read commands) within budget",
    bareFallback.includes(FALLBACK_CHECKED_READS_HEADING)
    && bareFallback.length <= HANDOFF_NOTE_MAX_CHARS_DEFAULT,
    { len: bareFallback.length });

  const carried50 = buildCarriedReviewFallbackNote(SESSION1_NOTE_4_BLOCKING, {
    taskRef: "speckit-review-spec-plan_reviewer",
    events: fiftyEvents,
    adapterId: "codex",
    repoRoot: "/repo",
    capBreach: { type: "turns", used: 31, limit: 30 },
    maxChars: HANDOFF_NOTE_MAX_CHARS_DEFAULT,
  });
  check("bounded reads: buildCarriedReviewFallbackNote stays within maxChars and keeps all 4 BLOCKING findings verbatim",
    carried50.length <= HANDOFF_NOTE_MAX_CHARS_DEFAULT
    && extractBlockingFindingsFromReviewNote(carried50).length === 4,
    { len: carried50.length, findings: extractBlockingFindingsFromReviewNote(carried50).length });
}

// ── 3. Streak counts ONLY no-progress sessions: S1 progress (0) -> S2 no-prog
//       (streak 1, continues!) -> S3 no-prog (streak 2 -> FAIL + Remaining) ──
{
  const s = { mission: "010-streak", framework: "speckit", planReviewCappedNoVerdict: {}, planReviewCappedArtifacts: {} };
  const contScope = "task:speckit:review-spec:plan_reviewer";

  // Session 1: progress (streak 0)
  handleCappedPlanReviewerWithoutVerdict({
    s, framework: "speckit",
    result: { capped: { type: "turns", used: 31, limit: 30 }, workDigest: "read: specs/010/spec.md:1-220" },
    subject: "SpecKit gate review-spec plan reviewer",
    contScope, taskRef: "speckit-review-spec-plan_reviewer", mission: "010-streak",
    noteText: SESSION1_NOTE_4_BLOCKING, fatal: testFatal,
  });
  check("streak S1: progress session leaves streak at 0",
    s.planReviewCappedNoVerdict[contScope] === 0, s.planReviewCappedNoVerdict);

  // Session 2: NO note and NO new reads -> streak becomes 1, STILL CONTINUES!
  const r2 = {
    capped: { type: "turns", used: 31, limit: 30 },
    workDigest: "read: specs/010/spec.md:1-120",
    wrapUp: { status: "orchestrator_fallback", reason: "note_missing_or_stale", fallbackNote: true },
  };
  let died2 = false;
  let out2 = null;
  try {
    out2 = handleCappedPlanReviewerWithoutVerdict({
      s, framework: "speckit", result: r2,
      subject: "SpecKit gate review-spec plan reviewer",
      contScope, taskRef: "speckit-review-spec-plan_reviewer", mission: "010-streak",
      noteText: "", fatal: testFatal,
    });
  } catch { died2 = true; }
  check("streak S2: first no-progress session sets streak 1 and continues (not STOP, not FAIL)",
    !died2
    && out2?.convertedToFail === false
    && s.phase !== "escalated"
    && s.planReviewCappedNoVerdict[contScope] === 1
    && Boolean(r2.capped),
    { died2, out2, phase: s.phase, streak: s.planReviewCappedNoVerdict[contScope] });

  // Session 3: second consecutive no-progress session -> streak 2 -> last-resort FAIL with 4 findings + Remaining
  const r3 = {
    capped: { type: "turns", used: 31, limit: 30 },
    workDigest: "read: specs/010/spec.md:1-120",
    wrapUp: { status: "orchestrator_fallback", reason: "note_missing_or_stale", fallbackNote: true },
  };
  let died3 = false;
  let out3 = null;
  try {
    out3 = handleCappedPlanReviewerWithoutVerdict({
      s, framework: "speckit", result: r3,
      subject: "SpecKit gate review-spec plan reviewer",
      contScope, taskRef: "speckit-review-spec-plan_reviewer", mission: "010-streak",
      noteText: "", fatal: testFatal,
    });
  } catch { died3 = true; }
  check("streak S3: two consecutive no-progress sessions convert to FAIL with 4 carried findings and unchecked Remaining",
    !died3
    && out3?.convertedToFail === true
    && s.phase !== "escalated"
    && r3.capped === undefined
    && r3.status === "completed"
    && r3.review?.decision === "FAIL"
    && r3.review?.findings?.length === 4
    && Array.isArray(r3.review?.notes)
    && r3.review.notes.some((n) => n.includes("specs/010/spec.md:221-450") && n.includes("apps/api/src/routes/billing.ts"))
    && Array.isArray(r3.failure?.remaining)
    && r3.failure.remaining.length === 3,
    { died3, out3, phase: s.phase, review: r3.review, failure: r3.failure });
}

// ── 4. extra_sessions exhausted -> last-resort FAIL with findings + Remaining ─
{
  const s = { mission: "010-exhaust", framework: "speckit", planReviewCappedNoVerdict: {}, planReviewCappedArtifacts: {} };
  const contScope = "task:speckit:review-spec:plan_reviewer";

  // Session 1 made progress (streak 0) with 4 BLOCKING findings + Remaining
  handleCappedPlanReviewerWithoutVerdict({
    s, framework: "speckit",
    result: { capped: { type: "turns", used: 31, limit: 30 }, workDigest: "read: specs/010/spec.md:1-220" },
    subject: "SpecKit gate review-spec plan reviewer",
    contScope, taskRef: "speckit-review-spec-plan_reviewer", mission: "010-exhaust",
    noteText: SESSION1_NOTE_4_BLOCKING, fatal: testFatal,
  });

  // Final session made progress (new reads) so streak is STILL 0, but extra_sessions ran out!
  const rLast = {
    capped: { type: "turns", used: 31, limit: 30 },
    workDigest: "read: specs/010/spec.md:221-450",
    wrapUp: { status: "orchestrator_fallback", reason: "note_missing_or_stale", fallbackNote: true },
  };
  const carriedAfterRead = buildCarriedReviewFallbackNote(SESSION1_NOTE_4_BLOCKING, {
    taskRef: "speckit-review-spec-plan_reviewer",
    events: [codexReadEvent("sed -n '221,450p' specs/010/spec.md")],
    adapterId: "codex",
    repoRoot: "/repo",
    capBreach: { type: "turns", used: 31, limit: 30 },
    maxChars: HANDOFF_NOTE_MAX_CHARS_DEFAULT,
  });

  const outExhaust = convertCappedPlanReviewerToFailFromNote({
    s, result: rLast,
    subject: "SpecKit gate review-spec plan reviewer",
    contScope, taskRef: "speckit-review-spec-plan_reviewer", mission: "010-exhaust",
    reason: "exhausted extra_sessions after 5 capped sessions",
    noteText: carriedAfterRead,
    clearAllowance: true,
  });

  check("extra_sessions exhausted: converts to FAIL with 4 BLOCKING findings and lists all unchanged Remaining items",
    outExhaust?.convertedToFail === true
    && s.phase !== "escalated"
    && rLast.capped === undefined
    && rLast.status === "completed"
    && rLast.review?.decision === "FAIL"
    && rLast.review?.findings?.length === 4
    && rLast.review.notes.some((n) => n.includes("specs/010/spec.md:221-450") && n.includes("apps/api/src/routes/export.ts") && n.includes("apps/api/src/routes/billing.ts"))
    && Array.isArray(rLast.failure?.notes)
    && rLast.failure.notes.length === 1,
    { outExhaust, review: rLast.review, failure: rLast.failure });

  // extra_sessions exhausted with NO findings anywhere -> does not convert (caller STOPs)
  const sNoFindings = { mission: "010-exhaust-empty", framework: "speckit", planReviewCappedNoVerdict: {}, planReviewCappedArtifacts: {} };
  const rNoFindings = { capped: { type: "turns", used: 31, limit: 30 } };
  const outNoFindings = convertCappedPlanReviewerToFailFromNote({
    s: sNoFindings, result: rNoFindings,
    subject: "SpecKit gate review-spec plan reviewer",
    contScope, taskRef: "speckit-review-spec-plan_reviewer", mission: "010-exhaust-empty",
    reason: "exhausted extra_sessions after 5 capped sessions",
    noteText: "",
  });
  check("extra_sessions exhausted with no findings anywhere: returns convertedToFail=false so caller STOPs",
    outNoFindings?.convertedToFail === false && Boolean(rNoFindings.capped),
    { outNoFindings, rNoFindings });
}

// ── 5. Two no-progress sessions with no note, no findings, no new reads -> STOP ─
{
  const s1 = { mission: "010-empty", framework: "speckit", planReviewCappedNoVerdict: {}, planReviewCappedArtifacts: {} };
  const contScope = "task:speckit:review-spec:plan_reviewer";

  // Session 1: completely empty -> streak 1
  handleCappedPlanReviewerWithoutVerdict({
    s: s1, framework: "speckit",
    result: { capped: { type: "turns", used: 30, limit: 30 }, workDigest: "" },
    subject: "SpecKit gate review-spec plan reviewer",
    contScope, taskRef: "speckit-review-spec-plan_reviewer", mission: "010-empty",
    noteText: "", fatal: testFatal,
  });
  check("empty S1: no-progress first session records streak 1",
    s1.planReviewCappedNoVerdict[contScope] === 1, s1.planReviewCappedNoVerdict);

  // Session 2: completely empty -> streak 2 -> STOP
  let died1 = false;
  try {
    handleCappedPlanReviewerWithoutVerdict({
      s: s1, framework: "speckit",
      result: { capped: { type: "turns", used: 30, limit: 30 }, workDigest: "" },
      subject: "SpecKit gate review-spec plan reviewer",
      contScope, taskRef: "speckit-review-spec-plan_reviewer", mission: "010-empty",
      noteText: "", fatal: testFatal,
    });
  } catch { died1 = true; }
  check("empty S2: two no-progress sessions with no findings STOP (PLAN_REVIEW_CAPPED_TWICE)",
    died1 && s1.phase === "escalated" && s1.phaseCheckpointError?.code === "PLAN_REVIEW_CAPPED_TWICE",
    { died1, phase: s1.phase, err: s1.phaseCheckpointError });
}

// ── 6. reviewSessionProgress unit sanity ─────────────────────────────────────
{
  check("reviewSessionProgress: empty session-2 note with new reads in workDigest -> true",
    reviewSessionProgress(
      { reportText: "", noteText: SESSION1_NOTE_4_BLOCKING, workDigest: "read: specs/010/spec.md:1-220" },
      { reportText: "", noteText: "", workDigest: "read: apps/api/src/routes/billing.ts:1-60" }
    ) === true);
  check("reviewSessionProgress: empty session-2 note with repeated reads only -> false",
    reviewSessionProgress(
      { reportText: "", noteText: SESSION1_NOTE_4_BLOCKING, workDigest: "read: specs/010/spec.md:1-220" },
      { reportText: "", noteText: "", workDigest: "read: specs/010/spec.md:1-120" }
    ) === false);
}

if (failures > 0) {
  console.error(`${failures} backlog #3 check(s) failed.`);
  process.exit(1);
}
console.log("backlog #3 capped no-note carry tests passed");
