import assert from "node:assert/strict";
import {recordVerifierRound, verifierWideningEscalation} from "./escalation-model.mjs";
import {isKnownFailureFinding} from "./mission-known-failures.mjs";
import {fixPassBriefExcerpts} from "./finding-task-locality.mjs";

const key = "phase";
const base = "apps/web/src/app/[locale]/(admin)/admin/audit-logs";
const finding = (text) => ({problem: text, tasks: ["T116b"]});
const history = (rounds) => {
  const state = {};
  for (const round of rounds) recordVerifierRound(state, key, round.map(finding));
  return state.verifierHistory[key];
};

// A real mission, phase 16: different findings on the same task.
const incident = history([
  ["tests/unit/d2-rail-fixture-route.test.tsx:162: The Arabic fixture expects ...", "tests/unit/d2-rail-fixture-route.test.tsx:187: ...", `${base}/AuditFiltersSection.tsx:36: Reset filters retains ...`, `${base}/AuditExplorerClient.tsx:44: Tenant selector failures ...`],
  [`${base}/AuditExplorerClient.test.tsx: The reset implementation clears ...`],
  [`${base}/page.tsx: At 390×844 the explorer content ...`],
]);
assert.equal(verifierWideningEscalation({history: incident}).escalate, false);
const repeated = history(Array.from({length: 3}, () => [`${base}/page.tsx:42: Same issue`]));
assert.equal(verifierWideningEscalation({history: repeated}).escalate, true);
for (const path of [`${base}/page.tsx`, "app/[...slug]/page.tsx", "app/@modal/page.tsx", "app/a+b/~draft.tsx"]) {
  const [round] = history([[`(${path}:L10-20: issue`]]);
  assert.deepEqual([round.identities[0].file, round.identities[0].start, round.identities[0].end], [path, 10, 20]);
}
const unparsed = history(Array.from({length: 3}, () => ["src/foo#bar/page.tsx: issue"]));
assert.equal(unparsed[0].identities[0].file, null);
assert.equal(verifierWideningEscalation({history: unparsed}).escalate, false);
for (const ref of [`${base}/page.tsx:2`, `${base}/page.tsx ~2`, `${base}/page.tsx (line 2)`]) {
  const excerpt = fixPassBriefExcerpts([ref], (file) => file === `${base}/page.tsx` ? "one\ntwo\nthree" : null);
  assert.match(excerpt, /two/);
}
const knownFile = `${base}/page.tsx`;
assert.equal(isKnownFailureFinding(`${knownFile}:12: still failing`, [{file: knownFile}]), true);
assert.equal(isKnownFailureFinding(`${base}/other.tsx:12: still failing`, [{file: knownFile}]), false);
console.log("Next.js widening finding regression tests passed");
