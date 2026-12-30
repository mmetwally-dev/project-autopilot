// Backlog #4 (Part 4A): related retry gates.
// Pure selection, full-gate trigger checks, config/tree digesting, vitest
// related command derivation, and per-phase anchor/unresolved-test state.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { classifyGateCommandKind, extractTestFailuresForBaseline } from "./red-gate-classifier.mjs";
import { isTestFilePath } from "./phase-precheck.mjs";
import { matchOrchestratorWrittenPath } from "./orchestrator-written.mjs";

const SAFE_FILE_PATH_RE = /^(?!-)[A-Za-z0-9_./@+\[\]() -]+$/;

export const DEFAULT_RETRY_FULL_GATE_PATHS = [
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "**/package.json",
  "**/tsconfig*.json",
  "**/vitest.config.*",
  "**/vite.config.*",
  "**/jest.config.*",
  "**/eslint.config.*",
  "**/.eslintrc*",
  "**/next.config.*",
  "**/migrations/**",
  "**/__mocks__/**",
  "**/fixtures/**",
  "**/test-setup*",
  "**/setupTests*",
  "**/test/setup*",
  "**/tests/setup*",
];

export const RETRY_GATE_MODES = ["full", "related"];
export const DEFAULT_RETRY_GATE = "full";
export const DEFAULT_RETRY_MAX_FILES = 40;
export const DEFAULT_RETRY_RELATED_SINCE_GREEN = true;
export const RELATED_GATE_STATE_KEY = "phaseRelatedGate";

