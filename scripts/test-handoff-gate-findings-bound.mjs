#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import { gateCommandLines, shortenGateCommand } from "./gate-command-report.mjs";
import {
  buildStandaloneHandoff,
  formatGateResult,
  boundGateFinding,
  GATE_FINDING_MAX_CHARS,
  GATE_FINDINGS_BLOCK_MAX_CHARS,
  PHASE_HANDOFF_BUDGET,
} from "./standalone-handoff.mjs";
import { classifyRedGate, buildRedGateFindings, extractTestFailuresForBaseline } from "./red-gate-classifier.mjs";
import { classifyFailuresByMissionKnownList } from "./mission-known-failures.mjs";
import { linkedVerifyCommandsForPhase } from "./failure-contract.mjs";

let passed = 0;
function check(name, cond, detail = "") {
  assert.ok(cond, detail ? `${name}: ${detail}` : name);
  passed += 1;
}

const TASKS = [
  { id: "T1.1", text: "Implement feature A", file: "/repo/TASKS.md", line: 10 },
  { id: "T1.2", text: "Implement feature B", file: "/repo/TASKS.md", line: 11 },
];

// ── 1. Related 60-file command shortening ──
{
  const files60 = Array.from({ length: 60 }, (_, i) => `apps/web/src/module-${i + 1}/feature-${i + 1}.test.ts`);
  const longCmd = `npx vitest related --run --exclude "tests/integration/**" ${files60.map((f) => `"${f}"`).join(" ")}`;
  const shortened = shortenGateCommand(longCmd);
  check("shortenGateCommand: significantly shorter than 60-file command", shortened.length < 400 && shortened.length < longCmd.length);
  check("shortenGateCommand: includes prefix, file count, and first 5 preview", shortened.startsWith("npx vitest related --run … (60 files:") && shortened.includes("feature-1.test.ts") && shortened.includes("feature-5.test.ts") && !shortened.includes("feature-6.test.ts"));

  const lines = gateCommandLines([longCmd, "npm run lint"], [
    { command: longCmd, ok: false, exitCode: 1, tail: "FAIL feature-1.test.ts" },
    null,
  ]);
  check("gateCommandLines: shortens 60-file related command", lines[0].includes("60 files:") && !lines[0].includes("feature-60.test.ts"));
  check("gateCommandLines: keeps short command verbatim", lines[1] === "NOT RUN npm run lint");
  check("shortenGateCommand: short related command unchanged", shortenGateCommand('npx vitest related --run "a.ts" "b.ts"') === 'npx vitest related --run "a.ts" "b.ts"');
}

