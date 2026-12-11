#!/usr/bin/env node
// Unit tests for mission known-failures pruning & rules in reviewer, verifier,
// final-reviewer, and implementer briefs (both standalone and SpecKit loops).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  KNOWN_FAILURES_BRIEF_MAX_ENTRIES,
  KNOWN_FAILURES_REVIEW_RULE_LINE,
  recordMissionKnownFailures,
  pruneKnownFailuresFromSavedState,
  pruneFeedbackTextByKnownFailures,
  formatKnownFailuresForReviewBrief,
  isKnownFailureFinding,
  filterKnownFailureFindings,
  formatDroppedKnownFailureFindingsLog,
  dropKnownFailureFindingsFromReviewResult,
} from "./mission-known-failures.mjs";
import {
  codeReviewerRoundLines,
  composeCodeReviewPrompt,
  implementerEarlierRoundsText,
} from "./code-review-rounds.mjs";
import { verifierRoundLines } from "./escalation-model.mjs";
import { verifierTask } from "./verifier-brief.mjs";
import { feedbackText, formatReviewOpenFindingsBrief } from "./review-feedback.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
let failed = 0;

async function runCase(name, fn) {
  try {
    await fn();
    console.log(`PASS ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name} :: ${err?.stack || err}`);
    failed += 1;
  }
}

const KNOWN_ENTRIES = [
  {
    file: "tests/unit/account-access.claim-refresh.test.ts",
    title: "claim-minting routes > POST /api/v1/users/refresh > scenario 1",
    firstCheck: "AssertionError: expected 404 to be 200",
    error: "AssertionError: expected 404 to be 200",
    errorSource: "title",
  },
  {
    file: "tests/unit/access.gate-hygiene.test.ts",
    title: "FR-066 — no vi.mock of the guard > never mocks the guard module",
    firstCheck: "AssertionError: expected [ ...(2) ] to deeply equal []",
    error: "AssertionError: expected [ ...(2) ] to deeply equal []",
    errorSource: "title",
  },
  {
    file: "tests/unit/x.test.ts",
    title: "x suite > case 1",
    firstCheck: "AssertionError: expected false to be true",
    error: "AssertionError: expected false to be true",
    errorSource: "title",
  },
];

