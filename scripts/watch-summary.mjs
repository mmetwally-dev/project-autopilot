import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  listRunsOldestNewest,
  watchRunsDir,
  readRunMeta,
} from "./run-history.mjs";
import { normalizeFindings } from "./review-feedback.mjs";
import { normalizePreviousStatuses } from "./code-review-rounds.mjs";
import { parseGateCountsFromLog } from "./gate-log-parser.mjs";
import { extractGateFailureLines } from "./gate-command-report.mjs";

// Mission 094 Phase 3 task 3.1 — the compact watch-summary cache.
//
// A watch report used to be rendered by re-reading every run's
// `status.json`/`result.json`/`progress.log`. That is the slow part of a render
// and it is what the launch path must not do synchronously. This module keeps a
// small per-mission cache: one compact record per run (the reader fields plus
// the fields the report model merges from disk) plus a watch-events index. A
// cached render then only needs `state.json` + this summary + the events.
//
// The module is deliberately small and side-effect-bounded:
//   - `rebuildSummary`  PURE: computes the summary from the run dirs + events.
//   - `readSummary`     reads the cache; a missing/stale cache rebuilds (and
//                       persists) so callers never see a stale report.
//   - `updateSummary`   applies an incremental patch (one run dir, events) and
//                       persists atomically.
//
// Staleness is a fingerprint: `sourceMtimeMs` is the max mtime of every source
// the summary was built from (the runs dir, each run dir's status/result file
// and the watch-events file). A summary is reused only when that fingerprint is
// unchanged, so a run that finishes (its status.json is rewritten) or a new
// event forces a rebuild.

export const SUMMARY_VERSION = 10;
export const RAW_EVENTS_FILE = Symbol.for("watchSummaryRawEventsFile");

function attachRawEventsFile(events, file) {
  if (!Array.isArray(events) || typeof file !== "string" || !file) return events;
  try {
    Object.defineProperty(events, RAW_EVENTS_FILE, {
      value: file,
      enumerable: false,
      configurable: true,
    });
  } catch { /* ignore frozen arrays */ }
  return events;
}

const HEAD_FINGERPRINT_BYTES = 256;
const TAIL_FINGERPRINT_BYTES = 256;
const DIFF_STAT_MAX_CHARS = 512;
const GATE_TAIL_MAX_CHARS = 4096;
const COMPACTED_GATE_EVENT_TYPES = new Set(["gate_result", "gate_progress", "gate_classification", "gate_start"]);

const DIFF_STAT_SUMMARY_RE = /(\d+)\s+files?\s+changed(?:,\s+(\d+)\s+insertions?\(\+\))?(?:,\s+(\d+)\s+deletions?\(-\))?/;

function diffStatHash(stat) {
  return crypto.createHash("sha256").update(stat).digest("hex").slice(0, 16);
}

function commonPathPrefix(rows) {
  if (rows.length < 2) return "";
  let prefix = rows[0][0];
  for (let i = 1; i < rows.length && prefix; i++) {
    const s = rows[i][0];
    let j = 0;
    const limit = Math.min(prefix.length, s.length);
    while (j < limit && prefix.charCodeAt(j) === s.charCodeAt(j)) j++;
    prefix = prefix.slice(0, j);
  }
  return prefix;
}

// Compact large diff_stat text to its numeric summary ({ c, i, d, h }) and short
// summary line, dropping the per-file list from watch-summary.json so large
// missions keep the summary small and fast to parse. Raw verbatim diff_stat
// stays untouched in watch-events.jsonl for lazy detail hydration.
// When `includeFiles` is true (summary-only patch.events replacements or
// not-yet-landed pending appendEvents with no raw JSONL record on disk yet),
// also retain `{ p?, f }` so model.changedFiles can expand directly without a
// raw JSONL file; once a pending event lands on disk, catch-up reconciles it
// with the disk-backed counts-only projection.
function compactDiffStat(stat, { includeFiles = false } = {}) {
  if (typeof stat !== "string" || stat.length <= DIFF_STAT_MAX_CHARS) return null;
  const files = includeFiles ? [] : null;
  let lastSummary = null;
  let fileCount = 0;
  let insertions = 0;
  let deletions = 0;
  let sumAdded = 0;
  let sumRemoved = 0;
  let filesCount = 0;
  for (const line of stat.split(/\r?\n/)) {
    const summary = line.match(DIFF_STAT_SUMMARY_RE);
    if (summary) {
      lastSummary = summary[0].trim();
      fileCount = Number(summary[1]);
      insertions = Number(summary[2] ?? 0);
      deletions = Number(summary[3] ?? 0);
      continue;
    }
    const addedNew = line.match(/^\s*(.+?)\s+\+(\d+)\s+new\s*$/);
    if (addedNew) {
      const added = Number(addedNew[2]);
      sumAdded += added;
      filesCount++;
      if (files) files.push([addedNew[1].trim(), added]);
      continue;
    }
    const m = line.match(/^\s*(.+?)\s*\|\s*(\d+)\s*([+\-]*)\s*$/);
    if (!m) continue;
    const changes = Number(m[2]);
    const bar = m[3] || "";
    let added = (bar.match(/\+/g) || []).length;
    let removed = (bar.match(/-/g) || []).length;
    if (added + removed === 0) { added = changes; removed = 0; }
    else if (added + removed !== changes) {
      added = Math.round((changes * added) / (added + removed));
      removed = changes - added;
    }
    sumAdded += added;
    sumRemoved += removed;
    filesCount++;
    if (files) files.push([m[1].trim(), added, removed]);
  }
  const parsedFileCount = fileCount || filesCount;
  const summaryLine = lastSummary
    ?? (filesCount === 0 && insertions === 0 && deletions === 0
      ? ""
      : `${filesCount} file${filesCount === 1 ? "" : "s"} changed, ${sumAdded} insertions(+), ${sumRemoved} deletions(-)`);
  if (filesCount === 0 && parsedFileCount === 0 && insertions === 0 && deletions === 0) {
    return { stat: summaryLine, _parsedDiffStat: null };
  }
  const parsed = { c: parsedFileCount, i: insertions, d: deletions, h: diffStatHash(stat) };
  if (files && files.length) {
    const prefix = commonPathPrefix(files);
    parsed.f = files
      .map((r) => {
        const rel = prefix ? r[0].slice(prefix.length) : r[0];
        return r.length === 2 ? `${rel}:${r[1]}` : `${rel}:${r[1]},${r[2]}`;
      })
      .join("\n");
    if (prefix) parsed.p = prefix;
  }
  return { stat: summaryLine, _parsedDiffStat: parsed };
}