// ── 2. 60-file command + 10 long isolated findings (5k chars each) -> PHASE_VERIFY handoff ──
{
  const files60 = Array.from({ length: 60 }, (_, i) => `apps/web/src/mod-${i + 1}/item-${i + 1}.ts`);
  const relatedCmd = `npx vitest related --run --exclude "tests/integration/**" ${files60.map((f) => `"${f}"`).join(" ")}`;
  const gateLog = "/repo/.autopilot/missions/016/gates/phase-15-related.log";

  const longFindings = Array.from({ length: 10 }, (_, i) => {
    const file = `tests/unit/isolated-failure-${i + 1}.test.ts`;
    const title = `suite ${i + 1} > verifies edge case ${i + 1}`;
    const errPayload = `AssertionError: mismatch at case ${i + 1} — ${"x".repeat(4900)}`;
    return `Phase gate FAIL (${relatedCmd}): ${file} > ${title} — ${errPayload}`;
  });

  const gateResult = {
    ok: false,
    commands: [relatedCmd, "npm run type-check", "npm run lint"],
    results: [
      { command: relatedCmd, ok: false, exitCode: 1, durationMs: 12345, logFile: gateLog, tail: "Test Files  10 failed (60)" },
      { command: "npm run type-check", ok: true, exitCode: 0, durationMs: 2000, logFile: "/repo/.autopilot/gates/tsc.log", tail: "ok" },
      { command: "npm run lint", ok: true, exitCode: 0, durationMs: 1500, logFile: "/repo/.autopilot/gates/lint.log", tail: "ok" },
    ],
    relatedGate: { fileCount: 60, files: files60, anchorGateId: "full-1" },
    redGateFindings: longFindings,
  };

  const handoff = buildStandaloneHandoff({
    kind: "PHASE_VERIFY",
    phaseName: "Phase 15",
    phaseIndex: 14,
    phaseTotal: 16,
    phaseTasks: TASKS,
    attempt: 1,
    deltaChunks: [{ path: "apps/web/src/mod-1/item-1.ts", text: "+export const x = 1;" }],
    baselineKey: "mission-016-phase-14",
    declaredPaths: [],
    implementationSummary: "Updated modules.",
    gateResult,
  });

  check("PHASE_VERIFY handoff <= PHASE_HANDOFF_BUDGET", handoff.text.length <= PHASE_HANDOFF_BUDGET, `got ${handoff.text.length}`);
  check("PHASE_VERIFY contains shortened command in list & Failing command", handoff.text.includes("60 files:") && !handoff.text.includes("item-60.ts"));
  check("PHASE_VERIFY contains gate-log pointer", handoff.text.includes(`… (see gate log ${gateLog})`));

  for (let i = 0; i < 10; i++) {
    check(`PHASE_VERIFY contains finding ${i + 1} file`, handoff.text.includes(`tests/unit/isolated-failure-${i + 1}.test.ts`));
    check(`PHASE_VERIFY contains finding ${i + 1} title`, handoff.text.includes(`suite ${i + 1} > verifies edge case ${i + 1}`));
  }

  // SpecKit twin shares formatGateResult directly
  const speckitSection = formatGateResult(gateResult);
  check("SpecKit formatGateResult bounded well under budget", speckitSection.length < 20000, `got ${speckitSection.length}`);
  check("SpecKit formatGateResult contains shortened command and gate-log pointer", speckitSection.includes("60 files:") && speckitSection.includes(`… (see gate log ${gateLog})`));
}

// ── 3. Gate findings block cap (+N more findings in <gate log path>) ──
{
  const gateLog = "/repo/.autopilot/gates/many.log";
  const manyFindings = Array.from({ length: 16 }, (_, i) =>
    `Phase gate FAIL (npx vitest run): tests/unit/many-${i + 1}.test.ts > case ${i + 1} — ${"e".repeat(2000)}`,
  );
  const blockTestGate = {
    ok: false,
    commands: ["npx vitest run"],
    results: [{ command: "npx vitest run", ok: false, exitCode: 1, durationMs: 500, logFile: gateLog, tail: "failed" }],
    redGateFindings: manyFindings,
  };
  const rendered = formatGateResult(blockTestGate);
  const start = rendered.indexOf("Gate failures (already recorded");
  const end = rendered.indexOf("\n\nInstructions:", start);
  const block = rendered.slice(start, end);
  check("Gate failures block capped at GATE_FINDINGS_BLOCK_MAX_CHARS", block.length <= GATE_FINDINGS_BLOCK_MAX_CHARS, `got ${block.length}`);
  check("Gate failures block appends +N more findings pointer", /\+\d+ more findings in \/repo\/\.autopilot\/gates\/many\.log/.test(block), block.slice(-160));
  const single = boundGateFinding(manyFindings[0], { logFile: gateLog });
  check("Single finding capped at GATE_FINDING_MAX_CHARS", single.length <= GATE_FINDING_MAX_CHARS && single.endsWith(`… (see gate log ${gateLog})`));
}

