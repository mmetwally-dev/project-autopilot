import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { extractNoteSections, noteNextSection } from "./per-task-budget.mjs";
import { commandText, commandOutput, commandSucceeded } from "./adapter-drivers.mjs";

export const GENERIC_SOURCE_STEMS = new Set([
  "route",
  "page",
  "layout",
  "index",
  "middleware",
  "types",
  "utils",
  "helpers",
  "constants",
  "schema",
  "actions",
  "mod",
  "main",
  "config",
]);

const TEST_DIR_RE = /(?:^|\/)(?:__tests__|tests?|spec)\//i;
const TEST_SUFFIX_RE = /\.(?:test|spec)\.[^./]+$/i;
const TEST_PREFIX_RE = /(?:^|\/)test[-_][^/]+\.[^./]+$/i;
const TEST_UNDERSCORE_RE = /_test\.[^./]+$/i;

function normalizeRelPath(p) {
  return String(p || "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

export function isTestFilePath(filePath) {
  const norm = normalizeRelPath(filePath);
  if (!norm) return false;
  return (
    TEST_DIR_RE.test(norm) ||
    TEST_SUFFIX_RE.test(norm) ||
    TEST_PREFIX_RE.test(norm) ||
    TEST_UNDERSCORE_RE.test(norm)
  );
}

export function testSubjectBasename(testPath) {
  const norm = normalizeRelPath(testPath);
  if (!norm) return "";
  const ext = path.posix.extname(norm);
  let stem = path.posix.basename(norm, ext);
  stem = stem.replace(/^test[-_]/i, "");
  stem = stem.replace(/(?:[._-](?:test|spec))$/i, "");
  return stem;
}

export function listRepoTestFiles(repo) {
  if (!repo) return [];
  try {
    const r = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
      cwd: repo,
      encoding: "utf8",
      shell: false,
    });
    if (r.status === 0 && typeof r.stdout === "string") {
      return r.stdout
        .split(/\r?\n/)
        .map(normalizeRelPath)
        .filter((f) => f && isTestFilePath(f) && fs.existsSync(path.join(repo, f)));
    }
  } catch { /* fallback to fs walk */ }

  const out = [];
  const skipDirs = new Set([".git", "node_modules", ".autopilot"]);
  function walk(dir, relPrefix) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (skipDirs.has(entry.name)) continue;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile() && isTestFilePath(rel)) out.push(rel);
    }
  }
  walk(repo, "");
  return out;
}

export function resolveChangedTestFiles({ repo = null, changedFiles = [], repoFiles = null } = {}) {
  const changed = Array.from(
    new Set((Array.isArray(changedFiles) ? changedFiles : []).map(normalizeRelPath).filter(Boolean))
  );
  if (!changed.length) return [];

  const fileExists = (rel) => {
    if (Array.isArray(repoFiles)) return repoFiles.map(normalizeRelPath).includes(rel);
    if (!repo) return true;
    return fs.existsSync(path.join(repo, rel));
  };

  const result = new Set();
  const changedSources = [];

  for (const rel of changed) {
    if (isTestFilePath(rel)) {
      if (fileExists(rel)) result.add(rel);
    } else {
      const stem = path.posix.basename(rel, path.posix.extname(rel));
      if (stem) {
        changedSources.push({
          stem,
          dir: path.posix.dirname(rel),
          generic: GENERIC_SOURCE_STEMS.has(stem.toLowerCase()),
        });
      }
    }
  }

  if (changedSources.length > 0) {
    const candidates = Array.isArray(repoFiles)
      ? repoFiles.map(normalizeRelPath).filter(isTestFilePath)
      : (repo ? listRepoTestFiles(repo) : []);
    for (const testRel of candidates) {
      const subject = testSubjectBasename(testRel);
      if (!subject) continue;
      const testDir = path.posix.dirname(testRel);
      const matched = changedSources.some((src) => {
        const directTestsDir = src.dir === "." ? "__tests__" : `${src.dir}/__tests__`;
        const inSameOrDirectTests = testDir === src.dir || testDir === directTestsDir;
        if (subject === src.stem && inSameOrDirectTests) return true;
        if (!src.generic && (subject === src.stem || subject.startsWith(`${src.stem}.`))) {
          return true;
        }
        return false;
      });
      if (matched) {
        result.add(testRel);
      }
    }
  }

  return Array.from(result).sort();
}

