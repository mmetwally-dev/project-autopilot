// Backlog #4: resume an interrupted phase gate instead of re-running the whole
// suite. Persists per-command results as each gate command finishes and, for
// vitest/jest test commands, extracts per-file pass/fail results from the log
// keyed by (phase delta digest + gate commands/config digest). On resume after
// an interruption (no gate_result recorded for that start), skips commands that
// already finished OK and runs only the non-passed test files for an
// unfinished/failed test command, merging everything into one gate result.
// Any change of digest/commands, missing/corrupt record, unknown runner, or
// missing {files} support fails closed to a full run.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { atomicWriteFileSync } from "./atomic-state-write.mjs";
import { parseVitestGateLog } from "./gate-log-parser.mjs";
import { SAFE_FILE_PATH_RE, timeoutRerunTemplate } from "./gate-timeout-rerun.mjs";

export const GATE_RESUME_VERSION = 1;

const OPTION_VAL = String.raw`(?:"(?:[^"\\\x60$]|\\.)*"|'[^']*'|[^\s;|&><$\x60\\'"(){}\n\r]+)`;
const SPACE_VAL = String.raw`(?:"(?:[^"\\\x60$]|\\.)*"|'[^']*'|(?!-)[^\s;|&><$\x60\\'"(){}\n\r]+)`;
const VITEST_RUN_RE = new RegExp(
  String.raw`^\s*((?:(?:npx|pnpm\s+exec|yarn|bunx)\s+)?(?:\.\/node_modules\/\.bin\/)?)vitest\s+run((?:\s+(?:--[\w.-]+|-[A-Za-z])(?:=${OPTION_VAL}|\s+${SPACE_VAL})?)*)\s*$`
);
const JEST_RUN_RE = new RegExp(
  String.raw`^\s*((?:(?:npx|pnpm\s+exec|yarn|bunx)\s+)?(?:\.\/node_modules\/\.bin\/)?)jest((?:\s+(?:--[\w-]+|-[A-Za-z])(?:=${OPTION_VAL}|\s+${SPACE_VAL})?)*)\s*$`
);

export function normalizeGateFilePath(file, repoRoot = null) {
  let p = typeof file === "string" ? file.trim() : "";
  if (!p) return "";
  p = p.replace(/\\/g, "/");
  if (repoRoot) {
    const root = String(repoRoot).replace(/\\/g, "/").replace(/\/+$/, "");
    if (root && (p === root || p.startsWith(root + "/"))) {
      p = p.slice(root.length).replace(/^\/+/, "");
    }
  }
  p = p.replace(/^\.\/+/, "");
  return p;
}

const VITEST_RELATED_RE = new RegExp(
  String.raw`^\s*((?:(?:npx|pnpm\s+exec|yarn|bunx)\s+)?(?:\.\/node_modules\/\.bin\/)?)vitest\s+related((?:\s+${OPTION_VAL})+)\s*$`
);
// Flags that take a separate value; every other flag must be a known boolean.
const VITEST_RELATED_VALUE_FLAGS = new Set([
  "--exclude", "--config", "-c", "--root", "-r", "--dir", "--project", "--pool", "--environment",
  "--mode", "--maxWorkers", "--testTimeout", "--hookTimeout", "--retry", "--shard", "--reporter",
  "--outputFile", "--outputFile.json", "--testNamePattern", "-t",
]);
const VITEST_RELATED_BOOL_FLAGS = new Set([
  "--run", "--passWithNoTests", "--no-file-parallelism", "--isolate", "--no-isolate", "--globals", "--silent",
]);
const RELATED_LIST_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "vitest-related-list.mjs");

// Split `vitest related [flags] <source files>` into flags and related sources.
// Returns null for anything not fully understood (fail closed to a full run).
function parseVitestRelated(cmd) {
  const m = cmd.match(VITEST_RELATED_RE);
  if (!m) return null;
  const tokens = m[2].match(new RegExp(OPTION_VAL, "g")) || [];
  const flags = [];
  const sources = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.startsWith("-")) { sources.push(t); continue; }
    const name = t.split("=")[0];
    if (t.includes("=")) {
      if (!VITEST_RELATED_VALUE_FLAGS.has(name)) return null;
      flags.push(t);
    } else if (VITEST_RELATED_VALUE_FLAGS.has(name)) {
      if (i + 1 >= tokens.length) return null;
      flags.push(t, tokens[++i]);
    } else if (VITEST_RELATED_BOOL_FLAGS.has(name)) {
      flags.push(t);
    } else return null;
  }
  if (!sources.length) return null;
  return { prefix: m[1] || "", flags, sources };
}

