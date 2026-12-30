import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseGateCountsFromLog, parseFailingTestTitles, parseFailingTestErrors, parseVitestGateLog } from "./gate-log-parser.mjs";
import { classifyGateCommandKind, extractGateTestFailures } from "./red-gate-classifier.mjs";
import { normalizeErrorMessage, normalizeKnownFailurePath } from "./mission-known-failures.mjs";
import { redactBrowserOutput } from "./verifier-browser.mjs";

export const BASELINE_CHECK_KINDS = Object.freeze(["gate", "final", "extra", "auto"]);
export const BASELINE_RESUME_FILENAME = "baseline-resume.json";
export const BASELINE_FIX_FILENAME = "BASELINE-FIX.md";
export const DEFAULT_BASELINE_FIX_MAX_LINES = 200;
export const COMPLETED_WITH_ACCEPTED_BASELINE = "COMPLETED WITH ACCEPTED BASELINE FAILURES";
export const AUTO_DETECTED_SKIP_HINT = "auto-detected — add it to `tests.baseline_skip` if it is not a real check";

// Exact hint for one auto-detected command: `baseline_skip` matches tsconfig PATHS, not
// commands, so name the path read back from `-p <path>` (generic text if none).
export function autoSkipHint(command) {
  const m = String(command || "").match(/(?:^|\s)(?:-p|--project)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))/);
  const tsconfig = m ? (m[1] || m[2] || m[3]) : null;
  return tsconfig
    ? `auto-detected — add "${tsconfig}" to \`tests.baseline_skip\` if it is not a real check`
    : AUTO_DETECTED_SKIP_HINT;
}
export const DEFAULT_AUTO_BASELINE_TIMEOUT_MS = 15 * 60 * 1000;

export function baselineCommandTimeoutMs(entry, config = {}) {
  const configured = Number(
    config?.gates?.timeout_ms ??
    config?.gates?.command_timeout_ms ??
    config?.policy?.gate_timeout_ms
  );
  if (Number.isFinite(configured) && configured > 0) return configured;
  if (entry?.kind === "auto") return DEFAULT_AUTO_BASELINE_TIMEOUT_MS;
  return null;
}

const TSCONFIG_SKIP_DIRS = new Set([
  "node_modules",
  ".next",
  "dist",
  "build",
  "coverage",
  ".autopilot",
  ".git",
  ".turbo",
  ".cache",
  "out",
  "tmp",
  "temp",
  "fixtures",
  "__fixtures__",
  "test-fixtures",
]);

const TSCONFIG_FILE_RE = /^tsconfig(?:\.[^.]+)*\.json$/i;

function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

// Build the ordered, de-duplicated baseline command list from config plus any
// optional extra/auto entries (Part 2: gate -> final -> extra -> auto; first kind wins).
export function buildBaselineCommandList(config, extraEntries = []) {
  const gateCmds = Array.isArray(config?.gates?.commands)
    ? config.gates.commands
    : (Array.isArray(config?.tests?.gate_commands) ? config.tests.gate_commands : []);
  const finalCmds = Array.isArray(config?.gates?.final_commands)
    ? config.gates.final_commands
    : (Array.isArray(config?.tests?.final_gate_commands) ? config.tests.final_gate_commands : []);
  const extraCmds = Array.isArray(config?.gates?.baseline_extra_commands)
    ? config.gates.baseline_extra_commands
    : (Array.isArray(config?.tests?.baseline_extra_commands) ? config.tests.baseline_extra_commands : []);

  const raw = [];
  for (const cmd of gateCmds) {
    if (typeof cmd === "string" && cmd.trim()) raw.push({ kind: "gate", command: cmd.trim() });
  }
  for (const cmd of finalCmds) {
    if (typeof cmd === "string" && cmd.trim()) raw.push({ kind: "final", command: cmd.trim() });
  }
  for (const cmd of extraCmds) {
    if (typeof cmd === "string" && cmd.trim()) raw.push({ kind: "extra", command: cmd.trim() });
  }
  for (const entry of Array.isArray(extraEntries) ? extraEntries : []) {
    if (!entry || typeof entry !== "object") continue;
    const cmd = typeof entry.command === "string" ? entry.command.trim() : "";
    if (!cmd) continue;
    const kind = BASELINE_CHECK_KINDS.includes(entry.kind) ? entry.kind : "extra";
    raw.push({
      kind,
      command: cmd,
      ...(typeof entry.note === "string" && entry.note.trim() ? { note: entry.note.trim() } : {}),
    });
  }

  const seen = new Set();
  const deduped = [];
  for (const item of raw) {
    if (seen.has(item.command)) continue;
    seen.add(item.command);
    deduped.push({ index: deduped.length, ...item });
  }
  return deduped;
}

// JSONC parser for tsconfig*.json (handles // comments, /* */ comments, trailing commas).
export function parseJsonc(raw) {
  const src = String(raw ?? "");
  let out = "";
  let inString = false;
  let quote = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (inString) {
      out += ch;
      if (ch === "\\" && i + 1 < src.length) {
        out += src[++i];
      } else if (ch === quote) {
        inString = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  const cleaned = out.replace(/,\s*([}\]])/g, "$1");
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

export function isSettingsOnlyTsconfig(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return true;
  const hasInclude = Array.isArray(parsed.include) && parsed.include.length > 0;
  const hasFiles = Array.isArray(parsed.files) && parsed.files.length > 0;
  return !hasInclude && !hasFiles;
}

function normalizeRelPosix(p) {
  return String(p || "")
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "");
}

function globToRegExp(glob) {
  let re = "^";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      re += "\\" + ch;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re);
}

export function matchesBaselineSkip(relPath, patterns) {
  const norm = normalizeRelPosix(relPath);
  if (!norm || !Array.isArray(patterns) || !patterns.length) return false;
  for (const raw of patterns) {
    if (typeof raw !== "string") continue;
    const pat = normalizeRelPosix(raw.trim());
    if (!pat) continue;
    if (norm === pat) return true;
    if (pat.includes("*") || pat.includes("?")) {
      try {
        if (globToRegExp(pat).test(norm)) return true;
      } catch { /* ignore invalid pattern */ }
    }
  }
  return false;
}