// Action step (3): only .ts/.tsx/.js/.jsx/.mjs are code files eligible for
// related-only retry gates; other files either fall under RELATED_GATE_DATA_EXTS
// (when using vitest related) or force a full gate.
export const RELATED_GATE_CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs"]);
export const RELATED_GATE_DATA_EXTS = [".json", ".md", ".mdx", ".sql", ".yaml", ".yml", ".txt", ".csv"];
const RELATED_GATE_DATA_EXT_SET = new Set(RELATED_GATE_DATA_EXTS);
const FULL_GATE_EXCLUDED_DIRS = new Set(["node_modules", ".next", "dist", "build", "coverage"]);
const SCAN_CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const SCAN_SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", "coverage", ".autopilot", ".git"]);
const PATH_READ_CALL_RE = /\breadFileSync\b|\breadFile\(|\breaddirSync\b|\breaddir\(|\bcreateReadStream\b|\bglob(?:Sync)?\(|\bglobby\b|fast-glob|\bfg\(|\bopendirSync\b/;

const NUL_CHAR = String.fromCharCode(0);
const SHELL_META_RE = /[|&;><`$()\n\r]/;

export function normalizeRepoPath(value) {
  if (typeof value !== "string") return "";
  let p = value.trim().replaceAll("\\", "/");
  p = p.replace(/^\.\/+/, "").replace(/^\/+/, "");
  return p;
}

export function isCodeFilePath(filePath) {
  const norm = normalizeRepoPath(filePath);
  if (!norm) return false;
  const ext = path.extname(norm).toLowerCase();
  return RELATED_GATE_CODE_EXTS.has(ext);
}

export function isDataFilePath(filePath) {
  const norm = normalizeRepoPath(filePath);
  if (!norm) return false;
  const ext = path.posix.extname(norm).toLowerCase();
  return RELATED_GATE_DATA_EXT_SET.has(ext);
}

function isUnderExcludedFullGateDir(filePath) {
  const norm = normalizeRepoPath(filePath);
  if (!norm) return false;
  const parts = norm.split("/").filter(Boolean);
  for (let i = 0; i < parts.length - 1; i++) {
    if (FULL_GATE_EXCLUDED_DIRS.has(parts[i])) return true;
  }
  return false;
}

export function retryGateMode(config) {
  const raw = config?.gates?.retry_gate ?? config?.tests?.retry_gate ?? DEFAULT_RETRY_GATE;
  return raw === "related" ? "related" : "full";
}

export function resolveRetryTestCommand(config) {
  const raw = config?.gates?.retry_test_command ?? config?.tests?.retry_test_command ?? null;
  if (typeof raw === "string" && raw.trim() && raw.includes("{files}")) {
    return raw.trim();
  }
  return null;
}

export function resolveRetryMaxFiles(config) {
  const raw = config?.gates?.retry_max_files ?? config?.tests?.retry_max_files;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) return raw;
  return DEFAULT_RETRY_MAX_FILES;
}

// null (default) = reader test files count inside retry_max_files (old behaviour).
export function resolveRetryMaxReaderTests(config) {
  const raw = config?.gates?.retry_max_reader_tests ?? config?.tests?.retry_max_reader_tests;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1) return raw;
  return null;
}

// null (default) = off. A number in (0, 1] enables the early-FULL promotion
// (backlog #3 (j)): a related retry gate whose selection covers at least this
// share of the suite runs the FULL gate instead.
export function resolveRetryFullSelectedRatio(config) {
  const raw = config?.gates?.retry_full_selected_ratio ?? config?.tests?.retry_full_selected_ratio;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0 && raw <= 1) return raw;
  return null;
}

// Backlog #3 (k): globs of widely imported paths. A related retry whose inputs
// touch one probes the selected ratio even with fewer than 20 inputs. Empty
// (default) = only the (j) triggers.
export function resolveRetrySelectedRatioPaths(config) {
  const raw = config?.gates?.retry_selected_ratio_paths ?? config?.tests?.retry_selected_ratio_paths;
  if (Array.isArray(raw)) return raw.filter((p) => typeof p === "string" && p.trim().length > 0);
  return [];
}

export function resolveRetryRelatedSinceGreen(config) {
  const raw = config?.gates?.retry_related_since_green ?? config?.tests?.retry_related_since_green;
  if (typeof raw === "boolean") return raw;
  return DEFAULT_RETRY_RELATED_SINCE_GREEN;
}

export function resolveRetryFullGatePaths(config) {
  const raw = config?.gates?.retry_full_gate_paths ?? config?.tests?.retry_full_gate_paths;
  if (Array.isArray(raw)) return raw.filter((p) => typeof p === "string" && p.trim().length > 0);
  return [...DEFAULT_RETRY_FULL_GATE_PATHS];
}

export function resolveGateCommands(config) {
  if (Array.isArray(config?.gates?.commands)) return config.gates.commands;
  if (Array.isArray(config?.tests?.gate_commands)) return config.tests.gate_commands;
  return [];
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

// Action step (5): digest of retry_gate + gate commands + related-test config.
// Any change invalidates the stored anchor and forces the next gate to be full.
export function relatedGateConfigDigest(config) {
  const payload = {
    retry_gate: retryGateMode(config),
    commands: resolveGateCommands(config),
    retry_test_command: resolveRetryTestCommand(config),
    retry_max_files: resolveRetryMaxFiles(config),
    retry_max_reader_tests: resolveRetryMaxReaderTests(config),
    retry_full_gate_paths: resolveRetryFullGatePaths(config),
  };
  // Added only when on, so the digest of every existing (off) config is unchanged.
  const selectedRatio = resolveRetryFullSelectedRatio(config);
  if (selectedRatio !== null) {
    payload.retry_full_selected_ratio = selectedRatio;
    const ratioPaths = resolveRetrySelectedRatioPaths(config);
    if (ratioPaths.length) payload.retry_selected_ratio_paths = ratioPaths;
  }
  return sha256Hex(JSON.stringify(payload));
}

// Convert a repo-relative glob pattern (*, **, ?) into a RegExp.
// Leading `**/` matches zero or more path segments so `**/vitest.config.*`
// matches both `vitest.config.ts` and `apps/web/vitest.config.ts`.
export function globToRegExp(pattern) {
  const norm = normalizeRepoPath(pattern);
  let out = "^";
  let i = 0;
  while (i < norm.length) {
    if (norm.startsWith("**/", i)) {
      out += "(?:.*/)?";
      i += 3;
      continue;
    }
    if (norm.startsWith("**", i)) {
      out += ".*";
      i += 2;
      continue;
    }
    const ch = norm[i];
    if (ch === "*") {
      out += "[^/]*";
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
    i += 1;
  }
  out += "$";
  return new RegExp(out, "i");
}

export function matchesFullGatePath(filePath, patterns = DEFAULT_RETRY_FULL_GATE_PATHS) {
  const norm = normalizeRepoPath(filePath);
  if (!norm || !Array.isArray(patterns) || !patterns.length) return false;
  for (const pat of patterns) {
    if (typeof pat !== "string" || !pat.trim()) continue;
    if (globToRegExp(pat).test(norm)) return true;
  }
  return false;
}

function isIgnoredOrchestratorPath(relPath) {
  const norm = normalizeRepoPath(relPath);
  return !norm || norm === ".autopilot" || norm.startsWith(".autopilot/") || norm === ".git" || norm.startsWith(".git/");
}

function hashWorktreeFile(absPath) {
  try {
    const st = fs.lstatSync(absPath);
    if (st.isSymbolicLink()) {
      return `symlink:${sha256Hex(fs.readlinkSync(absPath))}`;
    }
    if (st.isFile()) {
      return sha256Hex(fs.readFileSync(absPath));
    }
    return null;
  } catch {
    return null;
  }
}

// Capture a lightweight, resume-safe snapshot of the repository working tree
// without mutating git refs or the index: HEAD sha + dirty/untracked file hashes.
export function captureAnchorTree(repo) {
  if (!repo || typeof repo !== "string") return null;
  const headRes = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8", shell: false });
  if (headRes.error || headRes.status !== 0) return null;
  const head = String(headRes.stdout || "").trim();
  if (!head) return null;

  const stRes = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd: repo,
    encoding: "utf8",
    shell: false,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (stRes.error || stRes.status !== 0) return null;

  const raw = String(stRes.stdout || "");
  const parts = raw.split(NUL_CHAR);
  const dirtyMap = Object.create(null);

  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const relPath = normalizeRepoPath(entry.slice(3));
    let fromPath = null;
    if (x === "R" || y === "R" || x === "C" || y === "C") {
      fromPath = normalizeRepoPath(parts[++i] || "");
    }
    if (isIgnoredOrchestratorPath(relPath)) continue;

    const isRenamed = x === "R" || y === "R";
    const absPath = path.join(repo, relPath);
    const isDeleted = x === "D" || y === "D" || !fs.existsSync(absPath);
    const hash = isDeleted ? null : hashWorktreeFile(absPath);

    dirtyMap[relPath] = {
      deleted: isDeleted,
      renamed: isRenamed,
      ...(fromPath ? { from: fromPath } : {}),
      hash,
    };
  }

  const sortedDirty = {};
  for (const key of Object.keys(dirtyMap).sort()) {
    sortedDirty[key] = dirtyMap[key];
  }
  const treeDigest = sha256Hex(JSON.stringify({ head, dirty: sortedDirty }));
  return { head, dirty: sortedDirty, treeDigest };
}

// Pure diff between an anchor tree snapshot and the current tree snapshot.
// Detects added, modified, deleted, renamed, and reverted-to-HEAD files.
export function diffAnchorTrees(anchorTree, currentTree, { fileExists = null } = {}) {
  if (!anchorTree || typeof anchorTree !== "object" || !currentTree || typeof currentTree !== "object") {
    return { ok: false, reason: "missing_tree", headChanged: false, changed: [], deleted: [], renamed: [] };
  }
  if (!anchorTree.head || !currentTree.head) {
    return { ok: false, reason: "missing_head", headChanged: false, changed: [], deleted: [], renamed: [] };
  }
  if (anchorTree.head !== currentTree.head) {
    return { ok: true, headChanged: true, changed: [], deleted: [], renamed: [] };
  }

  const anchorDirty = anchorTree.dirty && typeof anchorTree.dirty === "object" ? anchorTree.dirty : {};
  const currentDirty = currentTree.dirty && typeof currentTree.dirty === "object" ? currentTree.dirty : {};

  const changed = new Set();
  const deleted = new Set();
  const renamed = new Set();

  for (const [relPath, cur] of Object.entries(currentDirty)) {
    if (isIgnoredOrchestratorPath(relPath)) continue;
    const prev = anchorDirty[relPath];
    if (cur?.renamed) {
      if (!prev?.renamed || prev.hash !== cur.hash || prev.from !== cur.from) {
        renamed.add(relPath);
      }
      continue;
    }
    if (cur?.deleted) {
      if (!prev?.deleted) deleted.add(relPath);
      continue;
    }
    if (!prev || prev.deleted || prev.hash !== cur?.hash) {
      changed.add(relPath);
    }
  }

  for (const [relPath, prev] of Object.entries(anchorDirty)) {
    if (isIgnoredOrchestratorPath(relPath)) continue;
    if (Object.prototype.hasOwnProperty.call(currentDirty, relPath)) continue;
    if (prev?.deleted) {
      // Deleted at anchor, now restored to HEAD.
      changed.add(relPath);
    } else {
      // Dirty/untracked at anchor, no longer in git status: either deleted
      // (untracked file removed) or reverted back to HEAD.
      const stillExists = typeof fileExists === "function" ? Boolean(fileExists(relPath)) : true;
      if (stillExists) changed.add(relPath);
      else deleted.add(relPath);
    }
  }

  return {
    ok: true,
    headChanged: false,
    changed: [...changed].sort(),
    deleted: [...deleted].sort(),
    renamed: [...renamed].sort(),
  };
}

// Tokenize a simple command line preserving quoted arguments.
export function tokenizeSimpleCommand(command) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === "\"" && i + 1 < command.length) {
        cur += command[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (quote) return null; // unclosed quote
  if (cur) tokens.push(cur);
  return tokens;
}

export function unquoteToken(tok) {
  if ((tok.startsWith("\"") && tok.endsWith("\"")) || (tok.startsWith("'") && tok.endsWith("'"))) {
    return tok.slice(1, -1);
  }
  return tok;
}

// Derive `vitest related --run ... {files}` from a direct vitest gate command,
// preserving `--exclude` (and `--config`/`-c`) flags. Returns null if the
// command is not a direct vitest run invocation.
export function deriveVitestRelatedTemplate(command) {
  if (typeof command !== "string") return null;
  const trimmed = command.trim();
  if (!trimmed || SHELL_META_RE.test(trimmed)) return null;

  const tokens = tokenizeSimpleCommand(trimmed);
  if (!tokens || !tokens.length) return null;

  let idx = 0;
  const prefix = [];
  if (tokens[idx] === "npx" || tokens[idx] === "yarn" || tokens[idx] === "bunx") {
    prefix.push(tokens[idx++]);
  } else if (tokens[idx] === "pnpm" && tokens[idx + 1] === "exec") {
    prefix.push(tokens[idx++], tokens[idx++]);
  }

  const bin = tokens[idx];
  if (!bin) return null;
  const unquotedBin = unquoteToken(bin);
  if (!/^(?:\.\/node_modules\/\.bin\/)?vitest$/.test(unquotedBin)) return null;
  prefix.push(bin);
  idx += 1;

  let sawRun = false;
  const keptFlags = [];
  // Options that take a separate value token when not written with `=`.
  const VALUE_OPTIONS = new Set([
    "--exclude", "--config", "-c", "--root", "-r", "--dir",
    "--reporter", "--outputFile", "--environment", "--pool",
    "--maxWorkers", "--minWorkers", "--maxConcurrency", "--testTimeout",
    "--hookTimeout", "--teardownTimeout", "--shard", "--project",
    "--mode", "--bail", "--retry", "--sequence",
  ]);
  const KEEP_VALUE_OPTIONS = new Set(["--exclude", "--config", "-c"]);

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === "run" && !sawRun) {
      sawRun = true;
      idx += 1;
      continue;
    }
    if (tok === "--run") {
      sawRun = true;
      idx += 1;
      continue;
    }
    if (!tok.startsWith("-")) {
      // Positional file filter or unknown subcommand — do not guess.
      return null;
    }
    const eqIdx = tok.indexOf("=");
    if (eqIdx > 0) {
      const optName = tok.slice(0, eqIdx);
      if (KEEP_VALUE_OPTIONS.has(optName)) {
        keptFlags.push(tok);
      }
      idx += 1;
      continue;
    }
    if (VALUE_OPTIONS.has(tok)) {
      const val = tokens[idx + 1];
      if (!val || val.startsWith("-")) return null;
      if (KEEP_VALUE_OPTIONS.has(tok)) {
        keptFlags.push(tok, val);
      }
      idx += 2;
      continue;
    }
    // Boolean flag (e.g. --passWithNoTests, --no-file-parallelism): skip.
    idx += 1;
  }

  if (!sawRun) return null;
  const parts = [...prefix, "related", "--run", ...keptFlags, "{files}"];
  return parts.join(" ");
}

export function formatShellFilesArg(files) {
  if (!Array.isArray(files) || !files.length) return null;
  const quoted = [];
  for (const raw of files) {
    const norm = normalizeRepoPath(raw);
    if (!norm || !SAFE_FILE_PATH_RE.test(norm)) return null;
    const safePath = norm.startsWith("-") ? `./${norm}` : norm;
    quoted.push(`"${safePath}"`);
  }
  return quoted.join(" ");
}

// Build the command list for a related retry gate:
// - non-test commands (type-check, lint, etc.) remain unchanged
// - test commands are replaced using retry_test_command or derived vitest related
// Returns null if no test command exists or any test command cannot be derived.
export function buildRelatedGateCommands({ gateCommands, retryTestCommand = null, files = [] } = {}) {
  if (!Array.isArray(gateCommands) || !gateCommands.length) return null;
  const filesArg = formatShellFilesArg(files);
  if (!filesArg) return null;

  const explicitTemplate = (typeof retryTestCommand === "string" && retryTestCommand.trim() && retryTestCommand.includes("{files}"))
    ? retryTestCommand.trim()
    : null;

  const out = [];
  let replacedTestCount = 0;

  for (const cmd of gateCommands) {
    if (typeof cmd !== "string" || !cmd.trim()) continue;
    const kind = classifyGateCommandKind(cmd);
    if (kind !== "test") {
      out.push(cmd);
      continue;
    }
    const template = explicitTemplate || deriveVitestRelatedTemplate(cmd);
    if (!template) return null;
    out.push(template.replaceAll("{files}", filesArg));
    replacedTestCount += 1;
  }

  if (replacedTestCount === 0) return null;
  return out;
}

function stripUnquotedShellComment(command) {
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === "\\" && quote === "\"" && i + 1 < command.length) i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === "\"") {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(command[i - 1]))) {
      return command.slice(0, i);
    }
  }
  return command;
}

export function isVitestRelatedTemplate(template) {
  if (typeof template !== "string") return false;
  const stripped = stripUnquotedShellComment(template).trim();
  if (!stripped || !stripped.includes("{files}") || SHELL_META_RE.test(stripped)) return false;
  const tokens = tokenizeSimpleCommand(stripped);
  if (!tokens || !tokens.length) return false;
  let idx = 0;
  if (tokens[idx] === "npx" || tokens[idx] === "yarn" || tokens[idx] === "bunx") idx += 1;
  else if (tokens[idx] === "pnpm" && tokens[idx + 1] === "exec") idx += 2;
  const bin = tokens[idx];
  if (!bin) return false;
  const unquotedBin = unquoteToken(bin);
  if (!/^(?:.*\/)?vitest$/.test(unquotedBin)) return false;
  idx += 1;
  return tokens[idx] === "related";
}

export function isVitestRelatedGate({ gateCommands, retryTestCommand = null } = {}) {
  if (!Array.isArray(gateCommands) || !gateCommands.length) return false;
  const explicitTemplate = (typeof retryTestCommand === "string" && retryTestCommand.trim() && retryTestCommand.includes("{files}"))
    ? retryTestCommand.trim()
    : null;
  let testCount = 0;
  for (const cmd of gateCommands) {
    if (typeof cmd !== "string" || !cmd.trim()) continue;
    if (classifyGateCommandKind(cmd) !== "test") continue;
    const template = explicitTemplate || deriveVitestRelatedTemplate(cmd);
    if (!template || !isVitestRelatedTemplate(template)) return false;
    testCount += 1;
  }
  return testCount > 0;
}

function shouldSkipScanPath(relPath) {
  const norm = normalizeRepoPath(relPath);
  if (!norm) return true;
  const ext = path.posix.extname(norm).toLowerCase();
  if (!SCAN_CODE_EXTS.has(ext)) return true;
  const parts = norm.split("/").filter(Boolean);
  for (let i = 0; i < parts.length - 1; i++) {
    if (SCAN_SKIP_DIRS.has(parts[i])) return true;
  }
  return false;
}

export function listRepoCodeFiles(repo) {
  if (!repo || typeof repo !== "string") {
    throw new Error("missing repo path for data path-reader scan");
  }
  const r = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: repo,
    encoding: "utf8",
    shell: false,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) {
    throw r.error || new Error(`git ls-files failed with status ${r.status}`);
  }
  const raw = String(r.stdout || "");
  const out = [];
  const seen = new Set();
  for (const entry of raw.split(NUL_CHAR)) {
    const norm = normalizeRepoPath(entry);
    if (!norm || seen.has(norm) || shouldSkipScanPath(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out.sort();
}

function buildDataFileMatchers(dataFile) {
  const norm = normalizeRepoPath(dataFile);
  const parts = norm.split("/").filter(Boolean);
  const baseName = parts[parts.length - 1] || "";
  const dirParts = parts.slice(0, -1);
  const parentDirName = dirParts.length >= 1 ? dirParts[dirParts.length - 1] : null;
  const lastTwo = parts.length >= 2 ? `${parts[parts.length - 2]}/${baseName}` : null;
  const dirRelPath = dirParts.length >= 1 ? dirParts.join("/") : null;
  const lastTwoDir = dirParts.length >= 2 ? `${dirParts[dirParts.length - 2]}/${dirParts[dirParts.length - 1]}` : null;
  const parentDirSegments = parentDirName
    ? [
        `"${parentDirName}"`,
        `'${parentDirName}'`,
        `\`${parentDirName}\``,
        `/${parentDirName}"`,
        `/${parentDirName}'`,
        `/${parentDirName}\``,
        `/${parentDirName}/`,
      ]
    : [];
  return { norm, baseName, parentDirName, parentDirSegments, lastTwo, dirRelPath, lastTwoDir };
}

function textMentionsDataFile(text, m) {
  if (m.norm && text.includes(m.norm)) return true;
  if (m.lastTwo && text.includes(m.lastTwo)) return true;
  if (m.parentDirName && m.baseName && text.includes(m.baseName) && text.includes(m.parentDirName)) return true;
  if (m.dirRelPath && text.includes(m.dirRelPath)) return true;
  if (m.lastTwoDir && text.includes(m.lastTwoDir)) return true;
  if (m.parentDirSegments?.some((seg) => text.includes(seg))) return true;
  return false;
}

export function scanDataPathReaders({ repo, dataFiles, scanHook = null } = {}) {
  const list = Array.isArray(dataFiles) ? dataFiles.map(normalizeRepoPath).filter(Boolean) : [];
  if (!list.length) return { ok: true, pathReaders: [] };
  try {
    if (typeof scanHook === "function") {
      const hooked = scanHook({ repo, dataFiles: list });
      return {
        ok: true,
        pathReaders: [...new Set((Array.isArray(hooked) ? hooked : []).map(normalizeRepoPath).filter(Boolean))].sort(),
      };
    }
    const matchers = list.map(buildDataFileMatchers);
    const codeFiles = listRepoCodeFiles(repo);
    const readers = [];
    for (const relPath of codeFiles) {
      const absPath = path.join(repo, relPath);
      const st = fs.lstatSync(absPath, { throwIfNoEntry: false });
      if (!st || !st.isFile()) continue;
      const text = fs.readFileSync(absPath, "utf8");
      if (!PATH_READ_CALL_RE.test(text)) continue;
      for (const m of matchers) {
        if (textMentionsDataFile(text, m)) {
          readers.push(relPath);
          break;
        }
      }
    }
    return { ok: true, pathReaders: readers.sort() };
  } catch (err) {
    return { ok: false, reason: "data_scan_failed", error: err?.message || String(err) };
  }
}

// Action step (3): evaluate full-gate triggers on the changed files since anchor.
export function evaluateFullGateTriggers({
  changes,
  unresolvedTests = [],
  maxFiles = DEFAULT_RETRY_MAX_FILES,
  maxReaderTests = null,
  fullGatePaths = DEFAULT_RETRY_FULL_GATE_PATHS,
  repo = null,
  allowDataFiles = false,
  scanHook = null,
} = {}) {
  if (!changes || changes.ok !== true) {
    return { full: true, reason: changes?.reason || "diff_error", selectedFiles: [] };
  }
  if (changes.headChanged) {
    return { full: true, reason: "head_changed", selectedFiles: [] };
  }
  if (changes.deleted?.length || changes.renamed?.length) {
    return {
      full: true,
      reason: "deleted_or_renamed",
      files: [...(changes.deleted || []), ...(changes.renamed || [])],
      selectedFiles: [],
    };
  }

  const changedFiles = Array.isArray(changes.changed) ? changes.changed.map(normalizeRepoPath).filter(Boolean) : [];
  const codeFiles = [];
  const dataFiles = [];

  for (const file of changedFiles) {
    if (isCodeFilePath(file)) {
      codeFiles.push(file);
    } else if (allowDataFiles && isDataFilePath(file)) {
      dataFiles.push(file);
    } else {
      return { full: true, reason: "non_code_file", file, selectedFiles: [] };
    }
  }

  for (const file of changedFiles) {
    if (isUnderExcludedFullGateDir(file) || matchesFullGatePath(file, fullGatePaths)) {
      return { full: true, reason: "shared_or_config_path", file, selectedFiles: [] };
    }
  }

  const unresolved = Array.isArray(unresolvedTests)
    ? unresolvedTests.map(normalizeRepoPath).filter(Boolean)
    : [];

  if (changedFiles.length > maxFiles) {
    return {
      full: true,
      reason: "too_many_files",
      count: changedFiles.length,
      maxFiles,
      selectedFiles: [...new Set([...changedFiles, ...unresolved])].sort(),
    };
  }

  let pathReaders = [];
  let pathReaderTests = [];
  let pathReaderSources = [];
  if (dataFiles.length > 0) {
    const scan = scanDataPathReaders({ repo, dataFiles, scanHook });
    if (!scan.ok) {
      return { full: true, reason: "data_scan_failed", selectedFiles: [] };
    }
    const existingInputs = new Set([...codeFiles, ...dataFiles, ...unresolved]);
    pathReaders = scan.pathReaders.filter((f) => !existingInputs.has(f));
    for (const reader of pathReaders) {
      if (isTestFilePath(reader)) pathReaderTests.push(reader);
      else pathReaderSources.push(reader);
    }
  }

  const selectedFiles = [...new Set([...codeFiles, ...dataFiles, ...pathReaders, ...unresolved])].sort();

  if (selectedFiles.length === 0) {
    return { full: true, reason: "empty_selection", selectedFiles: [] };
  }
  const readerTestCap = Number.isInteger(maxReaderTests) && maxReaderTests >= 1 ? maxReaderTests : null;
  if (readerTestCap !== null && pathReaderTests.length > readerTestCap) {
    return {
      full: true,
      reason: "too_many_reader_tests",
      count: pathReaderTests.length,
      maxReaderTests: readerTestCap,
      selectedFiles,
    };
  }
  // With a separate reader-test cap, reader TEST files no longer count against maxFiles.
  const readerTestSet = new Set(readerTestCap !== null ? pathReaderTests : []);
  const countedFiles = selectedFiles.filter((f) => !readerTestSet.has(f));
  if (countedFiles.length > maxFiles) {
    return {
      full: true,
      reason: "too_many_files",
      count: countedFiles.length,
      maxFiles,
      selectedFiles,
    };
  }

  return {
    full: false,
    reason: null,
    selectedFiles,
    changedFiles,
    codeFiles,
    dataFiles,
    pathReaders,
    pathReaderTests,
    pathReaderSources,
    unresolvedTests: unresolved,
  };
}

// Action step (6): label for WATCH-REPORT gate row and verifier brief line.
export const FULL_CONFIRMATION_LABEL = "FULL CONFIRMATION";
export const FULL_CONFIRMATION_PASS_LABEL = "FULL CONFIRMATION PASS";
export const FULL_CONFIRMATION_FAIL_LABEL = "FULL CONFIRMATION FAIL";

export function formatRelatedAnchorSuffix(carriedFrom) {
  if (typeof carriedFrom !== "string" || !carriedFrom.trim()) return "";
  return carriedFrom.trim().endsWith(":baseline")
    ? " · anchor from baseline"
    : " · anchor from previous phase";
}

export function formatRelatedDataSummary(dataFiles = [], pathReaderCount = 0) {
  const names = (Array.isArray(dataFiles) ? dataFiles : [])
    .map((f) => path.posix.basename(normalizeRepoPath(f)))
    .filter(Boolean);
  const parts = [];
  if (names.length > 0) {
    const shown = names.slice(0, 3);
    const extra = names.length > 3 ? ` +${names.length - 3}` : "";
    parts.push(`data: ${shown.join(", ")}${extra}`);
  }
  const readers = Number.isFinite(pathReaderCount) ? Math.max(0, Math.floor(pathReaderCount)) : 0;
  if (readers > 0) {
    parts.push(`+${readers} path ${readers === 1 ? "reader" : "readers"}`);
  }
  return parts.join(" · ");
}

export function formatRelatedGateLabel(
  fileCount,
  {
    pendingConfirmation = true,
    carriedFrom = null,
    dataFiles = null,
    pathReaders = null,
    pathReaderCount = null,
    sinceGreenCheckpoint = false,
  } = {}
) {
  const n = Number.isFinite(fileCount) ? Math.max(0, Math.floor(fileCount)) : 0;
  const readersCount = Number.isFinite(pathReaderCount)
    ? pathReaderCount
    : (Array.isArray(pathReaders) ? pathReaders.length : 0);
  const dataSummary = formatRelatedDataSummary(dataFiles, readersCount);
  const base = dataSummary
    ? `RELATED GATE (${n} files · ${dataSummary})`
    : `RELATED GATE (${n} files)`;
  const label = pendingConfirmation ? `${base} — full confirmation pending` : base;
  const greenSuffix = sinceGreenCheckpoint ? " · since green checkpoint" : "";
  return `${label}${formatRelatedAnchorSuffix(carriedFrom)}${greenSuffix}`;
}

export function formatFullGateReasonLabel(fullReason) {
  if (!fullReason || typeof fullReason !== "object") return null;
  const reason = typeof fullReason.reason === "string" ? fullReason.reason.trim() : "";
  if (!reason) return null;
  switch (reason) {
    case "missing_anchor":
      return "FULL (no anchor)";
    case "non_code_file":
      return fullReason.file ? `FULL (non-code file: ${fullReason.file})` : "FULL (non-code file)";
    case "shared_or_config_path":
      return fullReason.file ? `FULL (shared/config file: ${fullReason.file})` : "FULL (shared/config file)";
    case "deleted_or_renamed": {
      const first = fullReason.file || (Array.isArray(fullReason.files) ? fullReason.files[0] : null);
      const count = Number.isFinite(Number(fullReason.count))
        ? Number(fullReason.count)
        : (Array.isArray(fullReason.files) ? fullReason.files.length : (first ? 1 : 0));
      if (!first) return "FULL (deleted/renamed)";
      return count > 1 ? `FULL (deleted/renamed: ${first} +${count - 1} more)` : `FULL (deleted/renamed: ${first})`;
    }
    case "too_many_files":
      if (fullReason.count != null && fullReason.maxFiles != null) {
        return `FULL (${fullReason.count} files > ${fullReason.maxFiles})`;
      }
      return "FULL (too_many_files)";
    case "too_many_reader_tests":
      if (fullReason.count != null && fullReason.maxReaderTests != null) {
        return `FULL (reader tests ${fullReason.count} > ${fullReason.maxReaderTests})`;
      }
      return "FULL (too_many_reader_tests)";
    case "selected_ratio":
      if (fullReason.count != null && fullReason.total != null && Number.isFinite(Number(fullReason.threshold))) {
        const pct = Math.round(Number(fullReason.threshold) * 10000) / 100;
        return `FULL (selected ${fullReason.count}/${fullReason.total} ≥ ${pct} %)`;
      }
      return "FULL (selected ratio)";
    case "head_changed":
      return "FULL (HEAD moved)";
    case "empty_selection":
      return "FULL (no related tests)";
    case "config_digest_changed":
      return "FULL (gate config changed)";
    case "data_scan_failed":
      return fullReason.file ? `FULL (data scan failed: ${fullReason.file})` : "FULL (data scan failed)";
    default:
      return `FULL (${reason})`;
  }
}

export function formatFullConfirmationLabel(gate) {
  if (!gate || gate.status === "running") return FULL_CONFIRMATION_LABEL;
  const hasLegacyExonerated = [gate.redGate?.reason, gate.reason, gate.label, gate.note].some(
    (t) => typeof t === "string" && /baseline-exonerated:\s*pre-existing failures only/i.test(t),
  );
  const passed = gate.ok === true
    || gate.baselineExonerated === true
    || gate.redGate?.classification === "BASELINE_EXONERATED"
    || hasLegacyExonerated;
  return passed ? FULL_CONFIRMATION_PASS_LABEL : FULL_CONFIRMATION_FAIL_LABEL;
}

export function formatRelatedGateVerifierLine(gateResult) {
  const rel = gateResult?.relatedGate;
  if (!rel || typeof rel !== "object") return "";
  const n = Number.isFinite(rel.fileCount)
    ? Math.max(0, Math.floor(rel.fileCount))
    : (Array.isArray(rel.files) ? rel.files.length : 0);
  return `This attempt's gate was a RELATED gate (${n} files); your approval is provisional until a full confirmation gate passes.`;
}

// Extract only NEW/blocking test files from a red gate, never accepted
// pre-existing (known) failures or slow-under-load timeout-rerun passes.
export function extractUnresolvedTestFiles({ gate = null, redGate = null, knownEntries = [] } = {}) {
  if (!gate || gate.ok === true || gate.baselineExonerated === true) return [];
  if (redGate?.classification === "BASELINE_EXONERATED") return [];
  if (redGate?.infrastructure === true || gate.reason === "app-server-start-failed") return [];

  const slowSet = new Set(
    (Array.isArray(gate.slowFiles) ? gate.slowFiles : []).map(normalizeRepoPath).filter(Boolean)
  );

  // Build known-entry matchers as defense-in-depth in case redGate.failures was
  // not already filtered by missionKnownFailures.
  const knownByFileTitle = new Set();
  const knownFileOnly = new Set();
  for (const entry of Array.isArray(knownEntries) ? knownEntries : []) {
    const f = normalizeRepoPath(typeof entry === "string" ? entry : entry?.file);
    if (!f) continue;
    const title = typeof entry === "object" && typeof entry?.title === "string" ? entry.title.trim() : "";
    if (title) knownByFileTitle.add(`${f}\0${title}`);
    else knownFileOnly.add(f);
  }

  const failures = Array.isArray(redGate?.failures) ? redGate.failures : [];
  const files = new Set();
  for (const item of failures) {
    const f = normalizeRepoPath(typeof item === "string" ? item : item?.file);
    if (!f) continue;
    if (slowSet.has(f)) continue;
    const title = typeof item === "object" && typeof item?.title === "string" ? item.title.trim() : "";
    if (knownFileOnly.has(f)) continue;
    if (title && knownByFileTitle.has(`${f}\0${title}`)) continue;
    files.add(f);
  }
  return [...files].sort();
}

function didTestCommandRunInGate(gate) {
  const results = Array.isArray(gate?.results) ? gate.results : [];
  const relatedTestCmds = Array.isArray(gate?.relatedGate?.testCommands) ? new Set(gate.relatedGate.testCommands) : null;
  if (!results.length) {
    if (relatedTestCmds && gate?.command && relatedTestCmds.has(gate.command)) return true;
    return Boolean(gate?.command && classifyGateCommandKind(gate.command) === "test");
  }
  return results.some((r) => (relatedTestCmds && relatedTestCmds.has(r?.command)) || classifyGateCommandKind(r?.command || "") === "test");
}

export function updateUnresolvedTests({
  prevUnresolved = [],
  gate = null,
  redGate = null,
  knownEntries = [],
  wasRelated = false,
  relatedFiles = [],
} = {}) {
  const prev = Array.isArray(prevUnresolved) ? [...new Set(prevUnresolved.map(normalizeRepoPath).filter(Boolean))].sort() : [];
  if (!gate || gate.reason === "app-server-start-failed" || redGate?.infrastructure === true) {
    return prev;
  }
  if (gate.ok === true || gate.baselineExonerated === true || redGate?.classification === "BASELINE_EXONERATED") {
    if (!wasRelated) return [];
    const ranSet = new Set((Array.isArray(relatedFiles) ? relatedFiles : []).map(normalizeRepoPath).filter(Boolean));
    return prev.filter((f) => !ranSet.has(f));
  }

  const newFailed = extractUnresolvedTestFiles({ gate, redGate, knownEntries });
  if (!wasRelated) return newFailed;

  if (!didTestCommandRunInGate(gate)) {
    // Aborted before test command (e.g. tsc or lint failed): preserve earlier unresolved set.
    return prev;
  }

  const ranSet = new Set((Array.isArray(relatedFiles) ? relatedFiles : []).map(normalizeRepoPath).filter(Boolean));
  const kept = prev.filter((f) => !ranSet.has(f));
  return [...new Set([...kept, ...newFailed])].sort();
}

export function relatedGateMissionScope(phaseKey) {
  if (typeof phaseKey !== "string" || !phaseKey) return null;
  const phaseIdx = phaseKey.lastIndexOf(":phase-");
  if (phaseIdx > 0) return phaseKey.slice(0, phaseIdx);
  if (phaseKey.endsWith(":baseline") && phaseKey.length > ":baseline".length) {
    return phaseKey.slice(0, -":baseline".length);
  }
  return null;
}

export function isStoredAnchorForPhase(stored, phaseKey) {
  if (!stored || typeof stored !== "object" || !stored.anchor || typeof stored.anchor !== "object") {
    return false;
  }
  if (stored.phaseKey === phaseKey) return true;
  if (stored.carried === true && stored.anchor.passed !== false) {
    const fromScope = relatedGateMissionScope(stored.fromPhaseKey);
    const targetScope = relatedGateMissionScope(phaseKey);
    return Boolean(fromScope && targetScope && fromScope === targetScope);
  }
  return false;
}

function refreshAnchorTouchedPaths(anchor, repo, touchedPaths) {
  if (!anchor || typeof anchor !== "object" || !repo || !Array.isArray(touchedPaths) || !touchedPaths.length) {
    return anchor;
  }
  const targets = [...new Set(
    touchedPaths
      .map((p) => {
        const str = typeof p === "string" ? p : "";
        if (!str) return "";
        const rel = path.isAbsolute(str) ? path.relative(repo, str) : str;
        return normalizeRepoPath(rel);
      })
      .filter((rel) => rel && !isIgnoredOrchestratorPath(rel))
  )];
  if (!targets.length) return anchor;

  const fresh = captureAnchorTree(repo);
  if (!fresh || fresh.head !== anchor.head) return anchor;

  const nextDirty = { ...(anchor.dirty && typeof anchor.dirty === "object" ? anchor.dirty : {}) };
  for (const relPath of targets) {
    if (Object.prototype.hasOwnProperty.call(fresh.dirty, relPath)) {
      nextDirty[relPath] = fresh.dirty[relPath];
    } else {
      delete nextDirty[relPath];
    }
  }
  const sortedDirty = {};
  for (const key of Object.keys(nextDirty).sort()) {
    sortedDirty[key] = nextDirty[key];
  }
  const treeDigest = sha256Hex(JSON.stringify({ head: anchor.head, dirty: sortedDirty }));
  return { ...anchor, dirty: sortedDirty, treeDigest };
}

// Decide whether this gate attempt should run FULL or RELATED.
export function selectRetryGate({
  config,
  state,
  phaseKey,
  repo = null,
  currentTree = null,
  fileExists = null,
  forceFull = false,
  scanHook = null,
} = {}) {
  if (forceFull) return { mode: "full", reason: "forced_full" };
  if (retryGateMode(config) !== "related") return { mode: "full", reason: "disabled" };

  const stored = state?.[RELATED_GATE_STATE_KEY];
  if (!isStoredAnchorForPhase(stored, phaseKey)) {
    return { mode: "full", reason: "missing_anchor" };
  }

  const expectedDigest = relatedGateConfigDigest(config);
  if (stored.configDigest !== expectedDigest) {
    return { mode: "full", reason: "config_digest_changed" };
  }

  const tree = currentTree || (repo ? captureAnchorTree(repo) : null);
  if (!tree) {
    return { mode: "full", reason: "tree_capture_failed" };
  }

  const existsFn = fileExists || (repo ? ((rel) => fs.existsSync(path.join(repo, rel))) : null);
  const gc = stored.greenCheckpoint;
  const useGreenCheckpoint = Boolean(
    resolveRetryRelatedSinceGreen(config) &&
    gc &&
    typeof gc === "object" &&
    gc.head &&
    gc.treeDigest
  );
  const diffBase = useGreenCheckpoint ? gc : stored.anchor;
  const changes = diffAnchorTrees(diffBase, tree, { fileExists: existsFn });
  if (repo && changes.ok && !changes.headChanged) {
    changes.changed = changes.changed.filter((rel) => {
      const match = matchOrchestratorWrittenPath(repo, rel, state?.orchestratorWrittenFiles);
      return !match || (match.type !== "file" && match.type !== "symlink");
    });
  }
  const gateCommands = resolveGateCommands(config);
  const retryTestCommand = resolveRetryTestCommand(config);
  const allowDataFiles = isVitestRelatedGate({ gateCommands, retryTestCommand });
  const triggers = evaluateFullGateTriggers({
    changes,
    unresolvedTests: stored.unresolvedTests || [],
    maxFiles: resolveRetryMaxFiles(config),
    maxReaderTests: resolveRetryMaxReaderTests(config),
    fullGatePaths: resolveRetryFullGatePaths(config),
    repo,
    allowDataFiles,
    scanHook,
  });
  if (triggers.full) {
    return { mode: "full", reason: triggers.reason, details: triggers };
  }

  const commands = buildRelatedGateCommands({
    gateCommands,
    retryTestCommand,
    files: triggers.selectedFiles,
  });
  if (!commands) {
    return { mode: "full", reason: "cannot_derive_command", files: triggers.selectedFiles };
  }
  const origCommands = gateCommands.filter((cmd) => typeof cmd === "string" && cmd.trim());
  const testCommands = commands.filter((cmd, idx) => classifyGateCommandKind(origCommands[idx] || "") === "test");
  const greenCheckpointGateId = useGreenCheckpoint ? (gc.gateId || null) : null;

  return {
    mode: "related",
    commands,
    testCommands,
    files: triggers.selectedFiles,
    changedFiles: triggers.changedFiles,
    dataFiles: triggers.dataFiles,
    pathReaders: triggers.pathReaders,
    pathReaderTests: triggers.pathReaderTests,
    pathReaderSources: triggers.pathReaderSources,
    unresolvedTests: triggers.unresolvedTests,
    anchorGateId: stored.anchor.gateId,
    carriedFrom: stored.carried === true ? (stored.fromPhaseKey || null) : null,
    ...(useGreenCheckpoint ? { usedGreenCheckpoint: true, greenCheckpointGateId } : {}),
    label: formatRelatedGateLabel(triggers.selectedFiles.length, {
      pendingConfirmation: true,
      dataFiles: triggers.dataFiles,
      pathReaderCount: triggers.pathReaders.length,
      sinceGreenCheckpoint: useGreenCheckpoint,
    }),
  };
}

// Verify every expected test command in a RELATED gate actually ran to
// completion and exited 0 (no failures, timeouts, kills, partial/skipped
// gate-resume entries, docs-only skip, baseline exoneration, or infra/app-server errors).
export function didAllRelatedTestCommandsPass(gate, redGate = null) {
  if (!gate || typeof gate !== "object") return false;
  if (!gate.relatedGate || typeof gate.relatedGate !== "object") return false;
  if (gate.docsOnlySkip === true || gate.baselineExonerated === true) return false;
  if (redGate?.classification === "BASELINE_EXONERATED" || redGate?.infrastructure === true) return false;
  if (gate.reason === "app-server-start-failed" || gate.reason === "out-of-memory") return false;
  if (gate.timedOut === true || gate.shellBlocked === true) return false;
  if (gate.signal === "SIGKILL" || gate.exitCode === 137) return false;
  if (gate.resumedPartial === true || gate.resumedSkipped === true || gate.skipped === true) return false;

  const expectedTestCmds = Array.isArray(gate.relatedGate.testCommands) && gate.relatedGate.testCommands.length > 0
    ? gate.relatedGate.testCommands.filter((c) => typeof c === "string" && c.trim())
    : (Array.isArray(gate.commands)
      ? gate.commands.filter((c) => typeof c === "string" && c.trim() && classifyGateCommandKind(c) === "test")
      : []);
  if (expectedTestCmds.length === 0) return false;

  if (!Array.isArray(gate.results) || gate.results.length === 0) return false;

  for (const r of gate.results) {
    if (!r || typeof r !== "object") return false;
    if (classifyGateCommandKind(r.command) === "app-server" || r.reason === "app-server-start-failed") return false;
    if (r.shellBlocked === true) return false;
    if (r.ok === false && !r.timedOut && (r.signal === "SIGKILL" || r.exitCode === 137 || r.reason === "out-of-memory")) {
      return false;
    }
  }

  const isCleanPassingTestResult = (r) => Boolean(
    r &&
    r.ok === true &&
    r.exitCode === 0 &&
    !r.timedOut &&
    !r.signal &&
    !r.shellBlocked &&
    !r.resumedSkipped &&
    !r.resumedPartial &&
    !r.skipped &&
    r.reason !== "app-server-start-failed" &&
    r.reason !== "out-of-memory"
  );

  const usedIndices = new Set();
  for (const expectedCmd of expectedTestCmds) {
    const idx = gate.results.findIndex((r, i) => !usedIndices.has(i) && r && r.command === expectedCmd);
    if (idx < 0) return false;
    usedIndices.add(idx);
    if (!isCleanPassingTestResult(gate.results[idx])) return false;
  }

  for (let i = 0; i < gate.results.length; i++) {
    if (usedIndices.has(i)) continue;
    const r = gate.results[i];
    if (r && classifyGateCommandKind(r.command) === "test" && !isCleanPassingTestResult(r)) {
      return false;
    }
  }

  return true;
}

// Backlog #6 (i): a RELATED gate whose test commands all RAN TO COMPLETION
// (exit 0 or 1, no timeout/kill/partial resume/skip/infra failure) with a
// parseable vitest failure list may still advance the green checkpoint; the
// failed files are then carried as unresolved. Returns
// { complete, failedFiles }. complete=false whenever anything is uncertain.
export function analyzeCompletedRelatedTestRun(gate, redGate = null, { readLog = undefined } = {}) {
  const none = { complete: false, failedFiles: [] };
  if (!gate || typeof gate !== "object") return none;
  if (!gate.relatedGate || typeof gate.relatedGate !== "object") return none;
  if (gate.docsOnlySkip === true || gate.baselineExonerated === true) return none;
  if (redGate?.classification === "BASELINE_EXONERATED" || redGate?.infrastructure === true) return none;
  if (gate.reason === "app-server-start-failed" || gate.reason === "out-of-memory") return none;
  if (gate.timedOut === true || gate.shellBlocked === true) return none;
  if (gate.signal === "SIGKILL" || gate.exitCode === 137) return none;
  if (gate.resumedPartial === true || gate.resumedSkipped === true || gate.skipped === true) return none;
  if (!Array.isArray(gate.results) || gate.results.length === 0) return none;

  const expectedTestCmds = Array.isArray(gate.relatedGate.testCommands) && gate.relatedGate.testCommands.length > 0
    ? gate.relatedGate.testCommands.filter((c) => typeof c === "string" && c.trim())
    : (Array.isArray(gate.commands)
      ? gate.commands.filter((c) => typeof c === "string" && c.trim() && classifyGateCommandKind(c) === "test")
      : []);
  if (expectedTestCmds.length === 0) return none;

  const ranToCompletion = (r) => Boolean(
    r &&
    typeof r === "object" &&
    (r.exitCode === 0 || r.exitCode === 1) &&
    r.ok === (r.exitCode === 0) &&
    !r.timedOut &&
    !r.signal &&
    !r.shellBlocked &&
    !r.resumedSkipped &&
    !r.resumedPartial &&
    !r.skipped &&
    r.reason !== "app-server-start-failed" &&
    r.reason !== "out-of-memory" &&
    classifyGateCommandKind(r.command) !== "app-server"
  );

  const testResults = [];
  const usedIndices = new Set();
  for (const expectedCmd of expectedTestCmds) {
    const idx = gate.results.findIndex((r, i) => !usedIndices.has(i) && r && r.command === expectedCmd);
    if (idx < 0) return none;
    usedIndices.add(idx);
    testResults.push(gate.results[idx]);
  }
  for (let i = 0; i < gate.results.length; i++) {
    const r = gate.results[i];
    if (!r || typeof r !== "object") return none;
    if (classifyGateCommandKind(r.command) === "app-server" || r.reason === "app-server-start-failed" || r.shellBlocked === true) return none;
    if (!usedIndices.has(i) && classifyGateCommandKind(r.command) === "test") testResults.push(r);
  }

  const failedFiles = new Set();
  for (const r of testResults) {
    if (!ranToCompletion(r)) return none;
    if (r.ok === true) continue;
    const parsed = extractTestFailuresForBaseline({
      gate: { ok: false, results: [r] },
      ...(readLog ? { readLog } : {}),
    });
    if (!parsed.isVitest || parsed.truncated || parsed.failures.length === 0) return none;
    for (const f of parsed.failures) {
      if (typeof f?.file === "string" && f.file) failedFiles.add(normalizeRepoPath(f.file));
    }
  }
  return { complete: true, failedFiles: [...failedFiles].filter(Boolean).sort() };
}

// Record or advance the per-phase tests-green checkpoint separately from the
// full anchor whenever a RELATED gate's test commands all pass.
export function recordRelatedGateGreenCheckpoint({
  config,
  state,
  phaseKey,
  gate,
  redGate = null,
  repo = null,
  currentTree = null,
  gateId = null,
} = {}) {
  if (!state || typeof state !== "object") return false;
  if (retryGateMode(config) !== "related" || !resolveRetryRelatedSinceGreen(config)) return false;
  const prev = state[RELATED_GATE_STATE_KEY];
  if (!isStoredAnchorForPhase(prev, phaseKey)) return false;
  let failedFiles = [];
  if (!didAllRelatedTestCommandsPass(gate, redGate)) {
    const analysis = analyzeCompletedRelatedTestRun(gate, redGate);
    if (!analysis.complete || analysis.failedFiles.length === 0) return false;
    failedFiles = analysis.failedFiles;
  }
  const tree = currentTree || (repo ? captureAnchorTree(repo) : null);
  if (!tree) return false;
  const id = gateId || `green-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  state[RELATED_GATE_STATE_KEY] = {
    ...prev,
    greenCheckpoint: {
      treeDigest: tree.treeDigest,
      head: tree.head,
      dirty: tree.dirty,
      recordedAt: new Date().toISOString(),
      gateId: id,
      ...(failedFiles.length ? { withFailures: failedFiles.length, failedFiles } : {}),
    },
    ...(failedFiles.length
      ? {
        unresolvedTests: [...new Set([
          ...(Array.isArray(prev.unresolvedTests) ? prev.unresolvedTests.map(normalizeRepoPath).filter(Boolean) : []),
          ...failedFiles,
        ])].sort(),
      }
      : {}),
  };
  return true;
}

// Persist anchor (on full gates) and unresolved test set (on both full and
// related gates) into state[RELATED_GATE_STATE_KEY].
export function recordPhaseGateForRelatedRetry({
  config,
  state,
  phaseKey,
  gate,
  redGate = null,
  knownEntries = [],
  repo = null,
  currentTree = null,
  gateId = null,
  skipGreenCheckpoint = false,
  carryFailedFiles = [],
} = {}) {
  if (!state || typeof state !== "object") return false;
  if (retryGateMode(config) !== "related") return false;
  if (!gate || gate.docsOnlySkip || gate.reason === "app-server-start-failed" || redGate?.infrastructure === true) {
    return false;
  }

  const wasRelated = Boolean(gate.relatedGate);
  const prev = state[RELATED_GATE_STATE_KEY];
  const prevMatchesPhase = isStoredAnchorForPhase(prev, phaseKey);
  const prevUnresolved = (prevMatchesPhase && Array.isArray(prev.unresolvedTests))
    ? prev.unresolvedTests
    : [];

  const unresolvedTests = updateUnresolvedTests({
    prevUnresolved,
    gate,
    redGate,
    knownEntries,
    wasRelated,
    relatedFiles: gate.relatedGate?.files || [],
  });

  if (!wasRelated) {
    const tree = currentTree || (repo ? captureAnchorTree(repo) : null);
    if (!tree) {
      delete state[RELATED_GATE_STATE_KEY];
      return false;
    }
    const id = gateId || `full-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const passed = Boolean(
      gate.ok === true ||
      gate.baselineExonerated === true ||
      redGate?.classification === "BASELINE_EXONERATED"
    );
    state[RELATED_GATE_STATE_KEY] = {
      phaseKey,
      configDigest: relatedGateConfigDigest(config),
      anchor: {
        gateId: id,
        treeDigest: tree.treeDigest,
        head: tree.head,
        dirty: tree.dirty,
        passed,
        recordedAt: new Date().toISOString(),
      },
      unresolvedTests,
    };
    return true;
  }

  if (prevMatchesPhase && prev.anchor) {
    const { carried: _carried, fromPhaseKey: _fromPhaseKey, ...restPrev } = prev;
    // (i): files that failed in a run whose green checkpoint advanced stay unresolved
    // even if red-gate classification did not list them.
    const carried = (redGate?.classification === "BASELINE_EXONERATED" || redGate?.infrastructure === true || gate.ok === true)
      ? []
      : (Array.isArray(carryFailedFiles) ? carryFailedFiles.map(normalizeRepoPath).filter(Boolean) : []);
    state[RELATED_GATE_STATE_KEY] = {
      ...restPrev,
      phaseKey,
      unresolvedTests: carried.length ? [...new Set([...unresolvedTests, ...carried])].sort() : unresolvedTests,
    };
    if (!skipGreenCheckpoint) {
      recordRelatedGateGreenCheckpoint({
        config,
        state,
        phaseKey,
        gate,
        redGate,
        repo,
        currentTree,
        gateId,
      });
    }
    return true;
  }
  return false;
}

// Carry a passing full-gate anchor forward into the next phase so attempt 1
// can run a related gate instead of paying for a full suite immediately.
// Failed or missing anchors are deleted (same as clearRelatedGateState).
export function carryRelatedGateAnchorToNextPhase(state, { repo = null, touchedPaths = null } = {}) {
  if (!state || typeof state !== "object") return false;
  const stored = state[RELATED_GATE_STATE_KEY];
  const fromPhaseKey = stored && typeof stored === "object"
    ? (stored.phaseKey || (stored.carried === true ? stored.fromPhaseKey : null))
    : null;
  if (
    !stored ||
    typeof stored !== "object" ||
    !fromPhaseKey ||
    !stored.anchor ||
    typeof stored.anchor !== "object" ||
    stored.anchor.passed !== true
  ) {
    delete state[RELATED_GATE_STATE_KEY];
    return false;
  }
  const anchor = refreshAnchorTouchedPaths(stored.anchor, repo, touchedPaths);
  state[RELATED_GATE_STATE_KEY] = {
    carried: true,
    fromPhaseKey,
    phaseKey: null,
    configDigest: stored.configDigest ?? null,
    anchor,
    unresolvedTests: [],
  };
  return true;
}

// Seed Phase 1's carried anchor from a passing/accepted mission baseline check.
export function recordBaselineRelatedGateAnchor({
  config,
  state,
  fromPhaseKey,
  repo = null,
  currentTree = null,
  gateId = null,
} = {}) {
  if (!state || typeof state !== "object" || !fromPhaseKey) return false;
  if (retryGateMode(config) !== "related") return false;
  const tree = currentTree || (repo ? captureAnchorTree(repo) : null);
  if (!tree) return false;
  const id = gateId || `baseline-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
  state[RELATED_GATE_STATE_KEY] = {
    carried: true,
    fromPhaseKey,
    phaseKey: null,
    configDigest: relatedGateConfigDigest(config),
    anchor: {
      gateId: id,
      treeDigest: tree.treeDigest,
      head: tree.head,
      dirty: tree.dirty,
      passed: true,
      recordedAt: new Date().toISOString(),
    },
    unresolvedTests: [],
  };
  return true;
}

export function recordPendingConfirmation(state, {
  phaseKey,
  attempt = null,
  verifierRunId = null,
  verifierFindings = [],
  relatedGate = null,
  deltaDigest = null,
} = {}) {
  if (!state || typeof state !== "object" || !phaseKey) return null;
  const prev = state[RELATED_GATE_STATE_KEY] && typeof state[RELATED_GATE_STATE_KEY] === "object"
    ? state[RELATED_GATE_STATE_KEY]
    : { phaseKey };
  const pending = {
    phaseKey,
    attempt: Number.isFinite(attempt) ? attempt : null,
    verifierRunId: verifierRunId ?? null,
    verifierFindings: Array.isArray(verifierFindings) ? verifierFindings : [],
    relatedGate: relatedGate && typeof relatedGate === "object" ? relatedGate : null,
    deltaDigest: deltaDigest ?? null,
    recordedAt: new Date().toISOString(),
  };
  state[RELATED_GATE_STATE_KEY] = {
    ...prev,
    phaseKey: prev.phaseKey || phaseKey,
    pendingConfirmation: pending,
  };
  return pending;
}

export function getPendingConfirmation(state, phaseKey) {
  const stored = state?.[RELATED_GATE_STATE_KEY];
  if (!stored || typeof stored !== "object") return null;
  const pending = stored.pendingConfirmation;
  if (!pending || typeof pending !== "object") return null;
  if (phaseKey && pending.phaseKey !== phaseKey) return null;
  return pending;
}

export function clearPendingConfirmation(state) {
  const stored = state?.[RELATED_GATE_STATE_KEY];
  if (stored && typeof stored === "object" && Object.prototype.hasOwnProperty.call(stored, "pendingConfirmation")) {
    delete stored.pendingConfirmation;
  }
}

export function clearRelatedGateState(state) {
  if (state && typeof state === "object") {
    delete state[RELATED_GATE_STATE_KEY];
  }
}

export function recordConfirmationFailure(state, {
  phaseKey,
  verifierRunId = null,
  verifierFindings = [],
} = {}) {
  if (!state || typeof state !== "object" || !phaseKey) return null;
  const prev = state[RELATED_GATE_STATE_KEY] && typeof state[RELATED_GATE_STATE_KEY] === "object"
    ? state[RELATED_GATE_STATE_KEY]
    : { phaseKey };
  const failure = {
    phaseKey,
    verifierRunId: verifierRunId ?? null,
    verifierFindings: Array.isArray(verifierFindings) ? verifierFindings : [],
    recordedAt: new Date().toISOString(),
  };
  state[RELATED_GATE_STATE_KEY] = {
    ...prev,
    phaseKey: prev.phaseKey || phaseKey,
    confirmationFailure: failure,
  };
  return failure;
}

export function getConfirmationFailure(state, phaseKey) {
  const stored = state?.[RELATED_GATE_STATE_KEY];
  if (!stored || typeof stored !== "object") return null;
  const cf = stored.confirmationFailure;
  if (!cf || typeof cf !== "object") return null;
  if (phaseKey && cf.phaseKey !== phaseKey) return null;
  return cf;
}

export function clearConfirmationFailure(state) {
  const stored = state?.[RELATED_GATE_STATE_KEY];
  if (stored && typeof stored === "object" && Object.prototype.hasOwnProperty.call(stored, "confirmationFailure")) {
    delete stored.confirmationFailure;
    return true;
  }
  return false;
}

// Pure check: diff the stored anchor against currentTree (or repo) and return
// { testOnly: true, files } only when at least one file changed and every
// changed, deleted, and renamed path (including rename sources) is a test path.
export function changedOnlyTestFilesSinceAnchor({
  state,
  phaseKey = null,
  repo = null,
  currentTree = null,
  fileExists = null,
} = {}) {
  const stored = state?.[RELATED_GATE_STATE_KEY];
  if (!stored || typeof stored !== "object" || !stored.anchor || typeof stored.anchor !== "object") {
    return { testOnly: false, reason: "missing_anchor" };
  }
  if (phaseKey && !isStoredAnchorForPhase(stored, phaseKey)) {
    return { testOnly: false, reason: "missing_anchor" };
  }

  const tree = currentTree || (repo ? captureAnchorTree(repo) : null);
  if (!tree) {
    return { testOnly: false, reason: "tree_capture_failed" };
  }

  const existsFn = fileExists || (repo ? ((rel) => fs.existsSync(path.join(repo, rel))) : null);
  const changes = diffAnchorTrees(stored.anchor, tree, { fileExists: existsFn });
  if (!changes || changes.ok !== true) {
    return { testOnly: false, reason: changes?.reason || "diff_error" };
  }
  if (changes.headChanged) {
    return { testOnly: false, reason: "head_changed" };
  }

  const changed = Array.isArray(changes.changed) ? changes.changed.map(normalizeRepoPath).filter(Boolean) : [];
  const deleted = Array.isArray(changes.deleted) ? changes.deleted.map(normalizeRepoPath).filter(Boolean) : [];
  const renamed = Array.isArray(changes.renamed) ? changes.renamed.map(normalizeRepoPath).filter(Boolean) : [];
  const files = [...new Set([...changed, ...deleted, ...renamed])].sort();

  if (files.length === 0) {
    return { testOnly: false, reason: "no_changes" };
  }

  for (const file of files) {
    if (!isTestFilePath(file)) {
      return { testOnly: false, reason: "non_test_file", file };
    }
    const anchorFrom = normalizeRepoPath(stored.anchor.dirty?.[file]?.from);
    if (anchorFrom && !isTestFilePath(anchorFrom)) {
      return { testOnly: false, reason: "non_test_file", file: anchorFrom };
    }
  }

  for (const file of renamed) {
    const renameFrom = normalizeRepoPath(tree.dirty?.[file]?.from);
    if (renameFrom && !isTestFilePath(renameFrom)) {
      return { testOnly: false, reason: "non_test_file", file: renameFrom };
    }
  }

  return { testOnly: true, files };
}