function stripVitestRunOnlyFlags(flagsStr) {
  if (!flagsStr) return "";
  return flagsStr
    .replace(/\s+--reporter(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|(?!-)\S+))/g, "")
    .replace(/\s+--outputFile(?:\.[\w-]+)?(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|(?!-)\S+))/g, "")
    .replace(/\s+--coverage(?:\b|=(?:"[^"]*"|'[^']*'|\S+))/g, "")
    .replace(/\s+--bail(?:=(?:"[^"]*"|'[^']*'|\S+)|\s+(?:"[^"]*"|'[^']*'|(?!-)\S+))?/g, "")
    .replace(/\s+--watch(?:\b|=(?:"[^"]*"|'[^']*'|\S+))/g, "")
    .replace(/\s+--no-file-parallelism\b/g, "")
    .trim();
}

// Identify a supported vitest or jest runner and derive both its `{files}`
// rerun template and a test-file listing command. Returns null for unknown
// runners, shell pipelines/chains, or missing `{files}` support so callers
// fail closed to a full run.
export function deriveTestResumeRunner(command, configuredTimeoutRerun = null) {
  // List the related graph, then preserve the command and exclude passed files.
  if (configuredTimeoutRerun == null && typeof command === "string") {
    const rel = parseVitestRelated(command);
    if (rel) {
      const listFlags = stripVitestRunOnlyFlags(` ${rel.flags.join(" ")}`);
      const listArgs = [listFlags, "--exclude", '"**/.autopilot/**"', ...rel.sources].filter(Boolean).join(" ");
      return {
        runner: "vitest",
        related: true,
        listCommand: `node "${RELATED_LIST_SCRIPT}" ${listArgs}`,
        // Building the related module graph is slow on large repos.
        listTimeoutMs: 300000,
        template: `${command.trim()} {files}`,
      };
    }
  }
  if (typeof command === "string" && /\bvitest\s+related\b/.test(command)) return null;
  const tryBase = (cmd) => {
    if (typeof cmd !== "string" || !cmd.trim()) return null;
    const vm = cmd.match(VITEST_RUN_RE);
    if (vm) {
      const prefix = vm[1] || "";
      const flags = stripVitestRunOnlyFlags(vm[2] || "");
      const listCommand = `${prefix}vitest list --filesOnly${flags ? " " + flags : ""}`.trim();
      return { runner: "vitest", listCommand };
    }
    const jm = cmd.match(JEST_RUN_RE);
    if (jm) {
      const prefix = jm[1] || "";
      const flags = (jm[2] || "").trim();
      const listCommand = `${prefix}jest${flags ? " " + flags : ""} --listTests`.trim();
      return { runner: "jest", listCommand };
    }
    return null;
  };

  let template = timeoutRerunTemplate(command, configuredTimeoutRerun);
  if (!template && configuredTimeoutRerun == null && typeof command === "string" && VITEST_RUN_RE.test(command)) {
    template = `${command.trim()} {files}`;
  }
  if (!template && configuredTimeoutRerun == null && typeof command === "string" && JEST_RUN_RE.test(command)) {
    template = `${command.trim()} {files}`;
  }
  if (!template || !template.includes("{files}")) return null;

  // Prefer deriving the list command from the direct command, falling back to
  // the configured template (with `{files}` stripped) when command is a wrapper
  // like `npm test` paired with an explicit vitest/jest `timeout_rerun_command`.
  const direct = tryBase(command);
  if (direct) return { ...direct, template };
  const fromTemplate = tryBase(template.replaceAll("{files}", "").replace(/\s+/g, " ").trim());
  if (fromTemplate) return { ...fromTemplate, template };
  return null;
}

function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

// Parse per-file passing/failing results from a vitest or jest log, preserving
// each passing file's original log line and per-file test count so the merged
// log retains full counts and green-file evidence.
export function parseTestFileOutcomes(logText, repoRoot = null) {
  const parsed = parseVitestGateLog(logText);
  if (!parsed) return { passedFiles: [], failedFiles: [], passedDetails: {} };

  const clean = stripAnsi(logText);
  const detailsByFile = {};
  let stopCounting = false;

  for (const raw of clean.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    if (/Failed Tests/i.test(raw)) {
      stopCounting = true;
      continue;
    }
    if (stopCounting) continue;
    if (/^[ ]{2,}|\t/.test(raw)) continue;

    const vm = raw.match(/^[ ]?([✓✔])\s+(?:\|([^|]+)\|\s+|(\S+)\s+)?(\S+)\s+\((\d+)\s+test/i);
    if (vm) {
      const file = normalizeGateFilePath(vm[4], repoRoot);
      const tests = Number(vm[5]);
      if (file) {
        if (!detailsByFile[file]) {
          detailsByFile[file] = { file, tests: Number.isFinite(tests) ? tests : 0, lines: [raw] };
        } else {
          detailsByFile[file].tests += Number.isFinite(tests) ? tests : 0;
          detailsByFile[file].lines.push(raw);
        }
      }
      continue;
    }

    if (raw.includes(" > ")) continue;
    const jm = raw.match(/^[ ]?PASS\s+(?:\|[^|]+\|\s+)?(\S+)(.*)$/);
    if (jm) {
      let tok = jm[1];
      const rest = jm[2] || "";
      if (!tok.includes("/") && !/\.(?:test|spec)\.[^.\s/]+$/i.test(tok)) {
        const next = rest.match(/^\s+(\S+)/);
        if (next) tok = next[1];
      }
      const file = normalizeGateFilePath(tok, repoRoot);
      if (file) {
        const tm = rest.match(/\((\d+)\s+test/i);
        const tests = tm ? Number(tm[1]) : 0;
        if (!detailsByFile[file]) {
          detailsByFile[file] = { file, tests: Number.isFinite(tests) ? tests : 0, lines: [raw] };
        } else {
          detailsByFile[file].tests += Number.isFinite(tests) ? tests : 0;
          detailsByFile[file].lines.push(raw);
        }
      }
    }
  }

  const failedSet = new Set(
    (parsed.failedFiles || []).map((f) => normalizeGateFilePath(f, repoRoot)).filter(Boolean)
  );
  const passedFiles = [];
  const passedSeen = new Set();
  for (const rawFile of parsed.passedFiles || []) {
    const file = normalizeGateFilePath(rawFile, repoRoot);
    if (!file || failedSet.has(file) || passedSeen.has(file)) continue;
    passedSeen.add(file);
    passedFiles.push(file);
    if (!detailsByFile[file]) {
      detailsByFile[file] = { file, tests: 0, lines: [` ✓ ${file} (0 tests)`] };
    }
  }
  for (const f of failedSet) delete detailsByFile[f];

  return {
    passedFiles,
    failedFiles: [...failedSet],
    passedDetails: detailsByFile,
  };
}

// Parse output from `vitest list --filesOnly` or `jest --listTests` into
// deduplicated repo-relative test file paths.
export function parseListedTestFiles(output, repoRoot = null, { preserveDuplicates = false } = {}) {
  const clean = stripAnsi(output);
  const files = [];
  const seen = new Set();
  for (const raw of clean.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    // Ignore obvious runner banner/info lines that cannot be file paths.
    if (/^(?:RUN|RERUN|DEV|WARN|INFO|Testing|Determining|Listening)\b/i.test(trimmed)) continue;
    if (trimmed.includes(" > ")) continue;
    // Strip a leading vitest project label such as "[node] " or "[sequential] ".
    const withoutLabel = trimmed.replace(/^\[[^\]]+\]\s+/, "");
    const norm = normalizeGateFilePath(withoutLabel, repoRoot);
    if (!norm || (!preserveDuplicates && seen.has(norm))) continue;
    if (!norm.includes("/") && !/\.(?:test|spec)\.[^.\s/]+$/i.test(norm)) continue;
    seen.add(norm);
    files.push(norm);
  }
  return files;
}

export function loadGateResumeRecord(resumeFile, expectedKey, expectedCommands) {
  if (!resumeFile || typeof resumeFile !== "string") return null;
  if (!expectedKey || typeof expectedKey !== "string") return null;
  if (!Array.isArray(expectedCommands) || !expectedCommands.length) return null;
  let raw;
  try {
    if (!fs.existsSync(resumeFile)) return null;
    raw = fs.readFileSync(resumeFile, "utf8");
  } catch {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.version !== GATE_RESUME_VERSION) return null;
  if (parsed.completed !== false) return null;
  if (parsed.key !== expectedKey) return null;
  if (!Array.isArray(parsed.commands) || parsed.commands.length !== expectedCommands.length) return null;
  for (let i = 0; i < expectedCommands.length; i++) {
    if (parsed.commands[i] !== expectedCommands[i]) return null;
  }
  if (!parsed.commandResults || typeof parsed.commandResults !== "object" || Array.isArray(parsed.commandResults)) {
    return null;
  }
  return parsed;
}

export function createGateResumeRecord(key, commands) {
  return {
    version: GATE_RESUME_VERSION,
    key,
    commands: [...commands],
    startedAt: new Date().toISOString(),
    completed: false,
    commandResults: {},
    activeCommand: null,
  };
}

export function saveGateResumeRecord(resumeFile, record) {
  if (!resumeFile || !record) return;
  try {
    fs.mkdirSync(path.dirname(resumeFile), { recursive: true });
    atomicWriteFileSync(resumeFile, JSON.stringify(record, null, 2));
  } catch {
    // Best-effort: never break gate execution if resume persistence fails.
  }
}

export function clearGateResumeRecord(resumeFile) {
  if (!resumeFile) return;
  try {
    fs.rmSync(resumeFile, { force: true });
  } catch {
    // Best-effort.
  }
}

// Extract previously passed test files (excluding any failed files) for a
// specific command index from an interrupted resume record, combining any
// saved commandResults entry, priorPassedDetails from an earlier resumed
// attempt, and the activeCommand log file if the interruption happened mid-run.
export function collectPriorPassedForCommand(record, cmdIndex, command, repoRoot = null) {
  if (!record || typeof record !== "object") return { passedDetails: {}, failedFiles: [] };
  const passedDetails = {};
  const failedSet = new Set();

  const mergeEntry = (entry) => {
    if (!entry || typeof entry !== "object") return;
    if (entry.passedDetails && typeof entry.passedDetails === "object") {
      for (const [f, info] of Object.entries(entry.passedDetails)) {
        const norm = normalizeGateFilePath(f, repoRoot);
        if (!norm || !info || typeof info !== "object") continue;
        passedDetails[norm] = {
          file: norm,
          tests: Number.isFinite(info.tests) ? info.tests : 0,
          lines: Array.isArray(info.lines) && info.lines.length ? info.lines.filter((l) => typeof l === "string") : [` ✓ ${norm} (0 tests)`],
        };
      }
    } else if (Array.isArray(entry.passedFiles)) {
      for (const f of entry.passedFiles) {
        const norm = normalizeGateFilePath(f, repoRoot);
        if (norm && !passedDetails[norm]) {
          passedDetails[norm] = { file: norm, tests: 0, lines: [` ✓ ${norm} (0 tests)`] };
        }
      }
    }
    const knownFailures = [...(Array.isArray(entry.failedFiles) ? entry.failedFiles : []), ...(Array.isArray(entry.inventory?.failures) ? entry.inventory.failures.map(f => f?.file) : [])];
    if (knownFailures.length) {
      for (const f of knownFailures) {
        const norm = normalizeGateFilePath(f, repoRoot);
        if (norm) failedSet.add(norm);
      }
    }
  };

  const saved = record.commandResults?.[String(cmdIndex)];
  if (saved && saved.command === command) {
    mergeEntry(saved);
  }

  const active = record.activeCommand;
  if (active && active.index === cmdIndex && active.command === command) {
    if (Array.isArray(active.priorFailedFiles)) mergeEntry({ failedFiles: active.priorFailedFiles });
    if (active.priorPassedDetails && typeof active.priorPassedDetails === "object") {
      mergeEntry({ passedDetails: active.priorPassedDetails });
    }
    if (typeof active.logFile === "string" && active.logFile) {
      try {
        if (fs.existsSync(active.logFile)) {
          const text = fs.readFileSync(active.logFile, "utf8");
          const fromLog = parseTestFileOutcomes(text, repoRoot);
          mergeEntry(fromLog);
        }
      } catch {
        // Unreadable active log -> fail closed (ignore).
      }
    }
  }

  // Never reuse a failed file as passed.
  for (const f of failedSet) delete passedDetails[f];

  return { passedDetails, failedFiles: [...failedSet] };
}

// Build a partial-file resume plan for an unfinished/failed test command,
// returning `{ plan, reason }` so callers can log why resume fell back.
export function buildPartialTestResumePlanWithReason({
  command,
  configuredTimeoutRerun = null,
  priorPassedDetails = {},
  allTestFiles = [],
  repoRoot = null,
  templateTransform = null,
}) {
  const runnerInfo = deriveTestResumeRunner(command, configuredTimeoutRerun);
  if (runnerInfo && typeof templateTransform === "function") {
    runnerInfo.template = templateTransform(runnerInfo.template);
  }
  if (!runnerInfo) {
    return { plan: null, reason: "unsupported test runner or missing {files} template" };
  }

  const normalizedAll = [];
  const seenAll = new Set();
  for (const f of allTestFiles) {
    const norm = normalizeGateFilePath(f, repoRoot);
    if (!norm) continue;
    if (seenAll.has(norm)) {
      if (runnerInfo.related) return { plan: null, reason: "duplicate related test path across projects" };
      continue;
    }
    if (!SAFE_FILE_PATH_RE.test(norm)) {
      return { plan: null, reason: `unsafe test file path: ${norm}` };
    }
    seenAll.add(norm);
    normalizedAll.push(norm);
  }
  if (!normalizedAll.length) {
    return { plan: null, reason: "no test files listed" };
  }
  if (runnerInfo.related && Object.keys(priorPassedDetails).some((file) => !seenAll.has(normalizeGateFilePath(file, repoRoot)))) {
    return { plan: null, reason: "prior passed files do not match related selection" };
  }

  const skippedDetails = {};
  const skippedFiles = [];
  const remainingFiles = [];
  for (const file of normalizedAll) {
    if (Object.prototype.hasOwnProperty.call(priorPassedDetails, file)) {
      skippedFiles.push(file);
      skippedDetails[file] = priorPassedDetails[file];
    } else {
      remainingFiles.push(file);
    }
  }

  // Need at least one file to skip AND at least one file to run; if 0 skipped
  // or 0 remaining (unfinished command with nothing left to run), fall back to
  // a full run.
  if (!skippedFiles.length) {
    return { plan: null, reason: "no listed files matched prior passed files" };
  }
  if (!remainingFiles.length) {
    return { plan: null, reason: "all listed files already passed" };
  }

  if (runnerInfo.related && skippedFiles.some((file) => /[*?\[\]{}()!+@\\]/.test(file))) {
    return { plan: null, reason: "related exclude contains glob characters" };
  }
  const quotedFiles = (runnerInfo.related ? skippedFiles : remainingFiles)
    .map((file) => `"${file.startsWith("-") ? `./${file}` : file}"`)
    .map((file) => runnerInfo.related ? `--exclude ${file}` : file).join(" ");
  const resumedCommand = runnerInfo.template.replaceAll("{files}", quotedFiles);
  if (runnerInfo.related && Buffer.byteLength(resumedCommand, "utf8") > 7000) {
    return { plan: null, reason: "related resume command too long" };
  }

  return {
    plan: {
      runner: runnerInfo.runner,
      template: runnerInfo.template,
      resumedCommand,
      allFiles: normalizedAll,
      skippedFiles,
      skippedDetails,
      remainingFiles,
    },
    reason: null,
  };
}

// Build a partial-file resume plan for an unfinished/failed test command.
// Returns null if the runner is unknown, has no `{files}` support, listing
// fails, no files can be skipped, or all files were already passed (fail-closed
// for an unfinished command).
export function buildPartialTestResumePlan(opts) {
  return buildPartialTestResumePlanWithReason(opts).plan;
}

// Merge previously passed test files with the resumed run's log into one
// unified log whose Vitest/Jest file lines and summary counts cover the whole
// suite.
export function mergeResumedTestLog(resumedLogText, skippedDetails) {
  const skippedEntries = Object.values(skippedDetails || {});
  const skippedFileCount = skippedEntries.length;
  const skippedTestCount = skippedEntries.reduce((sum, d) => sum + (Number(d?.tests) || 0), 0);
  const skippedLines = skippedEntries.flatMap((d) => (Array.isArray(d?.lines) ? d.lines : []));

  const cleanResumed = stripAnsi(resumedLogText || "");
  const parsed = parseVitestGateLog(cleanResumed);

  const resumedFiles = parsed?.summary?.files
    ? {
        passed: Number(parsed.summary.files.passed) || 0,
        failed: Number(parsed.summary.files.failed) || 0,
        skipped: Number(parsed.summary.files.skipped) || 0,
        total: Number(parsed.summary.files.total) || 0,
      }
    : parsed
      ? {
          passed: Number(parsed.passed) || 0,
          failed: Number(parsed.failed) || 0,
          skipped: Number(parsed.skipped) || 0,
          total: Number(parsed.done) || 0,
        }
      : { passed: 0, failed: 0, skipped: 0, total: 0 };

  const resumedTests = parsed?.summary?.tests
    ? {
        passed: Number(parsed.summary.tests.passed) || 0,
        failed: Number(parsed.summary.tests.failed) || 0,
        skipped: Number(parsed.summary.tests.skipped) || 0,
        total: Number(parsed.summary.tests.total) || 0,
      }
    : null;

  const mergedFiles = {
    passed: resumedFiles.passed + skippedFileCount,
    failed: resumedFiles.failed,
    skipped: resumedFiles.skipped,
    total: resumedFiles.total + skippedFileCount,
  };
  const mergedTests = resumedTests
    ? {
        passed: resumedTests.passed + skippedTestCount,
        failed: resumedTests.failed,
        skipped: resumedTests.skipped,
        total: resumedTests.total + skippedTestCount,
      }
    : (skippedTestCount > 0
        ? { passed: skippedTestCount, failed: 0, skipped: 0, total: skippedTestCount }
        : null);

  // Strip the partial summary lines from the resumed output so the merged
  // summary lines at the bottom are the sole authoritative summary.
  const bodyLines = cleanResumed
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:Test Files|Tests)\s+\d+\s+(?:passed|failed|skipped)/i.test(line));

  const out = [
    `# Gate resumed: reused ${skippedFileCount} previously passed test file(s)`,
    ...skippedLines,
    ...bodyLines,
    `Test Files  ${mergedFiles.failed} failed | ${mergedFiles.passed} passed | ${mergedFiles.skipped} skipped (${mergedFiles.total})`,
  ];
  if (mergedTests) {
    out.push(
      `Tests  ${mergedTests.failed} failed | ${mergedTests.passed} passed | ${mergedTests.skipped} skipped (${mergedTests.total})`
    );
  }
  const text = out.join("\n") + "\n";
  const tail = text.split("\n").filter((l) => l.length > 0).slice(-80).join("\n");
  return { text, tail, files: mergedFiles, tests: mergedTests };
}

export function formatGateResumeLogLine({ skippedCommands = [], partialCommands = [] }) {
  const parts = [];
  if (skippedCommands.length) {
    parts.push(`skipped ${skippedCommands.length} passed command(s): ${skippedCommands.join(", ")}`);
  }
  for (const pc of partialCommands) {
    const preview = pc.skippedFiles.length <= 5
      ? pc.skippedFiles.join(", ")
      : `${pc.skippedFiles.slice(0, 5).join(", ")} (+${pc.skippedFiles.length - 5} more)`;
    parts.push(`skipped ${pc.skippedFiles.length}/${pc.totalFiles} passed test file(s) for "${pc.command}" (${preview}); running ${pc.remainingFiles.length} remaining`);
  }
  if (!parts.length) return null;
  return `[gate] resumed interrupted gate: ${parts.join("; ")}`;
}
