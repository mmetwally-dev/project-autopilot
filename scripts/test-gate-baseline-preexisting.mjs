#!/usr/bin/env node
// Backlog #3 & #4 behavioral tests:
// (a) Red gate with 27 failing checks across 8 files that all fail on the phase
//     baseline -> BASELINE_EXONERATED (not BLOCKING too-many-checks), zero findings,
//     verifier PASS is not overridden, live working tree untouched.
// (b) Mix of pre-existing + new failures -> only new failures classify/block/feed
//     findings; pre-existing failures stay in preExistingFailures only.
// (c) Baseline check error -> fail-closed (keeps BLOCKING classification).
// (d) Unlinked gate findings -> isUnlinkedGateFailure true, single whole-phase brief
//     with all findings (not batched to 4), deterministic signature, state lifecycle;
//     task-linked findings -> isUnlinkedGateFailure false (keeps per-task re-runs).
// (e) Both standalone and SpecKit loops wired identically in autopilot.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  ensureBaseline,
  scopedDeltaChunks,
} from "./implementation-baseline.mjs";
import {
  splitGateFailuresByBaseline,
  resolveBaselineTestCommand,
  materializePhaseBaseline,
} from "./gate-baseline-locality.mjs";
import {
  MAX_ISOLATED_FAILING_CHECKS,
  extractTestFailuresForBaseline,
  filterMissionDeltaFromBaselineSplit,
  classifyRedGate,
  buildRedGateFindings,
  formatRedGateReportLine,
  isUnlinkedGateFailure,
  gateFailureSignature,
} from "./red-gate-classifier.mjs";
import { applyRedGateOverride, isRedGate } from "./verifier-red-gate-override.mjs";
import { formatGateResult } from "./standalone-handoff.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
let failed = 0;

