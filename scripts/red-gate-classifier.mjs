import fs from "node:fs";
import { parseGateFailures, taskLinkedTestFiles } from "./gate-failure-locality.mjs";
import { parseVitestGateLog, parseFailingTestTitles, parseFailingTestErrors, parsePassingTestFiles } from "./gate-log-parser.mjs";
import { gateCommandLines } from "./gate-command-report.mjs";
import { parseNonTestDiagnostics, compareNonTestDiagnostics } from "./baseline-check.mjs";

export const MAX_ISOLATED_FAILING_FILES = 10;
export const MAX_ISOLATED_FAILING_CHECKS = 20;

function normalizePath(value) {
  let text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) return "";
  text = text.replace(/\\/g, "/");
  text = text.replace(/:\d+(:\d+)?$/, "");
  text = text.replace(/^\.\/+/, "").replace(/^\/+/, "");
  return text;
}

function basenameOf(normalized) {
  const at = normalized.lastIndexOf("/");
  return at < 0 ? normalized : normalized.slice(at + 1);
}

// Classify a configured gate command into its operational kind.
// Priority: app-server > type-check > lint > test > other/unknown.
export function classifyGateCommandKind(command) {
  if (typeof command !== "string") return "unknown";
  const cmd = command.trim();
  if (!cmd) return "unknown";
  if (cmd === "app_server.start_command" || /\bapp[_-]?server\b/i.test(cmd)) {
    return "app-server";
  }
  if (/\b(?:tsc|vue-tsc|svelte-check|typecheck|type-check|type_check|check-types|check:types|types:check|mypy|pyright)\b/i.test(cmd)) {
    return "type-check";
  }
  if (/\b(?:eslint|tslint|oxlint|stylelint|ruff|flake8|pylint|rubocop|golangci-lint|clippy|lint(?:[:_-][\w-]+)?|biome\s+(?:check|lint)|prettier\s+--check)\b/i.test(cmd)) {
    return "lint";
  }
  if (/\b(?:vitest|jest|mocha|ava|pytest|phpunit|rspec|cypress|playwright\s+test|test-all(?:\.mjs)?|node\s+--test)\b/i.test(cmd)
    || /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?:[:_-][\w-]+)?\b/i.test(cmd)
    || /\b(?:cargo|go|dotnet|mvn|gradle)\s+test\b/i.test(cmd)
    || /\bnode\s+[^\s;|&]*test-[\w.-]+\.[cm]?js\b/i.test(cmd)) {
    return "test";
  }
  return "other";
}

// Independent checks that still run after a test-command failure.
export function isIndependentPostTestCommand(command) {
  const kind = classifyGateCommandKind(command);
  return kind === "type-check" || kind === "lint";
}

function defaultReadLog(logFile) {
  if (typeof logFile !== "string" || !logFile) return "";
  try { return fs.readFileSync(logFile, "utf8"); } catch { return ""; }
}

function normalizeGateResults(gate) {
  if (!gate || typeof gate !== "object") return [];
  if (Array.isArray(gate.results) && gate.results.length) {
    return gate.results.filter((r) => r && typeof r === "object");
  }
  if (typeof gate.command === "string" && gate.command) {
    return [{
      command: gate.command,
      ok: !!gate.ok,
      exitCode: gate.exitCode ?? null,
      logFile: gate.logFile ?? null,
      originalLogFile: gate.originalLogFile ?? null,
      slowFiles: Array.isArray(gate.slowFiles) ? gate.slowFiles : [],
      tail: gate.tail ?? "",
      shellBlocked: !!gate.shellBlocked,
      reason: gate.reason,
      inventory: gate.inventory,
    }];
  }
  return [];
}

function collectResultLogText(result, gate, readLog) {
  let text = "";
  if (result?.logFile) text += `\n${readLog(result.logFile)}`;
  if (!text.trim() && typeof result?.tail === "string" && result.tail) text += `\n${result.tail}`;
  if (!text.trim() && gate?.logFile && gate.logFile !== result?.logFile) text += `\n${readLog(gate.logFile)}`;
  if (!text.trim() && typeof gate?.tail === "string" && gate.tail) text += `\n${gate.tail}`;
  return text;
}

// Baseline split and control check need the pre-rerun gate log so passing
// tests (stripped from `.classified`) remain available as control files.
function collectBaselineLogText(result, gate, readLog) {
  const origFile = result?.originalLogFile || (!Array.isArray(gate?.results) ? gate?.originalLogFile : null);
  if (origFile) {
    const origText = readLog(origFile);
    if (typeof origText === "string" && origText.trim()) return `\n${origText}`;
  }
  return collectResultLogText(result, gate, readLog);
}

