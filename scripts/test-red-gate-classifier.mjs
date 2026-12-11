#!/usr/bin/env node
// Backlog #6: unit & integration tests for the red-gate classifier, gate
// sequencing (type-check and lint still run after vitest failure), findings
// construction/merging, WATCH-REPORT/REPORT formatting, and red-gate PASS guard.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  MAX_ISOLATED_FAILING_FILES,
  MAX_ISOLATED_FAILING_CHECKS,
  classifyGateCommandKind,
  isIndependentPostTestCommand,
  extractGateTestFailures,
  classifyRedGate,
  buildRedGateFindings,
  extractTestFailuresForBaseline,
  mergeIsolatedGateFindings,
  formatRedGateReportLine,
  gateFailureSignature,
} from "./red-gate-classifier.mjs";
import { gateCommandsRun } from "./autopilot.mjs";
import { applyRedGateOverride } from "./verifier-red-gate-override.mjs";
import { buildReportModel, renderReport, buildGateEntries, gateRow } from "./watch-report.mjs";

function makeKeepGoingLog(fileCount, { truncated = false } = {}) {
  const lines = [`${fileCount} test file(s) failed (--keep-going):`];
  for (let i = 1; i <= fileCount; i++) {
    lines.push(`- scripts/test-case-${i}.mjs: FAIL assertion ${i}`);
  }
  if (truncated) lines.push("Reached --max-failures, stopping early");
  return lines.join("\n") + "\n";
}

function makeVitestLog(fileCount, checksPerFile) {
  const lines = [];
  for (let i = 1; i <= fileCount; i++) {
    lines.push(` ❯ src/mod-${i}.test.ts (${checksPerFile} tests | ${checksPerFile} failed) 12ms`);
  }
  for (let i = 1; i <= fileCount; i++) {
    for (let j = 1; j <= checksPerFile; j++) {
      lines.push(` FAIL  src/mod-${i}.test.ts > suite > check ${j}`);
      lines.push(`AssertionError: expected ${j} to be 0`);
    }
  }
  const totalChecks = fileCount * checksPerFile;
  lines.push(` Test Files  ${fileCount} failed | 10 passed (${fileCount + 10})`);
  lines.push(` Tests  ${totalChecks} failed | 100 passed (${totalChecks + 100})`);
  return lines.join("\n") + "\n";
}

// 1. Fixed limits
assert.equal(MAX_ISOLATED_FAILING_FILES, 10);
assert.equal(MAX_ISOLATED_FAILING_CHECKS, 20);
console.log("PASS fixed limits are 10 files / 20 checks");

// 2. Command kind classification
{
  const table = [
    ["app_server.start_command", "app-server"],
    ["npx vitest run", "test"],
    ["pnpm test", "test"],
    ["npm run test:unit", "test"],
    ["node scripts/test-all.mjs", "test"],
    ["node scripts/test-foo.mjs", "test"],
    ["pytest -q", "test"],
    ["npx tsc --noEmit", "type-check"],
    ["npm run typecheck", "type-check"],
    ["pnpm run type-check", "type-check"],
    ["npm run lint", "lint"],
    ["npx eslint .", "lint"],
    ["npx biome check .", "lint"],
    ["npm run build", "other"],
    ["", "unknown"],
    [null, "unknown"],
  ];
  for (const [cmd, expected] of table) {
    assert.equal(classifyGateCommandKind(cmd), expected, `command ${JSON.stringify(cmd)} should classify as ${expected}`);
  }
  assert.equal(isIndependentPostTestCommand("npx tsc --noEmit"), true);
  assert.equal(isIndependentPostTestCommand("npm run lint"), true);
  assert.equal(isIndependentPostTestCommand("npx vitest run"), false);
  assert.equal(isIndependentPostTestCommand("npm run build"), false);
  console.log("PASS command kind classification table");
}