function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS ${name}`);
    passed += 1;
  } else {
    console.error(`FAIL ${name}${detail !== undefined ? ` :: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
    failed += 1;
  }
}

function git(cwd, args) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", shell: false });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout;
}

// Build a synthetic vitest-style log with N files and exact per-file check counts.
function makeVitestLog(fileSpecs) {
  const lines = [];
  let totalFailedTests = 0;
  for (const { file, checks } of fileSpecs) {
    lines.push(` ❯ ${file} (${checks} tests | ${checks} failed) 12ms`);
    totalFailedTests += checks;
  }
  lines.push("");
  for (const { file, checks } of fileSpecs) {
    for (let i = 1; i <= checks; i++) {
      lines.push(` FAIL  ${file} > suite > check ${i}`);
      lines.push(`AssertionError: expected ${i} to be 0`);
    }
  }
  lines.push("");
  lines.push(` Test Files  ${fileSpecs.length} failed | 10 passed (${fileSpecs.length + 10})`);
  lines.push(` Tests  ${totalFailedTests} failed | 100 passed (${totalFailedTests + 100})`);
  return lines.join("\n");
}

function createBaselineGitRepo(prefix, testFiles) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), `ap-bg34-${prefix}-`));
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "test@example.invalid"]);
  git(repo, ["config", "user.name", "Test"]);
  fs.mkdirSync(path.join(repo, "tests", "unit"), { recursive: true });
  for (const [rel, body] of Object.entries(testFiles)) {
    const abs = path.join(repo, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  }
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "base commit"]);
  const baselineKey = "phase-1-baseline";
  const baseDir = path.join(repo, ".autopilot", "baseline", baselineKey);
  fs.mkdirSync(path.join(baseDir, "files"), { recursive: true });
  fs.writeFileSync(path.join(baseDir, "manifest.json"), JSON.stringify({ entries: {} }, null, 2));
  return { repo, baselineKey };
}

async function main() {
  // ── (a) 27 failing checks across 8 files, all pre-existing on phase baseline ──
  {
    const fileSpecs = [
      { file: "tests/unit/account-access-1.mjs", checks: 4 },
      { file: "tests/unit/account-access-2.mjs", checks: 4 },
      { file: "tests/unit/account-access-3.mjs", checks: 4 },
      { file: "tests/unit/account-access-4.mjs", checks: 3 },
      { file: "tests/unit/account-access-5.mjs", checks: 3 },
      { file: "tests/unit/account-access-6.mjs", checks: 3 },
      { file: "tests/unit/auth-server.account-access.mjs", checks: 3 },
      { file: "tests/unit/admin-portal-docs.sprint15.mjs", checks: 3 },
    ]; // 8 files, 27 checks (> MAX_ISOLATED_FAILING_CHECKS = 20)
    const testFiles = {};
    for (const s of fileSpecs) {
      const lines = [];
      for (let i = 1; i <= s.checks; i++) {
        lines.push(`console.log(" FAIL  ${s.file} > suite > check ${i}");`);
        lines.push(`console.log("AssertionError: expected ${i} to be 0");`);
      }
      lines.push("process.exit(1);");
      testFiles[s.file] = lines.join("\n") + "\n";
    }
    testFiles["tests/unit/control-pass.mjs"] = "process.exit(0);\n";
    const { repo, baselineKey } = createBaselineGitRepo("all-preexisting", testFiles);
    try {
      // Dirty live working tree (mission work) must NEVER be touched by baseline check.
      fs.writeFileSync(path.join(repo, "mission-work.txt"), "live phase edit\n");

      const logText = makeVitestLog(fileSpecs);
      const gate = {
        ok: false,
        command: "node scripts/test-all.mjs",
        results: [{ command: "node scripts/test-all.mjs", ok: false, exitCode: 1, tail: logText }],
        tail: logText,
      };

      const candidate = extractTestFailuresForBaseline({ gate });
      check("a: 27 failing checks across 8 files eligible for baseline split",
        candidate.eligible === true && candidate.failures.length === 8 && candidate.checkCount === 27 && candidate.checkCount > MAX_ISOLATED_FAILING_CHECKS,
        candidate);

      // Without baseline split, classifier would hit too-many-checks (27>20).
      const withoutSplit = classifyRedGate({ gate });
      check("a: without baseline split it blocks on too-many-checks (27>20)",
        withoutSplit.classification === "BLOCKING" && withoutSplit.reason === "too-many-checks (27>20)",
        withoutSplit);

      // Run real baseline check against git archive + baseline overlay in scratch dir.
      const split = await splitGateFailuresByBaseline({
        repo,
        baselineKey,
        failures: candidate.failures,
        gateCommand: gate.command,
        isVitest: false,
        controlPassingFile: "tests/unit/control-pass.mjs",
      });
      check("a: splitGateFailuresByBaseline ran all 8 files (>5) and classified all 27 tests as pre-existing",
        split.outcome === "ok" && split.preExisting.length === 27 && split.newFailures.length === 0 && split.attempts.filter((a) => !a.control).length === 8,
        split);
      check("a: live working tree untouched after baseline check",
        fs.readFileSync(path.join(repo, "mission-work.txt"), "utf8") === "live phase edit\n");
      const scratchDir = path.join(repo, ".autopilot", "scratch");
      check("a: scratch directory cleaned up",
        !fs.existsSync(scratchDir) || fs.readdirSync(scratchDir).length === 0);

      const classified = classifyRedGate({ gate, baselineSplit: split });
      check("a: classifyRedGate returns BASELINE_EXONERATED (not BLOCKING)",
        classified.classification === "BASELINE_EXONERATED" && classified.failures.length === 0 && classified.preExistingFileCount === 8 && classified.preExistingCheckCount === 27,
        classified);

      const findings = buildRedGateFindings({ gate, classification: classified });
      check("a: buildRedGateFindings returns empty array for BASELINE_EXONERATED",
        findings.length === 0, findings);

      const exoneratedGate = { ...gate, baselineExonerated: true, preExistingFailures: classified.preExistingFailures };
      check("a: isRedGate returns false for baselineExonerated gate",
        isRedGate(exoneratedGate) === false);
      const ov = applyRedGateOverride({ decision: "PASS", findings: [] }, exoneratedGate);
      check("a: verifier PASS is NOT overridden on BASELINE_EXONERATED gate",
        ov.overridden === false && ov.review.decision === "PASS", ov);

      const formatted = formatGateResult(exoneratedGate);
      check("a: formatGateResult lists known pre-existing failures and allows PASS",
        formatted.includes("Known pre-existing gate failures") &&
        formatted.includes("tests/unit/account-access-1.mjs") &&
        !formatted.includes("you MUST return FAIL"),
        formatted.slice(-500));

      const reportLine = formatRedGateReportLine({ classification: classified.classification, reason: classified.reason, commands: [gate.command], results: gate.results });
      check("a: formatRedGateReportLine reports verification continued (baseline-exonerated)",
        reportLine.includes("verification continued (baseline-exonerated"), reportLine);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }

  // ── (b) Mix of pre-existing (7 files, 24 checks) + new (1 file, 2 checks) ──
  {
    const preSpecs = Array.from({ length: 7 }, (_, i) => ({
      file: `tests/unit/pre-${i + 1}.mjs`,
      checks: i < 3 ? 4 : 3, // 12 + 12 = 24 checks
    }));
    const newSpec = { file: "tests/unit/new-regression.mjs", checks: 2 };
    const allSpecs = [...preSpecs, newSpec];
    const testFiles = {};
    for (const s of preSpecs) {
      const lines = [];
      for (let i = 1; i <= s.checks; i++) {
        lines.push(`console.log(" FAIL  ${s.file} > suite > check ${i}");`);
      }
      lines.push("process.exit(1);");
      testFiles[s.file] = lines.join("\n") + "\n";
    }
    // On the base commit, new-regression.mjs PASSES!
    testFiles[newSpec.file] = "process.exit(0);\n";
    testFiles["tests/unit/control-pass.mjs"] = "process.exit(0);\n";

    const { repo, baselineKey } = createBaselineGitRepo("mixed", testFiles);
    try {
      // In the live working tree, this phase broke new-regression.mjs!
      fs.writeFileSync(path.join(repo, newSpec.file), "process.exit(1);\n");

      const logText = makeVitestLog(allSpecs); // 26 total checks (>20), 8 files
      const gate = {
        ok: false,
        command: "node scripts/test-all.mjs",
        results: [{ command: "node scripts/test-all.mjs", ok: false, exitCode: 1, tail: logText }],
        tail: logText,
      };
      const candidate = extractTestFailuresForBaseline({ gate });
      const split = await splitGateFailuresByBaseline({
        repo,
        baselineKey,
        failures: candidate.failures,
        gateCommand: gate.command,
        isVitest: false,
        controlPassingFile: "tests/unit/control-pass.mjs",
      });
      check("b: mixed split separates 24 pre-existing tests (7 files) from 2 new failures (1 file)",
        split.outcome === "ok" && split.preExisting.length === 24 && split.newFailures.length === 2 && split.newFailures.every((f) => f.file === newSpec.file),
        split);

      const classified = classifyRedGate({ gate, baselineSplit: split });
      check("b: mixed failures classify as ISOLATED (only 1 new file / 2 new checks)",
        classified.classification === "ISOLATED" &&
        classified.fileCount === 1 &&
        classified.failures.every((f) => f.file === newSpec.file) &&
        classified.checkCount === 2 &&
        classified.preExistingFileCount === 7,
        classified);

      const findings = buildRedGateFindings({ gate, classification: classified });
      check("b: findings contain ONLY the new failure, never pre-existing ones",
        findings.length === 2 && findings.every((l) => l.includes(newSpec.file)) && !findings.join("\n").includes("pre-1.mjs"),
        findings);

      // Also verify that a brand-new failing test file absent on baseline is classified as NEW!
      const brandNewFile = "tests/unit/brand-new-in-phase.mjs";
      fs.writeFileSync(path.join(repo, brandNewFile), "process.exit(1);\n");
      const splitWithAbsent = await splitGateFailuresByBaseline({
        repo,
        baselineKey,
        failures: [...candidate.failures, { file: brandNewFile, firstCheck: "new fail", checks: 1, testTitles: ["suite > brand new check"] }],
        gateCommand: gate.command,
        isVitest: false,
        controlPassingFile: "tests/unit/control-pass.mjs",
      });
      check("b: newly added test file absent on baseline is classified as NEW (not error, not pre-existing)",
        splitWithAbsent.outcome === "ok" &&
        splitWithAbsent.preExisting.length === 24 &&
        splitWithAbsent.newFailures.length === 3 &&
        splitWithAbsent.newFailures.some((f) => f.file === brandNewFile),
        splitWithAbsent);

      // Verify when NEW failures alone exceed >20 checks, it STILL blocks on only the new failures!
      const bigNewSpecs = [
        { file: "tests/unit/pre-1.mjs", checks: 5 },
        { file: "tests/unit/new-big-1.mjs", checks: 11 },
        { file: "tests/unit/new-big-2.mjs", checks: 11 },
      ];
      const bigLog = makeVitestLog(bigNewSpecs);
      const bigGate = { ok: false, command: "vitest run", results: [{ command: "vitest run", ok: false, exitCode: 1, tail: bigLog }], tail: bigLog };
      const bigCls = classifyRedGate({
        gate: bigGate,
        baselineSplit: {
          outcome: "ok",
          preExisting: [{ file: "tests/unit/pre-1.mjs" }],
          newFailures: [{ file: "tests/unit/new-big-1.mjs" }, { file: "tests/unit/new-big-2.mjs" }],
        },
      });
      check("b: >20 NEW checks still BLOCKS with only new failures",
        bigCls.classification === "BLOCKING" &&
        bigCls.reason === "too-many-checks (22>20)" &&
        bigCls.failures.length === 2 &&
        bigCls.preExistingFailures.length === 1,
        bigCls);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }

  // ── (c) Baseline check errors fail closed ──
  {
    const missingRes = await splitGateFailuresByBaseline({
      repo: "/nonexistent/repo/path",
      baselineKey: "missing-key",
      failures: [{ file: "tests/unit/a.mjs" }],
    });
    check("c: missing baseline/repo returns outcome error (fail closed)",
      missingRes.outcome === "error" && typeof missingRes.error === "string" && missingRes.error.length > 0,
      missingRes);

    const unsupportedCmd = resolveBaselineTestCommand({
      cwd: "/tmp",
      file: "tests/unit/foo.test.ts",
      gateCommand: "npm test",
      timeoutRerunCommand: null,
      isVitest: true,
    });
    check("c: non-JS Vitest file without vitest binary or template returns unsupported (never runs node on TS)",
      unsupportedCmd.mode === "unsupported", unsupportedCmd);
  }

  // ── (d) Unlinked gate-fix helpers & brief ──
  {
    const unlinkedRedGate = {
      classification: "BLOCKING",
      reason: "too-many-files (12>10)",
      failedCommands: ["vitest run"],
      failures: Array.from({ length: 6 }, (_, i) => ({ file: `tests/unrelated-${i + 1}.test.ts`, firstCheck: `fail ${i + 1}` })),
      gateFindings: Array.from({ length: 6 }, (_, i) => `Phase gate FAIL (vitest run): tests/unrelated-${i + 1}.test.ts — fail ${i + 1}`),
    };
    const phaseTasks = [
      { id: "T001", text: "Implement widget A (verify: tests/widget-a.test.ts)" },
      { id: "T002", text: "Implement widget B (verify: tests/widget-b.test.ts)" },
      { id: "T003", text: "Implement widget C (verify: tests/widget-c.test.ts)" },
    ];
    const factsByTask = {
      "t1": { files: ["src/widget-a.ts", "tests/widget-a.test.ts"] },
      "t2": { files: ["src/widget-b.ts"] },
    };

    check("d: unlinked gate findings return isUnlinkedGateFailure === true",
      isUnlinkedGateFailure({ redGate: unlinkedRedGate, findingRecord: { entries: [{ source: "none", taskIds: [] }] }, phaseTasks, factsByTask }) === true);

    const linkedRedGate = {
      ...unlinkedRedGate,
      failures: [{ file: "tests/widget-a.test.ts", firstCheck: "assertion failed" }],
      gateFindings: ["T001: Phase gate FAIL (vitest run): tests/widget-a.test.ts — assertion failed"],
    };
    check("d: task-linked gate findings return isUnlinkedGateFailure === false (keeps per-task re-runs)",
      isUnlinkedGateFailure({ redGate: linkedRedGate, findingRecord: null, phaseTasks, factsByTask }) === false);

    const sig1 = gateFailureSignature({ redGate: unlinkedRedGate });
    const sig2 = gateFailureSignature({
      redGate: { ...unlinkedRedGate, failures: [...unlinkedRedGate.failures].reverse() },
    });
    check("d: gateFailureSignature is deterministic regardless of failure order",
      sig1 === sig2, { sig1, sig2 });
  }

  // ── (e) Standalone & SpecKit twin wiring in autopilot.mjs ──
  {
    const auto = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
    const standaloneEval = auto.indexOf('evaluateRedGateForVerifier({g,c,s,phase,phaseTasks,phaseBaselineKey,missionBaselineKey,mission,missionDir,declaredPaths})');
    const speckitEval = auto.indexOf('evaluateRedGateForVerifier({g,c,s,phase,phaseTasks,phaseBaselineKey,missionBaselineKey,mission:missionIdentity,missionDir,declaredPaths:null})');
    const sharedEval = auto.indexOf('evaluateRedGateForVerifier({g,c,s,phase,phaseTasks,phaseBaselineKey,missionBaselineKey,mission,missionDir,declaredPaths:deltaOpts?.declaredPaths??null})');
    check("e: standalone, SpecKit, and handleFailedGateBeforeImplementer pass missionBaselineKey",
      standaloneEval > 0 && speckitEval > standaloneEval && sharedEval > 0, { standaloneEval, speckitEval, sharedEval });

    const evalFnStart = auto.indexOf("async function evaluateRedGateForVerifier(");
    const evalFnEnd = auto.indexOf("const FAILED_GATE_STATE_KEY=", evalFnStart);
    const evalFn = auto.slice(evalFnStart, evalFnEnd);
    check("e: evaluateRedGateForVerifier splits on phaseBaselineKey while filtering mission delta from missionBaselineKey",
      evalFnStart > 0 &&
      evalFnEnd > evalFnStart &&
      evalFn.includes("baselineKey:phaseBaselineKey") &&
      !evalFn.includes("baselineKey:missionBaselineKey") &&
      !evalFn.includes("allowBaselineEscalation") &&
      evalFn.includes("scopedDeltaChunksForState(repo,missionBaselineKey,s,") &&
      evalFn.includes("filterMissionDeltaFromBaselineSplit({baselineSplit,missionDeltaFiles})") &&
      evalFn.includes("classifyFailuresByMissionKnownList(") &&
      evalFn.includes("formatMissionKnownFailuresNotice(") &&
      evalFn.includes("formatGateKnownFailuresLine("),
      { evalFnStart, evalFnEnd });

    const standaloneFix = auto.indexOf('recordBlockingGateFailureOrEscalate({framework:"standalone",frameworkLabel:"Standalone"');
    const speckitFix = auto.indexOf('recordBlockingGateFailureOrEscalate({framework:"speckit",frameworkLabel:"SpecKit"');
    check("e: both standalone and SpecKit call recordBlockingGateFailureOrEscalate",
      standaloneFix > 0 && speckitFix > standaloneFix, { standaloneFix, speckitFix });

    const standalonePass = auto.indexOf('runUnlinkedGateImplementerPass({\n          framework:"standalone",');
    const speckitPass = auto.indexOf('runUnlinkedGateImplementerPass({\n        framework:"speckit",');
    check("e: both standalone and SpecKit call runUnlinkedGateImplementerPass",
      standalonePass > 0 && speckitPass > standalonePass, { standalonePass, speckitPass });

    const exoneratedCount = (auto.match(/redGate\?\.classification==="BASELINE_EXONERATED"/g) || []).length;
    const sharedExonerated = auto.indexOf('if(g.ok===true||redGate?.classification==="BASELINE_EXONERATED"||redGate?.classification==="ISOLATED")');
    const sharedRecordedExonerated = auto.indexOf('const recordedGate=redGate?.classification==="BASELINE_EXONERATED"', sharedExonerated);
    const standaloneExonerated = auto.indexOf('if(redGate?.classification==="BASELINE_EXONERATED"){\n          clearFailedGate(s,phaseKey);', standaloneEval);
    const speckitExonerated = auto.indexOf('if(redGate?.classification==="BASELINE_EXONERATED"){\n          clearFailedGate(s,speckitPhaseFeedbackKey(s.phaseIndex));', speckitEval);
    check("e: both standalone and SpecKit (plus shared handleFailedGateBeforeImplementer) handle BASELINE_EXONERATED",
      exoneratedCount === 5 && sharedExonerated > 0 && sharedRecordedExonerated > sharedExonerated && standaloneExonerated > standaloneEval && speckitExonerated > speckitEval,
      { exoneratedCount, sharedExonerated, sharedRecordedExonerated, standaloneExonerated, speckitExonerated });
  }

  // ── (f1) Per-test granularity: same file fails with test A on baseline,
  //         and fails with test A AND test B in gate -> A pre-existing, B NEW ──
  {
    const sharedFile = "tests/unit/shared.test.mjs";
    const { repo, baselineKey } = createBaselineGitRepo("per-test-split", {
      [sharedFile]: [
        `console.log(" FAIL  ${sharedFile} > suite > test A");`,
        `console.log("AssertionError: pre-existing A");`,
        `process.exit(1);`,
      ].join("\n") + "\n",
      "tests/unit/control-pass.mjs": "process.exit(0);\n",
    });
    try {
      const gateLog = [
        ` ❯ ${sharedFile} (2 tests | 2 failed) 10ms`,
        ` FAIL  ${sharedFile} > suite > test A`,
        `AssertionError: pre-existing A`,
        ` FAIL  ${sharedFile} > suite > test B`,
        `AssertionError: new regression B`,
        ` Test Files  1 failed | 2 passed (3)`,
        ` Tests  2 failed | 10 passed (12)`,
      ].join("\n");
      const gate = {
        ok: false,
        command: "node scripts/test-all.mjs",
        results: [{ command: "node scripts/test-all.mjs", ok: false, exitCode: 1, tail: gateLog }],
        tail: gateLog,
      };
      const candidate = extractTestFailuresForBaseline({ gate });
      const split = await splitGateFailuresByBaseline({
        repo,
        baselineKey,
        failures: candidate.failures,
        gateCommand: gate.command,
        isVitest: false,
        controlPassingFile: "tests/unit/control-pass.mjs",
      });
      check("f1: per-test split marks test A pre-existing and test B new inside the same file",
        split.outcome === "ok" &&
        split.preExisting.length === 1 &&
        split.preExisting[0].title === "suite > test A" &&
        split.newFailures.length === 1 &&
        split.newFailures[0].title === "suite > test B",
        split);

      const classified = classifyRedGate({ gate, baselineSplit: split });
      const findings = buildRedGateFindings({ gate, classification: classified });
      check("f1: classifyRedGate + findings expose ONLY test B (not test A)",
        classified.classification === "ISOLATED" &&
        classified.checkCount === 1 &&
        findings.length === 1 &&
        findings[0].includes("suite > test B") &&
        !findings[0].includes("suite > test A"),
        { classified, findings });
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }

  // ── (f2) Unparseable test titles (gate log OR baseline output) -> fail closed (ALL NEW) ──
  {
    const silentFailFile = "tests/unit/silent-fail.mjs";
    const { repo, baselineKey } = createBaselineGitRepo("unparseable-titles", {
      [silentFailFile]: "process.exit(1);\n", // fails with NO parseable test titles
      "tests/unit/control-pass.mjs": "process.exit(0);\n",
    });
    try {
      // Case 1: gate log has parseable title, but baseline run prints NO parseable title.
      const splitNoBaselineTitle = await splitGateFailuresByBaseline({
        repo,
        baselineKey,
        failures: [{ file: silentFailFile, firstCheck: "boom", checks: 1, testTitles: ["suite > test X"] }],
        gateCommand: "node scripts/test-all.mjs",
        isVitest: false,
        controlPassingFile: "tests/unit/control-pass.mjs",
      });
      check("f2: unparseable baseline output treats failures as NEW (fail closed)",
        splitNoBaselineTitle.outcome === "ok" &&
        splitNoBaselineTitle.preExisting.length === 0 &&
        splitNoBaselineTitle.newFailures.length === 1,
        splitNoBaselineTitle);

      // Case 2: gate log itself has NO parseable titles for the file.
      const splitNoGateTitle = await splitGateFailuresByBaseline({
        repo,
        baselineKey,
        failures: [{ file: silentFailFile, firstCheck: "TEST FAILED: tests/unit/silent-fail.mjs", checks: 1, testTitles: [] }],
        gateCommand: "node scripts/test-all.mjs",
        isVitest: false,
        controlPassingFile: "tests/unit/control-pass.mjs",
      });
      check("f2: unparseable gate titles treat failures as NEW (fail closed)",
        splitNoGateTitle.outcome === "ok" &&
        splitNoGateTitle.preExisting.length === 0 &&
        splitNoGateTitle.newFailures.length === 1,
        splitNoGateTitle);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }

  // ── (f3) Control passing file fails on baseline copy -> outcome "error", nothing exonerated ──
  {
    const preFile = "tests/unit/pre.test.mjs";
    const controlFile = "tests/unit/control-pass.test.mjs";
    const { repo, baselineKey } = createBaselineGitRepo("control-check-fail", {
      [preFile]: `console.log(" FAIL  ${preFile} > suite > pre A");\nprocess.exit(1);\n`,
      // Control file fails on the baseline copy (e.g. broken baseline env)!
      [controlFile]: `process.exit(1);\n`,
    });
    try {
      const gateLog = [
        ` ✓ ${controlFile} (1 test) 4ms`,
        ` ❯ ${preFile} (1 test | 1 failed) 5ms`,
        ` FAIL  ${preFile} > suite > pre A`,
        `AssertionError: pre A`,
        ` Test Files  1 failed | 1 passed (2)`,
        ` Tests  1 failed | 1 passed (2)`,
      ].join("\n");
      const gate = {
        ok: false,
        command: "node scripts/test-all.mjs",
        results: [{ command: "node scripts/test-all.mjs", ok: false, exitCode: 1, tail: gateLog }],
        tail: gateLog,
      };
      const candidate = extractTestFailuresForBaseline({ gate });
      check("f3: extractTestFailuresForBaseline extracts first passing file",
        candidate.passingFiles.includes(controlFile), candidate.passingFiles);

      const split = await splitGateFailuresByBaseline({
        repo,
        baselineKey,
        failures: candidate.failures,
        gateCommand: gate.command,
        isVitest: false,
        passingFiles: candidate.passingFiles,
      });
      check("f3: control passing file failing on baseline returns outcome error and exonerates nothing",
        split.outcome === "error" &&
        split.preExisting.length === 0 &&
        /control check failed/i.test(split.error || ""),
        split);

      // Backlog #3: no control passing file in gate log -> fail closed (outcome "error").
      const splitNoControl = await splitGateFailuresByBaseline({
        repo,
        baselineKey,
        failures: candidate.failures,
        gateCommand: gate.command,
        isVitest: false,
        passingFiles: [],
      });
      check("f3b: missing control passing file returns outcome error (fail closed)",
        splitNoControl.outcome === "error" &&
        splitNoControl.preExisting.length === 0 &&
        splitNoControl.newFailures.length === 0 &&
        splitNoControl.error === "no control passing test file found in the gate log",
        splitNoControl);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }

  // ── (f4) materializePhaseBaseline links nested workspace node_modules and copies
  //         ignored .env, while NOT copying .next/ or node_modules contents ──
  {
    const { repo, baselineKey } = createBaselineGitRepo("materialize-ignored", {
      ".gitignore": [
        ".env",
        ".env.local",
        "node_modules/",
        ".next/",
        "*.tsbuildinfo",
        "packages/core/dist/",
      ].join("\n") + "\n",
      "apps/web/package.json": "{\"name\":\"web\"}\n",
      "packages/core/package.json": "{\"name\":\"core\"}\n",
    });
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), "ap-bg34-mat-dest-"));
    try {
      // Create git-ignored files/dirs in repo (not committed).
      fs.writeFileSync(path.join(repo, ".env"), "API_KEY=secret-root\n");
      fs.writeFileSync(path.join(repo, "apps", "web", ".env.local"), "WEB_ENV=1\n");
      fs.mkdirSync(path.join(repo, "packages", "core", "dist"), { recursive: true });
      fs.writeFileSync(path.join(repo, "packages", "core", "dist", "index.js"), "export const ok = 1;\n");
      fs.mkdirSync(path.join(repo, "node_modules", "root-pkg"), { recursive: true });
      fs.writeFileSync(path.join(repo, "node_modules", "root-pkg", "index.js"), "module.exports = 1;\n");
      fs.mkdirSync(path.join(repo, "apps", "web", "node_modules", "web-pkg"), { recursive: true });
      fs.writeFileSync(path.join(repo, "apps", "web", "node_modules", "web-pkg", "index.js"), "module.exports = 2;\n");
      // Excluded caches that must NOT be copied!
      fs.mkdirSync(path.join(repo, ".next", "cache"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".next", "cache", "junk.bin"), "cache\n");
      fs.mkdirSync(path.join(repo, "apps", "web", ".next"), { recursive: true });
      fs.writeFileSync(path.join(repo, "apps", "web", ".next", "build.json"), "{}\n");
      fs.writeFileSync(path.join(repo, "tsconfig.tsbuildinfo"), "{}\n");

      materializePhaseBaseline({ repo, baselineKey, dest });

      const rootNmStat = fs.lstatSync(path.join(dest, "node_modules"));
      const webNmStat = fs.lstatSync(path.join(dest, "apps", "web", "node_modules"));
      check("f4: root and nested workspace node_modules are symlinks (not copied directories)",
        rootNmStat.isSymbolicLink() && webNmStat.isSymbolicLink() &&
        fs.existsSync(path.join(dest, "apps", "web", "node_modules", "web-pkg", "index.js")),
        { rootSym: rootNmStat.isSymbolicLink(), webSym: webNmStat.isSymbolicLink() });

      check("f4: git-ignored .env, apps/web/.env.local, and packages/core/dist are copied",
        fs.readFileSync(path.join(dest, ".env"), "utf8") === "API_KEY=secret-root\n" &&
        fs.readFileSync(path.join(dest, "apps", "web", ".env.local"), "utf8") === "WEB_ENV=1\n" &&
        fs.readFileSync(path.join(dest, "packages", "core", "dist", "index.js"), "utf8") === "export const ok = 1;\n");

      check("f4: excluded caches (.next/, apps/web/.next/, *.tsbuildinfo) are NOT copied",
        !fs.existsSync(path.join(dest, ".next")) &&
        !fs.existsSync(path.join(dest, "apps", "web", ".next")) &&
        !fs.existsSync(path.join(dest, "tsconfig.tsbuildinfo")));
    } finally {
      fs.rmSync(dest, { recursive: true, force: true });
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }

  // ── (g) Mission-delta safety rule: files new or changed in mission delta are never pre-existing ──
  {
    const baselineSplit = {
      outcome: "ok",
      preExisting: [
        { file: "apps/web/src/app/api/audit-logs/route.test.ts", title: "suite > check 1", firstCheck: "suite > check 1", checks: 1 },
        { file: "tests/unit/pre-existing.test.mjs", title: "suite > old fail", firstCheck: "suite > old fail", checks: 1 },
      ],
      newFailures: [],
      attempts: [],
    };
    const filtered = filterMissionDeltaFromBaselineSplit({
      baselineSplit,
      missionDeltaFiles: ["apps/web/src/app/api/audit-logs/route.test.ts"],
    });
    check("g1: failing test file in mission delta is moved from preExisting to newFailures even when baseline says it fails",
      filtered.outcome === "ok" &&
      filtered.preExisting.length === 1 &&
      filtered.preExisting[0].file === "tests/unit/pre-existing.test.mjs" &&
      filtered.newFailures.length === 1 &&
      filtered.newFailures[0].file === "apps/web/src/app/api/audit-logs/route.test.ts",
      filtered);

    const redGate = classifyRedGate({
      gate: {
        ok: false,
        results: [{
          command: "node scripts/test-all.mjs",
          ok: false,
          tail: [
            " ❯ apps/web/src/app/api/audit-logs/route.test.ts (1 test | 1 failed) 5ms",
            " ❯ tests/unit/pre-existing.test.mjs (1 test | 1 failed) 5ms",
            " FAIL  apps/web/src/app/api/audit-logs/route.test.ts > suite > check 1",
            "AssertionError: mission test failed",
            " FAIL  tests/unit/pre-existing.test.mjs > suite > old fail",
            "AssertionError: pre-existing fail",
          ].join("\n"),
        }],
      },
      baselineSplit: filtered,
    });
    check("g3: classifyRedGate treats mission-delta file as ISOLATED/NEW and keeps untouched file pre-existing",
      redGate.classification === "ISOLATED" &&
      redGate.failures.length === 1 &&
      redGate.failures[0].file === "apps/web/src/app/api/audit-logs/route.test.ts" &&
      redGate.preExistingFailures.length === 1 &&
      redGate.preExistingFailures[0].file === "tests/unit/pre-existing.test.mjs",
      redGate);
  }

  // ── (g4) Real git repo: ensureBaseline + scopedDeltaChunks + splitGateFailuresByBaseline + filterMissionDeltaFromBaselineSplit ──
  {
    const { repo } = createBaselineGitRepo("mission-vs-phase-unit", {
      "tests/unit/pre-existing.mjs": [
        `console.log(" FAIL  tests/unit/pre-existing.mjs > suite > check 1");`,
        `console.log("AssertionError: pre-existing");`,
        `process.exit(1);`,
      ].join("\n") + "\n",
      "tests/unit/phase-broken.mjs": "process.exit(0);\n",
      "tests/unit/control-pass.mjs": "process.exit(0);\n",
    });
    try {
      const missionKey = "mission-unit-real";
      ensureBaseline(repo, missionKey);

      // Break phase-broken.mjs and add untracked-new.mjs after mission baseline was captured.
      fs.writeFileSync(path.join(repo, "tests", "unit", "phase-broken.mjs"), [
        `console.log(" FAIL  tests/unit/phase-broken.mjs > suite > check 1");`,
        `console.log("AssertionError: broken in phase 1");`,
        `process.exit(1);`,
      ].join("\n") + "\n");
      fs.writeFileSync(path.join(repo, "tests", "unit", "untracked-new.mjs"), [
        `console.log(" FAIL  tests/unit/untracked-new.mjs > suite > check 1");`,
        `console.log("AssertionError: untracked mission test");`,
        `process.exit(1);`,
      ].join("\n") + "\n");
      const phaseKey = `${missionKey}-phase-0`;
      ensureBaseline(repo, phaseKey);

      const missionDeltaPaths = scopedDeltaChunks(repo, missionKey, {}).map((c) => c.path);
      check("g4: scopedDeltaChunks against missionKey includes both modified and untracked failing files",
        missionDeltaPaths.includes("tests/unit/phase-broken.mjs") &&
        missionDeltaPaths.includes("tests/unit/untracked-new.mjs") &&
        !missionDeltaPaths.includes("tests/unit/pre-existing.mjs"),
        missionDeltaPaths);

      const rawSplit = await splitGateFailuresByBaseline({
        repo,
        baselineKey: phaseKey,
        failures: [
          { file: "tests/unit/pre-existing.mjs", testTitles: ["suite > check 1"], firstCheck: "suite > check 1" },
          { file: "tests/unit/phase-broken.mjs", testTitles: ["suite > check 1"], firstCheck: "suite > check 1" },
          { file: "tests/unit/untracked-new.mjs", testTitles: ["suite > check 1"], firstCheck: "suite > check 1" },
        ],
        timeoutRerunCommand: "node {files}",
        isVitest: true,
        passingFiles: ["tests/unit/control-pass.mjs"],
      });
      check("g4: raw split on phaseKey sees all three failing on phase baseline",
        rawSplit.outcome === "ok" &&
        rawSplit.preExisting.length === 3 &&
        rawSplit.newFailures.length === 0,
        rawSplit);

      const filteredSplit = filterMissionDeltaFromBaselineSplit({
        baselineSplit: rawSplit,
        missionDeltaFiles: missionDeltaPaths,
      });
      check("g4: split against phaseKey + filterMissionDeltaFromBaselineSplit marks phase-broken and untracked-new as NEW, pre-existing as preExisting",
        filteredSplit.outcome === "ok" &&
        filteredSplit.preExisting.length === 1 &&
        filteredSplit.preExisting[0].file === "tests/unit/pre-existing.mjs" &&
        filteredSplit.newFailures.length === 2 &&
        filteredSplit.newFailures.some((f) => f.file === "tests/unit/phase-broken.mjs") &&
        filteredSplit.newFailures.some((f) => f.file === "tests/unit/untracked-new.mjs"),
        filteredSplit);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  }

  console.log(`\n${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