function compactGateResultTail(entry) {
  if (!entry || typeof entry !== "object" || typeof entry.tail !== "string" || entry.tail.length <= GATE_TAIL_MAX_CHARS) {
    return entry;
  }
  const counts = parseGateCountsFromLog(entry.tail);
  const next = { ...entry };
  delete next.tail;
  if (entry.tail) next._hadTail = true;
  if (counts !== null) next._summaryCounts = counts;
  if (entry.ok !== true) {
    // Always preserve both generic and app-server failure excerpts (at most 3
    // short lines each): gateCommandLines pairs gate_start.commands[i]
    // positionally with gate_result.results[i], so entry.command alone cannot
    // determine which extractor the renderer will pick. Omit the app-server
    // copy when identical since gateCommandLines falls back to
    // _summaryFailureLines.
    const genericLines = extractGateFailureLines(entry.tail, { isAppServer: false });
    const appLines = extractGateFailureLines(entry.tail, { isAppServer: true });
    next._summaryFailureLines = genericLines;
    if (JSON.stringify(appLines) !== JSON.stringify(genericLines)) {
      next._summaryAppServerFailureLines = appLines;
    } else {
      delete next._summaryAppServerFailureLines;
    }
  }
  return next;
}

// Pure shared projector used identically by rebuildSummary() and incremental
// catch-up / appendEvents so incremental and rebuilt summaries stay identical.
export function projectSummaryEvent(event, { preserveDiffStatDetails = false } = {}) {
  if (!event || typeof event !== "object" || Array.isArray(event)) return null;
  if (event.type === "step") return null;
  if (event.type === "diff_stat") {
    const compacted = compactDiffStat(event.stat, { includeFiles: preserveDiffStatDetails });
    if (compacted) {
      const next = { ...event, stat: compacted.stat };
      if (compacted._parsedDiffStat) next._parsedDiffStat = compacted._parsedDiffStat;
      else delete next._parsedDiffStat;
      return next;
    }
    if (!preserveDiffStatDetails) {
      const existing = event._parsedDiffStat;
      if (existing && typeof existing === "object" && (Object.hasOwn(existing, "f") || Object.hasOwn(existing, "p"))) {
        const compact = { c: existing.c ?? 0, i: existing.i ?? 0, d: existing.d ?? 0 };
        if (typeof existing.h === "string" && existing.h) compact.h = existing.h;
        return {
          ...event,
          _parsedDiffStat: compact,
        };
      }
    }
    return event;
  }
  if (COMPACTED_GATE_EVENT_TYPES.has(event.type)) {
    let next = compactGateResultTail(event);
    if (Array.isArray(event.results)) {
      let changed = false;
      const results = event.results.map((r) => {
        const compacted = compactGateResultTail(r);
        if (compacted !== r) changed = true;
        return compacted;
      });
      if (changed) next = next === event ? { ...event, results } : { ...next, results };
    }
    return next;
  }
  return event;
}

// Mission-scoped cache path, with the flat legacy fallback used elsewhere in
// run-history.mjs (watchRunsDir).
export function summaryPath(repo, mission) {
  if (mission) return path.join(repo, ".autopilot", "missions", String(mission), "watch-summary.json");
  return path.join(repo, ".autopilot", "watch-summary.json");
}

function eventsPath(repo, mission) {
  if (!mission) return null;
  return path.join(repo, ".autopilot", "missions", String(mission), "watch-events.jsonl");
}

function statMtimeMs(file) {
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    return Number.isFinite(st.mtimeMs) ? st.mtimeMs : null;
  } catch {
    return null;
  }
}

// The max source mtime the summary was built from. Cheap: it stats only (never
// reads) the runs dir, each run dir's status/result file and the events file.
// A missing source contributes nothing; no sources at all yields 0, which is
// itself a valid (stable) fingerprint for an empty mission.
export function sourceStamp(repo, mission) {
  const runsDir = watchRunsDir(repo, mission);
  let max = 0;
  const bump = (v) => { if (typeof v === "number" && Number.isFinite(v) && v > max) max = v; };
  bump(statMtimeMs(runsDir));
  bump(statMtimeMs(eventsPath(repo, mission)));
  let entries = [];
  try { entries = fs.readdirSync(runsDir, { withFileTypes: true }); } catch { /* missing runs dir is fine */ }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(runsDir, entry.name);
    bump(statMtimeMs(dir));
    bump(statMtimeMs(path.join(dir, "status.json")));
    bump(statMtimeMs(path.join(dir, "result.json")));
  }
  return max;
}

// Per-source fingerprint map {events, dirs:{name: max mtime}}. Lets an
// incremental update tell whether any run dir OTHER than the one it is about to
// re-read changed since the summary was stored.
export function sourceStampMap(repo, mission) {
  const runsDir = watchRunsDir(repo, mission);
  const dirs = {};
  let entries = [];
  try { entries = fs.readdirSync(runsDir, { withFileTypes: true }); } catch { /* missing runs dir is fine */ }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(runsDir, entry.name);
    dirs[entry.name] = Math.max(statMtimeMs(dir) ?? 0, statMtimeMs(path.join(dir, "status.json")) ?? 0, statMtimeMs(path.join(dir, "result.json")) ?? 0);
  }
  return { events: statMtimeMs(eventsPath(repo, mission)) ?? 0, dirs };
}

function stampMapFresh(stored, current, skipName, skipEvents) {
  if (!stored || typeof stored !== "object" || !stored.dirs || typeof stored.dirs !== "object") return false;
  if (!skipEvents && stored.events !== current.events) return false;
  const names = new Set([...Object.keys(stored.dirs), ...Object.keys(current.dirs)]);
  for (const n of names) {
    if (n === skipName) continue;
    if (stored.dirs[n] !== current.dirs[n]) return false;
  }
  return true;
}

// Backlog #7: names of run dirs whose fingerprint differs between a stored stamp
// map and the current one (added, removed or touched), or null when the stored
// map is unusable / the events file changed (caller must rebuild).
const MAX_INCREMENTAL_DIRS = 8;
function staleDirNames(stored, current, skipName, skipEvents) {
  if (!stored || typeof stored !== "object" || !stored.dirs || typeof stored.dirs !== "object") return null;
  if (!skipEvents && stored.events !== current.events) return null;
  const names = new Set([...Object.keys(stored.dirs), ...Object.keys(current.dirs)]);
  const stale = [];
  for (const n of names) {
    if (n === skipName) continue;
    if (stored.dirs[n] !== current.dirs[n]) stale.push(n);
    if (stale.length > MAX_INCREMENTAL_DIRS) return null;
  }
  return stale;
}

// Re-read just the stale run dirs into `base` (in place on a private copy).
function applyStaleDirs(base, repo, mission, staleNames, currentDirs) {
  const runsDir = watchRunsDir(repo, mission);
  let runs = Array.isArray(base.runs) ? base.runs : [];
  for (const name of staleNames) {
    const dir = path.join(runsDir, name);
    if (currentDirs[name] === undefined) runs = runs.filter((r) => !(r && (r.dir === dir || r.dirName === name)));
    else runs = upsertRun(runs, dir);
  }
  return { ...base, runs: sortRuns(runs) };
}

