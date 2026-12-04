import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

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

const DEFAULT_PRECHECK_TIMEOUT_MS = 15 * 60 * 1000;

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
} = {}) {
  if (!Array.isArray(commands) || commands.length === 0) {
    return { ok: true, skippedAll: true, changedTests: [], results: [] };
  }
  if (typeof runCommand !== "function") {
    throw new Error("runPrecheckCommands requires a runCommand function");
  }
  try { onClearCache?.("precheck ran between runs"); } catch {}

  const changedTests = resolveChangedTestFiles({ repo: cwd, changedFiles, repoFiles });
  const results = [];

  for (const rawCommand of commands) {
    const { skip, command } = expandPrecheckCommand(rawCommand, { changedTests });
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
        results,
      };
    }
  }

  return {
    ok: true,
    skippedAll: results.every((r) => r.skipped),
    changedTests,
    results,
  };
}