function splitCompoundCommand(cmd) {
  const parts = [];
  let cur = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (inSingle) {
      cur += ch;
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      cur += ch;
      if (ch === "\\" && i + 1 < cmd.length) {
        cur += cmd[++i];
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") { inSingle = true; cur += ch; continue; }
    if (ch === '"') { inDouble = true; cur += ch; continue; }
    if (ch === ";" || (ch === "&" && cmd[i + 1] === "&")) {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
      if (ch === "&") i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function readPackageJsonSafe(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, "package.json"), "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function resolveWorkspaceDir(repo, wsToken, cwdRel) {
  const clean = normalizeRelPosix(String(wsToken || "").replace(/^["']|["']$/g, ""));
  if (!clean) return null;
  const direct = cwdRel ? normalizeRelPosix(path.posix.join(cwdRel, clean)) : clean;
  if (fs.existsSync(path.join(repo, direct, "package.json"))) return direct;
  if (fs.existsSync(path.join(repo, clean, "package.json"))) return clean;
  // Fall back to matching workspace package name in common monorepo roots.
  const rootPkg = readPackageJsonSafe(repo);
  const wsGlobs = Array.isArray(rootPkg?.workspaces)
    ? rootPkg.workspaces
    : (Array.isArray(rootPkg?.workspaces?.packages) ? rootPkg.workspaces.packages : ["apps/*", "packages/*"]);
  for (const g of wsGlobs) {
    if (typeof g !== "string") continue;
    const base = normalizeRelPosix(g.replace(/\/\*+$/, ""));
    const absBase = path.join(repo, base);
    let entries = [];
    try { entries = fs.readdirSync(absBase, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const candRel = normalizeRelPosix(path.posix.join(base, ent.name));
      const pkg = readPackageJsonSafe(path.join(repo, candRel));
      if (pkg?.name === clean) return candRel;
    }
  }
  return null;
}

function joinPosixRel(baseRel, target) {
  const cleanTarget = String(target || "").replace(/^["']|["']$/g, "").trim();
  if (!cleanTarget) return normalizeRelPosix(baseRel);
  const joined = baseRel ? path.posix.normalize(path.posix.join(baseRel, cleanTarget)) : path.posix.normalize(cleanTarget);
  return normalizeRelPosix(joined);
}

// Practical coverage rule (2.2):
// - `tsc -p <file>` / `tsc --project <file>` covers `<file>` (resolved in cwd)
// - bare `tsc` covers `tsconfig.json` in the directory it runs in
// - `npm run <script>` / `npm run <script> --workspace=<dir>` reads package.json
//   scripts and follows `npm run` chains up to 3 levels.
// If unsure, do NOT add to covered (fail-safe: check runs).
export function collectCoveredTsconfigs(repo, commands) {
  const covered = new Set();
  const visited = new Set();

  const inspectCommand = (rawCmd, cwdRel, depth) => {
    if (depth > 3 || typeof rawCmd !== "string" || !rawCmd.trim()) return;
    const visitKey = `${depth}:${cwdRel}:${rawCmd.trim()}`;
    if (visited.has(visitKey)) return;
    visited.add(visitKey);

    let activeCwd = cwdRel;
    for (const part of splitCompoundCommand(rawCmd)) {
      const cdMatch = part.match(/^cd\s+("([^"]+)"|'([^']+)'|(\S+))\s*$/);
      if (cdMatch) {
        activeCwd = joinPosixRel(activeCwd, cdMatch[2] || cdMatch[3] || cdMatch[4]);
        continue;
      }

      // Direct tsc / vue-tsc invocation
      // Also `node <path>/typescript/bin/tsc` and `<path>/.bin/tsc` (a path before `tsc`).
      const isTsc = /(?:^|\s)(?:(?:npx|pnpm\s+exec|yarn|bunx)\s+)?(?:\.\/node_modules\/\.bin\/)?(?:vue-)?tsc(?:\s|$)/.test(part)
        || /[\\/](?:\.bin|bin)[\\/](?:vue-)?tsc(?:\s|$)/.test(part);
      if (isTsc) {
        const projMatches = [...part.matchAll(/(?:^|\s)(?:-p|--project)(?:=|\s+)("([^"]+)"|'([^']+)'|([^\s;|&]+))/g)];
        if (projMatches.length > 0) {
          for (const m of projMatches) {
            const target = m[2] || m[3] || m[4];
            let resolved = joinPosixRel(activeCwd, target);
            if (!resolved.endsWith(".json")) {
              resolved = normalizeRelPosix(path.posix.join(resolved, "tsconfig.json"));
            }
            if (resolved) covered.add(resolved);
          }
        } else {
          covered.add(activeCwd ? normalizeRelPosix(path.posix.join(activeCwd, "tsconfig.json")) : "tsconfig.json");
        }
        continue;
      }

      // npm run <script> [--workspace=<dir> | -w <dir>]
      const npmRunMatch = part.match(/\bnpm\b.*?\brun\s+([^\s;|&]+)/);
      if (npmRunMatch) {
        const scriptName = npmRunMatch[1].replace(/^["']|["']$/g, "");
        const wsMatch = part.match(/(?:--workspace|-w)(?:=|\s+)("([^"]+)"|'([^']+)'|([^\s;|&]+))/);
        let targetDir = activeCwd;
        if (wsMatch) {
          const wsDir = resolveWorkspaceDir(repo, wsMatch[2] || wsMatch[3] || wsMatch[4], activeCwd);
          if (!wsDir) continue;
          targetDir = wsDir;
        }
        const pkg = readPackageJsonSafe(path.join(repo, targetDir));
        const body = pkg?.scripts?.[scriptName];
        if (typeof body === "string" && body.trim()) {
          inspectCommand(body, targetDir, depth + 1);
        }
        continue;
      }

      // pnpm --filter <ws> [run] <script> or pnpm -C <dir> [run] <script>
      const pnpmMatch = part.match(/\bpnpm\s+(?:(?:-C|--dir)\s+("([^"]+)"|'([^']+)'|(\S+))|(?:--filter|-F)\s+("([^"]+)"|'([^']+)'|(\S+)))\s+(?:run\s+)?([^\s;|&-][^\s;|&]*)/);
      if (pnpmMatch) {
        const wsToken = pnpmMatch[2] || pnpmMatch[3] || pnpmMatch[4] || pnpmMatch[6] || pnpmMatch[7] || pnpmMatch[8];
        const scriptName = pnpmMatch[9];
        const wsDir = resolveWorkspaceDir(repo, wsToken, activeCwd);
        if (wsDir) {
          const pkg = readPackageJsonSafe(path.join(repo, wsDir));
          const body = pkg?.scripts?.[scriptName];
          if (typeof body === "string" && body.trim()) {
            inspectCommand(body, wsDir, depth + 1);
          }
        }
        continue;
      }

      // yarn --cwd <dir> [run] <script>
      const yarnMatch = part.match(/\byarn\s+--cwd\s+("([^"]+)"|'([^']+)'|(\S+))\s+(?:run\s+)?([^\s;|&-][^\s;|&]*)/);
      if (yarnMatch) {
        const wsToken = yarnMatch[2] || yarnMatch[3] || yarnMatch[4];
        const scriptName = yarnMatch[5];
        const wsDir = resolveWorkspaceDir(repo, wsToken, activeCwd);
        if (wsDir) {
          const pkg = readPackageJsonSafe(path.join(repo, wsDir));
          const body = pkg?.scripts?.[scriptName];
          if (typeof body === "string" && body.trim()) {
            inspectCommand(body, wsDir, depth + 1);
          }
        }
      }
    }
  };

  for (const cmd of Array.isArray(commands) ? commands : []) {
    inspectCommand(cmd, "", 0);
  }
  return covered;
}

function scanTsconfigFiles(dir, repo, out) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (TSCONFIG_SKIP_DIRS.has(entry.name) || entry.name.startsWith(".tmp")) continue;
      scanTsconfigFiles(path.join(dir, entry.name), repo, out);
    } else if (entry.isFile() && TSCONFIG_FILE_RE.test(entry.name)) {
      const rel = normalizeRelPosix(path.relative(repo, path.join(dir, entry.name)));
      if (rel) out.push(rel);
    }
  }
}

// Auto-detect uncovered tsconfig*.json files at check time (nothing written to config).
export function detectUncoveredTsconfigs(repo, config = {}, existingCommands = null) {
  if (!repo || typeof repo !== "string") return [];
  const allCandidates = [];
  scanTsconfigFiles(repo, repo, allCandidates);
  if (!allCandidates.length) return [];

  const commandsToInspect = Array.isArray(existingCommands)
    ? existingCommands
    : buildBaselineCommandList(config).map((e) => e.command);
  const covered = collectCoveredTsconfigs(repo, commandsToInspect);
  const skipPatterns = Array.isArray(config?.gates?.baseline_skip)
    ? config.gates.baseline_skip
    : (Array.isArray(config?.tests?.baseline_skip) ? config.tests.baseline_skip : []);

  const detected = [];
  for (const rel of allCandidates) {
    if (covered.has(rel)) continue;
    if (matchesBaselineSkip(rel, skipPatterns)) continue;
    let raw = "";
    try { raw = fs.readFileSync(path.join(repo, rel), "utf8"); } catch { continue; }
    const parsed = parseJsonc(raw);
    if (isSettingsOnlyTsconfig(parsed)) continue;
    detected.push({
      kind: "auto",
      command: `npx tsc --noEmit -p ${rel}`,
      note: "auto-detected",
      tsconfig: rel,
    });
  }
  return detected;
}

function isAutopilotInternalPath(relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/").replace(/^\.\/+/, "");
  return norm === ".autopilot" || norm.startsWith(".autopilot/");
}

function hashFileInto(hash, repo, relPath) {
  const abs = path.join(repo, relPath);
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch {
    hash.update(`MISSING:${relPath}\0`);
    return;
  }
  if (st.isSymbolicLink()) {
    let target = "";
    try { target = fs.readlinkSync(abs); } catch {}
    hash.update(`LINK:${relPath}->${target}\0`);
    return;
  }
  if (st.isDirectory()) {
    hash.update(`DIR:${relPath}\0`);
    return;
  }
  if (st.isFile()) {
    hash.update(`FILE:${relPath}:${st.size}\0`);
    hash.update(fs.readFileSync(abs));
    hash.update("\0");
  }
}

function walkTreeFiles(dir, repo, out) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === ".autopilot" || entry.name === "node_modules") continue;
    const abs = path.join(dir, entry.name);
    const rel = path.relative(repo, abs).replace(/\\/g, "/");
    if (entry.isDirectory()) {
      walkTreeFiles(abs, repo, out);
    } else {
      out.push(rel);
    }
  }
}

function hashSingleEntry(repo, relPath) {
  const hash = crypto.createHash("sha256");
  hashFileInto(hash, repo, relPath);
  return hash.digest("hex");
}

function isDeletedGitXy(xy, repo, relPath) {
  if (xy[0] === "D" || xy[1] === "D") return true;
  return !fs.existsSync(path.join(repo, relPath));
}

// Capture both the deterministic tree digest (excluding `.autopilot/`) AND the
// git HEAD + per-file working-tree snapshot so a subsequent resume after
// `baseline_red` can compute exact changed files between that state and now.
export function captureBaselineTreeSnapshot(repo) {
  const hasGit = fs.existsSync(path.join(repo, ".git"));
  if (hasGit) {
    let head = "UNBORN";
    try {
      head = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repo,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim() || "UNBORN";
    } catch (err) {
      const stderr = String(err?.stderr || err?.message || "");
      // Unborn HEAD (fresh `git init` with no commits) is valid; other git errors must fail closed.
      if (!/ambiguous argument 'HEAD'|unknown revision|needed a single revision/i.test(stderr)) {
        throw new Error(`baseline tree digest failed (git rev-parse HEAD): ${stderr.trim() || err?.message}`);
      }
    }

    let statusRaw = "";
    try {
      statusRaw = execFileSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
        cwd: repo,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const stderr = String(err?.stderr || err?.message || "");
      throw new Error(`baseline tree digest failed (git status): ${stderr.trim() || err?.message}`);
    }

    const hash = crypto.createHash("sha256");
    hash.update(`GIT:${head}\0`);

    const tokens = statusRaw.split("\0");
    const dirtyEntries = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) continue;
      const xy = tok.slice(0, 2);
      const filePath = tok.slice(3);
      let origPath = null;
      if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") {
        origPath = tokens[++i] || null;
      }
      if (!filePath || isAutopilotInternalPath(filePath)) continue;
      dirtyEntries.push({ xy, filePath, origPath });
    }
    dirtyEntries.sort((a, b) => a.filePath.localeCompare(b.filePath));
    const dirty = Object.create(null);
    for (const item of dirtyEntries) {
      hash.update(`STATUS:${item.xy}:${item.filePath}:${item.origPath || ""}\0`);
      hashFileInto(hash, repo, item.filePath);
      const normPath = normalizeRelPosix(item.filePath);
      const deleted = isDeletedGitXy(item.xy, repo, item.filePath);
      const renamed = item.xy[0] === "R" || item.xy[1] === "R";
      const fileHash = deleted ? null : hashSingleEntry(repo, item.filePath);
      dirty[normPath] = {
        xy: item.xy,
        deleted,
        renamed,
        ...(item.origPath ? { from: normalizeRelPosix(item.origPath) } : {}),
        hash: fileHash,
      };
    }
    const worktreeChanges = Object.keys(dirty).sort();
    const sortedDirty = {};
    for (const k of worktreeChanges) sortedDirty[k] = dirty[k];
    const worktreeHash = sha256Hex(JSON.stringify(sortedDirty));
    return {
      isGit: true,
      head,
      dirty: sortedDirty,
      worktreeChanges,
      worktreeHash,
      treeDigest: hash.digest("hex"),
    };
  }

  // Non-git directory fallback (e.g. unit test fixtures without `.git`).
  const hash = crypto.createHash("sha256");
  hash.update("FS:\0");
  const files = [];
  walkTreeFiles(repo, repo, files);
  for (const rel of files) {
    hashFileInto(hash, repo, rel);
  }
  const treeDigest = hash.digest("hex");
  return {
    isGit: false,
    head: null,
    dirty: null,
    worktreeChanges: [],
    worktreeHash: treeDigest,
    treeDigest,
  };
}

// Compute a deterministic digest of the real working tree, excluding `.autopilot/`
// so saving state/watch/gate logs during the baseline check does not invalidate it.
export function computeRepoTreeDigest(repo) {
  return captureBaselineTreeSnapshot(repo).treeDigest;
}

export function computeBaselineConfigDigest(entries, config = {}) {
  const baselineSkip = Array.isArray(config?.gates?.baseline_skip)
    ? config.gates.baseline_skip
    : (Array.isArray(config?.tests?.baseline_skip) ? config.tests.baseline_skip : []);
  const payload = {
    entries: (Array.isArray(entries) ? entries : []).map((e) => ({
      kind: e.kind || "gate",
      command: e.command,
    })),
    baselineSkip: [...baselineSkip],
    networkIsolation: config?.gates?.network_isolation !== false,
    envAllowlist: Array.isArray(config?.gates?.env_allowlist) ? [...config.gates.env_allowlist].sort() : [],
    timeoutRerunCommand: config?.gates?.timeout_rerun_command ?? null,
    appServer: config?.app_server ?? config?.tests?.app_server ?? null,
  };
  return sha256Hex(JSON.stringify(payload));
}

// Digest of the settings that change what a baseline result MEANS but are not the
// command list: a resume matches previous results by command text, so adding or
// removing a command (or a `baseline_skip` entry, which only changes the list) must
// not look like a config change.
export function computeBaselineSettingsDigest(config = {}) {
  return sha256Hex(JSON.stringify({
    networkIsolation: config?.gates?.network_isolation !== false,
    envAllowlist: Array.isArray(config?.gates?.env_allowlist) ? [...config.gates.env_allowlist].sort() : [],
    timeoutRerunCommand: config?.gates?.timeout_rerun_command ?? null,
    appServer: config?.app_server ?? config?.tests?.app_server ?? null,
  }));
}

export function computeBaselineDigest({ treeDigest, entries, config = {} }) {
  if (typeof treeDigest !== "string" || !treeDigest) {
    throw new Error("computeBaselineDigest requires a non-empty treeDigest");
  }
  const configDigest = computeBaselineConfigDigest(entries, config);
  return sha256Hex(`${treeDigest}|${configDigest}`);
}

// Check whether implementation has already started (any phase progress:
// phaseIndex > 0, a phase checkpoint, or implementation runs recorded).
export function hasImplementationStarted(state, { checkpoint = null, implementationRunsCount = 0 } = {}) {
  if (typeof state?.phaseIndex === "number" && state.phaseIndex > 0) return true;
  if (checkpoint || state?.phaseExecutionCheckpoint || state?.checkpoint) return true;
  if (typeof implementationRunsCount === "number" && implementationRunsCount > 0) return true;
  return false;
}

// Decide whether the baseline check should run at this point in the mission.
// - Planning-only commands (`ap plan`, `ap spec`, `ap run --stage planning`) skip it.
// - Missions started before this feature (no `state.baselineCheck`) skip it so a
//   mid-mission resume never runs the baseline check on an in-progress tree.
// - Once passed (or accepted in Part 4) for this mission, never runs twice.
// - At pre-implementation sites, skip if implementation already started.
// - Runs ONLY when `state.baselineCheck` exists with status `pending|running|failed`.
export function isBaselineCheckEnabled(config) {
  return config?.gates?.baseline_check !== false && config?.tests?.baseline_check !== false;
}

export function isBaselineReuseOnResumeEnabled(config) {
  return config?.gates?.baseline_reuse_on_resume !== false && config?.tests?.baseline_reuse_on_resume !== false;
}

export function shouldRunBaselineCheck(state, {
  command = null,
  activeStage = null,
  config = null,
  enabled = null,
  digest = null,
  requireSameDigest = false,
  site = null,
  checkpoint = null,
  implementationRunsCount = 0,
  implementationStarted = null,
} = {}) {
  const cmd = command ?? state?.command ?? null;
  const stopAfter = cmd?.stopAfter ?? null;
  if (stopAfter === "planning" || activeStage === "planning") {
    return { run: false, reason: "planning_only" };
  }
  const isEnabled = enabled !== null ? Boolean(enabled) : (config !== null ? isBaselineCheckEnabled(config) : true);
  if (!isEnabled) {
    return { run: false, reason: "disabled" };
  }
  const prev = state?.baselineCheck;
  if (!prev || typeof prev !== "object") {
    return { run: false, reason: "mission_started_before_baseline_check" };
  }
  if (prev.status === "passed" || prev.status === "accepted") {
    if (!requireSameDigest || !digest || prev.digest === digest) {
      return { run: false, reason: prev.status === "accepted" ? "already_accepted" : "already_passed" };
    }
  }
  if (prev.status === "skipped" && prev.reason !== "disabled") {
    return { run: false, reason: prev.reason || "skipped" };
  }
  if (site === "pre_implementation") {
    const started = implementationStarted === true || hasImplementationStarted(state, { checkpoint, implementationRunsCount });
    if (started) {
      return { run: false, reason: "implementation_started" };
    }
  }
  if (prev.status === "failed") {
    return { run: true, reason: "retry_after_failed" };
  }
  if (prev.status === "running") {
    return { run: true, reason: "resume_running" };
  }
  if (prev.status === "pending" || (prev.status === "skipped" && prev.reason === "disabled")) {
    return { run: true, reason: "pending" };
  }
  return { run: false, reason: "mission_started_before_baseline_check" };
}

// Pure resume-plan helper: given an existing resume record (same shape as gate-resume.mjs),
// expected digest key, and current command list, decides which commands can be reused
// (already finished on the exact same tree+config) and which must run.
export function planBaselineResume({ resumeRecord, expectedKey, entries }) {
  const list = Array.isArray(entries) ? entries : [];
  const commands = list.map((e) => e.command);
  const fullRun = () => ({
    resumed: false,
    skippedIndices: [],
    remainingIndices: list.map((_, i) => i),
    reusedByIndex: {},
  });
  if (!resumeRecord || typeof resumeRecord !== "object") return fullRun();
  if (resumeRecord.completed !== false) return fullRun();
  if (!expectedKey || resumeRecord.key !== expectedKey) return fullRun();
  if (!Array.isArray(resumeRecord.commands) || resumeRecord.commands.length !== commands.length) return fullRun();
  for (let i = 0; i < commands.length; i++) {
    if (resumeRecord.commands[i] !== commands[i]) return fullRun();
  }
  const resultsMap = resumeRecord.commandResults && typeof resumeRecord.commandResults === "object"
    ? resumeRecord.commandResults
    : {};
  const skippedIndices = [];
  const remainingIndices = [];
  const reusedByIndex = {};
  for (let i = 0; i < list.length; i++) {
    const saved = resultsMap[String(i)];
    if (saved && typeof saved.ok === "boolean" && saved.command === list[i].command) {
      skippedIndices.push(i);
      reusedByIndex[i] = saved;
    } else {
      remainingIndices.push(i);
    }
  }
  return {
    resumed: skippedIndices.length > 0,
    skippedIndices,
    remainingIndices,
    reusedByIndex,
  };
}

const COMMAND_NOT_FOUND_RE = /\bcommand not found\b|\bnot recognized as an internal or external command\b|spawn\s+\S+\s+ENOENT|sh:.*:\s*not found\b/i;
const PERMISSION_EXEC_RE = /\bPermission denied\b.*\b(?:cannot execute|exec)\b|cannot execute binary file/i;
const OOM_CRASH_RE = /JavaScript heap out of memory|Allocation failed/i;
const SIGNAL_CRASH_RE = /\bKilled\b|Segmentation fault/i;

export function detectInfraFailure(result, logText = "") {
  if (!result || typeof result !== "object") {
    return { infra: true, infraReason: "baseline check internal error" };
  }
  if (result.ok === true) return { infra: false, infraReason: null };
  if (result.internalError === true) {
    return { infra: true, infraReason: result.reason || "baseline check error" };
  }
  if (result.timedOut === true) {
    const ms = Number(result.timeoutMs) > 0
      ? Number(result.timeoutMs)
      : (Number(result.durationMs) > 0 ? Number(result.durationMs) : DEFAULT_AUTO_BASELINE_TIMEOUT_MS);
    const mins = Math.max(1, Math.round(ms / 60000));
    return { infra: true, infraReason: `timed out after ${mins} min` };
  }
  if (result.command === "app_server.start_command" || result.reason === "app-server-start-failed") {
    return { infra: true, infraReason: "app server did not start" };
  }
  if (result.shellBlocked === true) {
    return { infra: true, infraReason: result.reason ? `shell blocked (${result.reason})` : "shell blocked" };
  }
  const combined = stripAnsi(`${result.tail || ""}\n${logText || ""}`);
  if (result.exitCode === 127 || COMMAND_NOT_FOUND_RE.test(combined)) {
    return { infra: true, infraReason: "command not found" };
  }
  if (result.exitCode === 126 || PERMISSION_EXEC_RE.test(combined)) {
    return { infra: true, infraReason: "command not executable" };
  }
  const hasExitCrash = typeof result.exitCode === "number" && result.exitCode >= 128;
  const hasOom = OOM_CRASH_RE.test(combined);
  if (hasOom) {
    return {
      infra: true,
      infraReason: hasExitCrash
        ? `command crashed (exit ${result.exitCode}, out of memory)`
        : "command crashed (out of memory)",
    };
  }
  if (!result.timedOut && !result.shellBlocked && (result.signal === "SIGKILL" || result.reason === "out-of-memory")) {
    return { infra: true, infraReason: "out of memory (killed)" };
  }
  if (hasExitCrash) {
    const detail = result.exitCode === 137
      ? ", killed"
      : (result.exitCode === 139 ? ", segfault" : (result.exitCode === 134 ? ", aborted" : ""));
    return { infra: true, infraReason: `command crashed (exit ${result.exitCode}${detail})` };
  }
  if (SIGNAL_CRASH_RE.test(combined)) {
    return { infra: true, infraReason: "command crashed" };
  }
  return { infra: false, infraReason: null };
}

// Extract concise failure items (e.g. `file:line TS2339` or failing test files)
// from a command log for WATCH-REPORT and REPORT.md.
export function extractFailureItemsFromLog(logText, { maxItems = 5 } = {}) {
  const clean = stripAnsi(logText);
  if (!clean.trim()) return { items: [], totalCount: 0, errorCount: null };

  const items = [];
  const seen = new Set();
  const addItem = (text) => {
    const norm = String(text || "").replace(/\s+/g, " ").trim();
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    items.push(norm);
  };

  // 1. TypeScript errors: `path/to/file.ts(12,5): error TS2339: ...` or `path/to/file.ts:12:5 - error TS2339: ...`
  let tsErrorCount = 0;
  const tsErrorFiles = [];
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    const m1 = line.match(/^([^\s(:]+)\((\d+),\d+\):\s*error\s+(TS\d+):/i);
    if (m1) {
      tsErrorCount++;
      tsErrorFiles.push(m1[1].replace(/\\/g, "/"));
      addItem(`${m1[1]}:${m1[2]} ${m1[3]}`);
      continue;
    }
    const m2 = line.match(/^([^\s:]+):(\d+):\d+\s*-\s*error\s+(TS\d+):/i);
    if (m2) {
      tsErrorCount++;
      tsErrorFiles.push(m2[1].replace(/\\/g, "/"));
      addItem(`${m2[1]}:${m2[2]} ${m2[3]}`);
      continue;
    }
  }

  // 2. Test failures via red-gate-classifier's extractor.
  if (items.length === 0) {
    try {
      const extracted = extractGateTestFailures(clean);
      if (extracted && Array.isArray(extracted.failures) && extracted.failures.length) {
        for (const f of extracted.failures) {
          if (f.file && f.firstCheck && f.firstCheck !== "test failed") {
            addItem(`${f.file} (${f.firstCheck.slice(0, 60)})`);
          } else if (f.file) {
            addItem(f.file);
          }
        }
      }
    } catch { /* best-effort */ }
  }

  // 3. Generic file:line error fallback (eslint, build tools, node syntax errors).
  if (items.length === 0) {
    for (const rawLine of clean.split(/\r?\n/)) {
      const line = rawLine.trim();
      const gm = line.match(/^([^\s:]+\.[a-z0-9]+):(\d+)(?::\d+)?\s+(.{3,80})$/i);
      if (gm && /error|fail|syntax|unexpected/i.test(gm[3])) {
        addItem(`${gm[1]}:${gm[2]} ${gm[3].slice(0, 48)}`);
      }
    }
  }

  const totalCount = tsErrorCount > items.length ? tsErrorCount : items.length;
  const nodeModulesOnly = tsErrorCount > 0 && tsErrorFiles.every((f) => /(?:^|\/)node_modules\//.test(f));
  return {
    items: items.slice(0, maxItems),
    totalCount,
    errorCount: tsErrorCount > 0 ? tsErrorCount : null,
    nodeModulesOnly,
  };
}

export const NODE_MODULES_ONLY_TS_NOTE = "errors only in node_modules type files (missing skipLibCheck?)";

export function buildBaselineNote(result, { kind = "gate", counts = null, errorCount = null, nodeModulesOnly = false, infra = false, infraReason = null, entryNote = null, reuseStatus = null, reuseReason = null, reusedFromDurationMs = null } = {}) {
  const parts = [];
  const isAuto = kind === "auto" || entryNote === "auto-detected";
  const effectiveReuseStatus = result?.reuseStatus || reuseStatus || null;
  const effectiveReuseReason = result?.reuseReason || reuseReason || null;
  const savedMs = typeof result?.reusedFromDurationMs === "number" && Number.isFinite(result.reusedFromDurationMs)
    ? result.reusedFromDurationMs
    : (typeof reusedFromDurationMs === "number" && Number.isFinite(reusedFromDurationMs) ? reusedFromDurationMs : null);
  const formatSaved = (ms) => {
    if (!(typeof ms === "number" && Number.isFinite(ms) && ms > 0)) return "";
    const totalSec = Math.round(ms / 1000);
    if (totalSec < 60) return `saved ${totalSec}s`;
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return secs > 0 ? `saved ${mins}m${String(secs).padStart(2, "0")}s` : `saved ${mins}m`;
  };
  if (effectiveReuseStatus === "reused") {
    const savedText = formatSaved(savedMs);
    const why = effectiveReuseReason || "passed earlier";
    parts.push(savedText ? `reused (${why}; ${savedText})` : `reused (${why})`);
  } else if (effectiveReuseStatus === "targeted") {
    const why = effectiveReuseReason ? ` (${effectiveReuseReason})` : "";
    parts.push(result?.ok === true ? `passed (targeted re-run)${why}` : `targeted re-run${why}`);
  } else if (effectiveReuseStatus === "rerun") {
    const why = effectiveReuseReason ? ` (${effectiveReuseReason})` : "";
    parts.push(`re-run${why}`);
  }
  if (infra) {
    if (entryNote && !isAuto) parts.push(entryNote);
    parts.push(`infrastructure: ${infraReason || "infrastructure failure"}`);
    if (isAuto) parts.push(autoSkipHint(result?.command));
    return parts.join(" · ");
  }
  if (entryNote && !(isAuto && result?.ok === false)) parts.push(entryNote);
  if (Array.isArray(result?.flakyFiles) && result.flakyFiles.length) {
    parts.push(`flaky (${result.flakyFiles.length} passed on rerun)`);
  } else if (result?.flakyRerunPassed) {
    parts.push("flaky (passed on rerun)");
  }
  if (Array.isArray(result?.slowFiles) && result.slowFiles.length) {
    parts.push(`${result.slowFiles.length} slow (passed on rerun)`);
  }
  if (counts?.tests && counts.tests.total > 0) {
    if (counts.tests.failed > 0) {
      parts.push(`${counts.tests.failed} of ${counts.tests.total} tests failed`);
    } else {
      parts.push(`${counts.tests.passed}/${counts.tests.total} tests`);
    }
  } else if (counts?.files && counts.files.total > 0) {
    if (counts.files.failed > 0) {
      parts.push(`${counts.files.failed} of ${counts.files.total} files failed`);
    } else {
      parts.push(`${counts.files.passed}/${counts.files.total} files`);
    }
  } else if (nodeModulesOnly) {
    parts.push(NODE_MODULES_ONLY_TS_NOTE);
  } else if (errorCount != null && errorCount > 0) {
    parts.push(`${errorCount} error${errorCount === 1 ? "" : "s"}`);
  } else if (result?.ok === false && result?.exitCode != null) {
    parts.push(`exit ${result.exitCode}`);
  }
  // The skip hint is printed for infrastructure failures only (above): on a real
  // type error it would invite skipping a real failure.
  return parts.join(" · ");
}

export function classifyBaselineResult(result, { kind = "gate", entryNote = null, logText = "", repoRoot = null, reuseAction = null } = {}) {
  const text = logText || String(result?.tail || "");
  const { infra, infraReason } = detectInfraFailure(result, text);
  const counts = parseGateCountsFromLog(text);
  const extracted = result?.ok === true ? { items: [], totalCount: 0, errorCount: null, nodeModulesOnly: false } : extractFailureItemsFromLog(text);
  const reuseStatus = result?.reuseStatus ?? reuseAction?.action ?? null;
  const reuseReason = result?.reuseReason ?? reuseAction?.reason ?? null;
  const reusedFromDurationMs = result?.reusedFromDurationMs
    ?? (reuseStatus === "reused" ? (reuseAction?.savedResult?.reusedFromDurationMs ?? reuseAction?.savedResult?.durationMs ?? null) : null);

  let failingTestFiles = Array.isArray(result?.failingTestFiles) ? result.failingTestFiles : null;
  let failingTestFilesParseable = typeof result?.failingTestFilesParseable === "boolean" ? result.failingTestFilesParseable : null;
  if (result?.ok !== true && !infra && classifyGateCommandKind(result?.command || "") === "test") {
    if (!failingTestFiles || failingTestFilesParseable === null) {
      const parsed = extractBaselineFailingTestFiles(result?.command || "", text, repoRoot);
      failingTestFiles = parsed.files;
      failingTestFilesParseable = parsed.parseable;
    }
  }

  const note = buildBaselineNote(result, {
    kind,
    counts,
    errorCount: extracted.errorCount,
    nodeModulesOnly: extracted.nodeModulesOnly === true,
    infra,
    infraReason,
    entryNote,
    reuseStatus,
    reuseReason,
    reusedFromDurationMs,
  });
  return {
    command: result?.command || "",
    kind,
    ok: result?.ok === true,
    status: result?.ok === true ? "passed" : "failed",
    exitCode: result?.exitCode ?? null,
    durationMs: typeof result?.durationMs === "number" && Number.isFinite(result.durationMs) ? result.durationMs : 0,
    logFile: result?.logFile ?? null,
    tail: typeof result?.tail === "string" ? result.tail : "",
    infra,
    infraReason,
    shellBlocked: result?.shellBlocked === true,
    timedOut: result?.timedOut === true,
    nodeModulesOnly: extracted.nodeModulesOnly === true,
    flakyFiles: Array.isArray(result?.flakyFiles) ? result.flakyFiles : [],
    flakyRerunPassed: result?.flakyRerunPassed === true,
    slowFiles: Array.isArray(result?.slowFiles) ? result.slowFiles : [],
    counts: counts || null,
    errorCount: extracted.errorCount,
    failingItems: extracted.items,
    failingTotalCount: extracted.totalCount,
    ...(failingTestFiles !== null ? { failingTestFiles } : {}),
    ...(failingTestFilesParseable !== null ? { failingTestFilesParseable } : {}),
    ...(reuseStatus ? { reuseStatus } : {}),
    ...(reuseReason ? { reuseReason } : {}),
    ...(reusedFromDurationMs != null ? { reusedFromDurationMs } : {}),
    note,
  };
}

function defaultReadLog(logFile) {
  if (!logFile || typeof logFile !== "string") return "";
  try { return fs.readFileSync(logFile, "utf8"); } catch { return ""; }
}

export function classifyBaselineRun({ entries = [], results = [], readLog = defaultReadLog, repoRoot = null, reusePlan = null } = {}) {
  const rawResults = Array.isArray(results) ? results : [];
  const entryList = Array.isArray(entries) ? entries : [];
  const actionsList = reusePlan?.mode === "reuse" && Array.isArray(reusePlan.actions) ? reusePlan.actions : null;
  const classified = [];

  for (let i = 0; i < rawResults.length; i++) {
    const r = rawResults[i];
    const entry = entryList.find((e) => e.command === r.command) || entryList[i] || null;
    const reuseAction = actionsList ? (actionsList[i]?.command === r.command ? actionsList[i] : actionsList.find((a) => a.command === r.command)) : null;
    const kind = r.command === "app_server.start_command" ? "gate" : (entry?.kind || "gate");
    const logText = r?.logFile ? readLog(r.logFile) : "";
    classified.push(classifyBaselineResult(r, {
      kind,
      entryNote: entry?.note || null,
      logText: logText || String(r?.tail || ""),
      repoRoot,
      reuseAction,
    }));
  }

  const passedCount = classified.filter((r) => r.ok).length;
  const failedResults = classified.filter((r) => !r.ok);
  const failedCount = failedResults.length;
  const infraCount = failedResults.filter((r) => r.infra).length;
  const hasInfraFailure = infraCount > 0;
  const ok = failedCount === 0;

  const failureSummary = failedResults.map((r) => ({
    command: r.command,
    kind: r.kind,
    infra: r.infra,
    infraReason: r.infraReason,
    nodeModulesOnly: r.nodeModulesOnly === true,
    exitCode: r.exitCode,
    items: r.failingItems,
    totalCount: r.failingTotalCount,
    note: r.note,
  }));

  return {
    ok,
    status: ok ? "passed" : "failed",
    passedCount,
    failedCount,
    infraCount,
    hasInfraFailure,
    canAccept: !ok && !hasInfraFailure,
    results: classified,
    failureSummary,
  };
}

export function formatFailureSummaryLines(failureSummary, { indent = "  ", maxItemsPerCommand = 3 } = {}) {
  const list = Array.isArray(failureSummary) ? failureSummary : [];
  return list.map((f) => {
    const autoSuffix = f.kind === "auto" && f.infra ? ` (${autoSkipHint(f.command)})` : "";
    if (f.infra) {
      return `${indent}${f.command} → [infrastructure] ${f.infraReason || "infrastructure failure"}${autoSuffix}`;
    }
    const items = Array.isArray(f.items) ? f.items.slice(0, maxItemsPerCommand) : [];
    const total = Number.isFinite(f.totalCount) ? f.totalCount : items.length;
    const extra = total > items.length ? `, +${total - items.length} more` : "";
    const libHint = f.nodeModulesOnly ? ` [${NODE_MODULES_ONLY_TS_NOTE}]` : "";
    if (items.length) {
      return `${indent}${f.command} → ${items.join(", ")}${extra}${libHint}${autoSuffix}`;
    }
    const detail = f.note || (f.exitCode != null ? `exit ${f.exitCode}` : "failed");
    const suffix = autoSuffix && !detail.includes("tests.baseline_skip") ? autoSuffix : "";
    return `${indent}${f.command} → ${detail}${suffix}`;
  });
}

// Exact stop message from Part 1 (1.5) + Part 3 (3.3) fix prompt pointer:
//   One choice (Part 1 or infra failure — no "Choose one:"):
//     BASELINE CHECK: <N> checks already fail before the mission starts (list below).
//       Fix them, commit the fixes, then run: ap run   (Recommended)
//   Two choices (Part 4 when acceptAvailable && !hasInfraFailure):
//     BASELINE CHECK: <N> checks already fail before the mission starts (list below).
//     Choose one:
//       1) Fix them, commit the fixes, then run: ap run   (Recommended)
//       2) Continue with the old failures: ap run --accept-baseline
export function formatBaselineStopMessage(classified, { acceptAvailable = false, fixPromptPath = null } = {}) {
  const failedCount = classified?.failedCount ?? (Array.isArray(classified?.failureSummary) ? classified.failureSummary.length : 0);
  const hasInfraFailure = classified?.hasInfraFailure === true;
  const lines = [
    `BASELINE CHECK: ${failedCount} checks already fail before the mission starts (list below).`,
  ];
  if (acceptAvailable && !hasInfraFailure) {
    lines.push("Choose one:");
    lines.push("  1) Fix them, commit the fixes, then run: ap run   (Recommended)");
    lines.push("  2) Continue with the old failures: ap run --accept-baseline");
  } else {
    lines.push("  Fix them, commit the fixes, then run: ap run   (Recommended)");
  }
  if (hasInfraFailure) {
    lines.push("Note: Infrastructure failure(s) detected — fix the environment/command first (cannot be accepted).");
  }
  if (typeof fixPromptPath === "string" && fixPromptPath.trim()) {
    lines.push(`Ready-to-paste fix prompt: ${fixPromptPath.trim()}`);
  }
  const summaryLines = formatFailureSummaryLines(classified?.failureSummary || [], { indent: "  " });
  if (summaryLines.length) {
    lines.push("", "Failing before the mission starts:", ...summaryLines);
  }
  return lines.join("\n");
}

export function formatBaselineReportSection(classified, { acceptAvailable = false, fixPromptPath = null } = {}) {
  return `\n## Baseline Check Failed\n\n\`\`\`\n${formatBaselineStopMessage(classified, { acceptAvailable, fixPromptPath })}\n\`\`\`\n`;
}

// Redact secrets in baseline fix output by reusing verifier-browser's
// redactBrowserOutput (credential-named env values + JWT + auth/apikey/cookie),
// also catching inline `SECRET_NAME=value` tokens that appear directly in logs.
export function redactBaselineText(text, secrets = {}, credentialVars = null) {
  const raw = String(text ?? "");
  const merged = { ...(secrets && typeof secrets === "object" ? secrets : {}) };
  const inlineRe = /\b([A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASS|COOKIE|AUTH)[A-Z0-9_]*)\s*=\s*(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"'`<>\r\n]{4,}))/gi;
  for (const m of raw.matchAll(inlineRe)) {
    const name = m[1];
    const val = m[2] || m[3] || m[4];
    if (name && val && val.length >= 8 && !merged[name]) {
      merged[name] = val;
    }
  }
  let out = redactBrowserOutput(raw, merged, credentialVars);
  // Also redact short (4-7 char) inline secret assignments that are below redactBrowserOutput's 8-char env threshold.
  out = out.replace(
    /\b([A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASS|COOKIE|AUTH)[A-Z0-9_]*)(=)(?:"([^"\r\n]{4,7})"|'([^'\r\n]{4,7})'|([^\s"'`<>\r\n]{4,7}))/gi,
    (full, name, eq, v1, v2, v3) => {
      const v = v1 || v2 || v3 || "";
      if (v.startsWith("<") && v.endsWith(">")) return full;
      return `${name}${eq}<${name}>`;
    }
  );
  return out;
}

// Extract detailed error lines from a failing command's log for BASELINE-FIX.md:
// - tsc / lint / build: file:line code message lines
// - test runs: failing test titles + first error line
// - fallback: error/fail-matching lines or trailing lines
export function extractDetailedErrorLinesFromLog(logText) {
  const clean = stripAnsi(logText);
  if (!clean.trim()) return [];
  const rawLines = clean.split(/\r?\n/);

  const structured = [];
  const seen = new Set();
  const pushUnique = (line) => {
    const trimmed = String(line || "").trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    structured.push(trimmed);
  };

  // 1. TypeScript errors (full `file:line code message` line)
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    const m1 = line.match(/^([^\s(:]+)\((\d+),\d+\):\s*error\s+(TS\d+):\s*(.+)$/i);
    if (m1) {
      pushUnique(`${m1[1]}:${m1[2]} ${m1[3]} ${m1[4]}`);
      continue;
    }
    const m2 = line.match(/^([^\s:]+):(\d+):\d+\s*-\s*error\s+(TS\d+):\s*(.+)$/i);
    if (m2) {
      pushUnique(`${m2[1]}:${m2[2]} ${m2[3]} ${m2[4]}`);
      continue;
    }
  }
  if (structured.length > 0) return structured;

  // 2. Test runner failures: failing test titles + first error line
  try {
    const titles = parseFailingTestTitles(clean);
    const errorsMap = parseFailingTestErrors(clean);
    if (Array.isArray(titles) && titles.length > 0) {
      for (const t of titles) {
        const k = `${t.file || ""}\0${t.title || ""}`;
        const err = errorsMap instanceof Map ? errorsMap.get(k) : null;
        const label = t.file ? `${t.file} > ${t.title}` : t.title;
        pushUnique(err ? `${label} — ${err}` : label);
      }
    } else {
      const extracted = extractGateTestFailures(clean);
      if (extracted && Array.isArray(extracted.failures) && extracted.failures.length > 0) {
        for (const f of extracted.failures) {
          pushUnique(f.firstCheck ? `${f.file} — ${f.firstCheck}` : f.file);
        }
      }
    }
  } catch { /* best-effort */ }
  if (structured.length > 0) return structured;

  // 3. Lint / build / generic error lines
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/\berror\b|\bTS\d+\b|^FAIL\b|\bfailed\b|AssertionError|TypeError|SyntaxError|ReferenceError|RangeError|Exception/i.test(line)) {
      pushUnique(line);
    }
  }
  if (structured.length > 0) return structured;

  // 4. Last non-empty lines fallback
  return rawLines.map((l) => l.trim()).filter(Boolean).slice(-20);
}

// Part 3 (3.1–3.2): Pure builder for BASELINE-FIX.md — a ready-to-paste prompt
// for any model to fix pre-existing baseline failures outside the skill.
export function buildBaselineFixPrompt(classified, {
  repoRoot = null,
  readLog = defaultReadLog,
  secrets = {},
  credentialVars = null,
  maxLines = DEFAULT_BASELINE_FIX_MAX_LINES,
} = {}) {
  const results = Array.isArray(classified?.results) ? classified.results : [];
  const codeFailures = results.filter((r) => !r.ok && !r.infra);
  const infraFailures = results.filter((r) => !r.ok && r.infra);
  const cap = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : DEFAULT_BASELINE_FIX_MAX_LINES;
  let remaining = cap;

  const relLogPath = (logFile) => {
    if (!logFile || typeof logFile !== "string") return "baseline log";
    if (repoRoot) {
      const rel = path.relative(repoRoot, logFile).replace(/\\/g, "/");
      if (rel && !rel.startsWith("..")) return rel;
    }
    return logFile.replace(/\\/g, "/");
  };

  const out = [
    "# Baseline Check Failures — Fix Prompt",
    "",
    "The repository had failing baseline checks before this mission started. Fix only the listed errors below.",
  ];

  if (codeFailures.length > 0) {
    out.push("", "## Failing Commands");
    for (const r of codeFailures) {
      const kindTag = r.kind || "gate";
      const autoHint = "";
      out.push("", `### \`${r.command}\` [${kindTag}]${autoHint}`);
      if (r.nodeModulesOnly) {
        out.push(`Note: ${NODE_MODULES_ONLY_TS_NOTE}`);
      }
      const rawLog = (r.logFile ? readLog(r.logFile) : "") || String(r.tail || "");
      const redactedLog = redactBaselineText(rawLog, secrets, credentialVars);
      const errorLines = extractDetailedErrorLinesFromLog(redactedLog);
      const emitted = remaining > 0 ? errorLines.slice(0, remaining) : [];
      remaining = Math.max(0, remaining - emitted.length);
      const omitted = errorLines.length - emitted.length;

      out.push("```");
      if (emitted.length > 0) {
        out.push(...emitted);
      } else if (omitted === 0) {
        out.push(`(exit ${r.exitCode ?? "?"}; see ${relLogPath(r.logFile)})`);
      }
      if (omitted > 0) {
        out.push(`(+${omitted} more, see ${relLogPath(r.logFile)})`);
      }
      out.push("```");
    }
  }

  if (infraFailures.length > 0) {
    out.push("", "## Environment problems (not code)");
    out.push("Do NOT change code for these environment problems — fix the environment/tooling or exclude them in config:");
    for (const r of infraFailures) {
      const reason = redactBaselineText(r.infraReason || "infrastructure failure", secrets, credentialVars);
      const autoHint = r.kind === "auto" ? ` (${autoSkipHint(r.command)})` : "";
      out.push(`- \`${r.command}\`: ${reason}${autoHint}`);
    }
  }

  out.push(
    "",
    "## Rules",
    "- Fix only the listed errors.",
    "- No behaviour changes or new features.",
    "- Do not weaken tests (no skip, no deleted assertions).",
    "- Run each listed command until it passes and show the output.",
    "- Report changed files and why.",
    "",
    "## Next (operator)",
    "Commit the fixes, then run: ap run",
    ""
  );

  return out.join("\n");
}

// ── Part 4: structured diagnostics, acceptance, comparison & final report ──

export function normalizeDiagnosticPath(file, repoRoot = null) {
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

export function normalizeDiagnosticMessage(message, repoRoot = null) {
  let text = String(message ?? "");
  if (repoRoot) {
    const root = String(repoRoot).replace(/\\/g, "/").replace(/\/+$/, "");
    if (root) text = text.replaceAll(root + "/", "").replaceAll(root, "");
  }
  // Strip line/column numbers so line shifts do not change diagnostic identity.
  text = text
    .replace(/\(\d+,\s*\d+\)/g, "(<loc>)")
    .replace(/:\d+:\d+\b/g, ":<loc>")
    .replace(/\bline\s+\d+(?:,\s*col(?:umn)?\s+\d+)?\b/gi, "line <loc>");
  return normalizeErrorMessage(text);
}

export function diagnosticKey(d) {
  if (!d || typeof d !== "object") return "";
  return `${d.command || ""}\0${d.file || ""}\0${d.code || ""}\0${d.message || ""}`;
}

export function testEntryKey(e) {
  if (!e || typeof e !== "object") return "";
  const file = normalizeKnownFailurePath(e.file || "");
  const title = typeof e.title === "string" ? e.title.trim() : "";
  const err = typeof e.error === "string" ? e.error.trim() : "";
  return `${file}\0${title}\0${err}`;
}

// Parse structured diagnostics from a failing non-test command (tsc, eslint, build).
// Returns [] when output cannot be parsed -> callers fail closed.
export function parseNonTestDiagnostics(command, logText, repoRoot = null) {
  const clean = stripAnsi(logText);
  if (!clean.trim()) return [];
  const cmd = String(command || "").trim();
  const rawLines = clean.split(/\r?\n/);
  const diagnostics = [];
  const seen = new Set();

  const addDiag = (file, code, msg) => {
    const normFile = normalizeDiagnosticPath(file, repoRoot);
    const normCode = String(code || "").trim();
    const normMsg = normalizeDiagnosticMessage(msg, repoRoot);
    if (!normMsg) return;
    if (!normFile && !normCode) return;
    const d = { command: cmd, file: normFile, code: normCode, message: normMsg };
    const k = diagnosticKey(d);
    if (seen.has(k)) return;
    seen.add(k);
    diagnostics.push(d);
  };

  // 1. TypeScript (tsc): `file(line,col): error TS####: msg` or `file:line:col - error TS####: msg`
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    const m1 = line.match(/^([^\s(:]+)\(\d+,\d+\):\s*error\s+(TS\d+):\s*(.+)$/i);
    if (m1) {
      addDiag(m1[1], m1[2].toUpperCase(), m1[3]);
      continue;
    }
    const m2 = line.match(/^([^\s:]+):\d+:\d+\s*-\s*error\s+(TS\d+):\s*(.+)$/i);
    if (m2) {
      addDiag(m2[1], m2[2].toUpperCase(), m2[3]);
      continue;
    }
  }
  if (diagnostics.length > 0) return diagnostics;

  // 2. ESLint unix format: `file:line:col: msg [Error/rule]`
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    const um = line.match(/^([^\s:]+):\d+:\d+:\s*(.+?)\s+\[Error(?:\/([^\]]+))?\]$/);
    if (um) {
      addDiag(um[1], um[3] || "eslint", um[2]);
    }
  }
  if (diagnostics.length > 0) return diagnostics;

  // 3. ESLint stylish format: file header line followed by `  line:col  error  msg  rule`
  let currentFile = null;
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      currentFile = null;
      continue;
    }
    const sm = rawLine.match(/^\s+\d+:\d+\s+error\s+(.+?)(?:\s{2,}([\w@/-]+))?\s*$/);
    if (sm && currentFile) {
      addDiag(currentFile, sm[2] || "eslint", sm[1]);
      continue;
    }
    if (!/^\s/.test(rawLine) && /\.[a-z0-9]{1,8}$/i.test(trimmed) && !/\s/.test(trimmed)) {
      currentFile = trimmed;
    }
  }
  if (diagnostics.length > 0) return diagnostics;

  // 4. Generic build/compiler fallback: `file:line:col: error: msg` or `Module not found: ...`
  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    const gm = line.match(/^([^\s:]+\.[a-z0-9]{1,8}):\d+(?::\d+)?:\s*(?:error(?:\s+([A-Z0-9_-]+))?:\s*)?(.+)$/i);
    if (gm && !/^https?:\/\//i.test(line)) {
      addDiag(gm[1], gm[2] || "build-error", gm[3]);
      continue;
    }
    const modNotFound = line.match(/^(Module not found):\s*(.+)$/i);
    if (modNotFound) {
      addDiag("", "MODULE_NOT_FOUND", modNotFound[2]);
    }
  }
  return diagnostics;
}