// The extra per-run fields the report model's `enrichRun` merges from disk. The
// summary stores them inline so a cached render never opens a run dir again.
function readRunExtras(dir) {
  const extras = {
    findings: [],
    notes: [],
    previous: [],
    carriedForwardTasks: null,
    sessionNumber: null,
    resolvedModel: null,
    configuredModel: null,
    modelMismatch: null,
    reasoning: null,
    variant: null,
    snapshotBeforeStartedAt: null,
    snapshotBeforeAt: null,
    snapshotAfterStartedAt: null,
    snapshotAfterAt: null,
    planRevision: null,
    planningStage: null,
    note: null,
    policyViolation: null,
    failureClass: null,
    escalated: false,
    interrupted_at: null,
    interruption_reason: null,
    reason: null,
  };
  if (typeof dir !== "string" || !dir) return extras;
  try {
    const st = JSON.parse(fs.readFileSync(path.join(dir, "status.json"), "utf8"));
    if (st && typeof st === "object") {
      if (st.sessionNumber !== undefined && st.sessionNumber !== null) extras.sessionNumber = st.sessionNumber;
      if (st.carriedForwardTasks !== undefined && st.carriedForwardTasks !== null) extras.carriedForwardTasks = st.carriedForwardTasks;
      if (st.configuredModel !== undefined && st.configuredModel !== null) extras.configuredModel = st.configuredModel;
      if (st.resolvedModel !== undefined && st.resolvedModel !== null) extras.resolvedModel = st.resolvedModel;
      if (typeof st.reasoning === "string" && st.reasoning) extras.reasoning = st.reasoning;
      if (typeof st.variant === "string" && st.variant) extras.variant = st.variant;
      if (st.modelMismatch !== undefined && st.modelMismatch !== null) extras.modelMismatch = st.modelMismatch;
      if (st.snapshotBeforeStartedAt !== undefined) extras.snapshotBeforeStartedAt = st.snapshotBeforeStartedAt;
      if (st.snapshotBeforeAt !== undefined) extras.snapshotBeforeAt = st.snapshotBeforeAt;
      if (st.snapshotAfterStartedAt !== undefined) extras.snapshotAfterStartedAt = st.snapshotAfterStartedAt;
      if (st.snapshotAfterAt !== undefined) extras.snapshotAfterAt = st.snapshotAfterAt;
      if (st.planRevision !== undefined) extras.planRevision = st.planRevision;
      if (st.planningStage !== undefined) extras.planningStage = st.planningStage;
      if (st.note !== undefined) extras.note = st.note;
      if (st.interrupted_at !== undefined) extras.interrupted_at = st.interrupted_at;
      if (st.interruption_reason !== undefined) extras.interruption_reason = st.interruption_reason;
      if (typeof st.reason === "string" && st.reason.trim()) extras.reason = st.reason.trim();
    }
  } catch { /* missing/invalid status.json is fine */ }
  try {
    const rs = JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8"));
    if (rs && typeof rs === "object") {
      if (extras.planningStage == null && rs.planningStage !== undefined) extras.planningStage = rs.planningStage;
      if (Array.isArray(rs.review?.findings) && rs.review.findings.length) extras.findings = rs.review.findings.map(String);
      else if (Array.isArray(rs.findings) && rs.findings.length) extras.findings = rs.findings.map(String);
      // Plan-review FAILs can carry their findings only on verdict.findings.
      else if (Array.isArray(rs.verdict?.findings) && rs.verdict.findings.length) extras.findings = normalizeFindings(rs.verdict.findings);
      if (Array.isArray(rs.review?.notes) && rs.review.notes.length) extras.notes = rs.review.notes.map(String);
      else if (Array.isArray(rs.verdict?.notes) && rs.verdict.notes.length) extras.notes = rs.verdict.notes.map(String);
      const rawPrev = Array.isArray(rs.review?.previous) ? rs.review.previous
        : (Array.isArray(rs.verdict?.previous) ? rs.verdict.previous
          : (Array.isArray(rs.previous) ? rs.previous : null));
      if (rawPrev) extras.previous = normalizePreviousStatuses(rawPrev);
      if (extras.carriedForwardTasks == null && Array.isArray(rs.carriedForwardTasks)) extras.carriedForwardTasks = rs.carriedForwardTasks.slice();
      if (extras.resolvedModel == null && typeof rs.resolvedModel === "string") extras.resolvedModel = rs.resolvedModel;
      if (extras.reasoning == null && typeof rs.reasoning === "string" && rs.reasoning) extras.reasoning = rs.reasoning;
      if (extras.variant == null && typeof rs.variant === "string" && rs.variant) extras.variant = rs.variant;
      extras.policyViolation = (typeof rs.policyViolation === "string" && rs.policyViolation)
        || (typeof rs.policy?.violation === "string" && rs.policy.violation)
        || null;
      extras.failureClass = typeof rs.failure?.class === "string" ? rs.failure.class : null;
      extras.escalated = rs.escalated === true || rs.missionEscalated === true;
    }
  } catch { /* missing/invalid result.json is fine */ }
  return extras;
}

// A compact record = the reader record plus exactly the fields `enrichRun`
// would have merged from disk. Everything is normalized to an explicit value
// (never `undefined`) so a JSON round-trip preserves the object exactly.
function compactRun(run) {
  const base = run && typeof run === "object" ? run : {};
  const extras = readRunExtras(base.dir);
  return {
    ...base,
    findings: Array.isArray(base.findings) ? base.findings.map(String) : extras.findings,
    notes: Array.isArray(base.notes) ? base.notes.map(String) : extras.notes,
    previous: Array.isArray(base.previous) ? normalizePreviousStatuses(base.previous) : extras.previous,
    carriedForwardTasks: base.carriedForwardTasks !== undefined ? base.carriedForwardTasks : extras.carriedForwardTasks,
    sessionNumber: base.sessionNumber !== undefined ? base.sessionNumber : extras.sessionNumber,
    resolvedModel: base.resolvedModel !== undefined ? base.resolvedModel : extras.resolvedModel,
    configuredModel: base.configuredModel !== undefined ? base.configuredModel : extras.configuredModel,
    modelMismatch: base.modelMismatch !== undefined ? base.modelMismatch : extras.modelMismatch,
    reasoning: base.reasoning !== undefined ? base.reasoning : extras.reasoning,
    variant: base.variant !== undefined ? base.variant : extras.variant,
    snapshotBeforeStartedAt: base.snapshotBeforeStartedAt !== undefined ? base.snapshotBeforeStartedAt : extras.snapshotBeforeStartedAt,
    snapshotBeforeAt: base.snapshotBeforeAt !== undefined ? base.snapshotBeforeAt : extras.snapshotBeforeAt,
    snapshotAfterStartedAt: base.snapshotAfterStartedAt !== undefined ? base.snapshotAfterStartedAt : extras.snapshotAfterStartedAt,
    snapshotAfterAt: base.snapshotAfterAt !== undefined ? base.snapshotAfterAt : extras.snapshotAfterAt,
    planRevision: base.planRevision !== undefined ? base.planRevision : extras.planRevision,
    planningStage: base.planningStage !== undefined ? base.planningStage : extras.planningStage,
    note: base.note !== undefined ? base.note : extras.note,
    policyViolation: base.policyViolation !== undefined ? base.policyViolation : extras.policyViolation,
    failureClass: base.failureClass !== undefined ? base.failureClass : extras.failureClass,
    escalated: base.escalated !== undefined ? base.escalated : extras.escalated,
    interrupted_at: base.interrupted_at !== undefined ? base.interrupted_at : extras.interrupted_at,
    interruption_reason: base.interruption_reason !== undefined ? base.interruption_reason : extras.interruption_reason,
    reason: base.reason !== undefined ? base.reason : extras.reason,
  };
}

