// Backlog #4 (Part 4A): related retry gates.
// Pure selection, full-gate trigger checks, config/tree digesting, vitest
// related command derivation, and per-phase anchor/unresolved-test state.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { classifyGateCommandKind } from "./red-gate-classifier.mjs";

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
  "**/messages/**",
  "**/i18n/**",
  "**/locales/**",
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
export const RELATED_GATE_STATE_KEY = "phaseRelatedGate";

// Action step (3): only .ts/.tsx/.js/.jsx/.mjs are code files eligible for
// related-only retry gates; every other extension forces a full gate.
export const RELATED_GATE_CODE_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs"]);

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
    retry_full_gate_paths: resolveRetryFullGatePaths(config),
  };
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
function tokenizeSimpleCommand(command) {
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

function unquoteToken(tok) {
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

// Action step (3): evaluate full-gate triggers on the changed files since anchor.
export function evaluateFullGateTriggers({
  changes,
  unresolvedTests = [],
  maxFiles = DEFAULT_RETRY_MAX_FILES,
  fullGatePaths = DEFAULT_RETRY_FULL_GATE_PATHS,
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

  for (const file of changedFiles) {
    if (!isCodeFilePath(file)) {
      return { full: true, reason: "non_code_file", file, selectedFiles: [] };
    }
  }

  for (const file of changedFiles) {
    if (matchesFullGatePath(file, fullGatePaths)) {
      return { full: true, reason: "shared_or_config_path", file, selectedFiles: [] };
    }
  }

  const unresolved = Array.isArray(unresolvedTests)
    ? unresolvedTests.map(normalizeRepoPath).filter(Boolean)
    : [];
  const selectedFiles = [...new Set([...changedFiles, ...unresolved])].sort();

  if (selectedFiles.length === 0) {
    return { full: true, reason: "empty_selection", selectedFiles: [] };
  }
  if (changedFiles.length > maxFiles || selectedFiles.length > maxFiles) {
    return {
      full: true,
      reason: "too_many_files",
      count: Math.max(changedFiles.length, selectedFiles.length),
      maxFiles,
      selectedFiles,
    };
  }

  return { full: false, reason: null, selectedFiles, changedFiles, unresolvedTests: unresolved };
}

// Action step (6): label for WATCH-REPORT gate row and verifier brief line.
export const FULL_CONFIRMATION_LABEL = "FULL CONFIRMATION";
export const FULL_CONFIRMATION_PASS_LABEL = "FULL CONFIRMATION PASS";
export const FULL_CONFIRMATION_FAIL_LABEL = "FULL CONFIRMATION FAIL";

export function formatRelatedGateLabel(fileCount, { pendingConfirmation = true } = {}) {
  const n = Number.isFinite(fileCount) ? Math.max(0, Math.floor(fileCount)) : 0;
  const base = `RELATED GATE (${n} files)`;
  return pendingConfirmation ? `${base} — full confirmation pending` : base;
}

export function formatFullConfirmationLabel(gate) {
  if (!gate || gate.status === "running") return FULL_CONFIRMATION_LABEL;
  const passed = gate.ok === true
    || gate.baselineExonerated === true
    || gate.redGate?.classification === "BASELINE_EXONERATED";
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

// Decide whether this gate attempt should run FULL or RELATED.
export function selectRetryGate({
  config,
  state,
  phaseKey,
  repo = null,
  currentTree = null,
  fileExists = null,
  forceFull = false,
} = {}) {
  if (forceFull) return { mode: "full", reason: "forced_full" };
  if (retryGateMode(config) !== "related") return { mode: "full", reason: "disabled" };

  const stored = state?.[RELATED_GATE_STATE_KEY];
  if (!stored || typeof stored !== "object" || stored.phaseKey !== phaseKey || !stored.anchor) {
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
  const changes = diffAnchorTrees(stored.anchor, tree, { fileExists: existsFn });
  const triggers = evaluateFullGateTriggers({
    changes,
    unresolvedTests: stored.unresolvedTests || [],
    maxFiles: resolveRetryMaxFiles(config),
    fullGatePaths: resolveRetryFullGatePaths(config),
  });
  if (triggers.full) {
    return { mode: "full", reason: triggers.reason, details: triggers };
  }

  const commands = buildRelatedGateCommands({
    gateCommands: resolveGateCommands(config),
    retryTestCommand: resolveRetryTestCommand(config),
    files: triggers.selectedFiles,
  });
  if (!commands) {
    return { mode: "full", reason: "cannot_derive_command", files: triggers.selectedFiles };
  }
  const origCommands = resolveGateCommands(config).filter((cmd) => typeof cmd === "string" && cmd.trim());
  const testCommands = commands.filter((cmd, idx) => classifyGateCommandKind(origCommands[idx] || "") === "test");

  return {
    mode: "related",
    commands,
    testCommands,
    files: triggers.selectedFiles,
    changedFiles: triggers.changedFiles,
    unresolvedTests: triggers.unresolvedTests,
    anchorGateId: stored.anchor.gateId,
    label: formatRelatedGateLabel(triggers.selectedFiles.length, { pendingConfirmation: true }),
  };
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
} = {}) {
  if (!state || typeof state !== "object") return false;
  if (retryGateMode(config) !== "related") return false;
  if (!gate || gate.docsOnlySkip || gate.reason === "app-server-start-failed" || redGate?.infrastructure === true) {
    return false;
  }

  const wasRelated = Boolean(gate.relatedGate);
  const prev = state[RELATED_GATE_STATE_KEY];
  const prevUnresolved = (prev && prev.phaseKey === phaseKey && Array.isArray(prev.unresolvedTests))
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
    state[RELATED_GATE_STATE_KEY] = {
      phaseKey,
      configDigest: relatedGateConfigDigest(config),
      anchor: {
        gateId: id,
        treeDigest: tree.treeDigest,
        head: tree.head,
        dirty: tree.dirty,
        recordedAt: new Date().toISOString(),
      },
      unresolvedTests,
    };
    return true;
  }

  if (prev && prev.phaseKey === phaseKey && prev.anchor) {
    state[RELATED_GATE_STATE_KEY] = {
      ...prev,
      unresolvedTests,
    };
    return true;
  }
  return false;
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