// ── 4. Header degradation on PHASE_VERIFY / PHASE_REVIEW / PHASE_REREVIEW ──
{
  const gateLog = "/repo/.autopilot/gates/huge.log";
  const hugeTail = Array.from({ length: 2000 }, (_, i) => `log line ${i}: ${"z".repeat(40)}`).join("\n");
  const findings = Array.from({ length: 10 }, (_, i) =>
    `Phase gate FAIL (npx vitest run): tests/unit/deg-${i + 1}.test.ts > title ${i + 1} — ${"d".repeat(2000)}`,
  );
  const hugeGate = {
    ok: false,
    commands: ["npx vitest run"],
    results: [{ command: "npx vitest run", ok: false, exitCode: 1, durationMs: 1000, logFile: gateLog, tail: hugeTail }],
    redGateFindings: findings,
  };

  for (const kind of ["PHASE_VERIFY", "PHASE_REVIEW", "PHASE_REREVIEW"]) {
    const h = buildStandaloneHandoff({
      kind,
      phaseName: "Phase 2",
      phaseIndex: 1,
      phaseTotal: 3,
      phaseTasks: TASKS,
      attempt: 1,
      deltaChunks: [{ path: "a.js", text: "+a" }],
      baselineKey: "deg-key",
      declaredPaths: [],
      implementationSummary: "Summary",
      gateResult: hugeGate,
      maxHandoffChars: 12000,
    });
    check(`${kind}: degrades headers to fit tight budget without throwing`, h.text.length <= 12000, `got ${h.text.length}`);
    check(`${kind}: includes one-line degradation notice`, /^Notice: .*trimmed to fit the 12000-char brief budget/m.test(h.text));
    check(`${kind}: meta.headersDegraded is true`, h.meta.headersDegraded === true);
  }

  // Still throws when even trimming findings + tail cannot fit impossible budget
  let threw = false;
  try {
    buildStandaloneHandoff({
      kind: "PHASE_VERIFY",
      phaseName: "Phase 2",
      phaseIndex: 1,
      phaseTotal: 3,
      phaseTasks: TASKS,
      attempt: 1,
      deltaChunks: [],
      baselineKey: "impossible",
      declaredPaths: [],
      implementationSummary: "",
      gateResult: hugeGate,
      maxHandoffChars: 200,
    });
  } catch (e) {
    threw = e?.code === "HANDOFF_TOO_LARGE";
  }
  check("Impossible budget still throws HANDOFF_TOO_LARGE", threw);
}

// ── 5. Optional local evidence reproduction (SKIP when uncommitted evidence is absent) ──
{
  const statePath = new URL("../evidence/state.json", import.meta.url);
  if (!fs.existsSync(statePath)) {
    console.log("SKIP: local evidence/state.json absent (not committed)");
  } else {
    const s = JSON.parse(fs.readFileSync(statePath, "utf8"));
    const g = s.phaseExecutionCheckpoint.lastGate.result;
    const phaseTasks = s.currentPhase.tasks;
    const known = s.missionKnownFailures?.entries || [];
    const extracted = extractTestFailuresForBaseline({ gate: g });
    const baselineSplit = extracted.eligible
      ? classifyFailuresByMissionKnownList({ failures: extracted.failures, knownEntries: known })
      : null;
    const redGate = classifyRedGate({ gate: g, baselineSplit: baselineSplit?.outcome === "ok" ? baselineSplit : null });
    const gateFindings = buildRedGateFindings({ gate: g, classification: redGate, phaseTasks });
    const gIso = { ...g, redGateFindings: gateFindings };
    const linked = linkedVerifyCommandsForPhase(phaseTasks, ["npx vitest run", "npm run type-check", "npm run lint"]);
    const handoff = buildStandaloneHandoff({
      kind: "PHASE_VERIFY",
      phaseName: s.currentPhase.name,
      phaseIndex: s.phaseIndex,
      phaseTotal: 16,
      phaseTasks,
      attempt: s.attempt,
      deltaChunks: [],
      baselineKey: s.phaseExecutionCheckpoint.baselineKey,
      declaredPaths: [],
      implementationSummary: s.phaseExecutionCheckpoint.implementer?.summary || "",
      gateResult: gIso,
      gateHistory: s.gateDurations,
      linkedVerifyCommands: linked,
    });
    check("Evidence state PHASE_VERIFY builds <= PHASE_HANDOFF_BUDGET", handoff.text.length <= PHASE_HANDOFF_BUDGET, `got ${handoff.text.length}`);
    check("Evidence state PHASE_VERIFY shortens 40-file command", handoff.text.includes("40 files:") && !handoff.text.includes("exemptions-i18n.test.ts"));
  }
}

console.log(`PASS test-handoff-gate-findings-bound (${passed} assertions)`);
