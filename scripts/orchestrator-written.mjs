// Backlog #6: track files written ONLY by the orchestrator's own commands
// (verifier-db prepare/cleanup, app-server start/stop, app-server artifact
// cleanup) so they do not trigger false PHASE_CHECKPOINT_DRIFT after approval.
//
// Design:
// - Capture a lightweight git-status + on-disk content hash snapshot just
//   before and just after each orchestrator command.
// - Every path whose content changed across that command (and was not already
//   dirty from agent work before the command) is recorded in mission state
//   under `orchestratorWrittenFiles` with its exact post-command content hash
//   (or symlink target / absent marker) and command source label.
// - During delta computation (`scopedDeltaChunks`), a path in
//   `orchestratorWrittenFiles` is excluded ONLY while its current on-disk
//   content still matches the recorded post-command state. If an agent or
//   operator later edits the file, the hash no longer matches and it counts as
//   a normal change again.
// - Fail-safe: if either snapshot fails, nothing is recorded and today's
//   behaviour is preserved unchanged.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

export const ORCHESTRATOR_WRITTEN_STATE_KEY = "orchestratorWrittenFiles";

const NUL_CHAR = String.fromCharCode(0);
const DIFF_PATHS_PER_BATCH = 200;
const DIFF_ARG_BYTES_PER_BATCH = 30 * 1024;

export function normalizeOrchestratorRelPath(rel) {
  return String(rel ?? "").replace(/\\/g, "/").replace(/^\.\//, "");
}

export function formatIgnoredOrchestratorFileLog(rel, source) {
  const norm = normalizeOrchestratorRelPath(rel);
  const label = typeof source === "string" && source.trim() ? source.trim() : "orchestrator";
  return `[drift] ignoring orchestrator-written file: ${norm} (written by ${label})`;
}

function isAutopilotOwnPath(rel) {
  const norm = normalizeOrchestratorRelPath(rel);
  return norm === ".autopilot" || norm.startsWith(".autopilot/");
}

function sha256Digest(buf) {
  return `sha256:${crypto.createHash("sha256").update(buf).digest("hex")}`;
}

// Same EOL normalization as relay-guards.mjs: strip CR in CRLF for text files
// (no NUL bytes) so Windows/WSL line-ending churn never breaks hash matches.
function eolNormalizedBufferDigest(buf) {
  if (buf.includes(0) || !buf.includes(13)) return sha256Digest(buf);
  const out = [];
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10) continue;
    out.push(buf[i]);
  }
  return sha256Digest(Buffer.from(out));
}

export function inspectWorktreeEntry(repo, rel) {
  const norm = normalizeOrchestratorRelPath(rel);
  const abs = path.join(repo, norm);
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return { type: "absent", hash: null, target: null };
    }
    throw err;
  }
  if (st.isSymbolicLink()) {
    return { type: "symlink", hash: null, target: fs.readlinkSync(abs) };
  }
  if (st.isFile()) {
    return { type: "file", hash: eolNormalizedBufferDigest(fs.readFileSync(abs)), target: null };
  }
  return { type: "other", hash: null, target: null };
}

function entriesEqual(a, b) {
  if (!a || !b) return false;
  return a.type === b.type && a.hash === b.hash && a.target === b.target;
}

function defaultGitRunner(repo, args) {
  return spawnSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    shell: false,
    maxBuffer: 256 * 1024 * 1024,
  });
}

function parsePorcelainV1Z(output) {
  const tokens = String(output || "").split(NUL_CHAR);
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const raw = tokens[i];
    if (raw === "") continue;
    const x = raw[0];
    const y = raw[1];
    const entryPath = normalizeOrchestratorRelPath(raw.slice(3));
    const isRenameOrCopy = x === "R" || x === "C" || y === "R" || y === "C";
    let origPath = null;
    if (isRenameOrCopy && i + 1 < tokens.length && tokens[i + 1] !== "") {
      origPath = normalizeOrchestratorRelPath(tokens[i + 1]);
      i += 1;
    }
    entries.push({ x, y, path: entryPath, origPath });
  }
  return entries;
}