// ── (a) Re-review brief built from state with known gate findings has none of them under FEEDBACK TO ADDRESS ──
await runCase("(a) re-review brief and state pruning strip known gate findings across all brief sources in both loops", async () => {
  const knownGate1 = "Phase gate FAIL (npx vitest run): tests/unit/account-access.claim-refresh.test.ts — AssertionError: expected 404 to be 200";
  const knownGate2 = "Phase gate FAIL (npx vitest run): tests/unit/access.gate-hygiene.test.ts > FR-066 — no vi.mock of the guard > never mocks the guard module — AssertionError: expected [ ...(2) ] to deeply equal []";
  const changedErrFinding = "Phase gate FAIL (npx vitest run): tests/unit/x.test.ts > x suite > case 1 — TypeError: Cannot read properties of undefined (reading 'id')";
  const realFinding = "src/api/orders.ts:42: Missing tenant isolation check on update. Required correction: filter by tenantId.";

  for (const key of ["standalone-phase:2", "speckit-phase:6"]) {
    const state = {
      mission: "011-test-mission",
      phaseIndex: 2,
      reviewFeedback: {
        [key]: { findings: [knownGate1, knownGate2, changedErrFinding, realFinding], at: "2026-01-01T00:00:00.000Z" },
        [`${key}:gate`]: { findings: [knownGate1, "Verification gate failed: npx vitest run"], at: "2026-01-01T00:00:00.000Z" },
      },
      feedback: feedbackText([knownGate1, knownGate2, changedErrFinding, realFinding]),
      lastFailure: {
        class: "VERIFICATION_REJECTED",
        message: knownGate1,
        evidence: [
          { finding: knownGate1 },
          { message: realFinding },
        ],
      },
      reviewOpenFindings: {
        [key]: [
          { id: "F1", text: knownGate1, raw: knownGate1, tasks: [] },
          { id: "F2", text: realFinding, raw: realFinding, tasks: [] },
          { id: "F3", text: changedErrFinding, raw: changedErrFinding, tasks: [] },
        ],
      },
      codeReviewHistory: {
        [key]: [
          {
            round: 1,
            findings: [knownGate1, realFinding],
            previous: [{ finding: knownGate2, status: "not_fixed" }],
          },
          {
            round: 2,
            findings: [knownGate2],
            previous: [],
          },
        ],
      },
      verifierHistory: {
        [key]: [
          {
            round: 1,
            findings: [knownGate1, realFinding],
            identities: [{ text: knownGate1, file: "tests/unit/account-access.claim-refresh.test.ts" }, { text: realFinding, file: "src/api/orders.ts" }],
            previous: [],
          },
        ],
      },
    };
    recordMissionKnownFailures(state, { mission: state.mission, phaseIndex: 0, entries: KNOWN_ENTRIES });

    // 1. Even BEFORE mutating state, composeCodeReviewPrompt / verifierRoundLines / implementerEarlierRoundsText
    // must prune known gate findings at brief-build time.
    const unprunedFeedback = feedbackText(state.reviewFeedback[key].findings);
    const brief = composeCodeReviewPrompt({
      reviewer: "code_reviewer",
      task: "Re-review after a fix.",
      state,
      feedback: unprunedFeedback,
      roundKey: key,
    });
    const fbIdx = brief.indexOf("FEEDBACK TO ADDRESS:");
    assert.ok(fbIdx >= 0, `${key}: FEEDBACK TO ADDRESS must remain for non-known findings`);
    const fbSection = brief.slice(fbIdx);
    assert.ok(!fbSection.includes("account-access.claim-refresh.test.ts"), `${key}: known multi-test gate finding must not appear under FEEDBACK TO ADDRESS`);
    assert.ok(!fbSection.includes("access.gate-hygiene.test.ts"), `${key}: known titled gate finding must not appear under FEEDBACK TO ADDRESS`);
    assert.ok(fbSection.includes(realFinding), `${key}: real finding must stay under FEEDBACK TO ADDRESS`);
    assert.ok(fbSection.includes("TypeError: Cannot read properties of undefined"), `${key}: changed-error finding must stay under FEEDBACK TO ADDRESS`);

    // Previous rounds section must also omit known gate findings
    const prevIdx = brief.indexOf("Previous findings from all earlier review rounds");
    assert.ok(prevIdx >= 0, `${key}: previous findings section present for remaining real finding`);
    const prevSection = brief.slice(prevIdx, brief.indexOf("Known old failing tests"));
    assert.ok(!prevSection.includes("account-access.claim-refresh.test.ts"), `${key}: codeReviewHistory known finding pruned from brief`);
    assert.ok(!prevSection.includes("access.gate-hygiene.test.ts"), `${key}: codeReviewHistory round-2 known finding pruned from brief`);
    assert.ok(prevSection.includes(realFinding), `${key}: codeReviewHistory real finding kept`);

    // Verifier round lines must prune known gate findings at brief-build time
    const vLines = verifierRoundLines(state, key).join("\n");
    assert.ok(!vLines.includes("account-access.claim-refresh.test.ts"), `${key}: verifierRoundLines drops known gate finding`);
    assert.ok(vLines.includes(realFinding), `${key}: verifierRoundLines keeps real finding`);

    // Implementer earlier rounds text must prune known gate findings (round 2 was all-known -> only round 1 remains -> empty earlier rounds)
    const implEarlier = implementerEarlierRoundsText(state, key);
    assert.equal(implEarlier, "", `${key}: implementerEarlierRoundsText drops all-known round 2 leaving no earlier rounds before latest`);

    // 2. When ALL feedback items are known gate findings, FEEDBACK TO ADDRESS is omitted completely
    const allKnownFeedback = feedbackText([knownGate1, knownGate2]);
    const allKnownOpenBrief = formatReviewOpenFindingsBrief([
      { id: "F1", text: knownGate1 },
      { id: "F2", text: knownGate2 },
    ]);
    assert.equal(pruneFeedbackTextByKnownFailures(allKnownFeedback, KNOWN_ENTRIES), "");
    assert.equal(pruneFeedbackTextByKnownFailures(allKnownOpenBrief, KNOWN_ENTRIES), "");
    const cleanBrief = composeCodeReviewPrompt({
      reviewer: "code_reviewer",
      task: "Re-review after a fix.",
      state: { mission: state.mission, missionKnownFailures: state.missionKnownFailures },
      feedback: allKnownFeedback,
      roundKey: key,
    });
    assert.ok(!cleanBrief.includes("FEEDBACK TO ADDRESS:"), `${key}: FEEDBACK TO ADDRESS omitted when all items were known`);

    // 3. pruneKnownFailuresFromSavedState prunes all state keys (reviewFeedback incl. :gate, feedback, lastFailure, reviewOpenFindings, codeReviewHistory, verifierHistory)
    const res = pruneKnownFailuresFromSavedState(state, key, { mission: state.mission });
    assert.equal(res.changed, true);
    assert.deepEqual(state.reviewFeedback[key].findings, [changedErrFinding, realFinding]);
    // Because changedErrFinding is still a Phase gate FAIL, :gate drops knownGate1 but keeps "Verification gate failed: npx vitest run"
    assert.deepEqual(state.reviewFeedback[`${key}:gate`].findings, ["Verification gate failed: npx vitest run"]);
    assert.ok(!state.feedback.includes("account-access.claim-refresh.test.ts"));
    assert.ok(!state.feedback.includes("access.gate-hygiene.test.ts"));
    assert.ok(state.feedback.includes(realFinding));
    assert.equal(state.lastFailure.evidence.length, 1);
    assert.equal(state.lastFailure.evidence[0].message, realFinding);
    assert.deepEqual(state.reviewOpenFindings[key].map((e) => e.id), ["F2", "F3"]);
    assert.equal(state.codeReviewHistory[key].length, 1);
    assert.deepEqual(state.codeReviewHistory[key][0].findings, [realFinding]);
    assert.deepEqual(state.codeReviewHistory[key][0].previous, []);
    assert.equal(state.verifierHistory[key].length, 1);
    assert.deepEqual(state.verifierHistory[key][0].findings, [realFinding]);

    // 4. When no gate findings remain in reviewFeedback[key], :gate with test-only "Verification gate failed" is also cleared
    const gateOnlyState = {
      mission: "011-test-mission",
      missionKnownFailures: state.missionKnownFailures,
      reviewFeedback: {
        [key]: { findings: [knownGate1], at: "2026-01-01T00:00:00.000Z" },
        [`${key}:gate`]: { findings: ["Verification gate failed: npx vitest run"], at: "2026-01-01T00:00:00.000Z" },
      },
      feedback: feedbackText([knownGate1]),
      reviewOpenFindings: { [key]: [{ id: "F1", text: knownGate1, raw: knownGate1, tasks: [] }] },
    };
    pruneKnownFailuresFromSavedState(gateOnlyState, key, { mission: gateOnlyState.mission });
    assert.equal(gateOnlyState.reviewFeedback, undefined, `${key}: reviewFeedback and :gate cleared when only known failures remained`);
    assert.equal(gateOnlyState.feedback, undefined, `${key}: state.feedback cleared when empty`);
    assert.equal(gateOnlyState.reviewOpenFindings, undefined, `${key}: reviewOpenFindings cleared when empty`);
  }
});