// 3. Classifier table tests: each blocking reason, isolated, truncated, exact limit boundaries, baseline-exonerated
{
  const cases = [
    {
      name: "green gate",
      input: { gate: { ok: true, results: [{ command: "npx vitest run", ok: true }] } },
      expected: "GREEN",
      reason: null,
    },
    {
      name: "baseline-exonerated keeps its own classification",
      input: {
        gate: { ok: false, command: "npx vitest run", results: [{ command: "npx vitest run", ok: false, tail: makeVitestLog(1, 1) }] },
        baselineExonerated: true,
      },
      expected: "BASELINE_EXONERATED",
      reason: "baseline-exonerated",
    },
    {
      name: "isolated: single vitest failure with passing type-check and lint",
      input: {
        gate: {
          ok: false,
          command: "npx vitest run",
          results: [
            { command: "npx vitest run", ok: false, exitCode: 1, tail: makeVitestLog(2, 2) },
            { command: "npx tsc --noEmit", ok: true, exitCode: 0, tail: "" },
            { command: "npm run lint", ok: true, exitCode: 0, tail: "" },
          ],
        },
      },
      expected: "ISOLATED",
      reason: null,
      fileCount: 2,
      checkCount: 4,
    },
    {
      name: "isolated: exact boundary 10 files / 20 checks",
      input: {
        gate: {
          ok: false,
          command: "npx vitest run",
          results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: makeVitestLog(10, 2) }],
        },
      },
      expected: "ISOLATED",
      reason: null,
      fileCount: 10,
      checkCount: 20,
    },
    {
      name: "blocking: over file limit (11 files / 11 checks)",
      input: {
        gate: {
          ok: false,
          command: "npx vitest run",
          results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: makeVitestLog(11, 1) }],
        },
      },
      expected: "BLOCKING",
      reasonMatch: /^too-many-files/,
    },
    {
      name: "blocking: over check limit (1 file / 21 checks)",
      input: {
        gate: {
          ok: false,
          command: "npx vitest run",
          results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: makeVitestLog(1, 21) }],
        },
      },
      expected: "BLOCKING",
      reasonMatch: /^too-many-checks/,
    },
    {
      name: "blocking: exact 10 files / 21 checks over check limit",
      input: {
        gate: {
          ok: false,
          command: "npx vitest run",
          results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: makeVitestLog(10, 2).replace("20 failed", "21 failed") }],
        },
      },
      expected: "BLOCKING",
      reasonMatch: /^too-many-checks/,
    },
    {
      name: "blocking: truncated output (--max-failures)",
      input: {
        gate: {
          ok: false,
          command: "node scripts/test-all.mjs",
          results: [{ command: "node scripts/test-all.mjs", ok: false, exitCode: 1, tail: makeKeepGoingLog(2, { truncated: true }) }],
        },
      },
      expected: "BLOCKING",
      reason: "truncated-output",
    },
    {
      name: "blocking: unparseable output",
      input: {
        gate: {
          ok: false,
          command: "npx vitest run",
          results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: "FATAL: JavaScript heap out of memory\n" }],
        },
      },
      expected: "BLOCKING",
      reason: "unparseable-output",
    },
    {
      name: "blocking: app-server start failure (infrastructure, non-implementer)",
      input: {
        gate: {
          ok: false,
          command: "app_server.start_command",
          reason: "app-server-start-failed",
          results: [{ command: "app_server.start_command", ok: false, exitCode: 1, tail: "EADDRINUSE" }],
        },
      },
      expected: "BLOCKING",
      reason: "app-server-start",
      infrastructure: true,
    },
    {
      name: "blocking: type-check failure alone",
      input: {
        gate: {
          ok: false,
          command: "npx tsc --noEmit",
          results: [
            { command: "npx vitest run", ok: true, exitCode: 0, tail: "" },
            { command: "npx tsc --noEmit", ok: false, exitCode: 2, tail: "src/app.ts(5,2): error TS2339: Property 'x' does not exist" },
          ],
        },
      },
      expected: "BLOCKING",
      reason: "type-check",
    },
    {
      name: "blocking: vitest failure + type-check failure makes result BLOCKING",
      input: {
        gate: {
          ok: false,
          command: "npx vitest run",
          results: [
            { command: "npx vitest run", ok: false, exitCode: 1, tail: makeVitestLog(1, 1) },
            { command: "npx tsc --noEmit", ok: false, exitCode: 2, tail: "src/app.ts(5,2): error TS2339" },
            { command: "npm run lint", ok: true, exitCode: 0, tail: "" },
          ],
        },
      },
      expected: "BLOCKING",
      reason: "type-check",
    },
    {
      name: "blocking: vitest failure + lint failure makes result BLOCKING",
      input: {
        gate: {
          ok: false,
          command: "npx vitest run",
          results: [
            { command: "npx vitest run", ok: false, exitCode: 1, tail: makeVitestLog(1, 1) },
            { command: "npx tsc --noEmit", ok: true, exitCode: 0, tail: "" },
            { command: "npm run lint", ok: false, exitCode: 1, tail: "src/app.ts:1:1 error no-unused-vars" },
          ],
        },
      },
      expected: "BLOCKING",
      reason: "lint",
    },
    {
      name: "blocking: other command failure",
      input: {
        gate: {
          ok: false,
          command: "npm run build",
          results: [{ command: "npm run build", ok: false, exitCode: 1, tail: "Build failed" }],
        },
      },
      expected: "BLOCKING",
      reason: "other-command",
    },
    {
      name: "blocking: shell-blocked command",
      input: {
        gate: {
          ok: false,
          command: "npx vitest run",
          shellBlocked: true,
          results: [{ command: "npx vitest run", ok: false, exitCode: 1, shellBlocked: true, tail: makeVitestLog(1, 1) }],
        },
      },
      expected: "BLOCKING",
      reason: "shell-blocked",
    },
    {
      name: "blocking: unknown (ok:false with no failed results)",
      input: { gate: { ok: false, results: [] } },
      expected: "BLOCKING",
      reason: "unknown",
    },
  ];

  for (const tc of cases) {
    const res = classifyRedGate(tc.input);
    assert.equal(res.classification, tc.expected, `${tc.name}: expected ${tc.expected}, got ${JSON.stringify(res)}`);
    if (tc.reason !== undefined) {
      assert.equal(res.reason, tc.reason, `${tc.name}: expected reason ${tc.reason}, got ${res.reason}`);
    }
    if (tc.reasonMatch) {
      assert.match(String(res.reason), tc.reasonMatch, `${tc.name}: reason ${res.reason} did not match ${tc.reasonMatch}`);
    }
    if (tc.fileCount !== undefined) assert.equal(res.fileCount, tc.fileCount, `${tc.name}: fileCount`);
    if (tc.checkCount !== undefined) assert.equal(res.checkCount, tc.checkCount, `${tc.name}: checkCount`);
    if (tc.infrastructure !== undefined) assert.equal(res.infrastructure, tc.infrastructure, `${tc.name}: infrastructure`);
    else assert.equal(Boolean(res.infrastructure), false, `${tc.name}: non-app-server must not set infrastructure=true`);
  }
  console.log(`PASS classifier table (${cases.length} cases)`);
}