function shellQuoteIfNeeded(arg) {
  if (/^[A-Za-z0-9_./:-]+$/.test(arg)) return arg;
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

export function expandPrecheckCommand(command, { changedTests = [] } = {}) {
  const raw = String(command ?? "");
  if (!raw.includes("{changed_tests}")) {
    return { skip: false, command: raw };
  }
  if (!Array.isArray(changedTests) || changedTests.length === 0) {
    return { skip: true, command: raw };
  }
  const joined = changedTests.map(shellQuoteIfNeeded).join(" ");
  return {
    skip: false,
    command: raw.split("{changed_tests}").join(joined),
  };
}

export function trimPrecheckOutput(text, maxChars = 4000) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed || trimmed.length <= maxChars) return trimmed;
  return `... (truncated)\n${trimmed.slice(-maxChars)}`;
}

const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const TSC_LINE_RE = /^\s*([^\s].*?)\((\d+),(\d+)\):\s*(?:error|warning)\s+TS\d+\b/i;
const ESLINT_DIAG_RE = /^\s+\d+:\d+\s+(?:error|warning)\b/i;
const ESLINT_HEADER_RE = /^([^\s].*\.[A-Za-z0-9]{1,10})\s*$/;
const GENERIC_LOC_RE = /^\s*([^\s:]+?\.[A-Za-z0-9]{1,10}):(\d+):(\d+)(?::|\s|-|$)/;
const NPM_AT_LOCATION_RE = /\bat\s+location:\s*([^\r\n]+)/gi;

function extractNpmLocationDir(rawOutput, repo) {
  if (!repo || !rawOutput) return null;
  const repoRoot = path.resolve(repo);
  let found = null;
  let match;
  NPM_AT_LOCATION_RE.lastIndex = 0;
  while ((match = NPM_AT_LOCATION_RE.exec(rawOutput)) !== null) {
    const candidate = String(match[1] ?? "").trim();
    if (!candidate) continue;
    if (!path.isAbsolute(candidate) && !/^[A-Za-z]:[\\/]/.test(candidate)) continue;
    const resolved = path.resolve(candidate);
    const rel = path.relative(repoRoot, resolved).replace(/\\/g, "/");
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      found = resolved;
    }
  }
  return found;
}

function expandWorkspacePattern(repoRoot, pattern) {
  const clean = String(pattern ?? "").replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "").trim();
  if (!clean || clean.startsWith("!")) return [];
  const segments = clean.split("/").filter(Boolean);
  let dirs = [repoRoot];
  for (const seg of segments) {
    const next = [];
    for (const base of dirs) {
      if (seg === "*") {
        let entries;
        try { entries = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          if (!entry.isDirectory()) continue;
          if (entry.name === "node_modules" || entry.name === ".git") continue;
          next.push(path.join(base, entry.name));
        }
      } else {
        const target = path.join(base, seg);
        try {
          if (fs.existsSync(target) && fs.statSync(target).isDirectory()) next.push(target);
        } catch {}
      }
    }
    dirs = next;
    if (!dirs.length) break;
  }
  return dirs
    .map((d) => path.relative(repoRoot, d).replace(/\\/g, "/"))
    .filter((rel) => rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

function listWorkspaceDirs(repo) {
  if (!repo) return [];
  const repoRoot = path.resolve(repo);
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  } catch {
    return [];
  }
  const rawWs = Array.isArray(pkg?.workspaces)
    ? pkg.workspaces
    : (Array.isArray(pkg?.workspaces?.packages) ? pkg.workspaces.packages : []);
  if (!rawWs.length) return [];
  const seen = new Set();
  for (const pattern of rawWs) {
    if (typeof pattern !== "string") continue;
    for (const rel of expandWorkspacePattern(repoRoot, pattern)) {
      seen.add(rel);
    }
  }
  return Array.from(seen).sort();
}