export function extractAcceptedTestEntries(logText, repoRoot = null) {
  const clean = stripAnsi(logText);
  if (!clean.trim()) return [];
  const entries = [];
  const seen = new Set();
  const pushEntry = (file, title, error) => {
    const normFile = normalizeKnownFailurePath(normalizeDiagnosticPath(file, repoRoot));
    if (!normFile) return;
    const normTitle = typeof title === "string" ? title.trim() : "";
    const normErr = error ? normalizeDiagnosticMessage(error, repoRoot) : "";
    const entry = {
      file: normFile,
      ...(normTitle ? { title: normTitle } : {}),
      ...(normErr ? { error: normErr } : {}),
    };
    const k = testEntryKey(entry);
    if (seen.has(k)) return;
    seen.add(k);
    entries.push(entry);
  };

  try {
    const titles = parseFailingTestTitles(clean);
    const errorsMap = parseFailingTestErrors(clean);
    if (Array.isArray(titles) && titles.length > 0) {
      for (const t of titles) {
        const k = `${t.file || ""}\0${t.title || ""}`;
        const err = errorsMap instanceof Map ? errorsMap.get(k) : "";
        pushEntry(t.file, t.title, err || "");
      }
    }
  } catch { /* fallback below */ }

  if (entries.length === 0) {
    try {
      const extracted = extractGateTestFailures(clean);
      for (const f of extracted?.failures || []) {
        pushEntry(f.file, f.title || "", f.firstCheck || "");
      }
    } catch { /* ignore */ }
  }
  return entries;
}