// ── (b) Reviewer, verifier, and final reviewer briefs contain the known-list section (with 40-entry cap) ──
await runCase("(b) code reviewer, final reviewer, and verifier briefs include known-list section and cap at 40 entries", async () => {
  const state = { mission: "011-test-mission" };
  recordMissionKnownFailures(state, { mission: state.mission, phaseIndex: 0, entries: KNOWN_ENTRIES });

  const reviewPrompt = composeCodeReviewPrompt({
    reviewer: "code_reviewer",
    task: "Review the whole phase.",
    state,
    feedback: "",
    roundKey: "standalone-phase:0",
  });
  assert.ok(reviewPrompt.includes("Known old failing tests (recorded before this mission; not findings, never ask to fix them):"));
  assert.ok(reviewPrompt.includes("- tests/unit/account-access.claim-refresh.test.ts > claim-minting routes > POST /api/v1/users/refresh > scenario 1"));
  assert.ok(reviewPrompt.includes("- tests/unit/x.test.ts > x suite > case 1"));
  assert.ok(reviewPrompt.includes(KNOWN_FAILURES_REVIEW_RULE_LINE));

  // Final reviewer also uses composeCodeReviewPrompt with reviewer="code_reviewer" and roundKey="final:standalone"
  const finalPrompt = composeCodeReviewPrompt({
    reviewer: "code_reviewer",
    task: "Final mission review.",
    state,
    feedback: "",
    roundKey: "final:standalone",
  });
  assert.ok(finalPrompt.includes("Known old failing tests (recorded before this mission; not findings, never ask to fix them):"));
  assert.ok(finalPrompt.includes(KNOWN_FAILURES_REVIEW_RULE_LINE));

  // Verifier brief via verifierTask
  const vPrompt = verifierTask(
    "Verify this phase.",
    "/repo",
    "/scratch",
    { gates: { commands: ["npx vitest run"] } },
    null,
    false,
    state.missionKnownFailures,
  );
  assert.ok(vPrompt.includes("Known old failing tests (recorded before this mission; not findings, never ask to fix them):"));
  assert.ok(vPrompt.includes("- tests/unit/account-access.claim-refresh.test.ts > claim-minting routes > POST /api/v1/users/refresh > scenario 1"));
  assert.ok(vPrompt.includes(KNOWN_FAILURES_REVIEW_RULE_LINE));

  // Cap at 40 entries + "(+N more)"
  const manyEntries = Array.from({ length: 45 }, (_, i) => ({
    file: `tests/unit/known-${i + 1}.test.ts`,
    title: `suite > test ${i + 1}`,
    firstCheck: "AssertionError: failed",
  }));
  assert.equal(KNOWN_FAILURES_BRIEF_MAX_ENTRIES, 40);
  const capped = formatKnownFailuresForReviewBrief(manyEntries);
  assert.ok(capped.includes("- tests/unit/known-1.test.ts > suite > test 1"));
  assert.ok(capped.includes("- tests/unit/known-40.test.ts > suite > test 40"));
  assert.ok(!capped.includes("tests/unit/known-41.test.ts"), "entries past cap must not be listed");
  assert.ok(capped.includes("(+5 more)"), "overflow count must be shown");
  assert.ok(capped.includes(KNOWN_FAILURES_REVIEW_RULE_LINE));
});