// 4. Findings builder + task mapping + isolated merge
{
  const gate = {
    ok: false,
    command: "npx vitest run",
    results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: makeVitestLog(2, 1) }],
  };
  const cls = classifyRedGate({ gate });
  const phaseTasks = [
    { id: "T1.1", text: "T1.1 implement mod 1; verify: npx vitest run src/mod-1.test.ts" },
    { id: "T1.2", text: "T1.2 implement mod 2" },
  ];
  const findings = buildRedGateFindings({ gate, classification: cls, phaseTasks });
  assert.equal(findings.length, 2);
  assert.ok(findings[0].startsWith("T1.1: Phase gate FAIL (npx vitest run): src/mod-1.test.ts"), findings[0]);
  assert.ok(findings[0].includes("AssertionError: expected 1 to be 0"), findings[0]);
  assert.ok(findings[1].startsWith("Phase gate FAIL (npx vitest run): src/mod-2.test.ts"), findings[1]);

  const merged = mergeIsolatedGateFindings(
    ["T1.1: src/mod-1.test.ts failed", "T1.2: missing empty-state guard"],
    findings,
  );
  assert.equal(merged.length, 3, `should deduplicate mod-1 and append mod-2: ${JSON.stringify(merged)}`);
  assert.ok(merged.some((f) => f.includes("missing empty-state guard")));
  assert.ok(merged.some((f) => f.includes("src/mod-2.test.ts")));

  // Red gate can never PASS (applyRedGateOverride forces PASS -> FAIL)
  const overridden = applyRedGateOverride({ decision: "PASS", findings: [] }, gate, phaseTasks);
  assert.equal(overridden.overridden, true);
  assert.equal(overridden.review.decision, "FAIL");
  console.log("PASS findings builder, task mapping, isolated merge, and red-gate PASS refusal");
}