function normalizeRecord(record) {
  const r = compactRun(record);
  if (!Array.isArray(r.findings)) r.findings = [];
  if (!Array.isArray(r.notes)) r.notes = [];
  if (!Array.isArray(r.previous)) r.previous = [];
  if (r.carriedForwardTasks === undefined) r.carriedForwardTasks = null;
  if (r.sessionNumber === undefined) r.sessionNumber = null;
  if (r.resolvedModel === undefined) r.resolvedModel = null;
  if (r.configuredModel === undefined) r.configuredModel = null;
  if (r.modelMismatch === undefined) r.modelMismatch = null;
  if (r.reasoning === undefined) r.reasoning = null;
  if (r.variant === undefined) r.variant = null;
  if (r.snapshotBeforeStartedAt === undefined) r.snapshotBeforeStartedAt = null;
  if (r.snapshotBeforeAt === undefined) r.snapshotBeforeAt = null;
  if (r.snapshotAfterStartedAt === undefined) r.snapshotAfterStartedAt = null;
  if (r.snapshotAfterAt === undefined) r.snapshotAfterAt = null;
  if (r.planRevision === undefined) r.planRevision = null;
  if (r.planningStage === undefined) r.planningStage = null;
  if (r.note === undefined) r.note = null;
  if (r.policyViolation === undefined) r.policyViolation = null;
  if (r.failureClass === undefined) r.failureClass = null;
  if (r.escalated === undefined) r.escalated = false;
  if (r.interrupted_at === undefined) r.interrupted_at = null;
  if (r.interruption_reason === undefined) r.interruption_reason = null;
  if (r.reason === undefined) r.reason = null;
  return r;
}

// The same ordering `listRunsOldestNewest` uses (oldest started_at first, ties
// by id) so an incrementally updated summary keeps the rebuild ordering.
function sortRuns(runs) {
  return [...runs].sort((a, b) => {
    const ta = new Date(a.started_at).getTime() || 0;
    const tb = new Date(b.started_at).getTime() || 0;
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  });
}

// A compact index of the watch-events feed: where it lives, how many parsed
// events the summary carries, the newest event's timestamp, and the consumed
// byte offset + file identity + head/tail fingerprints for incremental catch-up.
function hashBuffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function emptyEventsMeta() {
  return {
    rawEventCount: 0,
    bytes: 0,
    mtimeMs: null,
    ino: null,
    dev: null,
    consumedOffset: 0,
    headBytes: 0,
    headHash: null,
    tailBytes: 0,
    tailHash: null,
  };
}

function readRangeFingerprint(fd, start, len) {
  if (len <= 0) return { bytes: 0, hash: null };
  const buf = Buffer.allocUnsafe(len);
  let offset = 0;
  while (offset < len) {
    const n = fs.readSync(fd, buf, offset, len - offset, start + offset);
    if (n <= 0) break;
    offset += n;
  }
  if (offset <= 0) return { bytes: 0, hash: null };
  return { bytes: offset, hash: hashBuffer(buf.subarray(0, offset)) };
}

function readHeadFingerprint(fd, len) {
  const want = Math.max(0, Math.min(HEAD_FINGERPRINT_BYTES, len));
  const fp = readRangeFingerprint(fd, 0, want);
  return { headBytes: fp.bytes, headHash: fp.hash };
}

function readTailFingerprint(fd, consumedOffset, wantLen = TAIL_FINGERPRINT_BYTES) {
  const len = Math.max(0, Math.min(wantLen, consumedOffset));
  const start = consumedOffset - len;
  const fp = readRangeFingerprint(fd, start, len);
  return { tailBytes: fp.bytes, tailHash: fp.hash };
}

function fingerprintBuffer(buf, consumedOffset) {
  if (consumedOffset <= 0) {
    return { headBytes: 0, headHash: null, tailBytes: 0, tailHash: null };
  }
  const headLen = Math.min(HEAD_FINGERPRINT_BYTES, consumedOffset);
  const tailLen = Math.min(TAIL_FINGERPRINT_BYTES, consumedOffset);
  const headSlice = buf.subarray(0, headLen);
  const tailSlice = buf.subarray(consumedOffset - tailLen, consumedOffset);
  return {
    headBytes: headSlice.length,
    headHash: hashBuffer(headSlice),
    tailBytes: tailSlice.length,
    tailHash: hashBuffer(tailSlice),
  };
}

function readAllBytesFrom(fd, startOffset, endOffset) {
  const total = Math.max(0, endOffset - startOffset);
  if (total === 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(total);
  let pos = 0;
  while (pos < total) {
    const n = fs.readSync(fd, buf, pos, total - pos, startOffset + pos);
    if (n <= 0) break;
    pos += n;
  }
  return pos === total ? buf : buf.subarray(0, pos);
}

function eventsFileStat(file) {
  if (!file) return null;
  try {
    const st = fs.statSync(file);
    return {
      bytes: st.size,
      mtimeMs: Number.isFinite(st.mtimeMs) ? st.mtimeMs : null,
      ino: st.ino ?? null,
      dev: st.dev ?? null,
    };
  } catch {
    return null;
  }
}

function eventsOffsetMatches(idx, st) {
  if (!idx || typeof idx !== "object") return false;
  if (!st) {
    return idx.consumedOffset === 0
      && (idx.bytes === 0 || idx.bytes === null)
      && idx.mtimeMs == null
      && idx.ino == null
      && idx.dev == null;
  }
  if (typeof idx.consumedOffset !== "number" || idx.consumedOffset !== st.bytes) return false;
  if (idx.bytes !== st.bytes) return false;
  if (idx.mtimeMs == null || idx.mtimeMs !== st.mtimeMs) return false;
  if (idx.ino !== st.ino) return false;
  if (idx.dev !== st.dev) return false;
  return true;
}

function parseJsonlBuffer(buf, startRawIndex = 0) {
  const lastNewline = buf.lastIndexOf(0x0a);
  if (lastNewline < 0) return { rawEvents: [], projectedEvents: [], consumedBytes: 0 };
  const text = buf.subarray(0, lastNewline + 1).toString("utf8");
  const rawEvents = [];
  const projectedEvents = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    const rawIndex = startRawIndex + rawEvents.length;
    rawEvents.push(parsed);
    const projected = projectSummaryEvent(parsed);
    if (projected !== null) projectedEvents.push({ ...projected, _sourceIndex: rawIndex });
  }
  return { rawEvents, projectedEvents, consumedBytes: lastNewline + 1 };
}