// ── (c) Auto-drop reviewer/verifier findings citing only known failing tests; keep mixed/non-failing findings ──
await runCase("(c) reviewer/verifier finding citing only known failing file is dropped; mixed or non-failing finding is kept", async () => {
  const dropStr = "tests/unit/x.test.ts: Still failing (12 tests) — AssertionError: expected false to be true";
  const dropObj = {
    location: "tests/unit/access.gate-hygiene.test.ts",
    problem: "Gate-hygiene FR-066 still fails because of vi.mock",
    correction: "Remove vi.mock",
  };
  const keepMixed1 = "tests/unit/x.test.ts and src/auth.ts: Still failing (12 tests) after auth change";
  const keepMixed2 = "tests/unit/x.test.ts: Still failing alongside tests/unit/new-regression.test.ts";
  const keepNonFailing = "tests/unit/x.test.ts: Missing assertions for null payload edge case";
  const keepErrorChanged = "tests/unit/x.test.ts: Still failing but error changed to ReferenceError";
  const keepNoFile = "Gate-hygiene FR-066 still fails in CI";

  assert.equal(isKnownFailureFinding(dropStr, KNOWN_ENTRIES), true);
  assert.equal(isKnownFailureFinding(dropObj, KNOWN_ENTRIES), true);
  assert.equal(isKnownFailureFinding(keepMixed1, KNOWN_ENTRIES), false);
  assert.equal(isKnownFailureFinding(keepMixed2, KNOWN_ENTRIES), false);
  assert.equal(isKnownFailureFinding(keepNonFailing, KNOWN_ENTRIES), false);
  assert.equal(isKnownFailureFinding(keepErrorChanged, KNOWN_ENTRIES), false);
  assert.equal(isKnownFailureFinding(keepNoFile, KNOWN_ENTRIES), false);

  const filtered = filterKnownFailureFindings(
    [dropStr, dropObj, keepMixed1, keepMixed2, keepNonFailing, keepErrorChanged, keepNoFile],
    KNOWN_ENTRIES,
  );
  assert.equal(filtered.dropped.length, 2);
  assert.deepEqual(filtered.kept, [keepMixed1, keepMixed2, keepNonFailing, keepErrorChanged, keepNoFile]);
  assert.equal(
    formatDroppedKnownFailureFindingsLog(filtered.dropped.length),
    "[review] dropped 2 finding(s) about known old failing tests",
  );

  // Full review result object: when all findings are dropped, FAIL flips to PASS (code_reviewer)
  const allKnownResult = {
    review: { decision: "FAIL", findings: [dropStr, dropObj] },
    verdict: { decision: "FAIL", findings: [dropStr, dropObj], rawFindings: [dropStr, dropObj] },
  };
  const dropResAll = dropKnownFailureFindingsFromReviewResult(allKnownResult, KNOWN_ENTRIES, { flipFailToPass: true });
  assert.equal(dropResAll.droppedCount, 2);
  assert.equal(allKnownResult.review.decision, "PASS");
  assert.deepEqual(allKnownResult.review.findings, []);
  assert.deepEqual(allKnownResult.verdict.findings, []);
  assert.deepEqual(allKnownResult.verdict.rawFindings, []);

  // When a non-listed finding remains, decision stays FAIL and only known findings are dropped
  const mixedResult = {
    review: { decision: "FAIL", findings: [dropStr, keepMixed1] },
    verdict: { decision: "FAIL", findings: [dropStr, keepMixed1], rawFindings: [dropStr, keepMixed1] },
  };
  const dropResMixed = dropKnownFailureFindingsFromReviewResult(mixedResult, KNOWN_ENTRIES, { flipFailToPass: true });
  assert.equal(dropResMixed.droppedCount, 1);
  assert.equal(mixedResult.review.decision, "FAIL");
  assert.deepEqual(mixedResult.review.findings, [keepMixed1]);
  assert.deepEqual(mixedResult.verdict.rawFindings, [keepMixed1]);
});