export function normalizePrecheckFilePath(rawPath, repo = null, opts = null) {
  let text = String(rawPath ?? "").replace(ANSI_ESCAPE_RE, "").trim();
  if (!text) return "";
  if (/^https?:\/\//i.test(text)) return "";
  text = text.replace(/\\/g, "/");
  const isAbs = path.isAbsolute(text) || /^[A-Za-z]:\//.test(text);
  if (isAbs) {
    if (repo) {
      const rel = path.relative(repo, text).replace(/\\/g, "/");
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        text = rel;
      }
    }
    text = text.replace(/^\.\/+/, "").replace(/^\/+/, "").trim();
    if (!text || text.startsWith("node_modules/") || text.includes("/node_modules/")) return "";
    return text;
  }

  text = text.replace(/^\.\/+/, "").replace(/^\/+/, "").trim();
  if (!text || text.startsWith("node_modules/") || text.includes("/node_modules/")) return "";

  if (repo) {
    const repoRoot = path.resolve(repo);
    const locationDir = opts?.locationDir ?? null;
    if (locationDir) {
      const candidate = path.resolve(locationDir, text);
      const rel = path.relative(repoRoot, candidate).replace(/\\/g, "/");
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        try {
          if (fs.existsSync(candidate)) {
            if (rel.startsWith("node_modules/") || rel.includes("/node_modules/")) return "";
            return rel;
          }
        } catch {}
      }
    }

    let existsAtRoot = false;
    try {
      existsAtRoot = fs.existsSync(path.join(repoRoot, text));
    } catch {}
    if (!existsAtRoot) {
      const workspaceDirs = Array.isArray(opts?.workspaceDirs)
        ? opts.workspaceDirs
        : (typeof opts?.getWorkspaceDirs === "function" ? opts.getWorkspaceDirs() : listWorkspaceDirs(repoRoot));
      const matches = [];
      for (const ws of workspaceDirs) {
        const candidate = path.join(repoRoot, ws, text);
        try {
          if (fs.existsSync(candidate)) {
            matches.push(`${ws}/${text}`);
          }
        } catch {}
      }
      if (matches.length === 1) {
        return matches[0];
      }
    }
  }

  return text;
}