function buildEventsIndex(repo, mission, events, meta = emptyEventsMeta()) {
  const list = Array.isArray(events) ? events : [];
  const file = eventsPath(repo, mission);
  const st = meta && typeof meta === "object" ? meta : emptyEventsMeta();
  const pending = Array.isArray(st.pendingAppendKeys) ? st.pendingAppendKeys.filter((k) => typeof k === "string") : [];
  const rawEventCount = Number.isInteger(st.rawEventCount) && st.rawEventCount >= 0 ? st.rawEventCount : list.length;
  const index = {
    path: file,
    count: list.length,
    rawEventCount,
    lastAt: list.length ? (list[list.length - 1]?.at ?? null) : null,
    bytes: st.bytes ?? 0,
    mtimeMs: st.mtimeMs ?? null,
    consumedOffset: st.consumedOffset ?? 0,
    ino: st.ino ?? null,
    dev: st.dev ?? null,
    headBytes: st.headBytes ?? 0,
    headHash: st.headHash ?? null,
    tailBytes: st.tailBytes ?? 0,
    tailHash: st.tailHash ?? null,
  };
  if (pending.length) index.pendingAppendKeys = pending;
  return index;
}

function readProjectedEventsFull(repo, mission) {
  const file = eventsPath(repo, mission);
  if (!file) return { events: [], meta: emptyEventsMeta() };
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    // Never re-stat a concurrently created file after openSync failed; record
    // empty/unseen metadata so a subsequent read consumes the new file in full.
    return { events: [], meta: emptyEventsMeta() };
  }
  try {
    const st = fs.fstatSync(fd);
    const buf = readAllBytesFrom(fd, 0, st.size);
    const { rawEvents, projectedEvents, consumedBytes } = parseJsonlBuffer(buf, 0);
    const fp = fingerprintBuffer(buf, consumedBytes);
    return {
      events: projectedEvents,
      meta: {
        rawEventCount: rawEvents.length,
        bytes: st.size,
        mtimeMs: Number.isFinite(st.mtimeMs) ? st.mtimeMs : null,
        ino: st.ino ?? null,
        dev: st.dev ?? null,
        consumedOffset: consumedBytes,
        headBytes: fp.headBytes,
        headHash: fp.headHash,
        tailBytes: fp.tailBytes,
        tailHash: fp.tailHash,
      },
    };
  } catch {
    return { events: [], meta: emptyEventsMeta() };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function splitPendingEvents(events, pendingKeys) {
  const list = Array.isArray(events) ? events : [];
  const keys = Array.isArray(pendingKeys) ? pendingKeys.filter((k) => typeof k === "string") : [];
  if (!keys.length) return { diskEvents: list, pendingEntries: [] };
  const needed = new Map();
  for (const k of keys) needed.set(k, (needed.get(k) ?? 0) + 1);
  const diskRev = [];
  const pendingRev = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const ev = list[i];
    const key = canonicalEventKey(ev);
    const count = key !== null ? (needed.get(key) ?? 0) : 0;
    if (count > 0) {
      if (count === 1) needed.delete(key);
      else needed.set(key, count - 1);
      pendingRev.push({ key, event: ev });
    } else {
      diskRev.push(ev);
    }
  }
  diskRev.reverse();
  pendingRev.reverse();
  return { diskEvents: diskRev, pendingEntries: pendingRev };
}

function reconcilePendingEntries(diskEventsToMatch, pendingEntries) {
  if (!pendingEntries.length) return { remainingEntries: [], remainingKeys: [] };
  if (!diskEventsToMatch.length) {
    return {
      remainingEntries: pendingEntries,
      remainingKeys: pendingEntries.map((p) => p.key),
    };
  }
  const available = new Map();
  for (const ev of diskEventsToMatch) {
    const key = canonicalEventKey(ev);
    if (key !== null) available.set(key, (available.get(key) ?? 0) + 1);
  }
  const remainingEntries = [];
  for (const entry of pendingEntries) {
    const count = available.get(entry.key) ?? 0;
    if (count > 0) {
      if (count === 1) available.delete(entry.key);
      else available.set(entry.key, count - 1);
    } else {
      remainingEntries.push(entry);
    }
  }
  return {
    remainingEntries,
    remainingKeys: remainingEntries.map((p) => p.key),
  };
}

function extractPendingEntries(summary) {
  const keys = summary?.eventsIndex?.pendingAppendKeys;
  if (!Array.isArray(keys) || !keys.length || !Array.isArray(summary?.events)) return [];
  return splitPendingEvents(summary.events, keys).pendingEntries;
}

function pendingBaseRawCount(diskEvents, rawEventCount) {
  let maxSourceIndex = -1;
  for (const ev of diskEvents) {
    if (Number.isInteger(ev?._sourceIndex) && ev._sourceIndex > maxSourceIndex) {
      maxSourceIndex = ev._sourceIndex;
    }
  }
  return Math.max(Number(rawEventCount) || 0, maxSourceIndex + 1);
}

function withPendingSourceIndices(pendingEvents, baseRawCount) {
  return pendingEvents.map((ev, k) => ({ ...ev, _sourceIndex: baseRawCount + k }));
}

function mergePendingIntoSummary(summary, pendingEntries, repo, mission) {
  if (!pendingEntries || !pendingEntries.length) return summary;
  const diskEvents = Array.isArray(summary.events) ? summary.events : [];
  const { remainingEntries, remainingKeys } = reconcilePendingEntries(diskEvents, pendingEntries);
  if (!remainingEntries.length) return summary;
  const idx = summary.eventsIndex || emptyEventsMeta();
  const rawCount = idx.rawEventCount ?? diskEvents.length;
  const baseRawCount = pendingBaseRawCount(diskEvents, rawCount);
  const nextEvents = [
    ...diskEvents,
    ...withPendingSourceIndices(remainingEntries.map((p) => p.event), baseRawCount),
  ];
  attachRawEventsFile(nextEvents, eventsPath(repo, mission));
  return {
    ...summary,
    events: nextEvents,
    eventsIndex: buildEventsIndex(repo, mission, nextEvents, {
      rawEventCount: rawCount,
      bytes: idx.bytes,
      mtimeMs: idx.mtimeMs ?? null,
      ino: idx.ino,
      dev: idx.dev,
      consumedOffset: idx.consumedOffset,
      headBytes: idx.headBytes,
      headHash: idx.headHash,
      tailBytes: idx.tailBytes,
      tailHash: idx.tailHash,
      pendingAppendKeys: remainingKeys,
    }),
  };
}