// ── (d) No missionKnownFailures list -> briefs and findings are completely unchanged ──
await runCase("(d) without missionKnownFailures, reviewer and verifier briefs are unchanged", async () => {
  const emptyState = {
    mission: "011-test-mission",
    codeReviewHistory: {
      "standalone-phase:0": [{ round: 1, findings: ["Phase gate FAIL (npx vitest run): tests/unit/x.test.ts — AssertionError: expected false to be true"], previous: [] }],
    },
    verifierHistory: {
      "standalone-phase:0": [{ round: 1, findings: ["Phase gate FAIL (npx vitest run): tests/unit/x.test.ts — AssertionError: expected false to be true"], previous: [] }],
    },
  };

  assert.equal(formatKnownFailuresForReviewBrief(emptyState), "");
  assert.equal(formatKnownFailuresForReviewBrief({ missionKnownFailures: { mission: "011-test-mission", entries: [] } }), "");

  const fb = "1. Phase gate FAIL (npx vitest run): tests/unit/x.test.ts — AssertionError: expected false to be true";
  const reviewWithNoList = composeCodeReviewPrompt({
    reviewer: "code_reviewer",
    task: "Re-review after a fix.",
    state: emptyState,
    feedback: fb,
    roundKey: "standalone-phase:0",
  });
  assert.ok(!reviewWithNoList.includes("Known old failing tests"));
  assert.ok(!reviewWithNoList.includes(KNOWN_FAILURES_REVIEW_RULE_LINE));
  assert.ok(reviewWithNoList.includes("FEEDBACK TO ADDRESS:\n" + fb));
  assert.ok(codeReviewerRoundLines(emptyState, "standalone-phase:0", { hasFeedback: true }).join("\n").includes("tests/unit/x.test.ts"));
  assert.ok(verifierRoundLines(emptyState, "standalone-phase:0").join("\n").includes("tests/unit/x.test.ts"));

  const vWithoutArg = verifierTask("Verify this phase.", "/repo", "/scratch", { gates: { commands: ["npx vitest run"] } }, null, false);
  const vWithNull = verifierTask("Verify this phase.", "/repo", "/scratch", { gates: { commands: ["npx vitest run"] } }, null, false, null);
  const vWithEmptyState = verifierTask("Verify this phase.", "/repo", "/scratch", { gates: { commands: ["npx vitest run"] } }, null, false, emptyState);
  assert.equal(vWithNull, vWithoutArg);
  assert.equal(vWithEmptyState, vWithoutArg);
  assert.ok(!vWithoutArg.includes("Known old failing tests"));

  const keptAll = filterKnownFailureFindings(["tests/unit/x.test.ts: Still failing (12 tests)"], []);
  assert.equal(keptAll.dropped.length, 0);
  assert.equal(keptAll.kept.length, 1);
});