export function parsePrecheckFailureFindings({ command = "", output = "", repo = null, maxLinesPerFile = 40 } = {}) {
  const cmd = String(command ?? "").trim();
  const rawOutput = String(output ?? "").replace(ANSI_ESCAPE_RE, "");
  const trimmedOutput = rawOutput.trim();
  const fallback = [trimmedOutput ? `Pre-check failed (${cmd}):\n${trimmedOutput}` : `Pre-check failed: ${cmd}`];
  if (!trimmedOutput) return fallback;

  const locationDir = extractNpmLocationDir(rawOutput, repo);
  let cachedWorkspaceDirs = null;
  const normOpts = {
    locationDir,
    getWorkspaceDirs: () => {
      if (cachedWorkspaceDirs === null) cachedWorkspaceDirs = listWorkspaceDirs(repo);
      return cachedWorkspaceDirs;
    },
  };

  const lines = rawOutput.split(/\r?\n/);
  const byFile = new Map();
  const errorCounts = new Map();
  const addLine = (file, line, isError = false) => {
    if (!file) return;
    let bucket = byFile.get(file);
    if (!bucket) {
      bucket = [];
      byFile.set(file, bucket);
    }
    bucket.push(line);
    if (isError) {
      errorCounts.set(file, (errorCounts.get(file) || 0) + 1);
    }
  };

  let currentFile = null;
  let currentKind = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      currentFile = null;
      currentKind = null;
      continue;
    }

    // 1. TypeScript: path(line,col): error TS...
    const tscMatch = TSC_LINE_RE.exec(line);
    if (tscMatch) {
      const file = normalizePrecheckFilePath(tscMatch[1], repo, normOpts);
      if (file) {
        currentFile = file;
        currentKind = "tsc";
        addLine(file, line, true);
        continue;
      }
    }

    // 2. ESLint: non-indented file path header followed by indented `line:col error/warning ...`
    if (!/^\s/.test(line)) {
      const eslintHeaderMatch = ESLINT_HEADER_RE.exec(line);
      if (eslintHeaderMatch && !line.includes("://") && i + 1 < lines.length && ESLINT_DIAG_RE.test(lines[i + 1])) {
        const file = normalizePrecheckFilePath(eslintHeaderMatch[1], repo, normOpts);
        if (file) {
          currentFile = file;
          currentKind = "eslint";
          continue;
        }
      }
    }

    // 3. Generic: path:line:col
    if (!/^\s*at\s+/.test(line)) {
      const genericMatch = GENERIC_LOC_RE.exec(line);
      if (genericMatch) {
        const file = normalizePrecheckFilePath(genericMatch[1], repo, normOpts);
        if (file) {
          currentFile = file;
          currentKind = "generic";
          addLine(file, line, true);
          continue;
        }
      }
    }

    // Indented continuation / diagnostic lines for the active file
    if (currentFile && /^\s+/.test(line)) {
      if (currentKind === "eslint" || currentKind === "tsc" || currentKind === "generic") {
        addLine(currentFile, line, currentKind === "eslint" && ESLINT_DIAG_RE.test(line));
        continue;
      }
    }

    currentFile = null;
    currentKind = null;
  }

  if (byFile.size === 0) return fallback;

  const limit = Number.isInteger(maxLinesPerFile) && maxLinesPerFile >= 2 ? maxLinesPerFile : 40;
  const findings = [];
  for (const [file, fileLines] of byFile.entries()) {
    if (!fileLines.length) continue;
    const capped = fileLines.length > limit
      ? [...fileLines.slice(0, limit - 1), `... (+${fileLines.length - (limit - 1)} more lines)`]
      : fileLines;
    const body = capped.join("\n");
    const problem = `Pre-check ${cmd} failed:\n${body}`;
    findings.push({
      location: file,
      problem,
      text: `${file}: ${problem}`,
      errors: errorCounts.get(file) || fileLines.length,
    });
  }

  return findings.length > 0 ? findings : fallback;
}

const DEFAULT_PRECHECK_TIMEOUT_MS = 15 * 60 * 1000;

const VERIFY_SENTINEL_RE = /^(none|n\/a|-|\(configured gates\))$/i;

export function extractTaskVerifyCommand(task) {
  let candidate = "";
  if (task && typeof task === "object" && typeof task.verify === "string" && task.verify.trim()) {
    candidate = task.verify.trim();
  } else {
    const text = typeof task === "string" ? task : (typeof task?.text === "string" ? task.text : "");
    if (!text) return null;
    const m = /(?:^|[;\n—–-]|\s)verify:\s*(.+?)(?:\s*<!--|\r?\n|$)/im.exec(text);
    if (!m) return null;
    candidate = m[1].trim();
  }
  if (!candidate) return null;
  if (candidate.startsWith("`")) {
    const endTick = candidate.indexOf("`", 1);
    if (endTick > 1) candidate = candidate.slice(1, endTick).trim();
  }
  if (!candidate || VERIFY_SENTINEL_RE.test(candidate)) return null;
  return candidate;
}

