#!/usr/bin/env node
// Backlog #3 (review count): a phase-review row must count and list every
// finding its fix round received — the reviewer's new findings plus the
// earlier findings it marked `not_fixed` in `previous` — in F-number order
// (new findings first, then the not_fixed ones). Previously the row showed
// only the new findings, so a fix note like F3 pointed at the not_fixed
// finding while the row claimed "2 findings" and listed only the new ones.
import assert from "node:assert/strict";
import { buildReportModel, renderImplementationStage, reviewFixRoundFindings } from "./watch-report.mjs";

const NEW1 = "src/alpha.mjs:10: alpha new problem";
const NEW2 = "src/beta.mjs:20: beta new problem";
const NOT_FIXED = "src/gamma.mjs:30: gamma earlier problem still open";
const FIXED = "src/delta.mjs:40: delta earlier problem already fixed";

const phases = [
  { number: 1, name: "Earlier phase", tasks: [] },
  { number: 2, name: "Migrations", tasks: [{ ref: "T2.1", text: "fix alpha" }, { ref: "T2.2", text: "fix beta" }] },
];
const state = { phase: "implementing", step: "implement", phaseIndex: 1 };

function renderWith(findings, previous) {
  const runs = [
    {
      id: "1-code_reviewer", role: "code_reviewer", phase: 2, attempt: 1,
      status: "completed", decision: "FAIL", findings, previous,
      started_at: "2026-12-12T07:00:00Z", duration_ms: 60000,
      usage: { priceWeighted: 10000, turns: 3, peakContext: 1000 },
    },
    {
      id: "2-implementer", role: "implementer", phase: 2, attempt: 2,
      status: "completed", taskRef: "T2.1", reason: "re-run T2.1: review finding F1",
      started_at: "2026-12-12T07:05:00Z", duration_ms: 60000,
      usage: { priceWeighted: 10000, turns: 3, peakContext: 1000 },
    },
    {
      id: "3-implementer", role: "implementer", phase: 2, attempt: 2,
      status: "completed", taskRef: "T2.2", reason: "re-run T2.2: review finding F3",
      started_at: "2026-12-12T07:06:00Z", duration_ms: 60000,
      usage: { priceWeighted: 10000, turns: 3, peakContext: 1000 },
    },
  ];
  return renderImplementationStage(buildReportModel({ state, phases, runs }));
}

// Main case: 2 new findings + 1 not_fixed earlier finding.
const merged = reviewFixRoundFindings({
  findings: [NEW1, NEW2],
  previous: [
    { finding: FIXED, status: "fixed" },
    { finding: NOT_FIXED, status: "not_fixed" },
  ],
});
assert.deepEqual(merged.findings, [NEW1, NEW2, NOT_FIXED], "merged list is new findings then not_fixed, in F order");
assert.equal(merged.newCount, 2);
assert.equal(merged.notFixedCount, 1);
// F3 is the fix note below; it must be the 3rd entry of the merged list.
assert.equal(merged.findings[2], NOT_FIXED);

const report = renderWith(
  [NEW1, NEW2],
  [
    { finding: FIXED, status: "fixed" },
    { finding: NOT_FIXED, status: "not_fixed" },
  ],
);
assert.match(report, /phase review · 3 findings \(2 new \+ 1 not fixed\)/, report);
assert.match(report, /findings → 1\. src\/alpha\.mjs:10: alpha new problem/, report);
assert.match(report, /\n\s+2\. src\/beta\.mjs:20: beta new problem/, report);
// The capped block shows the first two and counts the rest of the merged
// list: with 3 findings received the overflow is exactly the not_fixed one.
assert.match(report, /\+1 more → runs\/1-code_reviewer\/result\.json/, report);
assert.match(report, /re-run: review finding F3/, report);
assert.match(report, /re-run: review finding F1/, report);
// The finding marked fixed is not part of the fix round: neither counted
// (above) nor listed.
assert.ok(!report.includes(FIXED), report);

// No not_fixed earlier findings: the row keeps the plain new-findings count.
const plain = renderWith([NEW1, NEW2], [{ finding: FIXED, status: "fixed" }]);
assert.match(plain, /phase review · 2 findings/, plain);
assert.ok(!plain.includes("not fixed"), plain);

// A not_fixed finding the reviewer already re-raised in `findings` is
// listed (and counted) once, not twice.
const deduped = reviewFixRoundFindings({
  findings: [NEW1],
  previous: [{ finding: NEW1, status: "not_fixed" }],
});
assert.deepEqual(deduped.findings, [NEW1]);
assert.equal(deduped.newCount, 1);
assert.equal(deduped.notFixedCount, 0);

// Only not_fixed findings (no new ones): the row counts them as not fixed.
const onlyCarried = reviewFixRoundFindings({
  findings: [],
  previous: [{ finding: NOT_FIXED, status: "not_fixed" }],
});
assert.deepEqual(onlyCarried.findings, [NOT_FIXED]);
assert.equal(onlyCarried.newCount, 0);
assert.equal(onlyCarried.notFixedCount, 1);

console.log("19 passed, 0 failed");