function batchLiteralPathspecs(paths) {
  const batches = [];
  let i = 0;
  while (i < paths.length) {
    const batch = [];
    let bytes = 0;
    while (
      i < paths.length &&
      batch.length < DIFF_PATHS_PER_BATCH &&
      (batch.length === 0 || bytes < DIFF_ARG_BYTES_PER_BATCH)
    ) {
      const p = paths[i++];
      batch.push(p);
      bytes += Buffer.byteLength(p, "utf8") + 11;
    }
    if (batch.length) batches.push(batch);
  }
  return batches;
}

// Lightweight git-status + dirty-file content snapshot. Returns { ok: true, entries: Map<rel, entry> }
// or null on any failure (fail-safe: caller keeps today's behaviour).
export function captureWorktreeContentSnapshot(repo, { gitRunner = defaultGitRunner } = {}) {
  if (!repo || typeof repo !== "string") return null;
  try {
    const statusRes = gitRunner(repo, [
      "--no-optional-locks",
      "-c",
      "core.autocrlf=input",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
    ]);
    if (!statusRes || statusRes.error || statusRes.status !== 0) return null;

    const rawEntries = parsePorcelainV1Z(statusRes.stdout || "").filter(
      (e) => !isAutopilotOwnPath(e.path) && !(e.origPath && isAutopilotOwnPath(e.origPath))
    );

    const trackedCandidates = new Set();
    for (const e of rawEntries) {
      if (e.x === "?" && e.y === "?") continue;
      if (e.x === "!" && e.y === "!") continue;
      trackedCandidates.add(e.path);
      if (e.origPath) trackedCandidates.add(e.origPath);
    }

    let eolDirty = null;
    if (trackedCandidates.size > 0) {
      const dirty = new Set();
      let probeOk = true;
      for (const batch of batchLiteralPathspecs([...trackedCandidates].sort())) {
        const diffRes = gitRunner(repo, [
          "--no-optional-locks",
          "-c",
          "core.autocrlf=input",
          "diff",
          "--ignore-cr-at-eol",
          "--name-only",
          "-z",
          "HEAD",
          "--",
          ...batch.map((p) => `:(literal)${p}`),
        ]);
        if (!diffRes || diffRes.error || diffRes.status !== 0) {
          probeOk = false;
          break;
        }
        for (const p of String(diffRes.stdout || "").split(NUL_CHAR)) {
          if (p) dirty.add(normalizeOrchestratorRelPath(p));
        }
      }
      if (probeOk) eolDirty = dirty;
    }

    const dirtyPaths = new Set();
    for (const e of rawEntries) {
      if (e.x === "?" && e.y === "?") {
        dirtyPaths.add(e.path);
        continue;
      }
      if (e.x === "!" && e.y === "!") continue;
      if (eolDirty === null || eolDirty.has(e.path) || (e.origPath && eolDirty.has(e.origPath))) {
        dirtyPaths.add(e.path);
        if (e.origPath) dirtyPaths.add(e.origPath);
      }
    }

    const entries = new Map();
    for (const rel of [...dirtyPaths].sort()) {
      entries.set(rel, inspectWorktreeEntry(repo, rel));
    }
    return { ok: true, entries };
  } catch {
    return null;
  }
}

export function diffWorktreeSnapshots(repo, before, after) {
  if (!before?.ok || !after?.ok || !(before.entries instanceof Map) || !(after.entries instanceof Map)) {
    return null;
  }
  const allPaths = new Set([...before.entries.keys(), ...after.entries.keys()]);
  const changed = [];
  for (const rel of [...allPaths].sort()) {
    const inBefore = before.entries.has(rel);
    const inAfter = after.entries.has(rel);
    if (!inBefore && inAfter) {
      const afterEntry = after.entries.get(rel);
      if (afterEntry && afterEntry.type !== "other") {
        changed.push({ path: rel, wasDirtyBefore: false, beforeEntry: null, afterEntry });
      }
      continue;
    }
    const beforeEntry = before.entries.get(rel);
    let afterEntry;
    if (inAfter) {
      afterEntry = after.entries.get(rel);
    } else {
      try {
        afterEntry = inspectWorktreeEntry(repo, rel);
      } catch {
        return null;
      }
    }
    if (!afterEntry || afterEntry.type === "other") continue;
    if (!entriesEqual(beforeEntry, afterEntry)) {
      changed.push({ path: rel, wasDirtyBefore: true, beforeEntry, afterEntry });
    }
  }
  return changed;
}

function isValidStoredEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (entry.type === "file") return typeof entry.hash === "string" && entry.hash.startsWith("sha256:");
  if (entry.type === "symlink") return typeof entry.target === "string";
  if (entry.type === "absent") return true;
  return false;
}

function storedMatchesWorktreeEntry(stored, worktreeEntry) {
  if (!isValidStoredEntry(stored) || !worktreeEntry) return false;
  if (stored.type !== worktreeEntry.type) return false;
  if (stored.type === "file") return stored.hash === worktreeEntry.hash;
  if (stored.type === "symlink") return stored.target === worktreeEntry.target;
  return true;
}

// Checks whether a path that was already dirty BEFORE an orchestrator command
// was actually untouched since the baseline was captured (i.e. pre-existing
// repo dirt, not an agent edit in the current phase/mission). Fail-closed:
// returns false if the baseline manifest is absent or unreadable.
function baselineMatchesWorktreeEntry(repo, baselineKey, rel, worktreeEntry) {
  if (!baselineKey || typeof baselineKey !== "string") return false;
  const baseDir = path.join(repo, ".autopilot", "baseline", baselineKey);
  const manifestFile = path.join(baseDir, "manifest.json");
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  } catch {
    return false;
  }
  const baseEntry = manifest?.entries?.[rel];
  if (!baseEntry || typeof baseEntry !== "object") return false;
  if (baseEntry.type === "absent") return worktreeEntry.type === "absent";
  if (baseEntry.type === "symlink") {
    return worktreeEntry.type === "symlink" && worktreeEntry.target === baseEntry.target;
  }
  if (baseEntry.type === "file") {
    if (worktreeEntry.type !== "file") return false;
    try {
      const snapHash = eolNormalizedBufferDigest(fs.readFileSync(path.join(baseDir, "files", rel)));
      return worktreeEntry.hash === snapHash;
    } catch {
      return false;
    }
  }
  return false;
}

// Records paths changed ONLY across an orchestrator command into
// state[ORCHESTRATOR_WRITTEN_STATE_KEY]. Returns { recorded, changed }.
export function recordOrchestratorWrittenDiff({
  repo,
  state,
  before,
  after,
  source,
  baselineKey = null,
  now = () => new Date().toISOString(),
} = {}) {
  if (!state || typeof state !== "object") return { recorded: [], changed: false };
  const diff = diffWorktreeSnapshots(repo, before, after);
  if (!diff || diff.length === 0) return { recorded: [], changed: false };

  const existing =
    state[ORCHESTRATOR_WRITTEN_STATE_KEY] &&
    typeof state[ORCHESTRATOR_WRITTEN_STATE_KEY] === "object" &&
    !Array.isArray(state[ORCHESTRATOR_WRITTEN_STATE_KEY])
      ? state[ORCHESTRATOR_WRITTEN_STATE_KEY]
      : {};
  const next = { ...existing };
  const recorded = [];
  const stamp = now();
  const srcLabel = typeof source === "string" && source.trim() ? source.trim() : "orchestrator";

  for (const item of diff) {
    const rel = item.path;
    if (item.wasDirtyBefore) {
      const prevRecord = existing[rel];
      const wasOnlyOrchestrator = storedMatchesWorktreeEntry(prevRecord, item.beforeEntry);
      const wasUnchangedPreexisting =
        !wasOnlyOrchestrator && baselineMatchesWorktreeEntry(repo, baselineKey, rel, item.beforeEntry);
      if (!wasOnlyOrchestrator && !wasUnchangedPreexisting) {
        // Already modified by an agent or operator before this command: do NOT
        // mark it orchestrator-written or hide the agent's work.
        continue;
      }
    }
    const rec = {
      source: srcLabel,
      type: item.afterEntry.type,
      hash: item.afterEntry.hash,
      target: item.afterEntry.target,
      at: stamp,
    };
    next[rel] = rec;
    recorded.push({ path: rel, ...rec });
  }

  if (recorded.length === 0) return { recorded: [], changed: false };
  state[ORCHESTRATOR_WRITTEN_STATE_KEY] = next;
  return { recorded, changed: true };
}