// ── (e) File ref suffixes (:1157, :12:5, #L10, (around line 516)) and multi-file lists (;, , and) ──
await runCase("(e) file refs with line/column/hash/paren suffixes and multi-file lists are normalized and dropped", async () => {
  const docsEntry = {
    file: "tests/unit/account-access.docs.test.ts",
    title: "docs/adr/ADR-025.md > is registered in the ADR log",
    firstCheck: "AssertionError: expected ADR log to contain entry",
  };
  const list = [...KNOWN_ENTRIES, docsEntry];

  const realDocsFinding =
    "tests/unit/account-access.docs.test.ts:1157: Still failing: it asserts that docs/adr/README.md contains ADR-025.";
  const aroundLineFinding =
    "tests/unit/account-access.docs.test.ts (around line 516): Still failing (1 test) — ADR log check failed";
  const lineColHashSemi =
    "tests/unit/account-access.docs.test.ts:12:5; tests/unit/account-access.claim-refresh.test.ts#L10: Still failing (13 tests)";
  const commaList =
    "tests/unit/account-access.docs.test.ts, tests/unit/account-access.claim-refresh.test.ts: Still failing";
  const andList =
    "tests/unit/account-access.docs.test.ts and tests/unit/account-access.claim-refresh.test.ts: Still failing";
  const mixedSemi =
    "tests/unit/account-access.docs.test.ts:1157; src/auth/session.ts:42: Still failing";
  const mixedComma =
    "tests/unit/account-access.docs.test.ts (around line 516), tests/unit/new-regression.test.ts: Still failing";

  assert.equal(isKnownFailureFinding(realDocsFinding, list), true);
  assert.equal(isKnownFailureFinding(aroundLineFinding, list), true);
  assert.equal(isKnownFailureFinding(lineColHashSemi, list), true);
  assert.equal(isKnownFailureFinding(commaList, list), true);
  assert.equal(isKnownFailureFinding(andList, list), true);
  assert.equal(isKnownFailureFinding(mixedSemi, list), false);
  assert.equal(isKnownFailureFinding(mixedComma, list), false);

  // parseGateFindingText / isKnownFailureFinding also normalize line/column/hash/paren suffixes
  assert.equal(
    isKnownFailureFinding(
      "Phase gate FAIL (npx vitest run): tests/unit/account-access.claim-refresh.test.ts:1157 — AssertionError: expected 404 to be 200",
      list,
    ),
    true,
  );
  assert.equal(
    isKnownFailureFinding(
      "Phase gate FAIL (npx vitest run): tests/unit/account-access.claim-refresh.test.ts (around line 516) > claim-minting routes > POST /api/v1/users/refresh > scenario 1 — AssertionError: expected 404 to be 200",
      list,
    ),
    true,
  );
  assert.equal(
    isKnownFailureFinding(
      "Phase gate FAIL (npx vitest run): tests/unit/account-access.claim-refresh.test.ts#L10 — AssertionError: expected 404 to be 200",
      list,
    ),
    true,
  );
});