const NONE_NEXT_START_RE = /^(?:none|n\/a|nothing(?:\s+(?:left|remaining|else))?|no\s+(?:remaining|further|more)\s+(?:work|edits?|changes?|tasks?))(?:\b|$)/i;
const NONE_NEXT_ONLY_RE = /^(?:none|n\/a|nothing(?:\s+(?:left|remaining|else))?|no\s+(?:remaining|further|more)\s+(?:work|edits?|changes?|tasks?))$/i;
const NEXT_REMAINING_WORK_RE = /\b(?:still\s+need|todo|need(?:s)?\s+to|must\s+(?:fix|edit|update|implement|add)|remaining\s*[:—-]|left\s*:)\b/i;
const NEXT_FILE_LINE_REF_RE = /\b[\w.-]+\.(?:mjs|cjs|js|ts|jsx|tsx|json|md|py|sh|yaml|yml|css|html):\d+/i;

export function handoffNextIsEmptyOrNone(noteText) {
  if (typeof noteText !== "string" || !noteText.trim()) return false;
  if (noteText.toLowerCase().includes("(orchestrator fallback")) return false;
  const hasLineNextHeading = /^\s*#*\s*(?:\d+\.\s*)?Next\b/im.test(noteText);
  const sections = extractNoteSections(noteText);
  const hasInlineNext = Object.prototype.hasOwnProperty.call(sections, "next");
  if (!hasLineNextHeading && !hasInlineNext) return false;
  const rawNext = (hasLineNextHeading ? noteNextSection(noteText) : sections.next).trim();
  const cleaned = rawNext.replace(/^[-•*—–\s]+/, "").replace(/[.!\s]+$/, "").trim();
  if (!cleaned) return true;
  if (!NONE_NEXT_START_RE.test(cleaned)) return false;
  if (NONE_NEXT_ONLY_RE.test(cleaned)) return true;
  if (NEXT_REMAINING_WORK_RE.test(rawNext) || NEXT_FILE_LINE_REF_RE.test(rawNext)) return false;
  return true;
}

function stripHeredocBodies(text) {
  const lines = String(text || "").split(/\r?\n/);
  const out = [];
  let endTag = null;
  for (const line of lines) {
    if (endTag !== null) {
      if (line.trim() === endTag) endTag = null;
      continue;
    }
    out.push(line);
    const m = /<<-?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z_][A-Za-z0-9_]*))/.exec(line);
    if (m) endTag = m[1] || m[2] || m[3];
  }
  return out.join("\n");
}