// Incrementally read newly appended complete JSONL lines from watch-events.jsonl
// into `base` (mutates `base.events` and `base.eventsIndex`). Returns
// `{ ok: false }` when the cache index or file identity/truncation/fingerprint
// requires a clean rebuild.
function catchUpSummaryEvents(base, repo, mission) {
  const file = eventsPath(repo, mission);
  if (!file) return { ok: true, caughtUp: false, rawEvents: [] };
  const idx = base?.eventsIndex;
  if (
    !idx || typeof idx !== "object"
    || typeof idx.consumedOffset !== "number"
    || !Number.isFinite(idx.consumedOffset)
    || idx.consumedOffset < 0
    || (idx.consumedOffset > 0 && (!Number.isInteger(idx.rawEventCount) || idx.rawEventCount < 0))
    || !Array.isArray(base.events)
  ) {
    return { ok: false };
  }

  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    // Missing events file: rebuild only if we previously saw a file.
    if (idx.consumedOffset > 0 || (idx.bytes != null && idx.bytes > 0) || idx.mtimeMs != null || idx.ino != null) {
      return { ok: false };
    }
    return { ok: true, caughtUp: false, rawEvents: [] };
  }

  try {
    const st = fs.fstatSync(fd);
    const curMtimeMs = Number.isFinite(st.mtimeMs) ? st.mtimeMs : null;
    if (st.size < idx.consumedOffset) return { ok: false }; // truncated

    const hadFile = idx.consumedOffset > 0 || (idx.bytes != null && idx.bytes > 0);
    if (hadFile) {
      if (idx.ino != null && st.ino != null && idx.ino !== st.ino) return { ok: false };
      if (idx.dev != null && st.dev != null && idx.dev !== st.dev) return { ok: false };
      if (idx.consumedOffset > 0) {
        if (!(idx.headBytes > 0 && idx.headHash && idx.tailBytes > 0 && idx.tailHash)) {
          return { ok: false };
        }
        const curHead = readHeadFingerprint(fd, idx.headBytes);
        if (curHead.headBytes !== idx.headBytes || curHead.headHash !== idx.headHash) return { ok: false };
        const curTail = readTailFingerprint(fd, idx.consumedOffset, idx.tailBytes);
        if (curTail.tailBytes !== idx.tailBytes || curTail.tailHash !== idx.tailHash) return { ok: false };
      }
      // Same-size (or shrunken partial-tail) in-place rewrite detection: if
      // mtime changed without physical file growth past idx.bytes, force a
      // clean rebuild even if head & tail fingerprints match.
      if (
        idx.bytes != null
        && st.size <= idx.bytes
        && idx.mtimeMs != null
        && curMtimeMs !== idx.mtimeMs
      ) {
        return { ok: false };
      }
    }

    const prevPending = Array.isArray(idx.pendingAppendKeys) ? idx.pendingAppendKeys : [];
    const startRawIndex = Number.isInteger(idx.rawEventCount) && idx.rawEventCount >= 0 ? idx.rawEventCount : 0;

    if (st.size === idx.consumedOffset) {
      base.eventsIndex = buildEventsIndex(repo, mission, base.events, {
        rawEventCount: startRawIndex,
        bytes: st.size,
        mtimeMs: curMtimeMs,
        ino: st.ino ?? null,
        dev: st.dev ?? null,
        consumedOffset: idx.consumedOffset,
        headBytes: idx.headBytes ?? 0,
        headHash: idx.headHash ?? null,
        tailBytes: idx.tailBytes ?? 0,
        tailHash: idx.tailHash ?? null,
        pendingAppendKeys: prevPending,
      });
      return { ok: true, caughtUp: false, rawEvents: [] };
    }

    const deltaBuf = readAllBytesFrom(fd, idx.consumedOffset, st.size);
    const { rawEvents, projectedEvents, consumedBytes } = parseJsonlBuffer(deltaBuf, startRawIndex);
    const nextRawEventCount = startRawIndex + rawEvents.length;
    const nextOffset = idx.consumedOffset + consumedBytes;
    const head = (nextOffset > 0 && (idx.headBytes ?? 0) < HEAD_FINGERPRINT_BYTES)
      ? readHeadFingerprint(fd, nextOffset)
      : { headBytes: idx.headBytes ?? 0, headHash: idx.headHash ?? null };
    const tail = consumedBytes > 0
      ? readTailFingerprint(fd, nextOffset)
      : { tailBytes: idx.tailBytes ?? 0, tailHash: idx.tailHash ?? null };

    let nextPending = prevPending;
    if (projectedEvents.length > 0 || (prevPending.length > 0 && rawEvents.length > 0)) {
      if (prevPending.length > 0) {
        // Pull unmatched synthetic appendEvents out of the disk-backed sequence
        // so incoming disk events keep their true chronological order, drop
        // any pending entries matched by incoming disk events, and re-append
        // still-unmatched pending entries at the end with updated _sourceIndex.
        const { diskEvents, pendingEntries } = splitPendingEvents(base.events, prevPending);
        const { remainingEntries, remainingKeys } = reconcilePendingEntries(projectedEvents, pendingEntries);
        const combinedDisk = projectedEvents.length > 0 ? [...diskEvents, ...projectedEvents] : diskEvents;
        const baseRawCount = pendingBaseRawCount(combinedDisk, nextRawEventCount);
        base.events = [
          ...combinedDisk,
          ...withPendingSourceIndices(remainingEntries.map((p) => p.event), baseRawCount),
        ];
        nextPending = remainingKeys;
      } else {
        base.events = [...base.events, ...projectedEvents];
      }
      attachRawEventsFile(base.events, file);
    }
    base.eventsIndex = buildEventsIndex(repo, mission, base.events, {
      rawEventCount: nextRawEventCount,
      bytes: st.size,
      mtimeMs: curMtimeMs,
      ino: st.ino ?? null,
      dev: st.dev ?? null,
      consumedOffset: nextOffset,
      headBytes: head.headBytes,
      headHash: head.headHash,
      tailBytes: tail.tailBytes,
      tailHash: tail.tailHash,
      pendingAppendKeys: nextPending,
    });
    return { ok: true, caughtUp: consumedBytes > 0, rawEvents };
  } catch {
    return { ok: false };
  } finally {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function canonicalizeValue(value) {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined) out[k] = canonicalizeValue(value[k]);
    }
    return out;
  }
  return value;
}

