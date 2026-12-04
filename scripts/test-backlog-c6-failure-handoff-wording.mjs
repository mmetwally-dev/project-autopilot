import assert from "node:assert/strict";
import { appendFailureHandoff, FAILURE_HANDOFF_MARKER } from "./failure-handoff.mjs";

const OLD_LINE =
  'Trust this note. The previous run failed (not a cap); its edits are on disk. Do not redo or re-read what it explains; continue from "Next".';
const REVIEWER_LINE =
  'Trust this note. The previous run failed (not a cap). Do not redo or re-read what it explains; continue from "Remaining".';

// 1. Reviewer note with markdown "## Remaining" heading -> Remaining wording, no "edits are on disk".
{
  const note = [
    "## Checked and clear",
    "- scripts/a.mjs:1-40",
    "## Findings (final)",
    "- (none)",
    "## Remaining",
    "- scripts/b.mjs:1-80",
    "## Dead ends",
    "- (none)",
  ].join("\n");
  const out = appendFailureHandoff("Review PR", note, "");
  assert.ok(out.includes(FAILURE_HANDOFF_MARKER));
  assert.ok(out.includes(REVIEWER_LINE), `expected reviewer line, got:\n${out}`);
  assert.ok(!out.includes("edits are on disk"), "reviewer handoff must not say edits are on disk");
  assert.ok(!out.includes('continue from "Next"'), "reviewer handoff must not say continue from Next");
}

// 2. Reviewer note with numbered "3. Remaining — ..." section -> Remaining wording, no "edits are on disk".
{
  const note = [
    "1. Checked and clear — specs/010/plan.md:1-120",
    "2. Findings (final) — 1 minor",
    "3. Remaining — specs/010/tasks.md:1-60",
    "4. Dead ends — none",
  ].join("\n");
  const out = appendFailureHandoff("Review plan", note, "");
  assert.ok(out.includes(REVIEWER_LINE), `expected reviewer line, got:\n${out}`);
  assert.ok(!out.includes("edits are on disk"));
}

// 3. Explicit read-only role / readOnly flag -> Remaining wording, no "edits are on disk".
for (const opts of [
  { roleName: "code_reviewer" },
  { roleName: "plan_reviewer" },
  { roleName: "verifier" },
  { readOnly: true },
]) {
  const out = appendFailureHandoff("Verify task", "## Session work digest\n- read foo.mjs", "", opts);
  assert.ok(out.includes(REVIEWER_LINE), `expected reviewer line for ${JSON.stringify(opts)}`);
  assert.ok(!out.includes("edits are on disk"), `unexpected edits-on-disk for ${JSON.stringify(opts)}`);
}

// 4. Implementer note with "## Next" -> today's text unchanged.
{
  const note = [
    "## Done",
    "- Added helper in scripts/a.mjs",
    "## Next",
    "- Wire helper in scripts/b.mjs",
  ].join("\n");
  const out = appendFailureHandoff("Implement T1", note, "scripts/a.mjs:10: export function x() {}");
  assert.ok(out.includes(OLD_LINE), `expected old line for implementer note, got:\n${out}`);
  assert.ok(!out.includes('continue from "Remaining"'));
  assert.ok(out.includes("## Code the hand-off note cites"));
}

// 5. Planner note with "## Next" -> today's text unchanged.
{
  const note = [
    "## Changes made in this session",
    "specs/010/tasks.md",
    "## Next",
    "- Add acceptance criteria for T3",
  ].join("\n");
  const out = appendFailureHandoff("Revise plan", note, "", { roleName: "planner", readOnly: false });
  assert.ok(out.includes(OLD_LINE), `expected old line for planner note, got:\n${out}`);
  assert.ok(!out.includes('continue from "Remaining"'));
}

// 6. Orchestrator fallback note with "Next session: ..." (no Remaining heading) -> today's text unchanged.
{
  const note = [
    "# Handoff Note — T2 (orchestrator fallback, failed run)",
    "## Changes made in this session",
    "scripts/a.mjs | 2 ++",
    "Next session: continue the task from the digest above.",
  ].join("\n");
  const out = appendFailureHandoff("Implement T2", note, "");
  assert.ok(out.includes(OLD_LINE));
}

console.log("PASS backlog-c6-failure-handoff-wording");