// Parse failing test files + check count + truncation from a test command log.
// Reuses parseGateFailures (gate-failure-locality.mjs) and parseVitestGateLog (gate-log-parser.mjs).
export function extractGateTestFailures(logText) {
  const text = typeof logText === "string" ? logText : "";
  const parsed = parseGateFailures(text);
  const vitest = parseVitestGateLog(text);
  const parsedTitles = parseFailingTestTitles(text);
  const parsedTitleErrors = parseFailingTestErrors(text);
  const passingFiles = parsePassingTestFiles(text);
  let truncated = parsed.truncated === true;
  let failures = Array.isArray(parsed.failures) ? [...parsed.failures] : [];
  let checkCount = failures.length;
  const fileCheckCounts = new Map();
  const titlesByFile = new Map();

  for (const entry of parsedTitles) {
    const norm = normalizePath(entry.file);
    if (!norm || !entry.title) continue;
    if (!titlesByFile.has(norm)) titlesByFile.set(norm, []);
    const arr = titlesByFile.get(norm);
    if (!arr.includes(entry.title)) arr.push(entry.title);
  }

  if (vitest) {
    const details = Array.isArray(vitest.failureDetails) ? vitest.failureDetails : [];
    for (const detail of details) {
      const norm = normalizePath(detail?.file);
      if (norm) fileCheckCounts.set(norm, (fileCheckCounts.get(norm) || 0) + 1);
    }
    if (failures.length === 0) {
      const seen = new Set();
      for (const detail of details) {
        const norm = normalizePath(detail?.file);
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        const lines = String(detail?.text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const errLine = lines.find((l) => /^(?:Error|\w*Error):/.test(l)) || lines[0] || "test failed";
        failures.push({ file: norm, firstCheck: errLine });
      }
      if (failures.length === 0 && Array.isArray(vitest.failedFiles)) {
        for (const f of vitest.failedFiles) {
          const norm = normalizePath(f);
          if (!norm || seen.has(norm)) continue;
          seen.add(norm);
          failures.push({ file: norm, firstCheck: "test failed" });
        }
      }
    }
    const summaryFailedFiles = vitest.summary?.files?.failed ?? 0;
    const summaryFailedTests = vitest.summary?.tests?.failed ?? 0;
    const detailCount = details.length;
    if (summaryFailedFiles > failures.length) truncated = true;
    checkCount = Math.max(failures.length, summaryFailedTests, detailCount);
  }

  failures = failures.map((f) => {
    const norm = normalizePath(f.file);
    const testTitles = titlesByFile.get(norm) || [];
    const checks = Math.max(fileCheckCounts.get(norm) || 0, testTitles.length, 1);
    const titleErrors = {};
    for (const t of testTitles) {
      const err = parsedTitleErrors.get(`${norm}\0${t}`);
      if (err) titleErrors[t] = err;
    }
    return {
      ...f,
      checks,
      testTitles,
      ...(Object.keys(titleErrors).length ? { titleErrors } : {}),
    };
  });

  return { failures, checkCount, truncated, isVitest: Boolean(vitest), passingFiles };
}

// Extract failing test files from a red gate's failing test commands
// (even when a non-test command like type-check or lint also failed), so the
// caller can check them against the phase baseline and filter out pre-existing
// test failures from gate findings.
export function extractTestFailuresForBaseline({ gate, logText = null, readLog = defaultReadLog } = {}) {
  const empty = { eligible: false, failedTestCommands: [], failures: [], passingFiles: [], checkCount: 0, truncated: false, isVitest: false };
  if (!gate || typeof gate !== "object" || gate.ok === true) return empty;
  const results = normalizeGateResults(gate);
  const failedResults = results.filter((r) => r && r.ok === false);
  if (!failedResults.length) return empty;
  if (gate.reason === "app-server-start-failed" || gate.shellBlocked || failedResults.some((r) => r.shellBlocked)) {
    return empty;
  }
  const failedTestResults = failedResults.filter((r) => classifyGateCommandKind(r.command) === "test");
  if (!failedTestResults.length) return empty;

  const allFailures = [];
  const seenFiles = new Set();
  const passingFiles = [];
  const seenPassing = new Set();
  let totalChecks = 0;
  let anyTruncated = false;
  let anyVitest = false;
  for (const r of failedTestResults) {
    const text = typeof logText === "string" ? logText : collectBaselineLogText(r, gate, readLog);
    const extracted = extractGateTestFailures(text);
    const slowFiles = Array.isArray(r.slowFiles)
      ? r.slowFiles
      : (!Array.isArray(gate?.results) && Array.isArray(gate?.slowFiles) ? gate.slowFiles : []);
    const slowSet = new Set(slowFiles.map((sf) => normalizePath(sf)).filter(Boolean));
    const rawFailures = Array.isArray(extracted.failures) ? extracted.failures : [];
    const removedFailures = slowSet.size ? rawFailures.filter((f) => slowSet.has(normalizePath(f.file))) : [];
    const remainingFailures = slowSet.size ? rawFailures.filter((f) => !slowSet.has(normalizePath(f.file))) : rawFailures;
    const removedChecks = removedFailures.reduce((acc, f) => acc + (Number(f.checks) > 0 ? Number(f.checks) : 1), 0);
    const adjustedCheckCount = slowSet.size
      ? Math.max(remainingFailures.length, extracted.checkCount - removedChecks)
      : extracted.checkCount;
    if (extracted.truncated) anyTruncated = true;
    if (extracted.isVitest) anyVitest = true;
    totalChecks += adjustedCheckCount;
    for (const f of remainingFailures) {
      if (!seenFiles.has(f.file)) {
        seenFiles.add(f.file);
        allFailures.push(f);
      }
    }
    for (const pf of [...(extracted.passingFiles || []), ...slowFiles]) {
      if (typeof pf === "string" && pf && !seenPassing.has(pf)) {
        seenPassing.add(pf);
        passingFiles.push(pf);
      }
    }
  }
  const failedTestCommands = failedTestResults.map((r) => r.command).filter((c) => typeof c === "string" && c);
  return {
    eligible: !anyTruncated && allFailures.length > 0,
    failedTestCommands,
    failures: allFailures,
    passingFiles,
    checkCount: Math.max(totalChecks, allFailures.length),
    truncated: anyTruncated,
    isVitest: anyVitest,
  };
}

// Safety rule: a failing test whose file is new or changed in the mission delta
// (compared with the mission baseline; untracked files included) is never
// pre-existing — move any matching entries into newFailures.
export function filterMissionDeltaFromBaselineSplit({ baselineSplit, missionDeltaFiles } = {}) {
  if (!baselineSplit || baselineSplit.outcome !== "ok") return baselineSplit;
  const deltaSet = new Set(
    (Array.isArray(missionDeltaFiles) ? missionDeltaFiles : [...(missionDeltaFiles || [])])
      .map((f) => normalizePath(f))
      .filter(Boolean),
  );
  if (!deltaSet.size) return baselineSplit;

  const rawPre = Array.isArray(baselineSplit.preExisting) ? baselineSplit.preExisting : [];
  const rawNew = Array.isArray(baselineSplit.newFailures) ? baselineSplit.newFailures : [];
  const preExisting = [];
  const newFailures = [...rawNew];
  for (const entry of rawPre) {
    const norm = normalizePath(typeof entry === "string" ? entry : entry?.file);
    if (norm && deltaSet.has(norm)) {
      newFailures.push(
        typeof entry === "string"
          ? { file: norm, firstCheck: "test failed", checks: 1 }
          : entry,
      );
    } else {
      preExisting.push(entry);
    }
  }
  return { ...baselineSplit, preExisting, newFailures };
}

function extractParsedTestFailuresFromResults(failedTestResults, gate, logText, readLog) {
  const allFailures = [];
  const seenFiles = new Set();
  let totalChecks = 0;
  let anyTruncated = false;
  for (const r of failedTestResults) {
    const text = typeof logText === "string" ? logText : collectResultLogText(r, gate, readLog);
    const stdout = extractGateTestFailures(text);
    const inventory = r.inventory;
    const extracted = inventory?.inventoryComplete ? { failures: inventory.failures, checkCount: inventory.totals.failedTests, truncated: false } : stdout;
    if (extracted.truncated || (inventory && !inventory.inventoryComplete && !inventory.artifactUnsupported)) anyTruncated = true;
    totalChecks += extracted.checkCount;
    const priorFailures = (inventory?.priorFailedFiles || []).map(file => ({file, firstCheck:"prior interrupted chunk failed", checks:1}));
    for (const f of [...extracted.failures, ...(inventory?.failures || []), ...priorFailures]) {
      if (!seenFiles.has(f.file)) {
        seenFiles.add(f.file);
        allFailures.push(f);
      }
    }
  }
  const fileCount = allFailures.length;
  const checkCount = Math.max(totalChecks, fileCount);
  return { allFailures, fileCount, checkCount, anyTruncated };
}

function applyBaselineSplitToFailures(allFailures, checkCount, baselineSplit) {
  let effectiveFailures = allFailures;
  let preExistingFailures = [];
  let effectiveCheckCount = checkCount;
  let preExistingCheckCount = 0;
  let effectiveFileCount = allFailures.length;
  let preExistingFileCount = 0;

  if (baselineSplit && baselineSplit.outcome === "ok") {
    const rawPre = Array.isArray(baselineSplit.preExisting) ? baselineSplit.preExisting : [];
    const rawNew = Array.isArray(baselineSplit.newFailures) ? baselineSplit.newFailures : [];
    const hasPerTestEntries = rawPre.some((e) => e && typeof e.title === "string" && e.title)
      || rawNew.some((e) => e && typeof e.title === "string" && e.title)
      || baselineSplit.fromMissionKnownList === true
      || (Array.isArray(baselineSplit.flakyFiles) && baselineSplit.flakyFiles.length > 0);

    if (hasPerTestEntries) {
      preExistingFailures = rawPre.map((e) => ({
        file: normalizePath(e.file),
        ...(e.title ? { title: e.title } : {}),
        firstCheck: e.firstCheck || e.title || "test failed",
        checks: Number(e.checks) > 0 ? Number(e.checks) : 1,
      })).filter((e) => e.file);
      effectiveFailures = rawNew.map((e) => ({
        file: normalizePath(e.file),
        ...(e.title ? { title: e.title } : {}),
        firstCheck: e.firstCheck || e.title || "test failed",
        checks: Number(e.checks) > 0 ? Number(e.checks) : 1,
      })).filter((e) => e.file);

      preExistingFileCount = new Set(preExistingFailures.map((f) => normalizePath(f.file))).size;
      effectiveFileCount = new Set(effectiveFailures.map((f) => normalizePath(f.file))).size;
      preExistingCheckCount = preExistingFailures.reduce((acc, f) => acc + (Number(f.checks) > 0 ? Number(f.checks) : 1), 0);
      effectiveCheckCount = effectiveFailures.reduce((acc, f) => acc + (Number(f.checks) > 0 ? Number(f.checks) : 1), 0);
    } else {
      const preSet = new Set(
        rawPre
          .map((f) => normalizePath(typeof f === "string" ? f : f?.file))
          .filter(Boolean),
      );
      const preBaseSet = new Set([...preSet].map(basenameOf));
      const isPreExisting = (f) => {
        const norm = normalizePath(f.file);
        return preSet.has(norm) || (norm && preBaseSet.has(basenameOf(norm)) && [...preSet].some((p) => p.endsWith(`/${norm}`) || norm.endsWith(`/${p}`)));
      };
      preExistingFailures = allFailures.filter(isPreExisting);
      effectiveFailures = allFailures.filter((f) => !isPreExisting(f));
      preExistingFileCount = preExistingFailures.length;
      effectiveFileCount = effectiveFailures.length;

      const newSum = effectiveFailures.reduce((acc, f) => acc + (Number(f.checks) > 0 ? Number(f.checks) : 1), 0);
      const preSum = preExistingFailures.reduce((acc, f) => acc + (Number(f.checks) > 0 ? Number(f.checks) : 1), 0);
      effectiveCheckCount = Math.max(effectiveFailures.length, newSum);
      preExistingCheckCount = Math.max(preExistingFailures.length, preSum, Math.max(0, checkCount - effectiveCheckCount));
    }
  }

  return {
    effectiveFailures,
    preExistingFailures,
    effectiveCheckCount,
    preExistingCheckCount,
    effectiveFileCount,
    preExistingFileCount,
  };
}

// Classify a red gate result after timeout reruns and baseline attribution.
// Returns {
//   classification: "GREEN" | "BASELINE_EXONERATED" | "ISOLATED" | "BLOCKING",
//   reason: string | null,
//   failedCommands: string[],
//   failures: Array<{file: string, firstCheck: string}>,
//   fileCount: number,
//   checkCount: number,
//   truncated: boolean,
// }
function classifyRedGateCore({ gate, logText = null, readLog = defaultReadLog, baselineExonerated = false, baselineSplit = null, acceptedBaseline = null, repoRoot = null } = {}) {
  if (!gate || typeof gate !== "object" || gate.ok === true) {
    return {
      classification: "GREEN",
      reason: null,
      infrastructure: false,
      failedCommands: [],
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }
  if (baselineExonerated === true) {
    return {
      classification: "BASELINE_EXONERATED",
      reason: "baseline-exonerated",
      infrastructure: false,
      failedCommands: [],
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }

  const results = normalizeGateResults(gate);
  const failedResults = results.filter((r) => r && r.ok === false);
  const failedCommands = failedResults.map((r) => r.command).filter((c) => typeof c === "string" && c);

  if (gate.reason === "app-server-start-failed"
    || failedResults.some((r) => classifyGateCommandKind(r.command) === "app-server")) {
    return {
      classification: "BLOCKING",
      reason: "app-server-start",
      infrastructure: true,
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }

  const isOomKillResult = (r) => Boolean(
    r && r.ok === false && !r.timedOut && !r.shellBlocked &&
    (r.signal === "SIGKILL" || r.exitCode === 137 || r.reason === "out-of-memory")
  );
  if ((!gate.timedOut && !gate.shellBlocked && (gate.reason === "out-of-memory" || gate.signal === "SIGKILL" || gate.exitCode === 137))
    || failedResults.some(isOomKillResult)) {
    return {
      classification: "BLOCKING",
      reason: "out of memory (killed)",
      infrastructure: true,
      infraReason: "out of memory (killed)",
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }

  if (failedResults.length === 0) {
    return {
      classification: "BLOCKING",
      reason: "unknown",
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }

  if (gate.shellBlocked || failedResults.some((r) => r.shellBlocked)) {
    return {
      classification: "BLOCKING",
      reason: "shell-blocked",
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }

  const failedTestResults = failedResults.filter((r) => (r?.kind || classifyGateCommandKind(r.command)) === "test");
  const failedNonTestResults = failedResults.filter((r) => (r?.kind || classifyGateCommandKind(r.command)) !== "test");
  const hasAcceptedNonTest = Boolean(
    acceptedBaseline &&
    acceptedBaseline.status === "accepted" &&
    Array.isArray(acceptedBaseline.accepted) &&
    acceptedBaseline.accepted.length > 0
  );

  let nonTestExonerated = false;
  let resolvedNonTestDiagnostics = [];
  let nonTestUnparseable = false;

  if (failedNonTestResults.length > 0 && hasAcceptedNonTest) {
    let allNonTestKnown = true;
    for (const r of failedNonTestResults) {
      const text = typeof logText === "string" ? logText : collectResultLogText(r, gate, readLog);
      const parsed = parseNonTestDiagnostics(r.command, text, repoRoot);
      const cmp = compareNonTestDiagnostics({
        command: r.command,
        currentDiagnostics: parsed,
        acceptedDiagnostics: acceptedBaseline.accepted,
      });
      if (cmp.status === "unparseable") {
        allNonTestKnown = false;
        nonTestUnparseable = true;
        break;
      }
      if (!cmp.allKnown) {
        allNonTestKnown = false;
        break;
      }
      if (cmp.resolved.length) resolvedNonTestDiagnostics.push(...cmp.resolved);
    }
    if (allNonTestKnown) {
      nonTestExonerated = true;
    }
  }

  const kinds = failedResults.map((r) => r?.kind || classifyGateCommandKind(r.command));
  const blockingNonTestReason = nonTestExonerated
    ? null
    : (nonTestUnparseable
      ? "unparseable-output"
      : (kinds.includes("type-check")
        ? "type-check"
        : kinds.includes("lint")
          ? "lint"
          : kinds.includes("other")
            ? "other-command"
            : (kinds.includes("unknown") || !kinds.every((k) => k === "test"))
              ? "unknown"
              : null));

  if (nonTestExonerated && failedTestResults.length === 0) {
    return {
      classification: "BASELINE_EXONERATED",
      reason: "accepted-baseline-only",
      infrastructure: false,
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
      ...(resolvedNonTestDiagnostics.length ? { resolvedDiagnostics: resolvedNonTestDiagnostics } : {}),
    };
  }

  if (blockingNonTestReason) {
    if (!failedTestResults.length) {
      return {
        classification: "BLOCKING",
        reason: blockingNonTestReason,
        failedCommands,
        failures: [],
        fileCount: 0,
        checkCount: 0,
        truncated: false,
      };
    }
    const { allFailures, checkCount, anyTruncated } = extractParsedTestFailuresFromResults(failedTestResults, gate, logText, readLog);
    const split = applyBaselineSplitToFailures(allFailures, checkCount, baselineSplit);
    return {
      classification: "BLOCKING",
      reason: blockingNonTestReason,
      failedCommands,
      failures: split.effectiveFailures,
      preExistingFailures: split.preExistingFailures,
      fileCount: split.effectiveFileCount,
      checkCount: split.effectiveCheckCount,
      preExistingFileCount: split.preExistingFileCount,
      preExistingCheckCount: split.preExistingCheckCount,
      truncated: anyTruncated,
    };
  }

  // Only test command(s) failed (or non-test commands were exonerated by accepted baseline):
  // parse the test log(s) and check truncation and fixed limits.
  const { allFailures, fileCount, checkCount, anyTruncated } = extractParsedTestFailuresFromResults(failedTestResults, gate, logText, readLog);

  if (anyTruncated) {
    return {
      classification: "BLOCKING",
      reason: "truncated-output",
      failedCommands,
      failures: allFailures,
      fileCount,
      checkCount,
      truncated: true,
    };
  }
  if (fileCount === 0) {
    return {
      classification: "BLOCKING",
      reason: "unparseable-output",
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }

  // Backlog #3: when a baseline split succeeded, exclude pre-existing failures
  // BEFORE applying the >10 files / >20 checks caps. Pre-existing failures
  // never block the phase, regardless of count. Supports both per-test splits
  // (entries with `title`) and file-level splits.
  const split = applyBaselineSplitToFailures(allFailures, checkCount, baselineSplit);
  const {
    effectiveFailures,
    preExistingFailures,
    effectiveCheckCount,
    preExistingCheckCount,
    effectiveFileCount,
    preExistingFileCount,
  } = split;

  const flakyFiles = Array.isArray(baselineSplit?.flakyFiles) ? baselineSplit.flakyFiles : [];
  if (effectiveFailures.length === 0 && (preExistingFailures.length > 0 || flakyFiles.length > 0)) {
    const reason = preExistingFailures.length > 0
      ? (flakyFiles.length > 0 ? "flaky-and-pre-existing" : "pre-existing-only")
      : "flaky-only";
    return {
      classification: "BASELINE_EXONERATED",
      reason,
      infrastructure: false,
      failedCommands,
      failures: [],
      preExistingFailures,
      ...(flakyFiles.length ? { flakyFiles } : {}),
      fileCount: 0,
      checkCount: 0,
      preExistingFileCount,
      preExistingCheckCount: flakyFiles.length > 0
        ? preExistingCheckCount
        : Math.max(preExistingCheckCount, checkCount),
      truncated: false,
    };
  }

  if (effectiveFileCount > MAX_ISOLATED_FAILING_FILES) {
    return {
      classification: "BLOCKING",
      reason: `too-many-files (${effectiveFileCount}>${MAX_ISOLATED_FAILING_FILES})`,
      failedCommands,
      failures: effectiveFailures,
      preExistingFailures,
      ...(flakyFiles.length ? { flakyFiles } : {}),
      fileCount: effectiveFileCount,
      checkCount: effectiveCheckCount,
      preExistingFileCount,
      preExistingCheckCount,
      truncated: false,
    };
  }
  if (effectiveCheckCount > MAX_ISOLATED_FAILING_CHECKS) {
    return {
      classification: "BLOCKING",
      reason: `too-many-checks (${effectiveCheckCount}>${MAX_ISOLATED_FAILING_CHECKS})`,
      failedCommands,
      failures: effectiveFailures,
      preExistingFailures,
      ...(flakyFiles.length ? { flakyFiles } : {}),
      fileCount: effectiveFileCount,
      checkCount: effectiveCheckCount,
      preExistingFileCount,
      preExistingCheckCount,
      truncated: false,
    };
  }

  return {
    classification: "ISOLATED",
    reason: null,
    failedCommands,
    failures: effectiveFailures,
    preExistingFailures,
    ...(flakyFiles.length ? { flakyFiles } : {}),
    fileCount: effectiveFileCount,
    checkCount: effectiveCheckCount,
    preExistingFileCount,
    preExistingCheckCount,
    truncated: false,
  };
}

export function classifyRedGate(options = {}) {
  const classification = classifyRedGateCore(options);
  const failedTests = normalizeGateResults(options.gate).filter(result => result.ok === false && (result.kind || classifyGateCommandKind(result.command)) === "test");
  const inventories = failedTests.map(result => result.inventory);
  if (!inventories.some(inventory => typeof inventory?.inventoryComplete === "boolean")) return classification;
  const reasons = inventories.map(inventory => inventory?.inventoryReason || (typeof inventory?.inventoryComplete !== "boolean" ? "verified artifact missing" : null)).filter(Boolean);
  const allComplete = inventories.every(inventory => inventory?.inventoryComplete === true);
  const artifactUnsupported = !allComplete
    && inventories.some(inventory => inventory?.artifactUnsupported === true)
    && inventories.every(inventory => inventory?.inventoryComplete === true || inventory?.artifactUnsupported === true);
  return {
    ...classification,
    inventoryComplete: allComplete,
    inventoryReason: reasons.join("; ") || null,
    ...(artifactUnsupported ? { artifactUnsupported: true } : {}),
  };
}

function taskRefForFile(file, phaseTasks) {
  const norm = normalizePath(file);
  if (!norm || !Array.isArray(phaseTasks) || !phaseTasks.length) return "";
  const base = basenameOf(norm);
  for (const t of phaseTasks) {
    if (!t || typeof t !== "object") continue;
    const linked = taskLinkedTestFiles([t]);
    const matched = linked.some((l) => l === norm || basenameOf(l) === base || l.endsWith(`/${norm}`) || norm.endsWith(`/${l}`));
    if (!matched) continue;
    const m = /^(T[\d.]+)/.exec(String(t.id || t.text || "").trim());
    if (m) return `${m[1]}: `;
  }
  return "";
}

function firstErrorSnippet(result, gate, readLog) {
  const raw = collectResultLogText(result, gate, readLog).replace(/\x1b\[[0-9;]*m/g, "");
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return "";
  const errorLines = lines.filter((l) => !/^[✓✔]\s/.test(l) && /\berror\b|\bTS\d+\b|^FAIL\b|\bfailed\b|exception/i.test(l));
  const selected = (errorLines.length ? errorLines : lines).slice(0, 3);
  return selected.join(" | ").slice(0, 300);
}

// Build actionable findings from a red gate for both BLOCKING (sent directly to
// implementer) and ISOLATED (included in verifier brief + merged into FAIL).
export function buildRedGateFindings({ gate, classification = null, phaseTasks = [], readLog = defaultReadLog } = {}) {
  const results = normalizeGateResults(gate);
  const failedResults = results.filter((r) => r && r.ok === false);
  const cls = classification || classifyRedGate({ gate, readLog });
  if (cls.classification === "GREEN" || cls.classification === "BASELINE_EXONERATED") return [];
  const out = [];

  // 1. Add parsed test-file failures mapped to tasks where possible.
  if (Array.isArray(cls.failures) && cls.failures.length) {
    const testCmd = failedResults.find((r) => classifyGateCommandKind(r.command) === "test")?.command || gate?.command || "";
    const cmdNote = testCmd ? ` (${String(testCmd).slice(0, 120)})` : "";
    const completeInventory = cls.inventoryComplete === true;
    const shownFailures = completeInventory ? cls.failures : cls.failures.slice(0, MAX_ISOLATED_FAILING_FILES);
    for (const f of shownFailures) {
      const ref = taskRefForFile(f.file, phaseTasks);
      const resolvedTitle = f.title || (Array.isArray(f.testTitles) && f.testTitles.length === 1 ? f.testTitles[0] : "");
      const titleSuffix = resolvedTitle ? ` > ${resolvedTitle}` : "";
      const check = f.firstCheck && f.firstCheck !== resolvedTitle ? ` — ${f.firstCheck}` : "";
      out.push(`${ref}Phase gate FAIL${cmdNote}: ${f.file}${titleSuffix}${check}`);
    }
    if (!completeInventory && cls.failures.length > MAX_ISOLATED_FAILING_FILES) {
      out.push(`Phase gate FAIL${cmdNote}: ${cls.failures.length} failing files total (showing first ${MAX_ISOLATED_FAILING_FILES}; reason: ${cls.reason || "over-limit"}).`);
    }
  }

  // 2. Add findings for any non-test failed commands (app-server, type-check, lint, other)
  // or for test commands whose output was unparseable/truncated.
  for (const r of failedResults) {
    const kind = classifyGateCommandKind(r.command);
    const alreadyCovered = kind === "test" && (
      (Array.isArray(cls.failures) && cls.failures.length > 0) ||
      (Array.isArray(cls.preExistingFailures) && cls.preExistingFailures.length > 0)
    );
    if (alreadyCovered) continue;
    const snippet = firstErrorSnippet(r, gate, readLog);
    const reasonSuffix = cls.reason ? ` [${cls.reason}]` : "";
    out.push(`Phase gate FAIL (${String(r.command).slice(0, 160)})${reasonSuffix}${snippet ? `: ${snippet}` : ""}`);
  }

  if (!out.length) {
    const cmd = failedResults[0]?.command || gate?.command || "unknown";
    const reasonSuffix = cls.reason ? ` [${cls.reason}]` : "";
    out.push(`Phase gate FAIL (${String(cmd).slice(0, 160)})${reasonSuffix}`);
  }

  return out;
}

// Merge pre-parsed ISOLATED gate findings with the verifier's own findings so
// the combined FAIL always carries both gate failures and independent gaps.
export function mergeIsolatedGateFindings(verifierFindings, gateFindings) {
  const base = Array.isArray(verifierFindings) ? verifierFindings.filter(Boolean) : [];
  const gates = Array.isArray(gateFindings) ? gateFindings.filter(Boolean) : [];
  if (!gates.length) return base;
  const renderedBase = base.map((f) => (typeof f === "string" ? f : JSON.stringify(f))).join("\n");
  const out = [...base];
  for (const gf of gates) {
    const text = String(gf);
    // Avoid duplicating a gate finding whose file is already named in verifierFindings.
    const fileMatch = /Phase gate FAIL(?:\s*\([^)]*\))?:\s*([^\s—:]+)/.exec(text);
    const needle = fileMatch ? fileMatch[1] : text;
    if (needle && renderedBase.includes(needle)) continue;
    out.push(text);
  }
  return out;
}

function normalizeExonerationBreakdown({
  flakyFiles = null,
  preExistingCount = null,
  preExistingFailures = null,
  preExistingCheckCount = null,
} = {}) {
  const flakyList = [...new Set(
    (Array.isArray(flakyFiles) ? flakyFiles : [])
      .map((f) => String(f ?? "").trim())
      .filter(Boolean),
  )];
  const explicitPre = preExistingCount != null && Number.isFinite(Number(preExistingCount))
    ? Math.max(0, Math.floor(Number(preExistingCount)))
    : null;
  const derivedPre = preExistingCheckCount != null && Number.isFinite(Number(preExistingCheckCount))
    ? Math.max(0, Math.floor(Number(preExistingCheckCount)))
    : (Array.isArray(preExistingFailures) ? preExistingFailures.length : null);
  const preCount = explicitPre !== null ? explicitPre : derivedPre;
  return { flakyList, preCount };
}

// Build the concise WATCH-REPORT NOTE header for an exonerated gate (PASS).
export function formatExoneratedGateHeader({
  reason = null,
  flakyFiles = null,
  preExistingCount = null,
  preExistingFailures = null,
  preExistingCheckCount = null,
} = {}) {
  const { flakyList, preCount } = normalizeExonerationBreakdown({
    flakyFiles,
    preExistingCount,
    preExistingFailures,
    preExistingCheckCount,
  });
  if (flakyList.length > 0 && (preCount === null || preCount === 0)) {
    const shown = flakyList.slice(0, 3).join(", ");
    const more = flakyList.length > 3 ? ` (+${flakyList.length - 3} more)` : "";
    return `PASS after flaky rerun (${flakyList.length} passed alone: ${shown}${more})`;
  }
  if (flakyList.length > 0 && preCount > 0) {
    return `PASS (${flakyList.length} flaky passed alone + ${preCount} pre-existing)`;
  }
  if (reason === "flaky-only") {
    return "PASS after flaky rerun";
  }
  if (reason === "flaky-and-pre-existing") {
    return preCount != null && preCount > 0
      ? `PASS (flaky rerun + ${preCount} pre-existing)`
      : "PASS (flaky rerun + pre-existing baseline failures)";
  }
  if (reason === "accepted-baseline-only") {
    return "PASS (accepted baseline failures only)";
  }
  if (preCount != null && preCount > 0) {
    return `PASS (pre-existing baseline failures only: ${preCount})`;
  }
  return "PASS (pre-existing baseline failures only)";
}

// Format the single WATCH-REPORT / REPORT.md summary line for a classified red gate.
export function formatRedGateReportLine({
  classification,
  reason = null,
  commands = [],
  results = [],
  gateLabel = null,
  flakyFiles = null,
  preExistingCount = null,
  preExistingFailures = null,
  preExistingCheckCount = null,
} = {}) {
  let header;
  if (classification === "BASELINE_EXONERATED") {
    const { flakyList, preCount } = normalizeExonerationBreakdown({
      flakyFiles,
      preExistingCount,
      preExistingFailures,
      preExistingCheckCount,
    });
    if (flakyList.length > 0 && (preCount === null || preCount === 0)) {
      const shown = flakyList.slice(0, 3).join(", ");
      const more = flakyList.length > 3 ? ` (+${flakyList.length - 3} more)` : "";
      header = `GATE PASS — verification continued (flaky rerun: ${flakyList.length} passed alone: ${shown}${more})`;
    } else if (flakyList.length > 0 && preCount > 0) {
      header = `GATE PASS — verification continued (baseline-exonerated: ${flakyList.length} flaky passed alone + ${preCount} pre-existing)`;
    } else if (reason === "flaky-only") {
      header = "GATE PASS — verification continued (flaky rerun)";
    } else if (reason === "flaky-and-pre-existing") {
      header = preCount != null && preCount > 0
        ? `GATE PASS — verification continued (baseline-exonerated: flaky rerun + ${preCount} pre-existing)`
        : "GATE PASS — verification continued (baseline-exonerated: flaky rerun + pre-existing)";
    } else if (reason === "accepted-baseline-only") {
      header = "GATE PASS — verification continued (baseline-exonerated: accepted baseline only)";
    } else if (preCount != null && preCount > 0) {
      header = `GATE PASS — verification continued (baseline-exonerated: pre-existing failures only: ${preCount})`;
    } else {
      header = "GATE PASS — verification continued (baseline-exonerated: pre-existing failures only)";
    }
  } else if (classification === "ISOLATED") {
    header = "GATE FAIL — verification continued (isolated)";
  } else {
    header = `GATE FAIL — verification skipped (blocking: ${reason || "unknown"})`;
  }
  const cmdLines = gateCommandLines(commands, results);
  const parts = [header];
  if (typeof gateLabel === "string" && gateLabel.trim()) parts.push(gateLabel.trim());
  if (cmdLines.length) parts.push(cmdLines.join(" · "));
  return parts.join(" · ");
}

// ── Backlog #3: unlinked gate-failure helpers ─────────────────────────────────
function pathMatchesAny(file, candidates) {
  const norm = normalizePath(file);
  if (!norm || !candidates.length) return false;
  const base = basenameOf(norm);
  return candidates.some((c) => c === norm || basenameOf(c) === base || c.endsWith(`/${norm}`) || norm.endsWith(`/${c}`));
}

// Returns true when NONE of the gate failures / findings are linked to any phase task.
// When false (at least one finding is linked to a task), keep per-task re-runs.
export function isUnlinkedGateFailure({ redGate = null, findingRecord = null, phaseTasks = [], factsByTask = null } = {}) {
  if (findingRecord && Array.isArray(findingRecord.entries)) {
    const anyMappedToTask = findingRecord.entries.some((entry) =>
      ["declared", "file"].includes(entry?.source) && Array.isArray(entry.taskIds) && entry.taskIds.length > 0);
    if (anyMappedToTask) return false;
  }
  const gateFindings = Array.isArray(redGate?.gateFindings) ? redGate.gateFindings : [];
  if (gateFindings.some((f) => /^T\d+(?:\.\d+)*(?:[a-z]\d*)?:\s/.test(String(f || "").trim()))) {
    return false;
  }
  const failures = Array.isArray(redGate?.failures) ? redGate.failures : [];
  if (failures.length) {
    const linkedFiles = taskLinkedTestFiles(Array.isArray(phaseTasks) ? phaseTasks : []).map(normalizePath).filter(Boolean);
    const taskTouchedFiles = [];
    if (factsByTask && typeof factsByTask === "object") {
      for (const facts of Object.values(factsByTask)) {
        if (Array.isArray(facts?.files)) {
          for (const f of facts.files) {
            const norm = normalizePath(f);
            if (norm) taskTouchedFiles.push(norm);
          }
        }
      }
    }
    const knownTaskFiles = [...new Set([...linkedFiles, ...taskTouchedFiles])];
    if (knownTaskFiles.length && failures.some((f) => pathMatchesAny(f?.file, knownTaskFiles))) {
      return false;
    }
  }
  return true;
}

// Deterministic signature of a red gate's NEW failures (file+title / non-test
// command) so we can detect when the exact same failures return after a fix run.
export function gateFailureSignature({ redGate = null, gate = null } = {}) {
  const allCommands = (Array.isArray(redGate?.failedCommands) && redGate.failedCommands.length
    ? redGate.failedCommands
    : (gate?.command ? [gate.command] : []))
    .map((c) => String(c || "").trim())
    .filter(Boolean);
  const nonTestCommands = [...new Set(allCommands.filter((c) => classifyGateCommandKind(c) !== "test"))].sort();
  const failures = Array.isArray(redGate?.failures) && redGate.failures.length
    ? [...new Set(redGate.failures.flatMap((f) => {
        const file = normalizePath(f?.file);
        const titles = Array.isArray(f?.titles) && f.titles.length
          ? f.titles.map((t) => String(t || "").trim()).filter(Boolean)
          : (Array.isArray(f?.testTitles) && f.testTitles.length
            ? f.testTitles.map((t) => String(t || "").trim()).filter(Boolean)
            : (f?.title ? [String(f.title).trim()] : [String(f?.firstCheck || "").trim()]));
        return titles.map((t) => `${file}|${t}`);
      }))].sort()
    : [];
  const fallbackCommands = failures.length === 0 && nonTestCommands.length === 0
    ? [...new Set(allCommands)].sort()
    : [];
  return JSON.stringify({ nonTestCommands, failures, fallbackCommands });
}