function canonicalEventKey(event) {
  try {
    const projected = projectSummaryEvent(event);
    if (!projected) return null;
    if (projected._sourceIndex !== undefined) {
      const { _sourceIndex: _, ...rest } = projected;
      return JSON.stringify(canonicalizeValue(rest));
    }
    return JSON.stringify(canonicalizeValue(projected));
  } catch {
    return null;
  }
}

// Compute the summary from scratch. PURE with respect to the cache: it reads
// the sources but never writes.
export function rebuildSummary(repo, mission, { persist = false } = {}) {
  const runsDir = watchRunsDir(repo, mission);
  const runs = listRunsOldestNewest(runsDir).map(normalizeRecord);
  const { events, meta } = readProjectedEventsFull(repo, mission);
  attachRawEventsFile(events, eventsPath(repo, mission));
  const summary = {
    version: SUMMARY_VERSION,
    mission: mission ?? null,
    runsDir,
    sourceMtimeMs: sourceStamp(repo, mission),
    sourceStamps: sourceStampMap(repo, mission),
    runs: sortRuns(runs),
    events,
    eventsIndex: buildEventsIndex(repo, mission, events, meta),
  };
  if (persist) writeSummaryFile(summaryPath(repo, mission), summary);
  return summary;
}

// Read the persisted cache, catching up incrementally from watch-events.jsonl
// and/or stale run dirs when possible, and rebuilding (and persisting) when
// missing, unreadable, a different version, truncated, or replaced.
export function readSummary(repo, mission, { force = false } = {}) {
  const file = summaryPath(repo, mission);
  const evFile = eventsPath(repo, mission);
  const stamp = sourceStamp(repo, mission);
  let pendingEntries = [];
  if (!force) {
    const stored = readSummaryFile(file);
    const evStat = eventsFileStat(evFile);
    if (stored && stored.sourceMtimeMs === stamp && eventsOffsetMatches(stored.eventsIndex, evStat)) {
      attachRawEventsFile(stored.events, evFile);
      return stored;
    }
    if (stored) {
      attachRawEventsFile(stored.events, evFile);
      const current = sourceStampMap(repo, mission);
      const caught = catchUpSummaryEvents(stored, repo, mission);
      if (caught.ok) {
        const stale = staleDirNames(stored.sourceStamps, current, null, true);
        if (stale) {
          const patched = applyStaleDirs(stored, repo, mission, stale, current.dirs);
          patched.sourceMtimeMs = stamp;
          patched.sourceStamps = current;
          attachRawEventsFile(patched.events, evFile);
          writeSummaryFile(file, patched);
          return patched;
        }
      }
      pendingEntries = extractPendingEntries(stored);
    }
  }
  const rebuilt = mergePendingIntoSummary(rebuildSummary(repo, mission), pendingEntries, repo, mission);
  attachRawEventsFile(rebuilt.events, evFile);
  writeSummaryFile(file, rebuilt);
  return rebuilt;
}

// A read-only variant of readSummary for the report renderer, which must stay
// free of cache side effects (the 094 renderer is documented as strictly
// read-only). Serve the persisted summary when it is fresh; otherwise catch up
// incrementally from watch-events.jsonl + stale run dirs in memory (never
// persisted here) — rebuilding only when the cache is missing/corrupt/replaced.
export function peekSummary(repo, mission) {
  const evFile = eventsPath(repo, mission);
  const stored = readSummaryFile(summaryPath(repo, mission));
  const stamp = sourceStamp(repo, mission);
  const evStat = eventsFileStat(evFile);
  if (stored && stored.sourceMtimeMs === stamp && eventsOffsetMatches(stored.eventsIndex, evStat)) {
    attachRawEventsFile(stored.events, evFile);
    return stored;
  }
  // Backlog #7 & #6c: the live run's summary update is debounced and `step`
  // events skip summary rewrites. Catch up only the newly appended bytes of
  // watch-events.jsonl and re-read just the stale run dirs in memory.
  let pendingEntries = [];
  if (stored) {
    attachRawEventsFile(stored.events, evFile);
    const current = sourceStampMap(repo, mission);
    const caught = catchUpSummaryEvents(stored, repo, mission);
    if (caught.ok) {
      const stale = staleDirNames(stored.sourceStamps, current, null, true);
      if (stale) {
        const patched = applyStaleDirs(stored, repo, mission, stale, current.dirs);
        patched.sourceMtimeMs = stamp;
        patched.sourceStamps = current;
        attachRawEventsFile(patched.events, evFile);
        return patched;
      }
    }
    pendingEntries = extractPendingEntries(stored);
  }
  const rebuilt = mergePendingIntoSummary(rebuildSummary(repo, mission), pendingEntries, repo, mission);
  attachRawEventsFile(rebuilt.events, evFile);
  return rebuilt;
}

// Mission 094 Phase 3 task 3.2 — a write point (run-observability
// initRun/finalizeRun/updateRunModel, autopilot model resolution) only knows the
// run dir it just wrote. Resolve repo + mission from the run dir path
// (`<repo>/.autopilot/missions/<mission>/runs/<run>` or the flat legacy
// `<repo>/.autopilot/runs/<run>`) so the summary can be patched incrementally.
// Returns null for anything else (fixture/temp dirs, adhoc runs dirs).
export function scopeForRunDir(dir) {
  if (typeof dir !== "string" || !dir) return null;
  const runDir = path.resolve(dir);
  const runsDir = path.dirname(runDir);
  if (path.basename(runsDir) !== "runs") return null;
  const missionDir = path.dirname(runsDir);      // `.../missions/<mission>` or `.../.autopilot`
  const missionsDir = path.dirname(missionDir);  // `.../.autopilot/missions` or `...`
  if (path.basename(missionsDir) === "missions") {
    return { repo: path.dirname(path.dirname(missionsDir)), mission: path.basename(missionDir), runsDir, runDir };
  }
  if (path.basename(missionDir) === ".autopilot") {
    return { repo: path.dirname(missionDir), mission: null, runsDir, runDir };
  }
  return null;
}

// Best-effort incremental summary update for a just-written run dir. Returns the
// persisted summary, or null when the dir is not a recognisable run dir or the
// write fails — never throws into a run.
export function updateSummaryForRunDir(dir, patch = {}) {
  const scope = scopeForRunDir(dir);
  if (!scope) return null;
  try {
    return updateSummary(scope.repo, scope.mission, { ...patch, runDir: scope.runDir });
  } catch {
    return null;
  }
}