export function compareNonTestDiagnostics({ command, currentDiagnostics = [], acceptedDiagnostics = [] }) {
  const cmd = String(command || "").trim();
  const acceptedForCmd = (Array.isArray(acceptedDiagnostics) ? acceptedDiagnostics : [])
    .filter((d) => d && String(d.command || "").trim() === cmd);
  const current = Array.isArray(currentDiagnostics) ? currentDiagnostics : [];
  if (current.length === 0) {
    return {
      status: "unparseable",
      allKnown: false,
      known: [],
      newDiagnostics: [],
      resolved: [],
    };
  }
  const acceptedKeys = new Set(acceptedForCmd.map(diagnosticKey));
  const currentKeys = new Set(current.map(diagnosticKey));
  const known = [];
  const newDiagnostics = [];
  for (const d of current) {
    if (acceptedKeys.has(diagnosticKey(d))) known.push(d);
    else newDiagnostics.push(d);
  }
  const resolved = acceptedForCmd.filter((d) => !currentKeys.has(diagnosticKey(d)));
  return {
    status: newDiagnostics.length === 0 ? "all_known" : "has_new",
    allKnown: newDiagnostics.length === 0,
    known,
    newDiagnostics,
    resolved,
  };
}

export function prepareBaselineAcceptance(classified, { repoRoot = null, readLog = defaultReadLog } = {}) {
  if (!classified || classified.ok === true) {
    return { ok: false, reason: "already_green", message: "Baseline check is already green; nothing to accept." };
  }
  if (classified.hasInfraFailure === true) {
    return {
      ok: false,
      reason: "infrastructure_failure",
      message: "Cannot accept baseline: infrastructure failure(s) detected and can never be accepted.",
    };
  }
  const failedResults = (Array.isArray(classified.results) ? classified.results : []).filter((r) => r && !r.ok);
  const testEntries = [];
  const nonTestDiagnostics = [];
  const unparseableCommands = [];

  for (const r of failedResults) {
    const rawLog = (r.logFile ? readLog(r.logFile) : "") || String(r.tail || "");
    const kind = classifyGateCommandKind(r.command);
    if (kind === "test") {
      const parsedTests = extractAcceptedTestEntries(rawLog, repoRoot);
      if (!parsedTests.length) unparseableCommands.push(r.command);
      else testEntries.push(...parsedTests);
    } else {
      const parsedDiags = parseNonTestDiagnostics(r.command, rawLog, repoRoot);
      if (!parsedDiags.length) unparseableCommands.push(r.command);
      else nonTestDiagnostics.push(...parsedDiags);
    }
  }

  if (unparseableCommands.length > 0) {
    return {
      ok: false,
      reason: "unparseable_output",
      unparseableCommands,
      message: `Cannot accept baseline: output from ${unparseableCommands.join(", ")} could not be parsed into structured diagnostics.`,
    };
  }
  return {
    ok: true,
    testEntries,
    nonTestDiagnostics,
    accepted: nonTestDiagnostics,
  };
}