// Returns the matching orchestrator-written record if `rel` is recorded AND
// its current on-disk state still matches the exact post-command state
// recorded for it. Returns null otherwise (including when an agent/operator
// later edited the file, or on any inspection error — fail-closed).
export function matchOrchestratorWrittenPath(repo, rel, orchestratorWrittenFiles) {
  if (!orchestratorWrittenFiles || typeof orchestratorWrittenFiles !== "object") return null;
  const norm = normalizeOrchestratorRelPath(rel);
  const stored = orchestratorWrittenFiles[norm];
  if (!isValidStoredEntry(stored)) return null;
  let cur;
  try {
    cur = inspectWorktreeEntry(repo, norm);
  } catch {
    return null;
  }
  if (!storedMatchesWorktreeEntry(stored, cur)) return null;
  return stored;
}

// Removes entries from state[ORCHESTRATOR_WRITTEN_STATE_KEY] whose current
// on-disk content no longer matches the recorded orchestrator write (e.g.
// after a writable agent edited the file).
export function pruneMutatedOrchestratorWrittenFiles(repo, state) {
  if (!state || typeof state !== "object") return { pruned: [], changed: false };
  const map = state[ORCHESTRATOR_WRITTEN_STATE_KEY];
  if (!map || typeof map !== "object" || Array.isArray(map)) return { pruned: [], changed: false };
  const pruned = [];
  const next = {};
  for (const [rel, entry] of Object.entries(map)) {
    if (matchOrchestratorWrittenPath(repo, rel, map)) {
      next[rel] = entry;
    } else {
      pruned.push(rel);
    }
  }
  if (pruned.length === 0) return { pruned: [], changed: false };
  if (Object.keys(next).length === 0) delete state[ORCHESTRATOR_WRITTEN_STATE_KEY];
  else state[ORCHESTRATOR_WRITTEN_STATE_KEY] = next;
  return { pruned, changed: true };
}

// Fail-safe async wrapper around an orchestrator command.
export async function runWithOrchestratorWriteTracking({
  repo,
  state,
  source,
  baselineKey = null,
  snapshotFn = captureWorktreeContentSnapshot,
  onPersist = null,
  fn,
}) {
  let before = null;
  if (repo && state) {
    try { before = snapshotFn(repo); } catch { before = null; }
  }
  try {
    return await fn();
  } finally {
    if (before && repo && state) {
      let after = null;
      try { after = snapshotFn(repo); } catch { after = null; }
      if (after) {
        try {
          const res = recordOrchestratorWrittenDiff({ repo, state, before, after, source, baselineKey });
          if (res.changed && typeof onPersist === "function") {
            try { onPersist(state, res.recorded); } catch {}
          }
        } catch {}
      }
    }
  }
}

// Fail-safe sync wrapper around synchronous orchestrator cleanup commands.
export function runWithOrchestratorWriteTrackingSync({
  repo,
  state,
  source,
  baselineKey = null,
  snapshotFn = captureWorktreeContentSnapshot,
  onPersist = null,
  fn,
}) {
  let before = null;
  if (repo && state) {
    try { before = snapshotFn(repo); } catch { before = null; }
  }
  try {
    return fn();
  } finally {
    if (before && repo && state) {
      let after = null;
      try { after = snapshotFn(repo); } catch { after = null; }
      if (after) {
        try {
          const res = recordOrchestratorWrittenDiff({ repo, state, before, after, source, baselineKey });
          if (res.changed && typeof onPersist === "function") {
            try { onPersist(state, res.recorded); } catch {}
          }
        } catch {}
      }
    }
  }
}