// 5. Gate sequencing: after a vitest failure, type-check and lint still run and record PASS/FAIL
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-red-gate-seq-"));
  try {
    const runner = path.join(tmp, "runner.cjs");
    const callsFile = path.join(tmp, "calls.txt");
    fs.writeFileSync(runner, `const fs = require("fs");
const mode = process.argv[2];
fs.appendFileSync(${JSON.stringify(callsFile)}, mode + "\\n");
if (mode === "vitest") {
  fs.writeSync(1, ${JSON.stringify(makeVitestLog(1, 1))});
  process.exitCode = 1;
} else if (mode === "type-check-pass") {
  fs.writeSync(1, "type-check ok\\n");
} else if (mode === "type-check-fail") {
  fs.writeSync(1, "src/a.ts(2,1): error TS2322: Type 'string' is not assignable to type 'number'\\n");
  process.exitCode = 2;
} else if (mode === "lint-pass") {
  fs.writeSync(1, "lint ok\\n");
} else if (mode === "lint-fail") {
  fs.writeSync(1, "src/a.ts:1:1 error no-undef\\n");
  process.exitCode = 1;
}
`);
    // Case A: vitest fails, type-check passes, lint passes -> all 3 run, classified ISOLATED
    fs.writeFileSync(callsFile, "");
    const cmdsA = [
      `node '${runner}' vitest`,
      `node '${runner}' type-check-pass`,
      `node '${runner}' lint-pass`,
    ];
    const resA = await gateCommandsRun({ gates: { commands: cmdsA, network_isolation: false } }, {}, null, tmp, null);
    assert.equal(resA.ok, false);
    assert.deepEqual(fs.readFileSync(callsFile, "utf8").trim().split("\n"), ["vitest", "type-check-pass", "lint-pass"]);
    assert.equal(resA.results.length, 3);
    assert.equal(resA.results[0].ok, false);
    assert.equal(resA.results[1].ok, true);
    assert.equal(resA.results[2].ok, true);
    const clsA = classifyRedGate({ gate: resA });
    assert.equal(clsA.classification, "ISOLATED");

    // Case B: vitest fails, type-check fails, lint passes -> all 3 run, classified BLOCKING (type-check)
    fs.writeFileSync(callsFile, "");
    const cmdsB = [
      `node '${runner}' vitest`,
      `node '${runner}' type-check-fail`,
      `node '${runner}' lint-pass`,
    ];
    const resB = await gateCommandsRun({ gates: { commands: cmdsB, network_isolation: false } }, {}, null, tmp, null);
    assert.equal(resB.ok, false);
    assert.deepEqual(fs.readFileSync(callsFile, "utf8").trim().split("\n"), ["vitest", "type-check-fail", "lint-pass"]);
    assert.equal(resB.results.length, 3);
    assert.equal(resB.results[0].ok, false);
    assert.equal(resB.results[1].ok, false);
    assert.equal(resB.results[2].ok, true);
    const clsB = classifyRedGate({ gate: resB });
    assert.equal(clsB.classification, "BLOCKING");
    assert.equal(clsB.reason, "type-check");

    // 6. WATCH-REPORT and REPORT formatting
    const lineIso = formatRedGateReportLine({ classification: clsA.classification, reason: clsA.reason, commands: cmdsA, results: resA.results });
    assert.match(lineIso, /GATE FAIL — verification continued \(isolated\)/);
    assert.match(lineIso, /FAIL \(exit 1\).*vitest/);
    assert.match(lineIso, /PASS.*type-check-pass/);
    assert.match(lineIso, /PASS.*lint-pass/);

    const lineBlk = formatRedGateReportLine({ classification: clsB.classification, reason: clsB.reason, commands: cmdsB, results: resB.results });
    assert.match(lineBlk, /GATE FAIL — verification skipped \(blocking: type-check\)/);
    assert.match(lineBlk, /FAIL \(exit 1\).*vitest/);
    assert.match(lineBlk, /FAIL \(exit 2\).*type-check-fail/);
    assert.match(lineBlk, /PASS.*lint-pass/);

    for (const [label, cmds, res, cls, expectedHeader] of [
      ["isolated", cmdsA, resA, clsA, "GATE FAIL — verification continued (isolated)"],
      ["blocking", cmdsB, resB, clsB, "GATE FAIL — verification skipped (blocking: type-check)"],
    ]) {
      const events = [
        { type: "gate_start", phase: 1, commands: cmds, at: "2026-12-03T00:00:00Z" },
        ...res.results.map((r) => ({ type: "gate_progress", phase: 1, ...r, at: "2026-12-03T00:00:01Z" })),
        { type: "gate_result", phase: 1, commands: cmds, results: res.results, ok: false, at: "2026-12-03T00:00:02Z" },
        { type: "gate_classification", phase: 1, classification: cls.classification, reason: cls.reason, commands: cmds, results: res.results, at: "2026-12-03T00:00:03Z" },
      ];
      const entries = buildGateEntries(events);
      const rowNote = gateRow(entries[0], {}, null).note;
      assert.ok(rowNote.includes(expectedHeader), `${label} gateRow note missing header: ${rowNote}`);
      const model = buildReportModel({
        state: { phase: "implementing", step: "gate", phaseIndex: 0 },
        runs: [],
        phases: [{ number: 1, name: "Phase 1", tasks: [{ text: "T1.1" }] }],
        events,
        policy: {},
        now: "2026-12-03T00:01:00Z",
      });
      const rendered = renderReport(model);
      assert.ok(rendered.includes(expectedHeader), `${label} WATCH-REPORT missing header`);
    }
    console.log("PASS gate sequencing after vitest failure and WATCH-REPORT/REPORT formatting");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// 7. Backlog #7: mixed type-check + vitest failure (26 pre-existing + 2 new + passing ✓ lines)
{
  const preLines = [];
  const preEntries = [];
  for (let i = 1; i <= 26; i++) {
    const file = `tests/unit/pre-${i}.test.ts`;
    preLines.push(` FAIL  ${file} > pre suite > pre check ${i}`);
    preLines.push(`AssertionError: pre-existing failure ${i}`);
    preEntries.push({ file, title: `pre suite > pre check ${i}`, firstCheck: `AssertionError: pre-existing failure ${i}`, checks: 1 });
  }
  const newEntries = [
    { file: "tests/unit/account-access.freeze.test.ts", title: "account access > freezes inactive account", firstCheck: "AssertionError: expected 200 to be 403", checks: 1 },
    { file: "tests/unit/account-access.freeze.test.ts", title: "account access > rejects stale token", firstCheck: "AssertionError: expected true to be false", checks: 1 },
  ];
  const vitestLog = [
    " ✓ tests/unit/passing-a.test.ts (3 tests) 10ms",
    " ✓ renders loading, error, and empty states cleanly",
    " ✓ opens permission-independent branch detail dialog",
    ...preLines,
    " FAIL  tests/unit/account-access.freeze.test.ts > account access > freezes inactive account",
    "AssertionError: expected 200 to be 403",
    " FAIL  tests/unit/account-access.freeze.test.ts > account access > rejects stale token",
    "AssertionError: expected true to be false",
    " ✓ renders loading, error, and empty states cleanly",
    " ✓ opens permission-independent branch detail dialog",
    " Test Files  27 failed | 1 passed (28)",
    " Tests  28 failed | 2 passed (30)",
  ].join("\n");
  const tscLog = "src/guard.ts(14,5): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.\n";
  const mixedGate = {
    ok: false,
    command: "npm test",
    results: [
      { command: "npm test", ok: false, exitCode: 1, tail: vitestLog },
      { command: "npx tsc --noEmit", ok: false, exitCode: 2, tail: tscLog },
    ],
    tail: vitestLog,
  };

  const candidate = extractTestFailuresForBaseline({ gate: mixedGate });
  assert.equal(candidate.eligible, true, "mixed type-check + vitest must still be eligible for baseline split");
  assert.deepEqual(candidate.failedTestCommands, ["npm test"]);
  assert.ok(candidate.passingFiles.includes("tests/unit/passing-a.test.ts"));

  const baselineSplit = {
    outcome: "ok",
    preExisting: preEntries,
    newFailures: newEntries,
    attempts: [],
  };
  const cls = classifyRedGate({ gate: mixedGate, baselineSplit });
  assert.equal(cls.classification, "BLOCKING");
  assert.equal(cls.reason, "type-check");
  assert.equal(cls.failures.length, 2);
  assert.equal(cls.preExistingFailures.length, 26);

  const findings = buildRedGateFindings({ gate: mixedGate, classification: cls });
  const sig = gateFailureSignature({ redGate: { ...cls, gateFindings: findings } });
  const parsedSig = JSON.parse(sig);

  assert.ok(findings.some((f) => f.includes("account-access.freeze.test.ts > account access > freezes inactive account")), "findings must name new test 1");
  assert.ok(findings.some((f) => f.includes("account-access.freeze.test.ts > account access > rejects stale token")), "findings must name new test 2");
  assert.ok(findings.some((f) => f.includes("TS2345")), "findings must include type-check error");
  assert.ok(!findings.some((f) => f.includes("✓")), "findings must never include passing ✓ lines");
  assert.ok(!findings.some((f) => f.includes("renders loading")), "findings must not include passing test log tail");
  assert.ok(!findings.some((f) => f.includes("pre-1.test.ts")), "findings must exclude pre-existing test failures");
  assert.ok(!findings.some((f) => f.includes("pre-26.test.ts")), "findings must exclude pre-existing test failures");
  assert.ok(parsedSig.nonTestCommands.includes("npx tsc --noEmit"), "signature must include failing non-test command");
  assert.ok(parsedSig.failures.some((f) => f.includes("account-access.freeze.test.ts")), "signature must include new failing test");
  console.log("PASS backlog #7 mixed type-check + vitest baseline split and findings");
}

console.log("red-gate classifier tests passed");