function normalizeVerifyCommand(str) {
  return String(str || "")
    .replace(/\\(["'])/g, "$1")
    .replace(/['"]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function commandContainsVerify(rawCommand, verifyCommand) {
  const normVerify = normalizeVerifyCommand(verifyCommand);
  if (!normVerify) return false;
  const normCmd = normalizeVerifyCommand(stripHeredocBodies(rawCommand));
  if (!normCmd) return false;
  let from = 0;
  while (from <= normCmd.length - normVerify.length) {
    const idx = normCmd.indexOf(normVerify, from);
    if (idx === -1) return false;
    const end = idx + normVerify.length;
    const leftOk = idx === 0 || /[\s;&|(]/.test(normCmd[idx - 1]);
    const rightOk = end === normCmd.length || /[\s;&|)]/.test(normCmd[end]);
    if (leftOk && rightOk) return true;
    from = idx + 1;
  }
  return false;
}

function outputHasTestFailureSummary(output) {
  const clean = String(output || "").replace(ANSI_ESCAPE_RE, "");
  return /^\s*(?:Test Files|Test Suites|Tests)\b[:\s].*?\b[1-9]\d*\s+failed\b/im.test(clean);
}

export function findAgentVerifyEvidence({ verifyCommand, events } = {}) {
  if (typeof verifyCommand !== "string" || !verifyCommand.trim() || !Array.isArray(events) || events.length === 0) {
    return { found: false, passed: false, exitCode: null, outputTail: "" };
  }
  let lastMatch = null;
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    const item = event.item || event;
    const itemType = String(item?.type || "");
    if (!/command_execution/i.test(itemType)) continue;
    const isCompleted = event.type === "item.completed" || item?.status === "completed" || item?.status === "failed";
    if (!isCompleted) continue;
    const rawCmd = commandText(item);
    if (!commandContainsVerify(rawCmd, verifyCommand)) continue;
    const rawOut = commandOutput(item);
    const exitCode = item?.exit_code != null && Number.isFinite(Number(item.exit_code)) ? Number(item.exit_code) : null;
    const passed = commandSucceeded(event, item) && !outputHasTestFailureSummary(rawOut);
    lastMatch = {
      found: true,
      passed,
      exitCode,
      outputTail: trimPrecheckOutput(rawOut),
    };
  }
  return lastMatch || { found: false, passed: false, exitCode: null, outputTail: "" };
}

function executeTaskVerifyCommand({
  command,
  label,
  trigger,
  source = "orchestrator",
  cwd,
  env,
  shellGuard,
  runCommand,
  excludeFn = (c) => c,
  timeoutMs = DEFAULT_PRECHECK_TIMEOUT_MS,
}) {
  if (typeof runCommand !== "function") {
    throw new Error("evaluateNoChangeTaskVerify requires a runCommand function");
  }
  const p = runCommand(cwd, excludeFn(command), env, shellGuard, {
    label,
    untrusted: true,
    pipe: true,
    timeoutMs,
  });
  const ok = p?.status === 0;
  const parts = [];
  if (p?.stdout) parts.push(String(p.stdout).trimEnd());
  if (p?.stderr) parts.push(String(p.stderr).trimEnd());
  if (p?.error?.message) parts.push(`error: ${p.error.message}`);
  if (p?.signal) parts.push(`signal: ${p.signal}`);
  const rawOut = parts.join("\n").trim() || String(p?.tail || "").trim();
  const output = trimPrecheckOutput(rawOut);
  if (ok) {
    return {
      action: "completed",
      source,
      trigger,
      command,
      exitCode: 0,
      output,
    };
  }
  return {
    action: "continue",
    source,
    reason: "verify_failed",
    trigger,
    command,
    exitCode: p?.status ?? 1,
    output,
    shellBlocked: !!p?.shellBlocked,
    blockReason: p?.shellBlockReason || null,
  };
}

export function evaluateTaskVerifyEvidence({
  task,
  taskLocalCheckStatus = null,
  events = null,
  cwd,
  env,
  shellGuard,
  runCommand,
  excludeFn = (c) => c,
  timeoutMs = DEFAULT_PRECHECK_TIMEOUT_MS,
} = {}) {
  const status = typeof taskLocalCheckStatus === "string" ? taskLocalCheckStatus.trim().toLowerCase() : "";
  if (status === "passed") {
    return { action: "unchanged", reason: "already_passed" };
  }
  if (status === "failed") {
    return { action: "unchanged", reason: "reported_failed" };
  }
  const command = extractTaskVerifyCommand(task);
  if (!command) {
    return { action: "unchanged", reason: "no_verify_command" };
  }
  const evidence = findAgentVerifyEvidence({ verifyCommand: command, events });
  if (evidence.found && evidence.passed) {
    return {
      action: "completed",
      source: "agent_evidence",
      trigger: "verify_evidence",
      command,
      exitCode: 0,
      output: evidence.outputTail,
    };
  }
  return executeTaskVerifyCommand({
    command,
    label: "task.verify.evidence",
    trigger: "verify_evidence",
    source: "orchestrator",
    cwd,
    env,
    shellGuard,
    runCommand,
    excludeFn,
    timeoutMs,
  });
}

export function evaluateNoChangeTaskVerify({
  task,
  touchedFiles,
  voluntaryStop = false,
  handoffNote = "",
  cwd,
  env,
  shellGuard,
  runCommand,
  excludeFn = (c) => c,
  timeoutMs = DEFAULT_PRECHECK_TIMEOUT_MS,
} = {}) {
  const hasFileChanges = Array.isArray(touchedFiles) && touchedFiles.length > 0;
  if (hasFileChanges) {
    if (!voluntaryStop) {
      return { action: "unchanged", reason: "files_changed" };
    }
    if (!handoffNextIsEmptyOrNone(handoffNote)) {
      return { action: "unchanged", reason: "handoff_next_has_work" };
    }
  }
  const trigger = hasFileChanges ? "voluntary_stop" : "no_change";
  const command = extractTaskVerifyCommand(task);
  if (!command) {
    return { action: "unchanged", reason: "no_verify_command" };
  }
  return executeTaskVerifyCommand({
    command,
    label: trigger === "voluntary_stop" ? "task.verify.voluntary_stop" : "task.verify.no_change",
    trigger,
    source: "orchestrator",
    cwd,
    env,
    shellGuard,
    runCommand,
    excludeFn,
    timeoutMs,
  });
}

export function runPrecheckCommands({
  commands = [],
  cwd,
  env,
  shellGuard,
  changedFiles = [],
  repoFiles = null,
  runCommand,
  excludeFn = (c) => c,
  onClearCache = null,
  onStart = null,
} = {}) {
  if (!Array.isArray(commands) || commands.length === 0) {
    return { ok: true, skippedAll: true, changedTests: [], results: [] };
  }
  if (typeof runCommand !== "function") {
    throw new Error("runPrecheckCommands requires a runCommand function");
  }
  try { onClearCache?.("precheck ran between runs"); } catch {}

  const startedAt = Date.now();
  const changedTests = resolveChangedTestFiles({ repo: cwd, changedFiles, repoFiles });
  const expandedPlan = commands.map((rawCommand) => ({
    rawCommand,
    ...expandPrecheckCommand(rawCommand, { changedTests }),
  }));
  const runnableCommands = expandedPlan.filter((item) => !item.skip).map((item) => item.command);
  if (runnableCommands.length > 0 && typeof onStart === "function") {
    try { onStart({ commands: runnableCommands }); } catch {}
  }
  const results = [];

  for (const { rawCommand, skip, command } of expandedPlan) {
    if (skip) {
      results.push({ command: rawCommand, expandedCommand: null, skipped: true, ok: true });
      continue;
    }
    const p = runCommand(cwd, excludeFn(command), env, shellGuard, {
      label: "tests.precheck_commands",
      untrusted: false,
      pipe: true,
      timeoutMs: DEFAULT_PRECHECK_TIMEOUT_MS,
    });
    const ok = p?.status === 0;
    const parts = [];
    if (p?.stdout) parts.push(String(p.stdout).trimEnd());
    if (p?.stderr) parts.push(String(p.stderr).trimEnd());
    if (p?.error?.message) parts.push(`error: ${p.error.message}`);
    if (p?.signal) parts.push(`signal: ${p.signal}`);
    const rawOut = parts.join("\n").trim() || String(p?.tail || "").trim();
    const output = trimPrecheckOutput(rawOut);
    results.push({
      command: rawCommand,
      expandedCommand: command,
      skipped: false,
      ok,
      exitCode: p?.status ?? 1,
      output,
      shellBlocked: !!p?.shellBlocked,
      reason: p?.shellBlockReason || null,
    });
    if (!ok) {
      return {
        ok: false,
        skippedAll: false,
        changedTests,
        command,
        rawCommand,
        exitCode: p?.status ?? 1,
        output,
        shellBlocked: !!p?.shellBlocked,
        reason: p?.shellBlockReason || null,
        durationMs: Date.now() - startedAt,
        results,
      };
    }
  }

  return {
    ok: true,
    skippedAll: results.every((r) => r.skipped),
    changedTests,
    durationMs: Date.now() - startedAt,
    results,
  };
}