// Incremental update. Accepts either `(repo, mission, patch)` or a single
// `{ repo, mission, ...patch }` object (so a caller that already holds the run
// dir can pass it through). Recognised patch keys:
//   summary        full summary object to persist (else current/rebuild)
//   rebuild        force a from-scratch base
//   runs           replace the compact run records
//   runDir         upsert one run record read from that dir
//   removeRunDir   drop the record whose `dir` matches
//   events         replace the events
//   appendEvents   append events
// Returns the persisted summary.
export function updateSummary(repo, mission, patch = {}) {
  if (repo && typeof repo === "object" && !Array.isArray(repo)) {
    patch = repo;
    repo = patch.repo;
    mission = patch.mission;
  }
  const file = summaryPath(repo, mission);
  let base;
  let rebuiltBase = false;
  // Fingerprint BEFORE patching: a base is kept if no more than
  // MAX_INCREMENTAL_DIRS other run dirs changed AND watch-events.jsonl can be
  // caught up incrementally from its consumed byte offset (never skipping
  // earlier unconsumed lines before stamping the summary current).
  const stampsBefore = sourceStampMap(repo, mission);
  const patchedName = patch.runDir ? path.basename(patch.runDir) : null;
  if (patch.rebuild) base = null;
  else if (patch.summary && typeof patch.summary === "object") {
    base = (
      !Array.isArray(patch.summary)
      && patch.summary.version === SUMMARY_VERSION
      && Array.isArray(patch.summary.runs)
      && Array.isArray(patch.summary.events)
    ) ? cloneSummary(patch.summary) : null;
  }
  else base = readSummaryFile(file);

  let caughtUpResult = null;
  let pendingEntries = [];
  if (base && !Array.isArray(patch.events)) {
    caughtUpResult = catchUpSummaryEvents(base, repo, mission);
    if (!caughtUpResult.ok) {
      pendingEntries = extractPendingEntries(base);
      base = null;
    }
  }

  if (base && !stampMapFresh(base.sourceStamps, stampsBefore, patchedName, true)) {
    // Backlog #7: a few other run dirs changed since the last (debounced)
    // write: re-read just those instead of rebuilding the whole mission.
    const stale = staleDirNames(base.sourceStamps, stampsBefore, patchedName, true);
    if (stale) {
      base = applyStaleDirs(base, repo, mission, stale, stampsBefore.dirs);
    } else {
      if (!Array.isArray(patch.events)) pendingEntries = extractPendingEntries(base);
      base = null;
    }
  }
  // `base` is a private object (fresh parse, rebuild, or already cloned): no second deep clone.
  if (!base) {
    base = rebuildSummary(repo, mission);
    if (!Array.isArray(patch.events)) base = mergePendingIntoSummary(base, pendingEntries, repo, mission);
    rebuiltBase = true;
  }

  if (Array.isArray(patch.runs)) base.runs = patch.runs.map(normalizeRecord);
  if (patch.runDir) base.runs = sortRuns(upsertRun(base.runs, patch.runDir));
  if (patch.removeRunDir) base.runs = base.runs.filter((r) => r.dir !== patch.removeRunDir);
  if (Array.isArray(patch.events)) {
    base.events = patch.events.map((e) => projectSummaryEvent(e, { preserveDiffStatDetails: true })).filter(Boolean);
    base.eventsIndex = buildEventsIndex(repo, mission, base.events, emptyEventsMeta());
  }
  if (Array.isArray(patch.appendEvents) && patch.appendEvents.length && !rebuiltBase) {
    // Keep the raw JSONL feed authoritative: catch-up already ran above, so
    // skip any event already present in base.events (even if non-trailing or
    // consumed earlier by a competing refresh). Record newly added events as
    // pending so a subsequent catch-up reconciles them once they land on disk.
    const existing = Array.isArray(base.events) ? base.events : [];
    const seen = new Set();
    for (const ev of existing) {
      const key = canonicalEventKey(ev);
      if (key !== null) seen.add(key);
    }
    const nextPending = Array.isArray(base.eventsIndex?.pendingAppendKeys)
      ? base.eventsIndex.pendingAppendKeys.slice()
      : [];
    const toAppend = [];
    for (const raw of patch.appendEvents) {
      const projected = projectSummaryEvent(raw, { preserveDiffStatDetails: true });
      if (!projected) continue;
      const key = canonicalEventKey(projected);
      if (key !== null && seen.has(key)) continue;
      if (key !== null) {
        seen.add(key);
        nextPending.push(key);
      }
      toAppend.push(projected);
    }
    if (toAppend.length) {
      const baseRawCount = pendingBaseRawCount(existing, base.eventsIndex?.rawEventCount);
      base.events = [...existing, ...withPendingSourceIndices(toAppend, baseRawCount)];
    }
    base.eventsIndex = buildEventsIndex(repo, mission, base.events, base.eventsIndex ? {
      rawEventCount: base.eventsIndex.rawEventCount ?? 0,
      bytes: base.eventsIndex.bytes,
      mtimeMs: base.eventsIndex.mtimeMs ?? null,
      ino: base.eventsIndex.ino,
      dev: base.eventsIndex.dev,
      consumedOffset: base.eventsIndex.consumedOffset,
      headBytes: base.eventsIndex.headBytes,
      headHash: base.eventsIndex.headHash,
      tailBytes: base.eventsIndex.tailBytes,
      tailHash: base.eventsIndex.tailHash,
      pendingAppendKeys: nextPending,
    } : { ...emptyEventsMeta(), pendingAppendKeys: nextPending });
  }

  if (!Array.isArray(patch.events)) attachRawEventsFile(base.events, eventsPath(repo, mission));
  base.version = SUMMARY_VERSION;
  base.mission = mission ?? null;
  base.runsDir = watchRunsDir(repo, mission);
  if (!base.eventsIndex) base.eventsIndex = buildEventsIndex(repo, mission, base.events);
  base.sourceMtimeMs = sourceStamp(repo, mission);
  base.sourceStamps = rebuiltBase ? sourceStampMap(repo, mission) : stampsBefore;
  writeSummaryFile(file, base);
  return base;
}

function upsertRun(runs, runDir) {
  const id = path.basename(runDir);
  const record = normalizeRecord(readRunMeta(runDir, id));
  const list = Array.isArray(runs) ? [...runs] : [];
  const idx = list.findIndex((r) => r && (r.dir === runDir || r.dirName === id));
  if (idx >= 0) list[idx] = record;
  else list.push(record);
  return list;
}

function cloneSummary(summary) {
  try { return JSON.parse(JSON.stringify(summary)); } catch { return summary; }
}

function readSummaryFile(file) {
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.version !== SUMMARY_VERSION) return null;
  if (!Array.isArray(parsed.runs)) return null;
  if (!Array.isArray(parsed.events)) return null;
  return parsed;
}

function writeSummaryFile(file, summary) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(summary), "utf8");
  fs.renameSync(tmp, file);
}