export function formatAcceptedBaselineLines(baselineCheck, { indent = "  " } = {}) {
  if (!baselineCheck || baselineCheck.status !== "accepted") return [];
  const resolvedKeys = new Set((Array.isArray(baselineCheck.resolved) ? baselineCheck.resolved : []).map(diagnosticKey));
  const resolvedTestKeys = new Set((Array.isArray(baselineCheck.resolvedTests) ? baselineCheck.resolvedTests : []).map(testEntryKey));
  const lines = [];
  for (const t of Array.isArray(baselineCheck.acceptedTests) ? baselineCheck.acceptedTests : []) {
    const res = resolvedTestKeys.has(testEntryKey(t)) ? " [resolved]" : "";
    const title = t.title ? ` > ${t.title}` : "";
    const err = t.error ? ` — ${t.error}` : "";
    lines.push(`${indent}[test] ${t.file}${title}${err}${res}`);
  }
  for (const d of Array.isArray(baselineCheck.accepted) ? baselineCheck.accepted : []) {
    const res = resolvedKeys.has(diagnosticKey(d)) ? " [resolved]" : "";
    const loc = d.file ? `${d.file} ` : "";
    const code = d.code ? `${d.code} ` : "";
    lines.push(`${indent}[${d.command}] ${loc}${code}${d.message}${res}`);
  }
  return lines;
}