// ── (f) Pruning removes reviewer-written known findings from reviewFeedback/feedback/lastFailure/reviewOpenFindings; mixed stays ──
await runCase("(f) pruneKnownFailuresFromSavedState removes reviewer-written known findings and keeps mixed findings", async () => {
  const docsEntry = {
    file: "tests/unit/account-access.docs.test.ts",
    title: "docs/adr/ADR-025.md > is registered in the ADR log",
    firstCheck: "AssertionError: expected ADR log to contain entry",
  };
  const key = "speckit-phase:6";
  const reviewerKnown1 =
    "tests/unit/account-access.docs.test.ts:1157: Still failing: it asserts that docs/adr/README.md contains ADR-025.";
  const reviewerKnown2 =
    "tests/unit/account-access.claim-refresh.test.ts: Still failing (12 tests) — expected 404 to be 200";
  const reviewerKnown3 =
    "tests/unit/access.gate-hygiene.test.ts (around line 516): Gate-hygiene FR-066 still fails";
  const mixedFinding =
    "tests/unit/account-access.claim-refresh.test.ts and src/api/refresh.ts: Still failing after token refresh refactor";

  const state = {
    mission: "011-real-mission",
    reviewFeedback: {
      [key]: { findings: [reviewerKnown1, reviewerKnown2, mixedFinding], at: "2026-01-01T00:00:00.000Z" },
    },
    feedback: feedbackText([reviewerKnown1, reviewerKnown2, mixedFinding]),
    lastFailure: {
      class: "IMPLEMENTATION_REJECTED",
      message: feedbackText([reviewerKnown1, mixedFinding]),
      evidence: [
        reviewerKnown1,
        { location: "tests/unit/account-access.claim-refresh.test.ts:12:5", problem: "Still failing (12 tests)" },
        { location: "tests/unit/account-access.claim-refresh.test.ts and src/api/refresh.ts", problem: "Still failing after token refresh refactor" },
      ],
    },
    reviewOpenFindings: {
      [key]: [
        { id: "F1", text: reviewerKnown1, raw: { location: "tests/unit/account-access.docs.test.ts:1157", problem: "Still failing: it asserts that docs/adr/README.md contains ADR-025." }, tasks: [] },
        { id: "F2", text: reviewerKnown2, raw: reviewerKnown2, tasks: [] },
        { id: "F3", text: reviewerKnown3, raw: reviewerKnown3, tasks: [] },
        { id: "F4", text: mixedFinding, raw: mixedFinding, tasks: [] },
      ],
    },
  };
  recordMissionKnownFailures(state, { mission: state.mission, phaseIndex: 0, entries: [...KNOWN_ENTRIES, docsEntry] });

  const res = pruneKnownFailuresFromSavedState(state, key, { mission: state.mission });
  assert.equal(res.changed, true);
  assert.deepEqual(state.reviewFeedback[key].findings, [mixedFinding]);
  assert.ok(!state.feedback.includes("account-access.docs.test.ts"));
  assert.ok(!state.feedback.includes("Still failing (12 tests)"));
  assert.ok(state.feedback.includes(mixedFinding));
  assert.equal(state.lastFailure.evidence.length, 1);
  assert.ok(state.lastFailure.evidence[0].location.includes("src/api/refresh.ts"));
  assert.ok(!state.lastFailure.message.includes("account-access.docs.test.ts"));
  assert.ok(state.lastFailure.message.includes(mixedFinding));
  assert.deepEqual(state.reviewOpenFindings[key].map((e) => e.id), ["F4"]);

  // Also verify when ALL saved findings are reviewer-written known findings, lastFailure/reviewFeedback/feedback/reviewOpenFindings are completely cleared
  const allKnownState = {
    mission: "011-real-mission",
    missionKnownFailures: state.missionKnownFailures,
    reviewFeedback: { [key]: { findings: [reviewerKnown1, reviewerKnown2], at: "2026-01-01T00:00:00.000Z" } },
    feedback: feedbackText([reviewerKnown1, reviewerKnown2]),
    lastFailure: {
      class: "IMPLEMENTATION_REJECTED",
      evidence: [
        reviewerKnown1,
        { location: "tests/unit/account-access.claim-refresh.test.ts:12:5", problem: "Still failing (12 tests)" },
      ],
    },
    reviewOpenFindings: {
      [key]: [
        { id: "F1", text: reviewerKnown1, raw: reviewerKnown1, tasks: [] },
        { id: "F2", text: reviewerKnown2, raw: reviewerKnown2, tasks: [] },
      ],
    },
  };
  pruneKnownFailuresFromSavedState(allKnownState, key, { mission: allKnownState.mission });
  assert.equal(allKnownState.reviewFeedback, undefined);
  assert.equal(allKnownState.feedback, undefined);
  assert.equal(allKnownState.lastFailure, undefined);
  assert.equal(allKnownState.reviewOpenFindings, undefined);
});