export function formatAcceptedBaselineReportSection(baselineCheck) {
  const lines = formatAcceptedBaselineLines(baselineCheck, { indent: "- " });
  if (!lines.length) return "";
  return `\n## ${COMPLETED_WITH_ACCEPTED_BASELINE}\n\nAccepted baseline failures:\n${lines.join("\n")}\n`;
}

// ── Part 5 (Backlog #3): baseline_red resume reuse + targeted test reruns ──

const SAFE_TARGET_FILE_PATH_RE = /^(?!-)[A-Za-z0-9_./@+\[\]() -]+$/;
const TARGET_SHELL_META_RE = /[|&;><`$()\n\r]/;

export const DEFAULT_BASELINE_FULL_RERUN_RULES = Object.freeze([
  { pattern: "package.json", label: "package.json changed" },
  { pattern: "**/package.json", label: "package.json changed" },
  { pattern: "package-lock.json", label: "lockfile changed" },
  { pattern: "**/package-lock.json", label: "lockfile changed" },
  { pattern: "pnpm-lock.yaml", label: "lockfile changed" },
  { pattern: "**/pnpm-lock.yaml", label: "lockfile changed" },
  { pattern: "yarn.lock", label: "lockfile changed" },
  { pattern: "**/yarn.lock", label: "lockfile changed" },
  { pattern: "bun.lock", label: "lockfile changed" },
  { pattern: "**/bun.lock", label: "lockfile changed" },
  { pattern: "bun.lockb", label: "lockfile changed" },
  { pattern: "**/bun.lockb", label: "lockfile changed" },
  { pattern: "npm-shrinkwrap.json", label: "lockfile changed" },
  { pattern: "**/npm-shrinkwrap.json", label: "lockfile changed" },
  { pattern: "**/pnpm-workspace.yaml", label: "workspace config changed" },
  { pattern: "**/*.lock", label: "lockfile changed" },
  { pattern: "**/*.lockb", label: "lockfile changed" },
  { pattern: "**/go.sum", label: "lockfile changed" },
  { pattern: "**/tsconfig*.json", label: "tsconfig changed" },
  { pattern: "**/jsconfig*.json", label: "jsconfig changed" },
  { pattern: "**/vitest.config.*", label: "vitest config changed" },
  { pattern: "**/vitest.workspace.*", label: "vitest workspace changed" },
  { pattern: "**/vite.config.*", label: "vite config changed" },
  { pattern: "**/jest.config.*", label: "jest config changed" },
  { pattern: "**/jest.setup.*", label: "jest setup changed" },
  { pattern: "**/eslint.config.*", label: "eslint config changed" },
  { pattern: "**/.eslintrc*", label: "eslint config changed" },
  { pattern: "**/.eslintignore", label: "eslint ignore changed" },
  { pattern: "**/next.config.*", label: "next config changed" },
  { pattern: "**/playwright.config.*", label: "playwright config changed" },
  { pattern: "**/babel.config.*", label: "babel config changed" },
  { pattern: "**/.babelrc*", label: "babel config changed" },
  { pattern: "**/postcss.config.*", label: "postcss config changed" },
  { pattern: "**/tailwind.config.*", label: "tailwind config changed" },
  { pattern: "**/turbo.json", label: "turbo config changed" },
  { pattern: "**/nx.json", label: "nx config changed" },
  { pattern: "**/pyproject.toml", label: "python config changed" },
  { pattern: "**/pytest.ini", label: "pytest config changed" },
  { pattern: "**/setup.cfg", label: "python config changed" },
  { pattern: "**/.env", label: "env file changed" },
  { pattern: "**/.env.*", label: "env file changed", ignoreNames: [".env.example", ".env.sample", ".env.template"] },
  { pattern: "**/__mocks__/**", label: "shared mock changed" },
  { pattern: "**/fixtures/**", label: "shared fixture changed" },
  { pattern: "**/test-fixtures/**", label: "shared fixture changed" },
  { pattern: "**/test-setup*", label: "test setup changed" },
  { pattern: "**/setupTests*", label: "test setup changed" },
  { pattern: "**/test/setup*", label: "test setup changed" },
  { pattern: "**/tests/setup*", label: "test setup changed" },
  { pattern: "**/vitest.setup.*", label: "vitest setup changed" },
]);

export function matchesBaselineFullRerunPath(relPath) {
  const norm = normalizeRelPosix(relPath);
  if (!norm) return { match: false, reason: null };
  if (norm.startsWith("../") || path.isAbsolute(norm)) {
    return { match: true, reason: `outside-repo file changed (${norm})` };
  }
  const baseName = path.posix.basename(norm);
  for (const rule of DEFAULT_BASELINE_FULL_RERUN_RULES) {
    if (Array.isArray(rule.ignoreNames) && rule.ignoreNames.includes(baseName)) continue;
    try {
      if (globToRegExp(rule.pattern).test(norm)) {
        return { match: true, reason: `${rule.label} (${norm})` };
      }
    } catch { /* ignore invalid pattern */ }
  }
  return { match: false, reason: null };
}

export function diffBaselineTreeSnapshots(prevSnapshot, curSnapshot, repoRoot = null) {
  if (!prevSnapshot || typeof prevSnapshot !== "object" || !curSnapshot || typeof curSnapshot !== "object") {
    return { ok: false, reason: "missing_tree_snapshot", changedFiles: [], deletedOrRenamed: [] };
  }
  if (prevSnapshot.isGit !== true || curSnapshot.isGit !== true) {
    return { ok: false, reason: "non_git_repo", changedFiles: [], deletedOrRenamed: [] };
  }
  if (!prevSnapshot.head || !curSnapshot.head) {
    return { ok: false, reason: "missing_head", changedFiles: [], deletedOrRenamed: [] };
  }
  if ((prevSnapshot.head === "UNBORN") !== (curSnapshot.head === "UNBORN")) {
    return { ok: false, reason: "unborn_head_changed", changedFiles: [], deletedOrRenamed: [] };
  }

  const prevDirty = prevSnapshot.dirty && typeof prevSnapshot.dirty === "object" ? prevSnapshot.dirty : {};
  const curDirty = curSnapshot.dirty && typeof curSnapshot.dirty === "object" ? curSnapshot.dirty : {};
  const changed = new Set();
  const deletedOrRenamed = new Set();
  const committedChanged = new Set();

  if (prevSnapshot.head !== curSnapshot.head) {
    if (!repoRoot) {
      return { ok: false, reason: "missing_repo_root_for_head_diff", changedFiles: [], deletedOrRenamed: [] };
    }
    let diffRaw = "";
    try {
      diffRaw = execFileSync("git", ["diff", "--name-status", "-z", prevSnapshot.head, curSnapshot.head], {
        cwd: repoRoot,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      return { ok: false, reason: "git_diff_failed", changedFiles: [], deletedOrRenamed: [] };
    }
    const tokens = diffRaw.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const status = tokens[i];
      if (!status) continue;
      const code = status[0];
      if (code === "R" || code === "C") {
        const fromPath = normalizeRelPosix(tokens[++i] || "");
        const toPath = normalizeRelPosix(tokens[++i] || "");
        if (fromPath && !isAutopilotInternalPath(fromPath)) {
          committedChanged.add(fromPath);
          if (code === "R") deletedOrRenamed.add(fromPath);
        }
        if (toPath && !isAutopilotInternalPath(toPath)) {
          committedChanged.add(toPath);
          if (code === "R") deletedOrRenamed.add(toPath);
        }
      } else {
        const filePath = normalizeRelPosix(tokens[++i] || "");
        if (filePath && !isAutopilotInternalPath(filePath)) {
          committedChanged.add(filePath);
          if (code === "D") deletedOrRenamed.add(filePath);
        }
      }
    }
    for (const p of committedChanged) changed.add(p);
  }

  for (const [rawPath, cur] of Object.entries(curDirty)) {
    const relPath = normalizeRelPosix(rawPath);
    if (!relPath || isAutopilotInternalPath(relPath)) continue;
    const prev = prevDirty[relPath];
    if (
      committedChanged.has(relPath) ||
      !prev ||
      prev.hash !== cur?.hash ||
      prev.deleted !== cur?.deleted ||
      prev.renamed !== cur?.renamed ||
      prev.from !== cur?.from
    ) {
      changed.add(relPath);
      if (cur?.deleted || cur?.renamed) deletedOrRenamed.add(relPath);
      if (cur?.from) {
        changed.add(cur.from);
        deletedOrRenamed.add(cur.from);
      }
    }
  }

  for (const [rawPath, prev] of Object.entries(prevDirty)) {
    const relPath = normalizeRelPosix(rawPath);
    if (!relPath || isAutopilotInternalPath(relPath)) continue;
    if (committedChanged.has(relPath) || Object.prototype.hasOwnProperty.call(curDirty, relPath)) continue;
    changed.add(relPath);
    if (prev?.from) changed.add(prev.from);
    if (!prev?.deleted && repoRoot && !fs.existsSync(path.join(repoRoot, relPath))) {
      deletedOrRenamed.add(relPath);
    }
  }

  return {
    ok: true,
    headChanged: prevSnapshot.head !== curSnapshot.head,
    changedFiles: [...changed].sort(),
    deletedOrRenamed: [...deletedOrRenamed].sort(),
  };
}

function isFailingTestFileToken(token) {
  if (typeof token !== "string") return false;
  const t = token.trim();
  if (!t || t.startsWith("-") || t.includes("=")) return false;
  if (/^(?:Tests?|Files?|Duration|Start|Time|Error)$/i.test(t)) return false;
  return t.includes("/") || /\.(?:test|spec)\.[^.\s/]+$/i.test(t) || /^test-[^.\s/]+\.[cm]?[jt]sx?$/i.test(t);
}

// Extract failing test file paths from a vitest/jest command log.
// Fails closed (`parseable: false`) when no failing files can be parsed,
// when the run was truncated (`--max-failures`), or when summary counts report
// more failed files than were parsed.
export function extractBaselineFailingTestFiles(command, logText, repoRoot = null) {
  const clean = stripAnsi(logText);
  if (!clean.trim()) {
    return { parseable: false, files: [], reason: "empty_log" };
  }

  const files = [];
  const seen = new Set();
  const addFile = (raw) => {
    const norm = normalizeDiagnosticPath(String(raw || "").replace(/:\d+(?::\d+)?$/, ""), repoRoot);
    if (!norm || !isFailingTestFileToken(norm)) return;
    if (seen.has(norm)) return;
    seen.add(norm);
    files.push(norm);
  };

  let truncated = false;
  try {
    const extracted = extractGateTestFailures(clean);
    if (extracted?.truncated) truncated = true;
    for (const f of extracted?.failures || []) {
      addFile(f?.file);
    }
  } catch { /* fallback below */ }

  let summaryFailedFiles = 0;
  try {
    const vitest = parseVitestGateLog(clean);
    if (vitest) {
      summaryFailedFiles = vitest.summary?.files?.failed ?? 0;
      for (const f of vitest.failedFiles || []) addFile(f);
      for (const d of vitest.failureDetails || []) addFile(d?.file);
    }
  } catch { /* fallback below */ }

  // Direct line scan for `FAIL <file>`, `FAIL <file> > ...`, `× <file> > ...`, `❯ <file> (N tests...)`
  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const failMatch = line.match(/^FAIL\s+(?:\|[^|]+\|\s+)?(\S+)(?:\s+(\S+))?(?:\s+>\s+.+)?$/);
    if (failMatch) {
      if (isFailingTestFileToken(failMatch[1])) addFile(failMatch[1]);
      else if (failMatch[2] && isFailingTestFileToken(failMatch[2])) addFile(failMatch[2]);
      continue;
    }
    const crossSuiteMatch = line.match(/^[×✕✗]\s+(?:\|[^|]+\|\s+)?(\S+)\s+>\s+.+$/);
    if (crossSuiteMatch && isFailingTestFileToken(crossSuiteMatch[1])) {
      addFile(crossSuiteMatch[1]);
      continue;
    }
    const vitestHeaderMatch = line.match(/^[×✕✗❯]\s+(?:\|([^|]+)\|\s+|(\S+)\s+)?(\S+)\s+\(\d+\s+test/i);
    if (vitestHeaderMatch && isFailingTestFileToken(vitestHeaderMatch[3])) {
      addFile(vitestHeaderMatch[3]);
    }
  }

  if (truncated) {
    return { parseable: false, files, reason: "truncated" };
  }
  if (files.length === 0) {
    return { parseable: false, files: [], reason: "unparseable_output" };
  }
  if (summaryFailedFiles > 0 && files.length < summaryFailedFiles) {
    return { parseable: false, files, reason: "incomplete_file_list" };
  }
  if (/Unhandled Errors?|Unhandled Rejection|Uncaught Exception/i.test(clean) && summaryFailedFiles === 0) {
    return { parseable: false, files, reason: "unhandled_error" };
  }
  return { parseable: true, files, reason: null };
}

function tokenizeSimpleShellCommand(command) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        cur += command[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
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
  if (quote) return null;
  if (cur) tokens.push(cur);
  return tokens;
}

function unquoteShellToken(tok) {
  if ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'"))) {
    return tok.slice(1, -1);
  }
  return tok;
}

function quoteShellFileList(files) {
  if (!Array.isArray(files) || !files.length) return null;
  const out = [];
  for (const raw of files) {
    const norm = normalizeRelPosix(raw);
    if (!norm || !SAFE_TARGET_FILE_PATH_RE.test(norm)) return null;
    const safePath = norm.startsWith("-") ? `./${norm}` : norm;
    out.push(`"${safePath}"`);
  }
  return out.join(" ");
}

function resolveSimpleScriptCommand(command, repoRoot, depth = 0) {
  if (depth > 2 || typeof command !== "string") return null;
  const trimmed = command.trim();
  if (!trimmed || TARGET_SHELL_META_RE.test(trimmed)) return null;
  const tokens = tokenizeSimpleShellCommand(trimmed);
  if (!tokens || !tokens.length) return null;
  const w0 = path.posix.basename(unquoteShellToken(tokens[0]).replace(/\\/g, "/"));
  if (!repoRoot) return trimmed;

  // Resolve simple `npm test` / `npm run <script>` / `pnpm test` / `yarn test` via package.json
  let scriptName = null;
  let extraArgs = [];
  if (w0 === "npm") {
    if (tokens[1] === "test" && (tokens.length === 2 || tokens[2] === "--")) {
      scriptName = "test";
      extraArgs = tokens[2] === "--" ? tokens.slice(3) : [];
    } else if (tokens[1] === "run" && tokens[2] && (tokens.length === 3 || tokens[3] === "--")) {
      scriptName = unquoteShellToken(tokens[2]);
      extraArgs = tokens[3] === "--" ? tokens.slice(4) : [];
    }
  } else if (w0 === "pnpm" && tokens.length === 2 && tokens[1] === "test") {
    scriptName = "test";
  } else if (w0 === "yarn" && tokens.length === 2 && tokens[1] === "test") {
    scriptName = "test";
  }

  if (!scriptName) return trimmed;
  const pkg = readPackageJsonSafe(repoRoot);
  const body = pkg?.scripts?.[scriptName];
  if (typeof body !== "string" || !body.trim() || TARGET_SHELL_META_RE.test(body)) return null;
  const combined = extraArgs.length ? `${body.trim()} ${extraArgs.join(" ")}` : body.trim();
  return resolveSimpleScriptCommand(combined, repoRoot, depth + 1);
}

const VITEST_VALUE_OPTIONS = new Set([
  "--exclude", "--config", "-c", "--root", "-r", "--dir",
  "--reporter", "--outputFile", "--environment", "--pool",
  "--maxWorkers", "--minWorkers", "--maxConcurrency", "--testTimeout",
  "--hookTimeout", "--teardownTimeout", "--shard", "--project",
  "--mode", "--bail", "--retry", "--sequence",
]);
const VITEST_DROP_VALUE_OPTIONS = new Set(["--shard", "--changed", "--related"]);
const VITEST_DROP_BOOL_OPTIONS = new Set(["--coverage", "--watch"]);

const JEST_VALUE_OPTIONS = new Set([
  "--config", "-c", "--testPathIgnorePatterns", "--testNamePattern", "-t",
  "--projects", "--maxWorkers", "-w", "--reporters", "--setupFilesAfterEnv",
  "--testEnvironment", "--testTimeout", "--rootDir", "--shard",
]);
const JEST_DROP_VALUE_OPTIONS = new Set(["--shard"]);
const JEST_DROP_BOOL_OPTIONS = new Set(["--watch", "--watchAll", "--coverage", "--findRelatedTests", "--runTestsByPath"]);

export function deriveTargetedTestCommands({ command, failingTestFiles = [], changedFiles = [], repoRoot = null } = {}) {
  if (typeof command !== "string" || !command.trim()) return null;
  const cleanFailing = [...new Set((Array.isArray(failingTestFiles) ? failingTestFiles : []).map(normalizeRelPosix).filter(Boolean))];
  if (!cleanFailing.length) return null;
  if (repoRoot) {
    for (const f of cleanFailing) {
      if (!fs.existsSync(path.join(repoRoot, f))) return null;
    }
  }
  const failingArg = quoteShellFileList(cleanFailing);
  if (!failingArg) return null;

  const cleanChanged = [...new Set((Array.isArray(changedFiles) ? changedFiles : [])
    .map(normalizeRelPosix)
    .filter((f) => f && (!repoRoot || fs.existsSync(path.join(repoRoot, f)))))]
    .sort();
  const changedArg = cleanChanged.length ? quoteShellFileList(cleanChanged) : null;
  if (cleanChanged.length && !changedArg) return null;

  const resolved = resolveSimpleScriptCommand(command, repoRoot);
  if (!resolved) return null;
  const tokens = tokenizeSimpleShellCommand(resolved);
  if (!tokens || !tokens.length) return null;

  let idx = 0;
  const prefix = [];
  while (idx < tokens.length && /^[a-zA-Z_][a-zA-Z0-9_]*=/.test(tokens[idx])) {
    prefix.push(tokens[idx++]);
  }
  if (tokens[idx] === "npx" || tokens[idx] === "yarn" || tokens[idx] === "bunx") {
    prefix.push(tokens[idx++]);
  } else if (tokens[idx] === "pnpm" && tokens[idx + 1] === "exec") {
    prefix.push(tokens[idx++], tokens[idx++]);
  } else if (tokens[idx] === "pnpm" && (tokens[idx + 1] === "vitest" || tokens[idx + 1] === "jest")) {
    prefix.push(tokens[idx++]);
  }

  const bin = tokens[idx];
  if (!bin) return null;
  const unquotedBin = unquoteShellToken(bin).replace(/\\/g, "/");
  const isVitest = /^(?:\.\/node_modules\/\.bin\/)?vitest$/.test(unquotedBin);
  const isJest = /^(?:\.\/node_modules\/\.bin\/)?jest$/.test(unquotedBin);
  if (!isVitest && !isJest) return null;
  idx += 1;

  if (isVitest) {
    let sawRun = false;
    const keptFlags = [];
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if ((tok === "run" || tok === "--run") && !sawRun) {
        sawRun = true;
        idx += 1;
        continue;
      }
      if (tok === "--run") {
        idx += 1;
        continue;
      }
      if (!tok.startsWith("-")) {
        return null;
      }
      const eqIdx = tok.indexOf("=");
      if (eqIdx > 0) {
        const optName = tok.slice(0, eqIdx);
        if (!VITEST_DROP_VALUE_OPTIONS.has(optName)) keptFlags.push(tok);
        idx += 1;
        continue;
      }
      if (VITEST_VALUE_OPTIONS.has(tok)) {
        const val = tokens[idx + 1];
        if (!val || val.startsWith("-")) return null;
        if (!VITEST_DROP_VALUE_OPTIONS.has(tok)) keptFlags.push(tok, val);
        idx += 2;
        continue;
      }
      if (!VITEST_DROP_BOOL_OPTIONS.has(tok)) keptFlags.push(tok);
      idx += 1;
    }
    if (!sawRun) return null;
    const failingCmd = [...prefix, bin, "run", ...keptFlags, failingArg].join(" ");
    const commands = [failingCmd];
    if (changedArg) {
      const relatedFlags = [...keptFlags];
      if (!relatedFlags.includes("--passWithNoTests")) relatedFlags.push("--passWithNoTests");
      const relatedCmd = [...prefix, bin, "related", changedArg, "--run", ...relatedFlags].join(" ");
      commands.push(relatedCmd);
    }
    return { runner: "vitest", commands, failingFiles: cleanFailing, relatedFiles: cleanChanged };
  }

  // Jest
  const keptFlags = [];
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok.startsWith("-")) return null;
    const eqIdx = tok.indexOf("=");
    if (eqIdx > 0) {
      const optName = tok.slice(0, eqIdx);
      if (!JEST_DROP_VALUE_OPTIONS.has(optName) && !/^--watchAll=/.test(tok)) keptFlags.push(tok);
      idx += 1;
      continue;
    }
    if (JEST_VALUE_OPTIONS.has(tok)) {
      const val = tokens[idx + 1];
      if (!val || val.startsWith("-")) return null;
      if (!JEST_DROP_VALUE_OPTIONS.has(tok)) keptFlags.push(tok, val);
      idx += 2;
      continue;
    }
    if (!JEST_DROP_BOOL_OPTIONS.has(tok)) keptFlags.push(tok);
    idx += 1;
  }
  const failingCmd = [...prefix, bin, ...keptFlags, "--runTestsByPath", failingArg].join(" ");
  const commands = [failingCmd];
  if (changedArg) {
    const relatedFlags = [...keptFlags];
    if (!relatedFlags.includes("--passWithNoTests")) relatedFlags.push("--passWithNoTests");
    const relatedCmd = [...prefix, bin, ...relatedFlags, "--findRelatedTests", changedArg].join(" ");
    commands.push(relatedCmd);
  }
  return { runner: "jest", commands, failingFiles: cleanFailing, relatedFiles: cleanChanged };
}

// Plan what to run when `ap run` resumes after `baseline_red`.
// Returns `{ mode: "full_rerun", reason, changedFiles }` or
// `{ mode: "reuse", reason: "eligible", changedFiles, actions }`.
export function planBaselineRedResume({
  config = {},
  prevBaselineCheck = null,
  entries = [],
  repoRoot = null,
  currentSnapshot = null,
  settingsDigest = null,
  readLog = defaultReadLog,
} = {}) {
  if (!isBaselineReuseOnResumeEnabled(config)) {
    return { mode: "full_rerun", reason: "baseline_reuse_on_resume is off in config", changedFiles: [] };
  }
  if (!prevBaselineCheck || typeof prevBaselineCheck !== "object" || prevBaselineCheck.status !== "failed") {
    return { mode: "full_rerun", reason: "no_previous_failure", changedFiles: [] };
  }
  const prevResults = Array.isArray(prevBaselineCheck.results) ? prevBaselineCheck.results : [];
  if (!prevResults.length) {
    return { mode: "full_rerun", reason: "missing_previous_results", changedFiles: [] };
  }
  const list = Array.isArray(entries) ? entries : [];
  if (!list.length) {
    return { mode: "full_rerun", reason: "no_entries", changedFiles: [] };
  }
  // Old state without the settings digest cannot be compared: safe full re-run.
  if (!prevBaselineCheck.settingsDigest || !settingsDigest) {
    return { mode: "full_rerun", reason: "previous baseline has no settings digest", changedFiles: [] };
  }
  if (prevBaselineCheck.settingsDigest !== settingsDigest) {
    return { mode: "full_rerun", reason: "baseline settings changed", changedFiles: [] };
  }
  // Previous results are matched by command text: passed -> reuse, failed -> targeted
  // or re-run, new command -> run, gone command -> dropped.
  const prevByCommand = new Map(prevResults.map((r) => [r?.command, r]));
  const commandsChanged = prevResults.length !== list.length || list.some((e, i) => prevResults[i]?.command !== e.command);

  const snapshotNow = currentSnapshot || (repoRoot ? captureBaselineTreeSnapshot(repoRoot) : null);
  const diff = diffBaselineTreeSnapshots(prevBaselineCheck.treeSnapshot, snapshotNow, repoRoot);
  if (!diff.ok) {
    return { mode: "full_rerun", reason: diff.reason, changedFiles: [] };
  }
  if (!diff.changedFiles.length && !commandsChanged) {
    return { mode: "full_rerun", reason: "no changes since failed baseline", changedFiles: [] };
  }

  for (const relPath of diff.changedFiles) {
    const check = matchesBaselineFullRerunPath(relPath);
    if (check.match) {
      return { mode: "full_rerun", reason: check.reason, changedFiles: diff.changedFiles };
    }
  }

  const actions = list.map((entry, idx) => {
    const prev = prevByCommand.get(entry.command);
    if (!prev) {
      return {
        index: idx,
        command: entry.command,
        kind: entry.kind || "gate",
        action: "rerun",
        reason: "new baseline command",
      };
    }
    if (prev.ok === true) {
      return {
        index: idx,
        command: entry.command,
        kind: entry.kind || "gate",
        action: "reused",
        reason: "passed in previous baseline run",
        savedResult: prev,
      };
    }
    const cmdKind = classifyGateCommandKind(entry.command);
    if (prev && cmdKind === "test") {
      let failingFiles = Array.isArray(prev.failingTestFiles) ? prev.failingTestFiles : null;
      let parseable = typeof prev.failingTestFilesParseable === "boolean" ? prev.failingTestFilesParseable : null;
      if (!failingFiles || parseable === null) {
        const logText = (prev.logFile ? readLog(prev.logFile) : "") || String(prev.tail || "");
        const parsed = extractBaselineFailingTestFiles(entry.command, logText, repoRoot);
        failingFiles = parsed.files;
        parseable = parsed.parseable;
      }
      if (parseable && failingFiles.length > 0) {
        const targeted = deriveTargetedTestCommands({
          command: entry.command,
          failingTestFiles: failingFiles,
          changedFiles: diff.changedFiles,
          repoRoot,
        });
        if (targeted) {
          return {
            index: idx,
            command: entry.command,
            kind: entry.kind || "gate",
            action: "targeted",
            targetedCommands: targeted.commands,
            failingFiles: targeted.failingFiles,
            relatedFiles: targeted.relatedFiles,
            reason: `${targeted.failingFiles.length} failing + ${targeted.relatedFiles.length} changed`,
          };
        }
        return {
          index: idx,
          command: entry.command,
          kind: entry.kind || "gate",
          action: "rerun",
          reason: "runner cannot be targeted",
        };
      }
      return {
        index: idx,
        command: entry.command,
        kind: entry.kind || "gate",
        action: "rerun",
        reason: "previous failure unparseable",
      };
    }
    return {
      index: idx,
      command: entry.command,
      kind: entry.kind || "gate",
      action: "rerun",
      reason: prev?.infra ? "previous infra failure" : "failed in previous baseline run",
    };
  });

  return {
    mode: "reuse",
    reason: "eligible",
    changedFiles: diff.changedFiles,
    actions,
  };
}