// ── (g) Regression: brief-time prune with no list + stale phase cache containing mission-changed files must NOT seed ──
await runCase("(g) brief-time prune (seed:false) with no missionKnownFailures and stale phaseBaselinePreExisting creates no list", async () => {
  const key = "speckit-phase:0";
  const staleMissionChanged = [
    { file: "tests/unit/phase-broken.mjs", title: "phase broken > fails", firstCheck: "AssertionError: boom" },
    { file: "tests/unit/untracked-new.mjs", title: "untracked new > fails", firstCheck: "AssertionError: boom" },
  ];
  const state = {
    mission: "011-regression-mission",
    phaseBaselinePreExisting: {
      "mission-011-regression-mission-phase-0": staleMissionChanged,
    },
    reviewFeedback: {
      [key]: { findings: ["Phase gate FAIL (node): tests/unit/phase-broken.mjs > phase broken > fails — AssertionError: boom"], at: "2026-01-01T00:00:00.000Z" },
    },
  };

  const res = pruneKnownFailuresFromSavedState(state, key, { mission: state.mission, seed: false });
  assert.equal(res.seeded, false);
  assert.equal(res.changed, false);
  assert.equal(res.droppedFindings, 0);
  assert.equal(state.missionKnownFailures, undefined, "brief-time prune must NOT seed missionKnownFailures from stale phase cache");
  assert.equal(state.reviewFeedback[key].findings.length, 1, "mission-changed finding must stay unpruned when no known list exists");
});

// ── Wiring verification in autopilot.mjs (both standalone and SpecKit loops) ──
await runCase("autopilot.mjs wires pruning (seed:false at brief time), brief section, and finding drop in both loops", async () => {
  const auto = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
  assert.ok(auto.includes("composeCodeReviewPrompt("));
  assert.ok(auto.includes("dropKnownFailureFindingsFromReviewResult("));
  assert.ok(auto.includes("formatDroppedKnownFailureFindingsLog("));
  assert.ok(auto.includes("verifierTask(task,promptRepository,promptScratch,c,playwrightRuntimeForVerifier,Boolean(phaseApp),loadMissionKnownFailures(s))"));
  // Brief-time pruning must always pass seed:false so it never seeds missionKnownFailures without missionDeltaFiles
  assert.ok(auto.includes("pruneKnownFailuresFromSavedState(s,phaseKey,{mission,seed:false})"));
  assert.ok(auto.includes("pruneKnownFailuresFromSavedState(s,speckitPhaseKey,{mission:missionIdentity,seed:false})"));
  assert.ok(auto.includes("pruneKnownFailuresFromSavedState(s,speckitPhaseFeedbackKey(s.phaseIndex),{mission:missionIdentity,seed:false})"));
  assert.ok(auto.includes('pruneKnownFailuresFromSavedState(s,codeReviewScopeKey("final",site),{mission,seed:false})'));
  // Gate/resume path only seeds when missionDeltaFiles was computed
  assert.ok(auto.includes("seed:resumeMissionDelta!==null"));
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
