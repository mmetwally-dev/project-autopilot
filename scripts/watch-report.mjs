import { gateCommandLines, shortenGateCommand, DOCS_ONLY_SKIP_NOTE } from "./gate-command-report.mjs";
import { gateLogCounts } from "./gate-log-cache.mjs";
import { formatRelatedGateLabel, formatFullConfirmationLabel, formatFullGateReasonLabel, formatRelatedAnchorSuffix } from "./related-gate.mjs";
import { formatPlannedFullScheduleLine } from "./fast-gate.mjs";
import { formatRedGateReportLine, formatExoneratedGateHeader } from "./red-gate-classifier.mjs";
import {
  parseGateLogProgress,
  parseVitestGateLog,
  parseGateCountsFromLog,
} from "./gate-log-parser.mjs";
export {
  parseGateLogProgress,
  parseVitestGateLog,
  parseGateCountsFromLog,
} from "./gate-log-parser.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { normalizeFindings } from "./review-feedback.mjs";
import { mapFindingsToTasks } from "./finding-task-locality.mjs";
import { findingFile } from "./finding-batches.mjs";
import { normalizePreviousStatuses } from "./code-review-rounds.mjs";
import { formatPrimaryModelFallbackLine, primaryModelFallbackEntries } from "./primary-model-fallback.mjs";
import { allPlanPassNotes, planPassNoteEntries, formatPlanPassNotesLines, planReviewRepeatPrevious } from "./plan-review-rounds.mjs";
import { defaultIsPidAlive } from "./run-recovery.mjs";
import { missionSeqOf } from "./mission-naming.mjs";
import { isCurrentPhaseScope } from "./phase-budget-scope.mjs";
import { formatFailureSummaryLines, formatAcceptedBaselineLines, COMPLETED_WITH_ACCEPTED_BASELINE } from "./baseline-check.mjs";
import { canonicalModelId, formatWaitDuration } from "./role-fallback.mjs";

export function sameMission(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a === b) return true;
  const sa = missionSeqOf(a);
  const sb = missionSeqOf(b);
  return Boolean(sa && sb && sa === sb);
}

// Mission 094 Phase 1 task 1.1 — the core report model.
//
// `buildReportModel` normalizes the three live data sources of a watch report
// into a single stage/phase/attempt/taskRef tree:
//   - `state`  : parsed `.autopilot/state.json`
//   - `runs`   : run metas produced by `run-history.mjs` readers
//                (`readRunMeta`/`listRunsOldestNewest`), optionally already
//                carrying the extra per-run fields
//   - `events` : parsed `<mission>/watch-events.jsonl` lines (optional here)
// plus an optional `phases` descriptor list (adapter `phases()` output or a
// simple `{number,name,tasks}` list).
//
// The module is PURE apart from a defensive, best-effort read of each run's
// `status.json`/`result.json` for fields the run-history reader does not
// expose (findings, carriedForwardTasks, sessionNumber, resolved model). It
// never writes, never probes liveness and never throws on malformed input.
//
// A legacy run record (a plain `task` field, no `taskRef`, no events) is
// bucketed with its `task` used as the display ref and never crashes.

const PLANNING_ROLES = new Set(["planner", "plan_reviewer"]);
const REVIEW_ROLES = new Set(["code_reviewer", "verifier"]);
const IMPLEMENTATION_ROLES = new Set(["implementer"]);

// Every status word a row's STATUS cell can print (runStatusCell/gateStatusText):
// RUNNING/CAPPED/COMPLETED/INTERRUPTED/FAILED plus the reviewer verdicts and the
// gate PASS/FAIL. A report keeps the STATUS column at least this wide so every
// report lines up, even when it has no row with the longest word.
const REPORT_STATUS_WORDS = [
  "RUNNING", "CAPPED", "APPROVED", "DENIED", "COMPLETED", "INTERRUPTED",
  "FAILED", "INCOMPLETE", "SKIPPED", "PASS", "FAIL",
];

function roleOf(run) {
  return typeof run?.role === "string" ? run.role : "";
}

// Strip any role suffix (:code_reviewer or :verifier) from a task ref for display.
export function stripTaskRoleSuffix(ref) {
  if (typeof ref !== "string" || !ref) return ref;
  return ref.replace(/:(?:code_reviewer|verifier)$/, "");
}

// The display ref of a run: `taskRef` first (the run's actual scope), then the
// legacy `task` grouping field, else null. Never a fabricated value.
export function runRef(run) {
  if (typeof run?.taskRef === "string" && run.taskRef) {
    return stripTaskRoleSuffix(run.taskRef);
  }
  if (typeof run?.task === "string" && run.task) {
    return stripTaskRoleSuffix(run.task);
  }
  return null;
}

function phaseNumberOf(run) {
  const p = run?.phase;
  if (p == null || p === "") return null;
  const n = Number(p);
  return Number.isFinite(n) ? n : null;
}

function attemptNumberOf(run) {
  const a = run?.attempt;
  if (a == null || a === "") return null;
  const n = Number(a);
  return Number.isFinite(n) ? n : null;
}

export function artifactFilesFromFindings(raw) {
  if (!raw) return null;
  const list = Array.isArray(raw) ? raw : [raw];
  if (!list.length) return null;
  let hasSpec = false;
  let hasPlan = false;
  let hasTasks = false;
  for (const item of list) {
    if (!item) continue;
    const loc = typeof item === "string"
      ? item
      : String(item.location ?? item.file ?? item.path ?? item.problem ?? item.text ?? "");
    if (/\bspec\.md\b/i.test(loc) || /(?:^|[\/\\;,\s])specs?[/\\].*spec\.md\b/i.test(loc)) hasSpec = true;
    if (/\bplan\.md\b/i.test(loc) || /(?:^|[\/\\;,\s])specs?[/\\].*plan\.md\b/i.test(loc)) hasPlan = true;
    if (/\btasks?\.md\b/i.test(loc) || /(?:^|[\/\\;,\s])specs?[/\\].*tasks?\.md\b/i.test(loc)) hasTasks = true;
    if (/^(?:spec|plan|tasks)(\/(?:spec|plan|tasks))*$/.test(loc)) {
      if (loc.includes("spec")) hasSpec = true;
      if (loc.includes("plan")) hasPlan = true;
      if (loc.includes("tasks")) hasTasks = true;
    }
  }
  const parts = [];
  if (hasSpec) parts.push("spec");
  if (hasPlan) parts.push("plan");
  if (hasTasks) parts.push("tasks");
  return parts.length ? parts.join("/") : null;
}

export function readBriefExtras(dir, { gate = null, briefArtifacts = null } = {}) {
  let g = gate ?? null;
  let artifacts = briefArtifacts ?? null;
  if (!dir || typeof dir !== "string") return { gate: g, briefArtifacts: artifacts };
  if (g !== null && artifacts !== null) return { gate: g, briefArtifacts: artifacts };
  try {
    const briefPath = path.join(dir, "brief.txt");
    let fd = null;
    try {
      fd = fs.openSync(briefPath, "r");
      const buf = Buffer.alloc(8192);
      const bytesRead = fs.readSync(fd, buf, 0, 8192, 0);
      if (bytesRead > 0) {
        const briefHead = buf.toString("utf8", 0, bytesRead);
        if (g == null) {
          const m = briefHead.match(/SpecKit gate "([^"]+)"/i) || briefHead.match(/\bgate "([^"]+)"/i);
          if (m) g = m[1].toLowerCase();
          else if (/\breview-tasks\b/i.test(briefHead)) g = "review-tasks";
          else if (/\breview-plan\b/i.test(briefHead)) g = "review-plan";
          else if (/\breview-spec\b/i.test(briefHead)) g = "review-spec";
        }
        if (artifacts == null) {
          const briefFiles = (text) => {
            const sentences = text.match(/[^\n]+?(?:[.!?](?=\s|$)|(?=\n|$))/g) ?? [];
            return artifactFilesFromFindings(sentences.filter((sentence) => !/\bdo not write\b/i.test(sentence)));
          };
          const stageMatch = briefHead.match(/^Planning phase:\s*(specify|plan|tasks)\b/im);
          const hasRejected = /The plan reviewer REJECTED/i.test(briefHead);
          if (stageMatch && !hasRejected) {
            const stage = stageMatch[1].toLowerCase();
            artifacts = stage === "specify" ? "spec" : stage;
          } else {
            const match = briefHead.match(/The plan reviewer REJECTED[^:]*:\s*([\s\S]+?)(?:\n\n|\n[A-Z]|$)/i);
            if (match) {
              artifacts = briefFiles(match[1]);
            } else if (!stageMatch && /\b(?:spec|plan|tasks)\.md\b/i.test(briefHead)) {
              artifacts = briefFiles(briefHead);
            }
          }
        }
      }
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  } catch { /* missing/invalid brief.txt is fine */ }
  return { gate: g, briefArtifacts: artifacts };
}

// A failed reviewer/verifier records its findings on result.json under
// `review.findings` (falling back to a top-level `findings`).
export function readRunExtras(dir) {
  const extras = {
    decision: null,
    findings: [],
    notes: [],
    previous: [],
    carriedForwardTasks: null,
    sessionNumber: null,
    configuredModel: null,
    resolvedModel: null,
    modelMismatch: null,
    reasoning: null,
    variant: null,
    snapshotBeforeStartedAt: null,
    snapshotBeforeAt: null,
    snapshotAfterStartedAt: null,
    snapshotAfterAt: null,
    planRevision: null,
    planningStage: null,
    gate: null,
    briefArtifacts: null,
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
      if (st.sessionNumber !== undefined) extras.sessionNumber = st.sessionNumber;
      if (st.carriedForwardTasks !== undefined) extras.carriedForwardTasks = st.carriedForwardTasks;
      if (st.configuredModel !== undefined) extras.configuredModel = st.configuredModel;
      if (st.resolvedModel !== undefined) extras.resolvedModel = st.resolvedModel;
      if (typeof st.reasoning === "string" && st.reasoning) extras.reasoning = st.reasoning;
      if (typeof st.variant === "string" && st.variant) extras.variant = st.variant;
      if (st.modelMismatch !== undefined) extras.modelMismatch = st.modelMismatch;
      if (st.snapshotBeforeStartedAt !== undefined) extras.snapshotBeforeStartedAt = st.snapshotBeforeStartedAt;
      if (st.snapshotBeforeAt !== undefined) extras.snapshotBeforeAt = st.snapshotBeforeAt;
      if (st.snapshotAfterStartedAt !== undefined) extras.snapshotAfterStartedAt = st.snapshotAfterStartedAt;
      if (st.snapshotAfterAt !== undefined) extras.snapshotAfterAt = st.snapshotAfterAt;
      if (st.planRevision !== undefined) extras.planRevision = st.planRevision;
      if (st.planningStage !== undefined) extras.planningStage = st.planningStage;
      if (st.gate !== undefined) extras.gate = st.gate;
      if (st.planningGate !== undefined) extras.gate = st.planningGate;
      if (st.decision !== undefined) extras.decision = st.decision;
      if (st.note !== undefined) extras.note = st.note;
      if (extras.note == null && st.failure_reason) extras.note = st.failure_reason;
      if (extras.note == null && st.error) extras.note = st.error;
      if (st.interrupted_at !== undefined) extras.interrupted_at = st.interrupted_at;
      if (st.interruption_reason !== undefined) extras.interruption_reason = st.interruption_reason;
      if (typeof st.reason === "string" && st.reason.trim()) extras.reason = st.reason.trim();
    }
  } catch { /* missing/invalid status.json is fine */ }
  try {
    const rs = JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8"));
    if (rs && typeof rs === "object") {
      if (extras.note == null && rs.note) extras.note = rs.note;
      if (extras.note == null && rs.failure?.reason) extras.note = rs.failure.reason;
      if (extras.note == null && rs.failure?.message) extras.note = rs.failure.message;
      if (extras.note == null && rs.error) extras.note = rs.error;
      if (extras.decision == null && rs.decision !== undefined) extras.decision = rs.decision;
      if (extras.decision == null && rs.review?.decision !== undefined) extras.decision = rs.review.decision;
      if (extras.decision == null && rs.verdict?.decision !== undefined) extras.decision = rs.verdict.decision;
      if (extras.planningStage == null && rs.planningStage !== undefined) extras.planningStage = rs.planningStage;
      if (extras.gate == null && rs.gate !== undefined) extras.gate = rs.gate;
      if (Array.isArray(rs.review?.findings) && rs.review.findings.length) extras.findings = rs.review.findings.map(String);
      else if (Array.isArray(rs.findings) && rs.findings.length) extras.findings = rs.findings.map(String);
      // A plan-review FAIL can record its findings only on verdict.findings
      // (review.findings is null/empty); the watch summary must still show
      // the reason, so fall back to the verdict array.
      else if (Array.isArray(rs.verdict?.findings) && rs.verdict.findings.length) extras.findings = normalizeFindings(rs.verdict.findings);
      // Backlog #8: minor notes never fail a plan review; show their count.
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
  const brief = readBriefExtras(dir, { gate: extras.gate, briefArtifacts: extras.briefArtifacts });
  if (extras.gate == null) extras.gate = brief.gate;
  if (extras.briefArtifacts == null) extras.briefArtifacts = brief.briefArtifacts;
  return extras;
}

// Merge the reader-provided run with the extra fields the reader drops. An
// inline value wins when present, so tests stay hermetic and watch-summary's
// reader stays authoritative; a field the reader omitted (the summary never
// carries `planRevision`, the snapshot timestamps or `note`) comes from the run
// dir. The dir is always read when known - gating on a single inline field
// (e.g. `resolvedModel`) silently dropped those extras (backlog #4).
const RUN_EXTRA_KEYS = [
  "decision", "carriedForwardTasks", "sessionNumber", "resolvedModel", "configuredModel",
  "modelMismatch", "reasoning", "variant", "snapshotBeforeStartedAt", "snapshotBeforeAt", "snapshotAfterStartedAt", "snapshotAfterAt", "planRevision", "planningStage", "gate", "briefArtifacts", "note", "notes", "previous",
  "policyViolation", "failureClass", "escalated", "interrupted_at", "interruption_reason", "reason",
];
export function enrichRun(run) {
  const enriched = { ...run };
  const inlineComplete = RUN_EXTRA_KEYS.every((key) => enriched[key] !== undefined);
  const extras = typeof run?.dir === "string" && (!inlineComplete || !Array.isArray(enriched.findings))
    ? readRunExtras(run.dir)
    : null;
  enriched.findings = Array.isArray(enriched.findings)
    ? enriched.findings.map(String)
    : (extras ? extras.findings : []);
  for (const key of RUN_EXTRA_KEYS) {
    if (enriched[key] === undefined) enriched[key] = extras ? extras[key] : null;
  }
  if (enriched.decision == null && extras?.decision != null) {
    enriched.decision = extras.decision;
  }
  if (typeof run?.dir === "string" && /re-run .*: review findings? F\d/i.test(enriched.reason || "")) {
    try {
      const brief = fs.readFileSync(path.join(run.dir, "brief.txt"), "utf8");
      const section = brief.split("Findings for this task:\n")[1]?.split("\nFindings already handled")[0] || "";
      enriched.taskFindingTexts = [...section.matchAll(/^\d+\. (.+)$/gm)].map((match) => match[1]);
    } catch { /* older runs may not have a brief */ }
  }
  return enriched;
}

// The task ref a display row can use: an explicit ref/id, else the leading
// `T…` token of the task text (standalone/speckit task lists carry it there).
function taskRefFromText(text) {
  const m = String(text ?? "").match(/\bT\d+(?:\.\d+)*(?:[a-z]\d*)?\b/i);
  return m ? m[0] : null;
}

function normalizeTask(task) {
  if (task == null) return { ref: null, text: "", done: false };
  const text = typeof task.text === "string" ? task.text : "";
  const ref = typeof task.ref === "string" && task.ref
    ? task.ref
    : (typeof task.id === "string" && task.id ? task.id : taskRefFromText(text));
  return { ref, text, done: task.done === true };
}

// Accept either an adapter `phases()` list (`{name,number,tasks,done}`) or a
// simple `{index,name,tasks}` list. Phase numbers are always 1-based.
export function normalizePhases(phases) {
  const list = Array.isArray(phases) ? phases : [];
  return list.map((p, i) => {
    let number;
    if (p?.number != null && Number.isFinite(Number(p.number))) number = Number(p.number);
    else if (p?.index != null && Number.isFinite(Number(p.index))) number = Number(p.index) + 1;
    else number = i + 1;
    const name = typeof p?.name === "string" && p.name ? p.name : `Phase ${number}`;
    const tasks = Array.isArray(p?.tasks) ? p.tasks.map(normalizeTask) : [];
    const done = p?.done === true || (tasks.length > 0 && tasks.every((t) => t.done));
    return { number, name, tasks, done };
  });
}

function isDecision(run, value) {
  return String(run?.decision || "").toUpperCase() === value;
}

function hasVerdictDecision(run) {
  const d = String(run?.decision || "").trim().toUpperCase();
  if (d === "PASS" || d === "FAIL" || d === "APPROVED" || d === "DENIED") return true;
  if (!d && run?.status === "completed" && Array.isArray(run?.findings) && run.findings.length > 0) return true;
  return false;
}

function isRunning(run) {
  return String(run?.status || "") === "running";
}

// A mission-level terminal status carried into the stage/phase/attempt headers
// (backlog #5): a CANCELLED/STOPPED/ESCALATED mission whose stage never passed
// must not keep reading `● IN PROGRESS`. Returns the stage-status token for a
// terminal mission status, else null (a live/complete run keeps its own
// in_progress/passed logic untouched).
const TERMINAL_STAGE_STATUS = { CANCELLED: "cancelled", STOPPED: "stopped", ESCALATED: "escalated" };
function terminalStageStatus(missionStatus) {
  return TERMINAL_STAGE_STATUS[String(missionStatus || "").toUpperCase()] || null;
}

const TERMINAL_MISSION_STATUS = new Set(["CANCELLED", "COMPLETED", "ESCALATED", "STOPPED"]);
function isMissionEnded(status) {
  return TERMINAL_MISSION_STATUS.has(String(status || "").toUpperCase());
}

// `<marker> · <price>[(resumable)]` for a terminal (cancelled/stopped/
// escalated) stage header; null for every other status so the passed/
// in-progress/not-started branches stay in charge.
export function terminalStageMarker(status, price) {
  const token = terminalStageStatus(status) || (["cancelled", "stopped", "escalated"].includes(status) ? status : null);
  if (!token) return null;
  const tokens = ` · ${formatTokens(price)}`;
  if (token === "cancelled") return { marker: "✗ CANCELLED", detail: tokens };
  if (token === "stopped") return { marker: "■ STOPPED", detail: `${tokens} (resumable)` };
  return { marker: "✗ ESCALATED", detail: tokens };
}

// Group runs by their display ref while preserving first-seen order.
function groupByRef(runs) {
  const groups = [];
  const index = new Map();
  for (const run of runs) {
    const ref = runRef(run);
    const key = ref == null ? "\u0000*" : ref;
    if (!index.has(key)) {
      const group = { taskRef: ref, runs: [] };
      index.set(key, group);
      groups.push(group);
    }
    index.get(key).runs.push(run);
  }
  return groups;
}

function aggregateFindings(runs) {
  const findings = [];
  for (const run of runs) {
    for (const text of run.findings || []) findings.push({ run: run.id ?? run.dirName ?? null, text: String(text) });
  }
  return findings;
}

function aggregateCarriedForward(runs) {
  const carried = [];
  for (const run of runs) {
    if (Array.isArray(run.carriedForwardTasks)) {
      for (const t of run.carriedForwardTasks) if (!carried.includes(t)) carried.push(t);
    }
  }
  return carried;
}

// Parse a task ref into numeric segments and optional letter suffix for natural ordering:
// T029 -> { numbers: [29], suffix: "" }
// T036a -> { numbers: [36], suffix: "a" }
// T3.2 -> { numbers: [3, 2], suffix: "" }
// T3.10 -> { numbers: [3, 10], suffix: "" }
export function parseNaturalTaskRef(ref) {
  if (typeof ref !== "string") return null;
  const m = /^T(\d+(?:\.\d+)*)([a-z]*(?:\d+)?)$/i.exec(ref.trim());
  if (!m) return null;
  const numbers = m[1].split(".").map(Number);
  const suffix = m[2].toLowerCase();
  return { numbers, suffix, raw: ref };
}

export function compareNaturalTaskRef(a, b) {
  const minLen = Math.min(a.numbers.length, b.numbers.length);
  for (let i = 0; i < minLen; i++) {
    if (a.numbers[i] !== b.numbers[i]) {
      return a.numbers[i] - b.numbers[i];
    }
  }
  if (a.numbers.length !== b.numbers.length) {
    return a.numbers.length - b.numbers.length;
  }
  if (a.suffix !== b.suffix) {
    return a.suffix.localeCompare(b.suffix, undefined, { numeric: true });
  }
  return a.raw.localeCompare(b.raw);
}

// Every task ref of a phase, in phase order: the phase task list first, else
// the implementation runs' refs ordered by natural task order (the runtime
// truth when the adapter's descriptor has no refs), with unparsed ids keeping
// their start-time order after parsed ones.
export function phaseTaskRefs(phase) {
  const fromDef = (phase?.tasks || []).length ? phaseTaskDisplayRefs(phase) : [];
  const defRefs = [...new Set(fromDef.filter(Boolean))];
  if (defRefs.length) return defRefs;

  const distinct = new Map();
  for (const r of phase?.runs || []) {
    if (!IMPLEMENTATION_ROLES.has(roleOf(r))) continue;
    const ref = runRef(r);
    if (!ref) continue;
    const at = Date.parse(r.started_at ?? r.startedAt) || 0;
    if (!distinct.has(ref) || at < distinct.get(ref).at) {
      distinct.set(ref, { ref, at, seq: distinct.size });
    }
  }
  const items = [...distinct.values()].map((item) => ({
    ...item,
    parsed: parseNaturalTaskRef(item.ref),
  }));

  items.sort((a, b) => {
    if (a.parsed && b.parsed) {
      return compareNaturalTaskRef(a.parsed, b.parsed);
    }
    if (a.parsed && !b.parsed) return -1;
    if (!a.parsed && b.parsed) return 1;
    return a.at - b.at || a.seq - b.seq;
  });

  return items.map((i) => i.ref);
}

export function taskRange(refs) {
  const list = Array.isArray(refs) ? refs.map((r) => stripTaskRoleSuffix(r)) : [];
  if (!list.length) return null;
  if (list.length === 1) return list[0];
  return `${list[0]} > ${list[list.length - 1]}`;
}

// The TASK cell of a review/verify row: full range when the run covers all phase
// tasks, else phase tasks ordered by phase order with 3+ consecutive tasks
// collapsed into `first > last`, shorter runs comma-separated, and non-phase
// refs kept at the end in their original order.
//
// When allRefs does not contain every task named in the record (an incomplete list),
// do not split the record into phase-first/non-phase-last; keep the recorded pieces
// in their recorded order (the recorded string is already in plan order).
// Only reorder/compress when every named task (both ends of every range) is in allRefs.
export function normalizeRunTaskRef(ref, allRefs) {
  let text = String(ref ?? "").trim();
  if (!text) return null;
  text = stripTaskRoleSuffix(text);
  const all = Array.isArray(allRefs) ? allRefs : [];
  const allSet = new Set(all);

  const rawParts = text.split(",").map((p) => p.trim()).filter(Boolean);
  if (!rawParts.length) return null;

  // Incomplete list check: every named task (both ends of every range, plus
  // single task tokens) must be in allRefs to allow reordering or compressing.
  const hasMissingTask = rawParts.some((part) => {
    if (part.includes(">")) {
      const tokens = part.split(">").map((t) => t.trim()).filter(Boolean);
      return tokens.some((t) => !allSet.has(t));
    }
    if (parseNaturalTaskRef(part) !== null) {
      return !allSet.has(part);
    }
    return false;
  });

  if (hasMissingTask) {
    return rawParts.join(", ");
  }

  const phaseRefs = [];
  const nonPhaseRefs = [];

  for (const part of rawParts) {
    if (part.includes(">")) {
      const tokens = part.split(">").map((t) => t.trim()).filter(Boolean);
      if (tokens.length >= 2) {
        const start = tokens[0];
        const end = tokens[tokens.length - 1];
        const startIdx = all.indexOf(start);
        const endIdx = all.indexOf(end);
        if (startIdx !== -1 && endIdx !== -1) {
          const [min, max] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
          for (let i = min; i <= max; i++) {
            if (!phaseRefs.includes(all[i])) phaseRefs.push(all[i]);
          }
          continue;
        }
      }
      if (tokens.every((t) => !allSet.has(t))) {
        if (!nonPhaseRefs.includes(part)) nonPhaseRefs.push(part);
      } else {
        for (const t of tokens) {
          if (allSet.has(t)) {
            if (!phaseRefs.includes(t)) phaseRefs.push(t);
          } else {
            if (!nonPhaseRefs.includes(t)) nonPhaseRefs.push(t);
          }
        }
      }
    } else {
      if (allSet.has(part)) {
        if (!phaseRefs.includes(part)) phaseRefs.push(part);
      } else {
        if (!nonPhaseRefs.includes(part)) nonPhaseRefs.push(part);
      }
    }
  }

  const coversAll = all.length > 0 && phaseRefs.length === all.length && nonPhaseRefs.length === 0;
  if (coversAll) return taskRange(all);

  phaseRefs.sort((a, b) => all.indexOf(a) - all.indexOf(b));

  const collapsed = [];
  if (phaseRefs.length > 0) {
    let currentRun = [phaseRefs[0]];
    for (let i = 1; i < phaseRefs.length; i++) {
      const prevIdx = all.indexOf(phaseRefs[i - 1]);
      const currIdx = all.indexOf(phaseRefs[i]);
      if (currIdx === prevIdx + 1) {
        currentRun.push(phaseRefs[i]);
      } else {
        if (currentRun.length >= 3) {
          collapsed.push(`${currentRun[0]} > ${currentRun[currentRun.length - 1]}`);
        } else {
          collapsed.push(...currentRun);
        }
        currentRun = [phaseRefs[i]];
      }
    }
    if (currentRun.length >= 3) {
      collapsed.push(`${currentRun[0]} > ${currentRun[currentRun.length - 1]}`);
    } else {
      collapsed.push(...currentRun);
    }
  }

  const allResult = [...collapsed, ...nonPhaseRefs];
  if (!allResult.length) return null;
  return allResult.join(", ");
}

// Format a table TASK cell for compact display and return any overflow detail
// for the row's NOTE column:
// (A) `cross-phase-file:<path>` -> `xfile:<basename>`, NOTE `cross-phase file <path>`
// (B) non-consecutive list of 3+ tasks -> `<first> … +<N> … <last>`, NOTE `tasks <full list>`
// (C) `speckit:P<n>:T<ord>:<hash>` -> mapped task ref from phase task list, or `P<n> T<ord>`
function formatTaskCellAndNote(rawTask, { allRefs = [], phase = null, model = null } = {}) {
  const text = stripTaskRoleSuffix(String(rawTask ?? "").trim());
  if (!text || text === "-") return { task: "-", notePart: null };

  if (text.startsWith("cross-phase-file:")) {
    const fullPath = text.slice("cross-phase-file:".length).trim();
    const base = fullPath.split(/[\\/]/).filter(Boolean).pop() || fullPath;
    return {
      task: `xfile:${base}`,
      notePart: fullPath ? `cross-phase file ${fullPath}` : null,
    };
  }

  const speckitMatch = text.match(/^speckit:P(\d+):T(\d+):[0-9a-f]+$/i);
  if (speckitMatch) {
    const phaseNumber = Number(speckitMatch[1]);
    const ordinal = Number(speckitMatch[2]);
    const headingOf = (p) => Number(p?.headingNumber ?? p?.number);
    const allPhases = model?.phases || [];
    const targetPhase = allPhases.find((p) => headingOf(p) === phaseNumber && (p?.tasks || []).length > 0)
      ?? (phase && headingOf(phase) === phaseNumber ? phase : null)
      ?? allPhases.find((p) => headingOf(p) === phaseNumber)
      ?? null;
    const ref = resolveStableTaskId(text, targetPhase);
    return { task: ref ?? `P${phaseNumber} T${ordinal}`, notePart: null };
  }

  const reverifyMatch = text.match(/^overlap-reverify-phase-(\d+)$/i);
  if (reverifyMatch) {
    return { task: `reverify ph${reverifyMatch[1]}`, notePart: null };
  }

  if (text.includes(",")) {
    const parts = text.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length > 1) {
      const expandPart = (part) => {
        if (part.includes(">")) {
          const tokens = part.split(">").map((t) => t.trim()).filter(Boolean);
          if (tokens.length >= 2) {
            const start = tokens[0];
            const end = tokens[tokens.length - 1];
            const startIdx = allRefs.indexOf(start);
            const endIdx = allRefs.indexOf(end);
            if (startIdx !== -1 && endIdx !== -1) {
              const [min, max] = startIdx <= endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
              return allRefs.slice(min, max + 1);
            }
            return [start, end];
          }
        }
        return [part];
      };
      const expanded = parts.flatMap(expandPart);
      if (expanded.length >= 3) {
        const first = expanded[0];
        const last = expanded[expanded.length - 1];
        return {
          task: `${first} … +${expanded.length - 2} … ${last}`,
          notePart: `tasks ${text}`,
        };
      }
    }
  }

  return { task: text, notePart: null };
}

// Resolve an internal stable task id (`<prefix>:P<n>:T<ord>:<hash>`) through
// `phase`'s task list, returning the display ref or null when unresolvable.
function resolveStableTaskId(text, phase) {
  const m = String(text ?? "").match(/^[^:]+:P(\d+):T(\d+):[0-9a-f]+$/i);
  if (!m || !phase) return null;
  const refs = phaseTaskRefs(phase);
  return refs[Number(m[2])] || null;
}

// A carried-forward entry is recorded as the internal stable id
// (`standalone:P1:T0:4ab4c18bb44b`). Show the task id instead: resolve the
// phase's ordinal to its display ref, falling back to `T<phase>.<ordinal+1>`.
function displayCarriedTask(value, phase) {
  return String(value ?? "").split(",").map((part) => {
    const text = part.trim();
    const m = text.match(/^[^:]+:P(\d+):T(\d+):[0-9a-f]+$/);
    if (!m) return text;
    return resolveStableTaskId(text, phase) ?? `T${Number(m[1])}.${Number(m[2]) + 1}`;
  }).filter(Boolean).join(", ");
}

// The attempt whose time window contains a gate START. An attempt's window
// begins at its earliest row; after a verifier DENIED ends an attempt it ends
// there, so the next attempt's window starts with the hand-fix/reset and a
// gate that runs before that attempt's first recorded run still belongs to it.
// A gate after a review but before any terminal verifier stays with that
// review's attempt.
function attemptForGateStart(gate, attempts) {
  const list = Array.isArray(attempts) ? attempts : [];
  if (!list.length) return null;
  const at = Date.parse(gate?.at ?? gate?.resultAt);
  if (!Number.isFinite(at)) return list[list.length - 1].number;
  const starts = [];
  const runs = [];
  for (const attempt of list) {
    let first = Infinity;
    for (const run of attempt.runs || []) {
      const t = Date.parse(run.started_at ?? run.startedAt);
      if (!Number.isFinite(t)) continue;
      if (t < first) first = t;
      runs.push({ t, attempt: attempt.number, role: roleOf(run), run });
    }
    if (Number.isFinite(first)) starts.push({ t: first, attempt: attempt.number });
  }
  if (!starts.length) return list[0].number;
  starts.sort((a, b) => a.t - b.t);
  runs.sort((a, b) => a.t - b.t);
  let chosen = starts[0].attempt;
  for (const s of starts) if (s.t <= at) chosen = s.attempt;
  const next = runs.find((r) => r.t >= at);
  if (next && next.attempt > chosen) {
    const denied = runs.some((r) => r.t < at && r.attempt === chosen
      && r.role === "verifier" && isDecision(r.run, "FAIL"));
    if (denied) chosen = next.attempt;
  }
  return chosen;
}

function hasRunningRow({ runs = [], gates = [], prechecks = [], quickRechecks = [] } = {}) {
  return (Array.isArray(runs) && runs.some(isRunning))
    || (Array.isArray(gates) && gates.some((g) => g?.status === "running"))
    || (Array.isArray(prechecks) && prechecks.some((p) => p?.status === "running"))
    || (Array.isArray(quickRechecks) && quickRechecks.some((q) => q?.status === "running"));
}

function hasLegacyBaselineExoneratedText(gate) {
  if (!gate || typeof gate !== "object") return false;
  const texts = [gate.redGate?.reason, gate.reason, gate.label, gate.note];
  return texts.some((t) => typeof t === "string" && /baseline-exonerated:\s*pre-existing failures only/i.test(t));
}

function isGatePassing(gate) {
  if (!gate || gate.status !== "completed") return false;
  return gate.ok === true
    || (gate.docsOnlySkip != null && gate.docsOnlySkip !== false)
    || gate.baselineExonerated === true
    || gate.redGate?.classification === "BASELINE_EXONERATED"
    || hasLegacyBaselineExoneratedText(gate);
}

function eventTimeMs(ts) {
  const t = Date.parse(ts);
  return Number.isFinite(t) ? t : null;
}

function gateTimeMs(gate) {
  return eventTimeMs(gate?.at ?? gate?.resultAt);
}

// Inspect verifier approvals against related-gate / full-confirmation gates.
// A verifier PASS (or verifier_skipped) on a related gate is provisional until
// a subsequent FULL CONFIRMATION gate passes (or phase completion is recorded).
function approvalAndConfirmationState({
  runs = [],
  gates = [],
  verifierSkipped = [],
  phaseCompleted = false,
  pendingConfirmation = false,
} = {}) {
  const reviews = (Array.isArray(runs) ? runs : [])
    .map((r, i) => ({ r, i, t: Date.parse(r?.started_at ?? r?.startedAt) }))
    .filter((x) => REVIEW_ROLES.has(roleOf(x.r)) && (isDecision(x.r, "FAIL") || isDecision(x.r, "PASS")))
    .sort((a, b) => (((Number.isFinite(a.t) ? a.t : 0) - (Number.isFinite(b.t) ? b.t : 0)) || (a.i - b.i)));
  const lastReview = reviews[reviews.length - 1] ?? null;
  const verifiers = reviews.filter((x) => roleOf(x.r) === "verifier");
  const lastVerifier = verifiers[verifiers.length - 1] ?? null;
  const skippedList = Array.isArray(verifierSkipped) ? verifierSkipped : [];
  const lastSkipped = skippedList.length ? skippedList[skippedList.length - 1] : null;
  const lastSkippedTs = eventTimeMs(lastSkipped?.at);

  if (lastReview && isDecision(lastReview.r, "FAIL")) {
    const skippedAfterFail = Boolean(lastSkipped)
      && lastSkippedTs != null
      && Number.isFinite(lastReview.t)
      && lastSkippedTs > lastReview.t;
    if (!skippedAfterFail) {
      return { hasVerifierApproval: false, provisional: false, confirmationFailed: false, confirmed: false };
    }
  }

  const hasVerifierPass = Boolean(lastVerifier && isDecision(lastVerifier.r, "PASS"));
  const hasSkippedApproval = Boolean(lastSkipped);
  if (!hasVerifierPass && !hasSkippedApproval) {
    return { hasVerifierApproval: false, provisional: false, confirmationFailed: false, confirmed: false };
  }

  const lastVerifierTs = hasVerifierPass
    ? eventTimeMs(lastVerifier.r?.started_at ?? lastVerifier.r?.startedAt)
    : null;
  const useSkipped = hasSkippedApproval
    && (!hasVerifierPass || lastSkippedTs == null || lastVerifierTs == null || lastSkippedTs >= lastVerifierTs);
  const approvalTs = useSkipped ? lastSkippedTs : lastVerifierTs;

  const gateList = Array.isArray(gates) ? gates : [];
  const nonConfirmGates = gateList.filter((g) => g && g.fullConfirmation !== true);
  const confirmGates = gateList.filter((g) => g && g.fullConfirmation === true);

  let supportingGate = null;
  if (nonConfirmGates.length > 0) {
    if (approvalTs != null && nonConfirmGates.some((g) => gateTimeMs(g) != null)) {
      for (const g of nonConfirmGates) {
        const gt = gateTimeMs(g);
        if (gt != null && gt <= approvalTs) supportingGate = g;
      }
    } else {
      supportingGate = nonConfirmGates[nonConfirmGates.length - 1];
    }
  }

  const isRelatedApproval = Boolean(supportingGate?.relatedGate) || useSkipped || pendingConfirmation;
  let relevantConfirmGates;
  if (approvalTs != null && confirmGates.some((g) => gateTimeMs(g) != null)) {
    relevantConfirmGates = confirmGates.filter((g) => {
      const gt = gateTimeMs(g);
      return gt == null || gt >= approvalTs;
    });
  } else if (supportingGate?.startIndex != null) {
    relevantConfirmGates = confirmGates.filter((g) => g.startIndex == null || g.startIndex > supportingGate.startIndex);
  } else if (useSkipped && lastSkipped?.eventIndex != null) {
    relevantConfirmGates = confirmGates.filter((g) => g.startIndex == null || g.startIndex > lastSkipped.eventIndex);
  } else {
    relevantConfirmGates = confirmGates;
  }
  const latestConfirm = relevantConfirmGates.length ? relevantConfirmGates[relevantConfirmGates.length - 1] : null;

  if (!isRelatedApproval) {
    if (latestConfirm) {
      if (isGatePassing(latestConfirm)) {
        return { hasVerifierApproval: true, provisional: false, confirmationFailed: false, confirmed: true };
      }
      if (latestConfirm.status === "completed") {
        return { hasVerifierApproval: true, provisional: false, confirmationFailed: true, confirmed: false };
      }
      return { hasVerifierApproval: true, provisional: true, confirmationFailed: false, confirmed: false };
    }
    return { hasVerifierApproval: true, provisional: false, confirmationFailed: false, confirmed: true };
  }

  if (phaseCompleted) {
    return { hasVerifierApproval: true, provisional: false, confirmationFailed: false, confirmed: true };
  }
  if (latestConfirm && isGatePassing(latestConfirm)) {
    return { hasVerifierApproval: true, provisional: false, confirmationFailed: false, confirmed: true };
  }
  if (latestConfirm && latestConfirm.status === "completed") {
    return { hasVerifierApproval: true, provisional: false, confirmationFailed: true, confirmed: false };
  }
  return { hasVerifierApproval: true, provisional: true, confirmationFailed: false, confirmed: false };
}

// The attempt's verdict is decided by the LAST review run in time order: a
// PASS after an earlier FAIL is a PASS (a phase-2 attempt runs 49 APPROVED,
// 50 DENIED, 51 APPROVED - the attempt follows the last word, not any FAIL).
// While any row (run/gate/precheck) is running or a related-gate approval is
// still provisional, the attempt stays IN_PROGRESS and never reads PASS.
function attemptResult(runs, { gates = [], prechecks = [], quickRechecks = [], verifierSkipped = [], phaseCompleted = false, pendingConfirmation = false } = {}) {
  if (hasRunningRow({ runs, gates, prechecks, quickRechecks })) return "IN_PROGRESS";
  const reviews = runs
    .map((r, i) => ({ r, i, t: Date.parse(r?.started_at ?? r?.startedAt) }))
    .filter((x) => REVIEW_ROLES.has(roleOf(x.r)) && (isDecision(x.r, "FAIL") || isDecision(x.r, "PASS")))
    .sort((a, b) => (((Number.isFinite(a.t) ? a.t : 0) - (Number.isFinite(b.t) ? b.t : 0)) || (a.i - b.i)));
  const lastReview = reviews[reviews.length - 1] ?? null;
  if (lastReview && isDecision(lastReview.r, "FAIL")) {
    const skippedList = Array.isArray(verifierSkipped) ? verifierSkipped : [];
    const lastSkipped = skippedList.length ? skippedList[skippedList.length - 1] : null;
    const skipTs = eventTimeMs(lastSkipped?.at);
    const skippedAfterFail = Boolean(lastSkipped) && skipTs != null && Number.isFinite(lastReview.t) && skipTs > lastReview.t;
    if (!skippedAfterFail) return "DENIED";
  }
  const approval = approvalAndConfirmationState({ runs, gates, verifierSkipped, phaseCompleted, pendingConfirmation });
  if (approval.hasVerifierApproval) {
    return approval.confirmed ? "PASS" : "IN_PROGRESS";
  }
  if (phaseCompleted && lastReview && isDecision(lastReview.r, "PASS")) return "PASS";
  return null;
}

// Build the attempt groups of one phase. The recorded `attempt` is bumped by
// every stage re-entry (a stop/resume or crash restart included), so it cannot
// be displayed directly: count attempts the way the failure budget does, by
// opening a new display attempt only after the previous one was DENIED. A
// restart or a later review in the same budget attempt merges into it.
function buildAttempts(runs) {
  const byNumber = new Map();
  for (const run of runs) {
    const n = attemptNumberOf(run) ?? 1;
    if (!byNumber.has(n)) byNumber.set(n, []);
    byNumber.get(n).push(run);
  }
  const groups = [];
  for (const n of [...byNumber.keys()].sort((a, b) => a - b)) {
    const attemptRuns = byNumber.get(n);
    const prev = groups[groups.length - 1];
    if (prev && prev.result !== "DENIED") {
      prev.runs.push(...attemptRuns);
      prev.rawNumbers.add(n);
    } else {
      groups.push({ runs: [...attemptRuns], rawNumbers: new Set([n]) });
    }
    const group = groups[groups.length - 1];
    group.result = attemptResult(group.runs);
    group.findings = aggregateFindings(group.runs);
    group.carriedForward = aggregateCarriedForward(group.runs);
    group.tasks = groupByRef(group.runs);
  }
  return groups.map((group, i) => ({
    number: i + 1,
    result: group.result,
    findings: group.findings,
    carriedForward: group.carriedForward,
    tasks: group.tasks,
    runs: group.runs,
    rawNumbers: [...group.rawNumbers],
  }));
}

function phaseHasPassReview(runs) {
  return runs.some((r) => REVIEW_ROLES.has(roleOf(r)) && isDecision(r, "PASS"));
}

function phaseStatus(def, runs, { state, phaseIndex, status: missionStatus, gates = [], prechecks = [], quickRechecks = [], verifierSkipped = [], phaseCompleted = false, pendingConfirmation = false } = {}) {
  const terminal = terminalStageStatus(missionStatus);
  if (hasRunningRow({ runs, gates, prechecks, quickRechecks }) && !terminal && missionStatus !== "COMPLETED") return "in_progress";
  if (def.done || phaseCompleted) return "passed";
  const approval = approvalAndConfirmationState({ runs, gates, verifierSkipped, phaseCompleted: false, pendingConfirmation });
  if (approval.hasVerifierApproval) {
    return approval.confirmed ? "passed" : (terminal || "in_progress");
  }
  // GSD phases carry no checklist in the descriptor: a completed phase review
  // PASS is the completion signal there (only when no gate/precheck pipeline is present).
  if (def.tasks.length === 0 && runs.length > 0 && phaseHasPassReview(runs) && gates.length === 0 && prechecks.length === 0 && quickRechecks.length === 0) return "passed";
  if (missionStatus === "COMPLETED") return "passed";
  if (runs.length > 0 || gates.length > 0 || prechecks.length > 0 || quickRechecks.length > 0) return terminal || "in_progress";
  const position = def.position ?? def.number;
  if (phaseIndex != null && Number.isFinite(Number(phaseIndex)) && position === Number(phaseIndex) + 1
      && typeof state?.phase === "string" && /implement|verif|review/i.test(state.phase)) {
    return terminal || "in_progress";
  }
  return "not_started";
}

function isPostImplementationInterruptedPlanningRun(run, phaseCount = 0, allRuns = []) {
  if (String(run?.status || "").toLowerCase() !== "interrupted") return false;
  const p = phaseNumberOf(run);
  if (phaseCount > 0 && p != null && p > phaseCount) return true;
  const start = Date.parse(run?.started_at ?? run?.startedAt) || 0;
  return allRuns.some((r) => {
    const role = roleOf(r);
    if (!IMPLEMENTATION_ROLES.has(role) && !REVIEW_ROLES.has(role)) return false;
    const t = Date.parse(r?.started_at ?? r?.startedAt) || 0;
    return t > 0 && start > 0 && t < start;
  });
}

// Planning stage labels shared across watch report functions
const PLANNING_STAGE_LABELS = {
  specify: "spec", spec: "spec", "review-spec": "spec", "spec-review": "spec",
  plan: "plan", "review-plan": "plan", "plan-review": "plan",
  tasks: "tasks", "review-tasks": "tasks", "tasks-review": "tasks",
  discuss: "discuss", research: "research",
  "plan-check": "plan-check", "review-plan-check": "plan-check",
};

function resolveRoundGate(runs, hasStandaloneSpec = false) {
  for (const r of runs || []) {
    if (r?.taskRef?.startsWith("standalone-spec-")) return "spec";
    if (r?.taskRef?.startsWith("standalone-planning-") && hasStandaloneSpec) return "plan";
    const raw = r?.gate ?? r?.planningGate ?? r?.planningStage ?? r?.stage ?? r?.planningStep ?? null;
    if (typeof raw === "string" && raw.trim()) {
      const norm = raw.trim().toLowerCase()
        .replace(/^(?:speckit|gsd)-/, "")
        .replace(/-revision-\d+$/, "")
        .replace(/-review-failed$/, "");
      const stripped = norm.replace(/^review-/, "");
      return PLANNING_STAGE_LABELS[stripped] ?? PLANNING_STAGE_LABELS[norm] ?? stripped;
    }
    if (typeof r?.taskRef === "string") {
      if (r.taskRef.startsWith("standalone-spec-")) return "spec";
      if (r.taskRef.startsWith("standalone-planning-")) {
        return hasStandaloneSpec ? "plan" : null;
      }
      const m = r.taskRef.match(/(?:speckit|gsd)-(?:planning-)?([a-z0-9_-]+)/i);
      if (m) {
        const key = m[1].toLowerCase().replace(/^review-/, "");
        return PLANNING_STAGE_LABELS[key] ?? key;
      }
    }
  }
  return null;
}

// Planning rounds: continuation sessions of the same planner/reviewer round
// stay grouped under one round; a planner run opens a new round only when the
// previous round already had a plan_reviewer, switched gates, or advanced
// planRevision.
function buildPlanningRuns(runs, { status: missionStatus, phaseCount = 0, allRuns = [] } = {}) {
  const stageRuns = runs.filter((r) => !isPostImplementationInterruptedPlanningRun(r, phaseCount, allRuns));
  const hasStandaloneSpec = stageRuns.some((r) => r.taskRef && r.taskRef.startsWith("standalone-spec-"));
  const rounds = [];
  let current = null;
  for (const run of stageRuns) {
    const role = roleOf(run);
    const hasReviewer = Boolean(current && current.runs.some((r) => roleOf(r) === "plan_reviewer"));
    const runGate = resolveRoundGate([run], hasStandaloneSpec);
    const currentGate = current ? resolveRoundGate(current.runs, hasStandaloneSpec) : null;
    const gateChanged = Boolean(runGate && currentGate && runGate !== currentGate);
    const revisionChanged = typeof run.planRevision === "number"
      && typeof current?.revision === "number"
      && run.planRevision !== current.revision;
    if (current == null || (role === "planner" && (hasReviewer || gateChanged || revisionChanged))) {
      current = {
        number: rounds.length + 1,
        revision: run.planRevision ?? null,
        runs: [],
        findings: [],
      };
      rounds.push(current);
    } else if (current.revision == null && typeof run.planRevision === "number") {
      current.revision = run.planRevision;
    }
    current.runs.push(run);
    for (const f of run.findings || []) current.findings.push({ run: run.id ?? run.dirName ?? null, text: String(f) });
  }
  const gateRoundCounts = new Map();
  for (const round of rounds) {
    round.gate = resolveRoundGate(round.runs, hasStandaloneSpec);
    const gateKey = round.gate ?? "__default__";
    const count = (gateRoundCounts.get(gateKey) || 0) + 1;
    gateRoundCounts.set(gateKey, count);
    if (round.revision == null && count > 1) {
      round.revision = count - 1;
    }
  }
  const terminal = terminalStageStatus(missionStatus);
  let status;
  if (!stageRuns.length) status = "not_started";
  else if (stageRuns.some(isRunning) && !terminal && missionStatus !== "COMPLETED") status = "in_progress";
  else {
    const reviewers = stageRuns.filter((r) => roleOf(r) === "plan_reviewer");
    const passed = reviewers.length && isDecision(reviewers[reviewers.length - 1], "PASS");
    if (passed) status = "passed";
    else if (terminal) status = terminal;
    else if (missionStatus === "COMPLETED") status = "passed";
    else status = "in_progress";
  }
  const planRounds = rounds.filter((round) => !round.runs.every((r) => r?.taskRef?.startsWith("standalone-spec-")));
  const specRounds = rounds.filter((round) => round.runs.every((r) => r?.taskRef?.startsWith("standalone-spec-")));
  const planRevisionFromRuns = stageRuns.reduce((max, r) => {
    if (typeof r.planRevision !== "number") return max;
    if (r.taskRef && r.taskRef.startsWith("standalone-") && !r.taskRef.startsWith("standalone-planning-")) return max;
    return max == null || r.planRevision > max ? r.planRevision : max;
  }, null);
  const planRevisionFromRounds = planRounds.reduce((max, round) => {
    if (typeof round.revision !== "number") return max;
    return max == null || round.revision > max ? round.revision : max;
  }, null);
  const specRevisionFromRuns = stageRuns.reduce((max, r) => {
    if (typeof r.planRevision !== "number") return max;
    if (!r.taskRef || !r.taskRef.startsWith("standalone-spec-")) return max;
    return max == null || r.planRevision > max ? r.planRevision : max;
  }, null);
  const specRevisionFromRounds = specRounds.reduce((max, round) => {
    if (typeof round.revision !== "number") return max;
    return max == null || round.revision > max ? round.revision : max;
  }, null);
  return {
    status,
    rounds,
    runs: stageRuns,
    findings: aggregateFindings(stageRuns),
    revision: planRevisionFromRuns ?? planRevisionFromRounds,
    specRevision: specRevisionFromRuns ?? specRevisionFromRounds,
  };
}

// The revision counter the planning header shows. SpecKit and GSD gate loops
// keep their own counters in `state.planReviewRevisions` (keys such as
// `speckit-stage:specify`, or `gsd-*`) and GSD records the latest stage
// revision in `state.gsdPlanningReview.revision`. SpecKit and GSD show this state
// counter only (0 if absent), never the historical run high-water. Standalone
// keeps the planner-run `planRevision` high-water mark, but restarts it when
// `state.standalonePlanReview?.revision` is recorded. Each gate has its own budget,
// so the header reports the highest counter used, never a sum that could exceed
// `max_plan_revisions`.
function statePlanningRevision(state, framework) {
  if (framework !== "speckit" && framework !== "gsd") return null;
  const values = [];
  const revisions = state?.planReviewRevisions;
  if (revisions && typeof revisions === "object") {
    for (const [key, value] of Object.entries(revisions)) {
      if (!Number.isInteger(value) || value < 0) continue;
      if (framework === "speckit" && !key.startsWith("speckit-")) continue;
      if (framework === "gsd" && !key.startsWith("gsd")) continue;
      values.push(value);
    }
  }
  if (framework === "gsd") {
    const latest = state?.gsdPlanningReview?.revision;
    if (Number.isInteger(latest) && latest >= 0) values.push(latest);
  }
  return values.length ? Math.max(...values) : null;
}

function isFinalReviewFixRound(round) {
  const runs = round?.runs || [];
  return runs.some((x) => REVIEW_ROLES.has(roleOf(x))) && runs.some((x) => IMPLEMENTATION_ROLES.has(roleOf(x)));
}

// Final review rounds: continuation/retry reviewer sessions stay grouped
// under the same round; a new round opens only after an intervening fix pass
// (implementer run) has occurred.
function buildFinalReview(runs, { status: missionStatus, skipped, resetByOperator = false } = {}) {
  const rounds = [];
  let current = null;
  for (const run of runs) {
    const reviewer = REVIEW_ROLES.has(roleOf(run));
    const currentHasImpl = Boolean(current && current.runs.some((x) => IMPLEMENTATION_ROLES.has(roleOf(x))));
    if (current == null || (reviewer && currentHasImpl)) {
      current = { number: rounds.length + 1, runs: [], findings: [] };
      rounds.push(current);
    }
    current.runs.push(run);
    for (const f of run.findings || []) current.findings.push({ run: run.id ?? run.dirName ?? null, text: String(f) });
  }
  const terminal = terminalStageStatus(missionStatus);
  let status;
  if (skipped && !runs.length) status = "skipped";
  else if (!runs.length) status = "not_started";
  else if (runs.some(isRunning) && !terminal && missionStatus !== "COMPLETED") status = "in_progress";
  else {
    const reviewers = runs.filter((r) => REVIEW_ROLES.has(roleOf(r)));
    const passed = reviewers.length && isDecision(reviewers[reviewers.length - 1], "PASS");
    if (passed) status = "passed";
    else if (terminal) status = terminal;
    else if (missionStatus === "COMPLETED") status = "passed";
    else status = "in_progress";
  }
  // Only reviewer-backed fix rounds consume `final_review_fix_rounds` — a
  // pre-review final-gate fix round (no reviewer in the round) uses its own
  // gate-fix counter and must never inflate `final_review_fix_rounds`.
  const fixRoundsUsed = rounds.filter(isFinalReviewFixRound).length;
  return { status, rounds, runs, findings: aggregateFindings(runs), fixRoundsUsed, resetByOperator };
}

// A run is the FINAL REVIEW (never a phase review) when it is a pipeline role,
// carries no phase taskRef (phase reviews/verifies always carry a range), and
// does not map to a known phase number. The final review's fix-pass implementer
// runs (no mapped phase, no taskRef) belong to it too.
export function isFinalReviewRun(run, phaseCount) {
  const role = roleOf(run);
  if (!REVIEW_ROLES.has(role) && !IMPLEMENTATION_ROLES.has(role)) return false;
  const ref = typeof run?.taskRef === "string" ? run.taskRef : "";
  if (ref.startsWith("final-review-") || ref.startsWith("final-fix-")) return true;
  // With a known phase list, `task` is a stale grouping field (it can carry
  // the last phase task, e.g. T037, onto the final review): only the recorded
  // taskRef is a real scope. Without a list, legacy `task` still counts.
  if ((phaseCount > 0 ? run?.taskRef || null : runRef(run)) != null) return false;
  const p = phaseNumberOf(run);
  if (phaseCount > 0 && p != null && p >= 1 && p <= phaseCount) return false;
  return true;
}

// A planning-only run (ap plan, or ap run --stage planning) stops at
// tasks_ready with no implementation/verification/review runs.
export function planningOnlyDone(state, runs = []) {
  if (state?.phase !== "tasks_ready") return false;
  const cmd = state?.command;
  const stopsAfterPlanning = cmd?.stopAfter === "planning" || cmd?.name === "plan";
  if (!stopsAfterPlanning) return false;
  const list = Array.isArray(runs) ? runs : [];
  let latestPlanningStart = null;
  for (const r of list) {
    if (PLANNING_ROLES.has(roleOf(r))) {
      const v = r?.started_at ?? r?.startedAt;
      const t = typeof v === "number" && Number.isFinite(v) ? v : (Date.parse(v ?? "") || 0);
      if (latestPlanningStart === null || t > latestPlanningStart) {
        latestPlanningStart = t;
      }
    }
  }
  return !list.some((r) => {
    const role = roleOf(r);
    if (role !== "implementer" && role !== "verifier" && role !== "code_reviewer") return false;
    if (latestPlanningStart !== null) {
      const v = r?.started_at ?? r?.startedAt;
      const t = typeof v === "number" && Number.isFinite(v) ? v : (Date.parse(v ?? "") || 0);
      if (t < latestPlanningStart) return false;
    }
    return true;
  });
}

// The orchestrator's final gate: a phase-less gate entry (backlog #9).
export function finalGateOf(gates) {
  return (Array.isArray(gates) ? gates : []).find((g) => g && g.phase == null && g.label === "final gate") || null;
}

export function classifyStage(state, planning, phases, finalReview, runs = [], baselineCheck = null, gates = []) {
  const statePhase = typeof state?.phase === "string" ? state.phase : "";
  const stateStep = typeof state?.step === "string" ? state.step : "";
  // Backlog #3 (2026-12-11) Part 1: baseline check stage precedes planning
  // (or implementation when planned via `ap plan`).
  if (statePhase === "baseline_check" || stateStep === "baseline_red" || stateStep === "baseline_check") return "BASELINE CHECK";
  if (baselineCheck?.status === "running") return "BASELINE CHECK";
  // The recorded state wins when it names a stage: a report rendered after a
  // final review run finished must still read IMPLEMENTATION while the mission
  // is still implementing. A plan-phase step (standalone-plan, plan_review, …)
  // is a real stage signal even before state.phase has been written.
  if (statePhase === "final_review") return "FINAL REVIEW";
  if (statePhase === "planning" || statePhase === "plan_approval" || /plan/i.test(stateStep)) return "PLANNING";
  if (planningOnlyDone(state, runs)) return "PLANNING";
  // When final-review runs exist and every real phase passed, the mission is in
  // its final review, never in a `Phase N+1/N` of implementation.
  const pastLastPhase = phases.length > 0
    && finalReview.runs.length > 0
    && phases.every((p) => p.status === "passed");
  if (pastLastPhase) return "FINAL REVIEW";
  // Backlog #9: the final gate (a phase-less gate) starts after the last phase
  // passed and before any final-review run exists; that is FINAL REVIEW too.
  if (phases.length > 0 && phases.every((p) => p.status === "passed") && finalGateOf(gates)) return "FINAL REVIEW";
  if (statePhase === "implementing" || statePhase === "verifying" || statePhase === "tasks_ready") return "IMPLEMENTATION";
  if (finalReview.status === "skipped") return "FINAL REVIEW";
  if (finalReview.runs.length > 0 && (finalReview.status === "in_progress" || finalReview.status === "passed")) return "FINAL REVIEW";
  const anyImpl = phases.some((p) => p.runs.length > 0);
  if (anyImpl) return "IMPLEMENTATION";
  if (planning.runs.length > 0) return "PLANNING";
  // Last resort before STARTING: the newest run's role says what the mission
  // is doing even when state.json has no phase/step yet (the first seconds of
  // a run). An impl/verify/review role is known work, not an unknown state.
  const latest = [...(Array.isArray(runs) ? runs : [])]
    .sort((a, b) => (Date.parse(a?.started_at ?? a?.startedAt) || 0) - (Date.parse(b?.started_at ?? b?.startedAt) || 0))
    .pop();
  const role = roleOf(latest);
  if (PLANNING_ROLES.has(role)) return "PLANNING";
  if (IMPLEMENTATION_ROLES.has(role) || REVIEW_ROLES.has(role)) return "IMPLEMENTATION";
  // Nothing has started yet: never pretend the mission is implementing.
  return "STARTING";
}

// ── Mission 094 task 1.2 — enrichment helpers ───────────────────────────────
// Everything below is PURE: it only reads the already-parsed `events`/`runs`/
// `state` handed to `buildReportModel` and never touches disk or the clock.

// One fixed date format everywhere (watcher.md rule 1): "YYYY-MM-DD HH:MM:SS".
// An offset-bearing timestamp is reformatted from its OWN digits (the clock the
// source printed). A Z-suffixed (UTC) timestamp is converted to LOCAL time.
// A naive ISO string (no timezone) is treated as UTC and converted to local.
// Unparseable input passes through unchanged.
export function formatStamp(value) {
  if (value == null || value === "") return "-";
  const raw = String(value).trim();
  const off = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/);
  if (off) {
    const tz = off[7];
    if (tz === "Z") {
      // UTC timestamp: convert to local time
      const date = new Date(raw);
      if (Number.isNaN(date.getTime())) return String(value);
      const p = (n) => String(n).padStart(2, "0");
      return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
    }
    // Offset-bearing timestamp (e.g., +03:00): keep source clock
    return `${off[1]}-${off[2]}-${off[3]} ${off[4]}:${off[5]}:${off[6]}`;
  }
  // Naive ISO (no timezone): treat as UTC, convert to local
  const date = new Date(/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(raw) ? raw + "Z" : raw);
  if (Number.isNaN(date.getTime())) return String(value);
  const p = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

// Shorten a raw model id to the watcher.md MODEL cell vocabulary: drop a
// provider prefix and date/latest suffixes, drop the `claude-`/`anthropic-`
// vendor prefixes, and render a numeric version pair as `major.minor`
// (`claude-opus-4-5` -> `opus-4.5`). Empty input is never fabricated.
export function shortenModel(name) {
  if (name == null || name === "") return "-";
  let s = String(name).trim();
  const slash = s.lastIndexOf("/");
  if (slash >= 0) s = s.slice(slash + 1);
  s = s.replace(/@.*$/, "").replace(/-\d{8}$/, "").replace(/-latest$/, "");
  s = s.replace(/^(?:claude|anthropic)-/, "");
  s = s.replace(/-(\d+)-(\d+)$/, "-$1.$2");
  return s || "-";
}

// The MODEL cell for a run: the shortened resolved model once the stream has
// reported one, falling back to the configured/active model until then. A
// resolved model that differs from the configured one is flagged
// `configured→resolved !` (watch report brief; watcher.md MODEL column).
export function modelDisplay(run) {
  if (!run || typeof run !== "object") return "-";
  const resolved = run.resolvedModel;
  const configured = run.configuredModel ?? run.model ?? null;
  if (resolved != null && resolved !== "") {
    const short = shortenModel(resolved);
    if (run.modelMismatch === true && configured != null && configured !== "") {
      return `${shortenModel(configured)}→${short} !`;
    }
    return short;
  }
  if (configured != null && configured !== "") return shortenModel(configured);
  return "-";
}

// Provider-trouble detection (watcher.md rule 11): the ⚠ NOTE suffix and the
// WARN live-progress line. Returns the matched label or null; model prose alone
// never matches.
export function providerTroubleLabel(text) {
  const s = String(text ?? "");
  if (/ProviderHeaderTimeout/.test(s)) return "ProviderHeaderTimeout";
  if (/free usage limit reached|usage limit reached/i.test(s) || /insufficient[_\s-]?quota|quota[_\s-]?(?:exceeded|exhausted)/i.test(s)) return "Free quota used up";
  if (/Rate limit exceeded/i.test(s) || /rate_limit_exceeded/.test(s)) return "Rate limit exceeded";
  const silent = s.match(/silent\s+(\d+)\s*m[,\s]+no child process/i);
  if (silent) return `silent ${silent[1]}m, no child process`;
  return null;
}

// Parse `git diff --stat` text (watcher.md rule 13) into per-file rows plus the
// summary totals. For each `path | N ++--` line the bar's `+`/`-` glyphs are
// counted; when git scaled the bar the split is proportionally redistributed
// over N. A summary-only or empty stat yields no files.
// Backlog #7: every render re-parsed every run's diff stat; the stat text of a
// finished run never changes, so parse results are memoised per stat string.
const DIFF_STAT_CACHE_MAX = 1000;
const diffStatCache = new Map();
function expandParsedDiffStat(p) {
  const prefix = typeof p?.p === "string" ? p.p : "";
  const files = [];
  if (typeof p?.f === "string" && p.f) {
    for (const line of p.f.split("\n")) {
      const sep = line.lastIndexOf(":");
      if (sep < 0) continue;
      const filePath = prefix + line.slice(0, sep);
      const counts = line.slice(sep + 1);
      const comma = counts.indexOf(",");
      if (comma < 0) {
        const added = Number(counts);
        files.push({ path: filePath, changes: added, added, removed: 0, isNew: true });
      } else {
        const added = Number(counts.slice(0, comma));
        const removed = Number(counts.slice(comma + 1));
        files.push({ path: filePath, changes: added + removed, added, removed, isNew: false });
      }
    }
  }
  const fileCount = p?.c || files.length;
  const insertions = p?.i ?? 0;
  const deletions = p?.d ?? 0;
  let text = null;
  if (files.length) {
    const parts = files.map((f) => (f.isNew ? `${f.path} +${f.added} new` : `${f.path} +${f.added}/−${f.removed}`));
    text = `changed files → ${parts.join(" · ")} (${fileCount} file${fileCount === 1 ? "" : "s"})`;
  }
  return { files, fileCount, insertions, deletions, text };
}

export function parseDiffStat(stat) {
  if (typeof stat !== "string" || stat.length < 64) return parseDiffStatUncached(stat);
  const hit = diffStatCache.get(stat);
  if (hit) return cloneDiffStat(hit);
  const parsed = parseDiffStatUncached(stat);
  diffStatCache.set(stat, cloneDiffStat(parsed));
  if (diffStatCache.size > DIFF_STAT_CACHE_MAX) diffStatCache.delete(diffStatCache.keys().next().value);
  return parsed;
}
function cloneDiffStat(r) {
  return { ...r, files: r.files.map((f) => ({ ...f })) };
}
function parseDiffStatUncached(stat) {
  const result = { files: [], fileCount: 0, insertions: 0, deletions: 0, text: null };
  if (typeof stat !== "string" || !stat.trim()) return result;
  for (const line of stat.split(/\r?\n/)) {
    const summary = line.match(/(\d+)\s+files?\s+changed(?:,\s+(\d+)\s+insertions?\(\+\))?(?:,\s+(\d+)\s+deletions?\(-\))?/);
    if (summary) {
      result.fileCount = Number(summary[1]);
      result.insertions = Number(summary[2] ?? 0);
      result.deletions = Number(summary[3] ?? 0);
      continue;
    }
    const addedNew = line.match(/^\s*(.+?)\s+\+(\d+)\s+new\s*$/);
    if (addedNew) {
      const filePath = addedNew[1].trim();
      const added = Number(addedNew[2]);
      result.files.push({ path: filePath, changes: added, added, removed: 0, isNew: true });
      continue;
    }
    const m = line.match(/^\s*(.+?)\s*\|\s*(\d+)\s*([+\-]*)\s*$/);
    if (!m) continue;
    const filePath = m[1].trim();
    const changes = Number(m[2]);
    const bar = m[3] || "";
    let added = (bar.match(/\+/g) || []).length;
    let removed = (bar.match(/-/g) || []).length;
    if (added + removed === 0) { added = changes; removed = 0; }
    else if (added + removed !== changes) {
      added = Math.round((changes * added) / (added + removed));
      removed = changes - added;
    }
    result.files.push({ path: filePath, changes, added, removed, isNew: false });
  }
  if (!result.fileCount) result.fileCount = result.files.length;
  if (result.files.length) {
    const parts = result.files.map((f) => (f.isNew ? `${f.path} +${f.added} new` : `${f.path} +${f.added}/−${f.removed}`));
    result.text = `changed files → ${parts.join(" · ")} (${result.fileCount} file${result.fileCount === 1 ? "" : "s"})`;
  }
  return result;
}

// Full status/stop-line classification (task 1.2). The base status drives the
// header; `stopLine` is the single stop/resume line. A cancel record belonging
// to a different mission is never carried (watcher.md rule 8).
// The reason an envelope-denial-style failure carries on its evidence entry
// (e.g. "adapter_runtime_file_missing"); null for anything else.
function evidenceReason(failure) {
  for (const entry of Array.isArray(failure?.evidence) ? failure.evidence : []) {
    if (entry && typeof entry === "object" && typeof entry.reason === "string" && entry.reason !== "") return entry.reason;
  }
  return null;
}

function statusStopLine(info) {
  switch (info.status) {
    case "COMPLETED": return "COMPLETED";
    case "CANCELLED": return `CANCELLED${info.at ? ` at ${formatStamp(info.at)}` : ""}${info.reason ? ` — reason: ${info.reason}` : ""}`;
    case "ESCALATED": return `ESCALATED${info.at ? ` at ${formatStamp(info.at)}` : ""}${info.failureClass ? ` — ${info.failureClass}` : ""}${info.cause ? ` (${info.cause})` : ""} — human intervention required`;
    case "STOPPED":
      if (info.planningOnlyDone) return "STOPPED — planning done (tasks ready) · next: ap run";
      return info.orchestratorNotRunning
        ? `STOPPED · orchestrator not running (resumable)`
        : `STOPPED${info.at ? ` at ${formatStamp(info.at)}` : ""}`;
    case "INTERRUPTED":
      return `INTERRUPTED${info.reason ? ` (${info.reason})` : ""}${info.orchestratorNotRunning ? " · orchestrator not running (resumable)" : ""}`;
    case "PAUSED": return `AWAITING PLAN APPROVAL${info.at ? ` at ${formatStamp(info.at)}` : ""} — run \`ap run\` to approve and continue`;
    default: return null;
  }
}

function escalatedButResumed(state, runs, ownerAlive, isAlive) {
  let oa = ownerAlive;
  if (oa === undefined) {
    const withFlag = (Array.isArray(runs) ? runs : []).find((r) => typeof r?.ownerAlive === "boolean");
    if (withFlag) oa = withFlag.ownerAlive === true;
  }
  if (oa !== true) return false;
  const stateUpdated = Date.parse(state?.updatedAt ?? state?.updated_at ?? "") || 0;
  const liveProbe = typeof isAlive === "function" ? isAlive : defaultIsPidAlive;
  return (Array.isArray(runs) ? runs : []).some((r) => {
    if (String(r?.status || "").toLowerCase() !== "running") return false;
    const started = Date.parse(r?.started_at ?? r?.startedAt ?? "") || 0;
    if (stateUpdated > 0 && started <= stateUpdated) return false;
    return liveProbe(r?.pid) === true;
  });
}

function collectActivePids({ runs = [], gates = [], prechecks = [], quickRechecks = [], baselineCheck = null } = {}) {
  const activePids = [];
  if (baselineCheck?.status === "running" && baselineCheck.pid != null) activePids.push(baselineCheck.pid);
  for (const g of Array.isArray(gates) ? gates : []) {
    if (g?.status === "running" && g.pid != null) activePids.push(g.pid);
  }
  for (const p of Array.isArray(prechecks) ? prechecks : []) {
    if (p?.status === "running" && p.pid != null) activePids.push(p.pid);
  }
  for (const q of Array.isArray(quickRechecks) ? quickRechecks : []) {
    if (q?.status === "running" && q.pid != null) activePids.push(q.pid);
  }
  for (const r of Array.isArray(runs) ? runs : []) {
    if (String(r?.status || "").toLowerCase() === "running" && r?.pid != null) activePids.push(r.pid);
  }
  return activePids;
}

function hasLiveRecordedPid({ runs = [], gates = [], prechecks = [], quickRechecks = [], baselineCheck = null, isAlive } = {}) {
  if (typeof isAlive !== "function") return false;
  const activePids = collectActivePids({ runs, gates, prechecks, quickRechecks, baselineCheck });
  return activePids.some((pid) => isAlive(pid) === true);
}

function hasDeadRecordedPid({ runs = [], gates = [], prechecks = [], quickRechecks = [], baselineCheck = null, isAlive } = {}) {
  if (typeof isAlive !== "function") return false;
  const activePids = collectActivePids({ runs, gates, prechecks, quickRechecks, baselineCheck });
  if (!activePids.length) return false;
  if (activePids.some((pid) => isAlive(pid) === true)) return false;
  return activePids.some((pid) => isAlive(pid) === false);
}

export function classifyStatus(state, { operatorEvents = [], runs = [], ownerAlive, isAlive, gates = [], prechecks = [], quickRechecks = [], baselineCheck = null, interruptedReason = null } = {}) {
  const phase = String(state?.phase || "");
  const mission = state?.mission ?? null;
  const info = { status: "RUNNING", at: null, reason: null, failureClass: null, cause: null, humanRequired: false, stopLine: null, orchestratorNotRunning: false, planningOnlyDone: false, rateLimitWait: state?.rateLimitWait ?? null, quotaWait: state?.quotaWait ?? null, networkWait: state?.networkWait ?? null };
  if (phase === "complete" || phase === "completed") {
    info.status = state?.baselineCheck?.status === "accepted"
      ? COMPLETED_WITH_ACCEPTED_BASELINE
      : "COMPLETED";
  } else if (phase === "cancelled") {
    info.status = "CANCELLED";
    const c = state?.lastCancelled;
    if (c && (c.mission == null || mission == null || c.mission === mission)) {
      info.at = c.at ?? null;
      info.reason = c.reason ?? null;
    }
  } else if (phase === "escalated" && escalatedButResumed(state, runs, ownerAlive, isAlive)) {
    // Backlog #6: `ap run` resumed an escalated mission; state.phase is only
    // rewritten when the stage finishes, but a live run newer than the state
    // write means the mission is running again.
    info.status = "RUNNING";
  } else if (phase === "escalated") {
    info.status = "ESCALATED";
    info.humanRequired = true;
    const failure = state?.lastFailure;
    const stepText = (typeof state?.step === "string" && state.step) ? state.step : null;
    const cls = (typeof failure?.class === "string" && failure.class) ? failure.class : null;
    // Prefer the recorded step when it already names the class (e.g.
    // "auth_required_escalation" for AUTH_REQUIRED or
    // "read_only_containment_unavailable" for READ_ONLY_CONTAINMENT_UNAVAILABLE).
    // A step that names neither ("non_retryable_failure") shows the failure's
    // class instead, so the stop line says WHY the mission escalated.
    const compact = (v) => String(v ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const stepNamesClass = !!(stepText && cls && compact(stepText).includes(compact(cls)));
    info.failureClass = (cls && !stepNamesClass) ? cls : (stepText ?? cls ?? null);
    info.cause = failure?.code ?? failure?.message ?? evidenceReason(failure) ?? state?.phaseCheckpointError?.code ?? null;
    info.at = (stepText === "baseline_red" ? state?.baselineCheck?.checkedAt : null) ?? state?.lastContinuation?.at ?? null;
  } else if (phase === "idle") {
    info.status = "STOPPED";
  } else if (phase === "plan_approval") {
    // Plan-approval pause: the mission is waiting for the operator, not
    // running and not stopped. Every other status stays untouched.
    info.status = "PAUSED";
    info.at = state?.planApproval?.at ?? null;
  } else if (planningOnlyDone(state, runs)) {
    info.status = "STOPPED";
    info.planningOnlyDone = true;
    const pRuns = (Array.isArray(runs) ? runs : []).filter((r) => PLANNING_ROLES.has(roleOf(r)));
    const ends = pRuns
      .map((r) => runEndAt(r))
      .filter(Boolean)
      .map((stamp) => ({ stamp, at: Date.parse(stamp) }))
      .filter((e) => Number.isFinite(e.at));
    if (ends.length) {
      const last = ends.reduce((max, e) => (e.at > max.at ? e : max), ends[0]);
      info.at = last.stamp;
    } else if (state?.updatedAt) {
      info.at = state.updatedAt;
    }
  } else {
    // Owner liveness takes precedence when known.
    let oa = ownerAlive;
    if (oa === undefined) {
      const withFlag = (Array.isArray(runs) ? runs : []).find((r) => typeof r?.ownerAlive === "boolean");
      if (withFlag) oa = withFlag.ownerAlive === true;
    }
    if (oa === true) {
      info.status = "RUNNING";
    } else if (oa === false) {
      if (interruptedReason || hasDeadRecordedPid({ runs, gates, prechecks, quickRechecks, baselineCheck, isAlive })) {
        info.status = "INTERRUPTED";
        info.reason = interruptedReason || null;
      } else {
        info.status = "STOPPED";
      }
      info.orchestratorNotRunning = true;
      info.at = null;
    } else {
      // Latest stop wins over later non-run events (e.g. an operator reset);
      // a later "resume" event cancels it.
      let latestStop = null;
      for (let i = (Array.isArray(operatorEvents) ? operatorEvents.length - 1 : -1); i >= 0; i--) {
        const reason = operatorEvents[i]?.reason;
        if (reason === "resume") break;
        if (reason === "stop") {
          latestStop = operatorEvents[i];
          break;
        }
      }
      const isRunLive = (r) => {
        if (String(r?.status || "").toLowerCase() !== "running") return false;
        if (typeof isAlive === "function") return isAlive(r?.pid) === true;
        return true;
      };
      const hasLiveRun = (Array.isArray(runs) && runs.some(isRunLive)) || (Array.isArray(gates) && gates.some((g) => g?.status === "running"));

      if (latestStop) {
        const stopTime = Date.parse(latestStop.at ?? "");
        const resumed = Array.isArray(runs) && runs.some((r) => {
          const started = Date.parse(r?.started_at ?? r?.startedAt ?? "");
          if (Number.isFinite(started) && Number.isFinite(stopTime)) {
            return started > stopTime;
          }
          return isRunLive(r);
        });
        if (!resumed) {
          info.status = "STOPPED";
          info.at = latestStop.at ?? null;
        }
      }
      const hasLivePid = hasLiveRecordedPid({ runs, gates, prechecks, quickRechecks, baselineCheck, isAlive });
      if (info.status === "RUNNING" && !hasLivePid && (interruptedReason || hasDeadRecordedPid({ runs, gates, prechecks, quickRechecks, baselineCheck, isAlive }))) {
        info.status = "INTERRUPTED";
        info.reason = interruptedReason || null;
        info.orchestratorNotRunning = true;
        info.at = null;
      }
    }
  }
  info.stopLine = statusStopLine(info);
  return info;
}

// Human `Events:` lines from `operator` events (watcher.md rule 12).
const OPERATOR_RESET_LABELS = {
  global: "operator reset global",
  "plan-revision": "operator reset plan revision counter",
  "extra-sessions": "operator reset extra sessions",
  "continuation": "operator reset extra sessions",
  retries: "operator reset retries",
  "failure-budget": "operator reset retries",
};

export function buildOperatorEvents(events) {
  const list = [];
  const seen = new Set();
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || e.type !== "operator") continue;
    const at = e.at ?? null;
    const reason = String(e.reason || "");
    let text;
    if (reason === "stop") text = `STOPPED${at ? ` ${formatStamp(at)}` : ""} (ap stop)`;
    else if (reason === "resume") text = `RESUMED${at ? ` ${formatStamp(at)}` : ""} (ap run)`;
    else if (reason === "reset") {
      let label = OPERATOR_RESET_LABELS[e.scope] || `operator reset ${e.scope || "global"}`;
      if ((e.scope === "extra-sessions" || e.scope === "continuation") && e.contScope) label += ` (${e.contScope})`;
      if ((e.scope === "retries" || e.scope === "failure-budget") && e.key) label += ` (${e.key})`;
      text = label;
    } else if (reason === "rebase") text = `operator rebase phase checkpoint${e.note ? ` — ${e.note}` : ""}`;
    else if (reason === "note") text = `operator decision${e.note ? ` — ${e.note}` : ""}`;
    else if (reason === "escalation") text = `ESCALATED${at ? ` ${formatStamp(at)}` : ""} — ${e.cause ? String(e.cause) : "operator escalation"}`;
    else if (reason === "config_reload") {
      const changes = (Array.isArray(e.changes) ? e.changes : []).map((c) => String(c).replace(/^roles\./, ""));
      const shown = changes.slice(0, 3).join("; ");
      const more = changes.length > 3 ? `; +${changes.length - 3} more` : "";
      text = `config reloaded${at ? ` ${formatStamp(at).slice(11, 16)}` : ""}: ${shown}${more}`;
    }
    else if (reason === "network_down") {
      const mins = Math.round(Number(e.durationMs || 0) / 60_000);
      text = `NETWORK DOWN ${formatStamp(e.from).slice(11, 16)}–${formatStamp(e.to).slice(11, 16)} (${Math.floor(mins / 60)}h ${mins % 60}m)${e.role ? ` · ${e.role}` : ""}`;
    }
    else if (reason === "network_wait") {
      const where = e.role ? ` (${e.role}${e.waitSec ? `, ${e.waitSec}s` : ""})` : "";
      text = `NETWORK WAIT${at ? ` ${formatStamp(at)}` : ""}${where}${e.evidence ? ` — ${e.evidence}` : ""}`;
    }
    else text = `operator ${reason || "event"}${e.scope ? ` ${e.scope}` : ""}`;
    // The same operator event (identical record) is shown once.
    const id = JSON.stringify([reason, e.scope ?? null, e.key ?? null, e.contScope ?? null, at, e.role ?? null, e.from ?? null]);
    if (seen.has(id)) continue;
    seen.add(id);
    const entry = { at, reason, scope: e.scope ?? null, key: e.key ?? null, live: e.live === true, note: e.note ?? null, text };
    // Backlog #20: consecutive network waits of one role collapse into one entry.
    const prev = list[list.length - 1];
    if (reason === "network_wait" && prev?.reason === "network_wait" && prev.role === (e.role ?? null)) {
      prev.tries += 1;
      prev.endAt = networkWaitEnd(at, e.waitSec);
      prev.text = networkWaitText(prev);
      continue;
    }
    if (reason === "network_wait") {
      Object.assign(entry, { role: e.role ?? null, tries: 1, startAt: at, endAt: networkWaitEnd(at, e.waitSec), message: networkWaitMessage(e.evidence) });
      entry.text = networkWaitText(entry);
    }
    list.push(entry);
  }
  return list;
}

// Item #7: compact the rendered Events: header line when more than maxVisible
// operator events exist. Full history remains in watch-events.jsonl.
export function formatEventsLine(operatorEvents, { maxVisible = 8 } = {}) {
  const list = Array.isArray(operatorEvents) ? operatorEvents : [];
  if (!list.length) return null;
  const keep = Math.max(0, Math.floor(Number(maxVisible) || 0));
  if (keep === 0) return `(+${list.length} earlier)`;
  if (list.length <= keep) return list.map((e) => e.text).join(" → ");
  const hidden = list.length - keep;
  const ordered = list
    .map((e, idx) => {
      const ts = Date.parse(e?.at ?? "");
      return { e, idx, ts, hasTs: Number.isFinite(ts) };
    })
    .sort((a, b) => {
      if (a.hasTs && b.hasTs) {
        if (a.ts !== b.ts) return a.ts - b.ts;
        return a.idx - b.idx;
      }
      if (a.hasTs !== b.hasTs) return a.hasTs ? 1 : -1;
      return a.idx - b.idx;
    });
  const recent = ordered.slice(-keep).map((x) => x.e.text).join(" → ");
  return `${recent} (+${hidden} earlier)`;
}

// Backlog #20 helpers: a wait entry shows the plain message text (never the raw
// JSON event), `HH:MM–HH:MM · role · N tries · message`.
function networkWaitEnd(at, waitSec) {
  const t = Date.parse(at || "");
  return Number.isFinite(t) ? new Date(t + (Number(waitSec) || 0) * 1000).toISOString() : at;
}
function networkWaitMessage(evidence) {
  let msg = String(evidence ?? "");
  try { const j = JSON.parse(msg); if (j && typeof j.message === "string") msg = j.message; } catch { /* plain text */ }
  const m = msg.match(/^Reconnecting\.\.\.\s*\d+\/\d+\s*\((.*)\)\s*$/);
  return (m ? m[1] : msg).trim();
}
function networkWaitText(w) {
  const hm = (v) => (v ? formatStamp(v).slice(11, 16) : "");
  const range = w.startAt ? `${hm(w.startAt)}–${hm(w.endAt)}` : "";
  return ["NETWORK WAIT", range, w.role, `${w.tries} ${w.tries === 1 ? "try" : "tries"}`, w.message].filter(Boolean).join(" · ").replace("NETWORK WAIT · ", "NETWORK WAIT ");
}

// Failure budgets the operator reset for the current phase: a targeted
// `failure-budget`/`retries` reset names the budget key (and for phase-scoped
// implementation/verification budgets, must match the current phase's scope);
// a global reset applies only when its timestamp is at or after the current
// phase started. Used only to explain a used/limit figure that now exceeds its
// limit (`4 (limit 3, reset by operator)`) or an attempt line after denial,
// never to invent one.
function operatorResetDomains(events, { phaseIndex = null, phaseName = null, phaseStartedAt = null } = {}) {
  const domains = new Set();
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || e.type !== "operator" || e.reason !== "reset") continue;
    if (e.scope === "global") {
      const eventAt = Date.parse(e.at ?? e.timestamp ?? "");
      if (Number.isFinite(eventAt) && Number.isFinite(phaseStartedAt) && eventAt >= phaseStartedAt) {
        for (const [domain] of BUDGET_DOMAINS) domains.add(domain);
      }
      continue;
    }
    if (e.scope !== "failure-budget" && e.scope !== "retries") continue;
    const key = String(e.key ?? "");
    for (const [domain, name] of BUDGET_DOMAINS) {
      if (key === name) {
        domains.add(domain);
        continue;
      }
      if (!key.startsWith(`${name}:`)) continue;
      const scope = key.slice(name.length + 1);
      if (domain === "implementation" || domain === "precheck" || domain === "verification") {
        if (isCurrentPhaseScope(scope, { phaseIndex, phaseName })) {
          domains.add(domain);
        }
      } else {
        domains.add(domain);
      }
    }
  }
  return domains;
}

// Gate rows from gate_start/gate_progress/gate_result (watcher.md rule 10).
// Each gate_start opens an entry; the following gate_progress/result events
// fill it in. `startIndex`/`resultIndex` retain event order for callers that
// need it; attempt placement uses the gate's START time.
const RENDER_INDEXES = Symbol("watchReportRenderIndexes");

function buildEventsByType(events) {
  if (!Array.isArray(events)) return null;
  const byType = new Map();
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (!e || typeof e !== "object" || !e.type) continue;
    let bucket = byType.get(e.type);
    if (!bucket) { bucket = []; byType.set(e.type, bucket); }
    bucket.push(e);
  }
  return byType;
}

function buildRunsByScope(runs) {
  if (!Array.isArray(runs)) return null;
  const map = new Map();
  for (const r of runs) {
    if (!r) continue;
    const at = Date.parse(r.started_at ?? r.startedAt);
    if (!Number.isFinite(at)) continue;
    const key = `${roleOf(r)}|${runRef(r)}|${phaseNumberOf(r) ?? ""}|${String(r?.sessionNumber ?? "")}`;
    let bucket = map.get(key);
    if (!bucket) { bucket = []; map.set(key, bucket); }
    bucket.push({ r, at });
  }
  for (const bucket of map.values()) bucket.sort((a, b) => b.at - a.at);
  return map;
}

function buildRunsByRoleTask(runs) {
  if (!Array.isArray(runs)) return null;
  const map = new Map();
  for (const r of runs) {
    if (!r) continue;
    const ref = runRef(r);
    if (ref == null) continue;
    const at = Date.parse(r.started_at ?? r.startedAt);
    if (!Number.isFinite(at)) continue;
    const key = `${roleOf(r)}|${ref}`;
    let bucket = map.get(key);
    if (!bucket) { bucket = []; map.set(key, bucket); }
    bucket.push({ r, at, phase: phaseNumberOf(r) });
  }
  for (const bucket of map.values()) bucket.sort((a, b) => a.at - b.at);
  return map;
}

const RAW_EVENTS_FILE = Symbol.for("watchSummaryRawEventsFile");

function isCompactDiffStatEvent(e) {
  return Boolean(
    e
    && e._parsedDiffStat
    && typeof e._parsedDiffStat === "object"
    && !Object.hasOwn(e._parsedDiffStat, "f"),
  );
}

function loadRawDiffStatsByIndex(eventsFile, neededIndices) {
  const result = new Map();
  if (!eventsFile || !neededIndices || !neededIndices.size) return result;
  let buf;
  try {
    buf = fs.readFileSync(eventsFile);
  } catch {
    return result;
  }
  const lastNewline = buf.lastIndexOf(0x0a);
  if (lastNewline < 0) return result;
  const text = buf.subarray(0, lastNewline + 1).toString("utf8");
  let rawIndex = 0;
  let remaining = neededIndices.size;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (neededIndices.has(rawIndex)) {
      result.set(rawIndex, parsed);
      remaining--;
      if (remaining <= 0) break;
    }
    rawIndex++;
  }
  return result;
}

function diffStatFingerprint(stat) {
  return crypto.createHash("sha256").update(stat).digest("hex").slice(0, 16);
}

function matchesRawDiffStatIdentity(compactEv, rawEv) {
  if (!rawEv || typeof rawEv !== "object" || rawEv.type !== "diff_stat") return false;
  if (compactEv.at != null && rawEv.at !== compactEv.at) return false;
  if (compactEv.phase != null && rawEv.phase !== compactEv.phase) return false;
  if (compactEv.attempt != null && rawEv.attempt !== compactEv.attempt) return false;
  if (compactEv.taskRef !== undefined && rawEv.taskRef !== compactEv.taskRef) return false;
  const expectedHash = compactEv._parsedDiffStat?.h;
  if (typeof expectedHash !== "string" || !expectedHash) return false;
  if (typeof rawEv.stat !== "string") return false;
  return diffStatFingerprint(rawEv.stat) === expectedHash;
}

function buildChangedFilesLoader(diffStatEntries, rawEventsFile) {
  let cached = null;
  let cachedByPhase = null;
  const load = () => {
    if (cached !== null) return cached;
    const needed = new Set();
    if (rawEventsFile) {
      for (const { e, index } of diffStatEntries) {
        if (isCompactDiffStatEvent(e) && Number.isInteger(index) && index >= 0) {
          needed.add(index);
        }
      }
    }
    const rawByIndex = needed.size ? loadRawDiffStatsByIndex(rawEventsFile, needed) : new Map();
    cached = diffStatEntries.map(({ e, index }) => {
      let parsed;
      if (e._parsedDiffStat && typeof e._parsedDiffStat === "object") {
        if (Object.hasOwn(e._parsedDiffStat, "f")) {
          parsed = expandParsedDiffStat(e._parsedDiffStat);
        } else {
          const rawEv = rawByIndex.get(index);
          if (rawEv && matchesRawDiffStatIdentity(e, rawEv) && typeof rawEv.stat === "string") {
            parsed = parseDiffStat(rawEv.stat);
          } else {
            parsed = {
              files: [],
              fileCount: Number(e._parsedDiffStat.c ?? 0),
              insertions: Number(e._parsedDiffStat.i ?? 0),
              deletions: Number(e._parsedDiffStat.d ?? 0),
              text: null,
            };
          }
        }
      } else {
        parsed = parseDiffStat(e.stat);
      }
      return {
        ...parsed,
        index,
        phase: e.phase ?? null,
        attempt: Number.isFinite(Number(e.attempt)) ? Number(e.attempt) : null,
        taskRef: e.taskRef ?? null,
        at: e.at ?? null,
      };
    });
    cachedByPhase = groupByKey(cached, (d) => d.phase);
    return cached;
  };
  return {
    getAll: load,
    getForPhase(phaseNumber) {
      if (cachedByPhase === null) load();
      return cachedByPhase.get(phaseNumber) || [];
    },
  };
}

function buildIdleTimeIndex(events) {
  const list = Array.isArray(events) ? events : [];
  const stops = [];
  const waits = [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e) continue;
    if (e.type === "orchestrator_exit") {
      const at = Date.parse(e.at);
      if (Number.isFinite(at)) stops.push(at);
    } else if (e.type === "operator") {
      const r = e.reason;
      if (r === "stop" || r === "escalation") {
        const at = Date.parse(e.at);
        if (Number.isFinite(at)) stops.push(at);
      } else if (r === "network_wait") {
        const at = Date.parse(e.at);
        const sec = Number(e.waitSec);
        if (Number.isFinite(at) && Number.isFinite(sec) && sec > 0) {
          waits.push([at, at + sec * 1000]);
        }
      } else if (r === "network_down") {
        const at = Date.parse(e.at);
        const from = Date.parse(e.from);
        if (Number.isFinite(at) && Number.isFinite(from) && from < at) {
          waits.push([from, at]);
        }
      }
    }
  }
  stops.sort((a, b) => a - b);
  return { stops, waits };
}

function withRenderIndexes(model) {
  if (!model || typeof model !== "object") return model;
  const scoped = Object.create(model);
  Object.defineProperty(scoped, RENDER_INDEXES, {
    value: {
      eventsByType: buildEventsByType(model.events),
      runsByScope: buildRunsByScope(model.runs),
      runsByRoleTask: buildRunsByRoleTask(model.runs),
      idleTimeIndex: buildIdleTimeIndex(model.events),
    },
    enumerable: false,
  });
  return scoped;
}

function getEventsByType(events, model = null) {
  const cached = model?.[RENDER_INDEXES]?.eventsByType;
  if (cached && events === model.events) return cached;
  return buildEventsByType(events);
}

function getRunsByScope(runs, model = null) {
  const cached = model?.[RENDER_INDEXES]?.runsByScope;
  if (cached && runs === model.runs) return cached;
  return buildRunsByScope(runs);
}

function getRunsByRoleTask(runs, model = null) {
  const cached = model?.[RENDER_INDEXES]?.runsByRoleTask;
  if (cached && runs === model.runs) return cached;
  return buildRunsByRoleTask(runs);
}

function groupByKey(items, keyFn) {
  const map = new Map();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const key = keyFn(item);
    let bucket = map.get(key);
    if (!bucket) { bucket = []; map.set(key, bucket); }
    bucket.push(item);
  }
  return map;
}

export function buildGateEntries(events, { indices = null } = {}) {
  const list = [];
  let open = null;
  const list0 = Array.isArray(events) ? events : [];
  // Normalize a variety of count-bearing event shapes into a single counts
  // object (see backlog #10). Accepts `counts`, `files`/`tests`, `progress`
  // bags, or legacy `{passed,total,failed}`.
  function normalizeCountBag(b) {
    if (!b || typeof b !== "object") return null;
    const passed = Number.isFinite(Number(b.passed)) ? Number(b.passed) : 0;
    const failed = Number.isFinite(Number(b.failed)) ? Number(b.failed) : 0;
    const skipped = Number.isFinite(Number(b.skipped)) ? Number(b.skipped) : 0;
    const total = Number.isFinite(Number(b.total)) ? Number(b.total) : (passed + failed + skipped);
    return { passed, failed, skipped, total };
  }
  function extractCounts(e) {
    if (!e || typeof e !== "object") return null;
    let candidate = e.counts ?? e.gateCounts ?? null;
    if (!candidate && e.files && typeof e.files === "object" && (e.tests || e.files.passed != null || e.files.total != null)) candidate = e;
    if (!candidate && e.progress && typeof e.progress === "object") {
      const p = e.progress;
      if (p.counts) candidate = p.counts;
      else if (p.files || p.tests) candidate = p;
      else if (p.total != null || p.passed != null) candidate = p;
    }
    if (candidate == null) return null;
    if (typeof candidate === "string") return parseGateCountsFromLog(candidate);
    if (typeof candidate !== "object") return null;
    const filesRaw = candidate.files ?? (candidate.total != null || candidate.passed != null ? candidate : null);
    const testsRaw = candidate.tests ?? null;
    const hasFiles = filesRaw && typeof filesRaw === "object";
    const hasTests = testsRaw && typeof testsRaw === "object";
    const hasLegacy = !hasFiles && !hasTests && (candidate.total != null || candidate.passed != null);
    if (!hasFiles && !hasTests && !hasLegacy) return null;
    const files = hasFiles ? normalizeCountBag(filesRaw) : (hasLegacy ? normalizeCountBag(candidate) : null);
    const tests = hasTests ? normalizeCountBag(testsRaw) : null;
    const style = candidate.style ?? (tests ? "vitest" : "test-all");
    const out = { style, files, tests };
    if (files) { out.passed = files.passed; out.total = files.total; out.failed = files.failed; out.skipped = files.skipped; }
    return out;
  }
  function extractLogFile(e) {
    if (!e || typeof e !== "object") return null;
    return e.logFile ?? e.log ?? e.logPath ?? e.path ?? e.gateLog ?? null;
  }
  for (let i = 0; i < list0.length; i++) {
    const e = list0[i];
    if (!e) continue;
    const srcIdx = indices ? indices[i] : (Number.isInteger(e._sourceIndex) ? e._sourceIndex : i);
    if (e.type === "gate_start") {
      open = {
        kind: "gate", phase: e.phase ?? null, label: e.label ?? null, status: "running", ok: null, command: e.command ?? null,
        durationMs: null, reused: e.reused === true, at: e.at ?? null, resultAt: null, pid: e.pid ?? null,
        progress: { total: null, passed: null, failed: null }, startIndex: srcIdx, resultIndex: null, attempt: null,
        counts: null, logFile: extractLogFile(e), commands: e.commands ?? [], results: [], redGate: null,
        relatedGate: e.relatedGate && typeof e.relatedGate === "object" ? e.relatedGate : null,
        fullConfirmation: e.fullConfirmation === true,
        fullReason: e.fullReason && typeof e.fullReason === "object" ? e.fullReason : null,
        docsOnlySkip: e.docsOnlySkip === true ? (e.greenRef ?? true) : null,
      };
      list.push(open);
    } else if (e.type === "gate_progress" && open) {
      if (e.command != null && e.ok != null) {
        const row = { command: e.command, ok: e.ok, exitCode: e.exitCode, logFile: e.logFile, tail: e.tail };
        if (e._hadTail) row._hadTail = true;
        if (e._summaryCounts !== undefined) row._summaryCounts = e._summaryCounts;
        if (e._summaryFailureLines !== undefined) row._summaryFailureLines = e._summaryFailureLines;
        if (e._summaryAppServerFailureLines !== undefined) row._summaryAppServerFailureLines = e._summaryAppServerFailureLines;
        open.results.push(row);
      }
      if (e.command != null) open.command = e.command;
      if (e.durationMs != null) open.durationMs = e.durationMs;
      if (e.ok != null) open.ok = e.ok;
      const p = e.progress && typeof e.progress === "object" ? e.progress : {};
      open.progress = {
        total: e.total ?? p.total ?? open.progress.total,
        passed: e.passed ?? p.passed ?? open.progress.passed,
        failed: e.failed ?? p.failed ?? open.progress.failed,
      };
      const c = extractCounts(e);
      if (c) open.counts = c;
      const lf = extractLogFile(e);
      if (lf) open.logFile = lf;
    } else if (e.type === "gate_result" && open) {
      open.status = "completed";
      open.ok = e.ok === true;
      if (e.label) open.label = e.label;
      if (e.durationMs != null) open.durationMs = e.durationMs;
      open.resultAt = e.at ?? null;
      open.resultIndex = srcIdx;
      const p = e.progress && typeof e.progress === "object" ? e.progress : {};
      open.progress = {
        total: e.total ?? p.total ?? open.progress.total,
        passed: e.passed ?? p.passed ?? open.progress.passed,
        failed: e.failed ?? p.failed ?? open.progress.failed,
      };
      const c = extractCounts(e);
      if (c) open.counts = c;
      const lf = extractLogFile(e);
      if (lf) open.logFile = lf;
      // If counts present but progress missing, mirror files counts into progress
      // for legacy readers.
      if (open.counts && open.counts.files && (open.progress.total == null)) {
        open.progress.total = open.counts.files.total;
        open.progress.passed = open.counts.files.passed;
        open.progress.failed = open.counts.files.failed;
      }
      if (e.redGate && typeof e.redGate === "object") open.redGate = e.redGate;
      if (e.baselineExonerated === true) open.baselineExonerated = true;
      if (typeof e.reason === "string" && e.reason) open.reason = e.reason;
      if (e.relatedGate && typeof e.relatedGate === "object") open.relatedGate = e.relatedGate;
      if (e.fullConfirmation === true) open.fullConfirmation = true;
      if (e.fullReason && typeof e.fullReason === "object") open.fullReason = e.fullReason;
      if (Array.isArray(e.results) && e.results.length) open.results = e.results;
      if (e.docsOnlySkip === true) open.docsOnlySkip = e.greenRef ?? true;
      open = null;
    } else if (e.type === "gate_classification") {
      const target = [...list].reverse().find((g) => g.status === "completed" && g.ok === false && (e.phase == null || g.phase === e.phase))
        || [...list].reverse().find((g) => g.status === "completed" && g.ok === false);
      if (target) {
        const legacyExonerated = !e.classification && hasLegacyBaselineExoneratedText({ reason: e.reason });
        target.redGate = {
          classification: e.classification ?? (legacyExonerated ? "BASELINE_EXONERATED" : "BLOCKING"),
          reason: e.reason ?? null,
          ...(Array.isArray(e.flakyFiles) ? { flakyFiles: e.flakyFiles } : {}),
          ...(e.preExistingCount != null && Number.isFinite(Number(e.preExistingCount))
            ? { preExistingCount: Number(e.preExistingCount) }
            : {}),
        };
        if (!target.commands?.length && Array.isArray(e.commands)) target.commands = e.commands;
        if (!target.results?.length && Array.isArray(e.results)) target.results = e.results;
      }
    }
  }
  // Backlog #21: a gate reused on resume keeps the earlier real run's time/duration.
  for (let i = 0; i < list.length; i++) {
    const g = list[i];
    if (g.reused !== true) continue;
    const orig = [...list.slice(0, i)].reverse().find((o) => o.reused !== true && o.phase === g.phase && o.status === "completed");
    if (orig) g.reusedFrom = { at: orig.at ?? null, durationMs: orig.durationMs ?? null };
  }
  for (let i = 0; i < list.length; i++) {
    const g = list[i];
    if (g.status !== "running") continue;
    const hasLaterSamePhase = list.some((other, j) => j > i && other.phase === g.phase);
    if (hasLaterSamePhase) g.status = "interrupted";
  }
  return list;
}

// Backlog #3 (2026-12-11) Part 1: build the BASELINE CHECK STAGE model from
// `baseline_start` / `baseline_progress` / `baseline_result` events (with
// fallback to persisted `state.baselineCheck`). Returns null when no baseline
// check has started or been recorded so legacy / planning-only reports omit it.
export function buildBaselineCheckModel(events, state = null) {
  const list = Array.isArray(events) ? events : [];
  let latest = null;
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "baseline_start") {
      const rawEntries = Array.isArray(e.entries)
        ? e.entries
        : (Array.isArray(e.commands) ? e.commands.map((command, index) => ({ index, kind: "gate", command })) : []);
      latest = {
        status: "running",
        startedAt: e.at ?? null,
        pid: e.pid ?? null,
        finishedAt: null,
        durationMs: null,
        entries: rawEntries.map((ent, idx) => ({
          index: Number.isInteger(ent?.index) ? ent.index : idx,
          kind: ent?.kind || "gate",
          command: ent?.command || "",
          status: "WAITING",
          durationMs: null,
          startedAt: null,
          logFile: null,
          note: ent?.note || "",
          infra: false,
          infraReason: null,
          reuseStatus: ent?.reuseStatus || null,
          reuseReason: ent?.reuseReason || null,
          reusedFromDurationMs: typeof ent?.reusedFromDurationMs === "number" && Number.isFinite(ent.reusedFromDurationMs) ? ent.reusedFromDurationMs : null,
        })),
        reuseMode: e.reuseMode || null,
        reuseReason: e.reuseReason || null,
        reuseSummary: null,
        passedCount: 0,
        failedCount: 0,
        infraCount: 0,
        hasInfraFailure: false,
        failureSummary: [],
      };
    } else if (e.type === "baseline_progress" && latest) {
      const idx = Number.isInteger(e.index) ? e.index : latest.entries.findIndex((ent) => ent.command === e.command);
      if (idx >= 0) {
        if (!latest.entries[idx]) {
          latest.entries[idx] = {
            index: idx,
            kind: e.kind || "gate",
            command: e.command || "",
            status: "WAITING",
            durationMs: null,
            startedAt: null,
            logFile: null,
            note: "",
            infra: false,
            infraReason: null,
            reuseStatus: null,
            reuseReason: null,
            reusedFromDurationMs: null,
          };
        }
        const row = latest.entries[idx];
        const st = String(e.status || "").toLowerCase();
        if (st === "running") {
          row.status = "RUNNING";
          row.startedAt = e.startedAt ?? e.at ?? row.startedAt;
        }
        else if (st === "passed" || e.ok === true) row.status = "PASSED";
        else if (st === "failed" || e.ok === false) row.status = "FAILED";
        if (e.kind) row.kind = e.kind;
        if (e.command) row.command = e.command;
        if (e.startedAt) row.startedAt = e.startedAt;
        if (e.logFile) row.logFile = e.logFile;
        if (typeof e.durationMs === "number" && Number.isFinite(e.durationMs)) row.durationMs = e.durationMs;
        if (typeof e.note === "string" && e.note) row.note = e.note;
        if (e.reuseStatus) row.reuseStatus = e.reuseStatus;
        if (e.reuseReason) row.reuseReason = e.reuseReason;
        if (typeof e.reusedFromDurationMs === "number" && Number.isFinite(e.reusedFromDurationMs)) row.reusedFromDurationMs = e.reusedFromDurationMs;
        if (e.infra === true) {
          row.infra = true;
          row.infraReason = e.infraReason || null;
        }
      }
    } else if (e.type === "baseline_result") {
      if (e.skipped === true) {
        latest = {
          status: "skipped",
          skipReason: typeof e.reason === "string" ? e.reason : null,
          startedAt: latest?.startedAt ?? e.at ?? null,
          finishedAt: e.at ?? null,
          durationMs: 0,
          entries: [],
          passedCount: 0,
          failedCount: 0,
          infraCount: 0,
          hasInfraFailure: false,
          failureSummary: [],
        };
      } else {
        const resList = Array.isArray(e.results) ? e.results : [];
        const baseEntries = latest?.entries?.length
          ? latest.entries
          : (Array.isArray(e.entries) ? e.entries : resList).map((ent, idx) => ({
            index: idx,
            kind: ent?.kind || "gate",
            command: ent?.command || "",
            status: "WAITING",
            durationMs: null,
            note: ent?.note || "",
            infra: false,
            infraReason: null,
            reuseStatus: ent?.reuseStatus || null,
            reuseReason: ent?.reuseReason || null,
            reusedFromDurationMs: typeof ent?.reusedFromDurationMs === "number" && Number.isFinite(ent.reusedFromDurationMs) ? ent.reusedFromDurationMs : null,
          }));
        for (let i = 0; i < resList.length; i++) {
          const r = resList[i];
          const row = baseEntries[i] || {
            index: i,
            kind: r?.kind || "gate",
            command: r?.command || "",
            status: "WAITING",
            durationMs: null,
            note: "",
            infra: false,
            infraReason: null,
            reuseStatus: null,
            reuseReason: null,
            reusedFromDurationMs: null,
          };
          row.kind = r?.kind || row.kind || "gate";
          row.command = r?.command || row.command;
          row.status = r?.ok === true ? "PASSED" : "FAILED";
          if (typeof r?.durationMs === "number" && Number.isFinite(r.durationMs)) row.durationMs = r.durationMs;
          if (typeof r?.note === "string") row.note = r.note;
          if (r?.reuseStatus) row.reuseStatus = r.reuseStatus;
          if (r?.reuseReason) row.reuseReason = r.reuseReason;
          if (typeof r?.reusedFromDurationMs === "number" && Number.isFinite(r.reusedFromDurationMs)) row.reusedFromDurationMs = r.reusedFromDurationMs;
          row.infra = r?.infra === true;
          row.infraReason = r?.infraReason || null;
          baseEntries[i] = row;
        }
        const passedCount = Number.isInteger(e.passedCount) ? e.passedCount : baseEntries.filter((r) => r.status === "PASSED").length;
        const failedCount = Number.isInteger(e.failedCount) ? e.failedCount : baseEntries.filter((r) => r.status === "FAILED").length;
        const infraCount = Number.isInteger(e.infraCount) ? e.infraCount : baseEntries.filter((r) => r.infra === true).length;
        latest = {
          status: e.accepted === true ? "accepted" : (e.ok === true ? "passed" : "failed"),
          startedAt: latest?.startedAt ?? e.at ?? null,
          finishedAt: e.at ?? null,
          durationMs: typeof e.durationMs === "number" && Number.isFinite(e.durationMs) ? e.durationMs : null,
          entries: baseEntries,
          reuseMode: latest?.reuseMode ?? e.reuseSummary?.mode ?? null,
          reuseReason: latest?.reuseReason ?? e.reuseSummary?.reason ?? null,
          reuseSummary: e.reuseSummary && typeof e.reuseSummary === "object" ? e.reuseSummary : null,
          passedCount,
          failedCount,
          infraCount,
          hasInfraFailure: e.hasInfraFailure === true || infraCount > 0,
          failureSummary: Array.isArray(e.failureSummary) ? e.failureSummary : [],
          fixPromptPath: typeof e.fixPromptPath === "string" && e.fixPromptPath.trim() ? e.fixPromptPath.trim() : null,
        };
      }
    }
  }

  if (!latest && state?.baselineCheck && typeof state.baselineCheck === "object") {
    const bc = state.baselineCheck;
    if (bc.skipped === true || bc.status === "skipped") {
      latest = {
        status: "skipped",
        skipReason: typeof bc.reason === "string" ? bc.reason : null,
        startedAt: bc.checkedAt ?? null,
        finishedAt: bc.checkedAt ?? null,
        durationMs: 0,
        entries: [],
        passedCount: 0,
        failedCount: 0,
        infraCount: 0,
        hasInfraFailure: false,
        failureSummary: [],
      };
    } else if (bc.status === "passed" || bc.status === "failed" || bc.status === "accepted") {
      const entries = (Array.isArray(bc.results) ? bc.results : []).map((r, idx) => ({
        index: idx,
        kind: r?.kind || "gate",
        command: r?.command || "",
        status: r?.ok === true ? "PASSED" : "FAILED",
        durationMs: typeof r?.durationMs === "number" && Number.isFinite(r.durationMs) ? r.durationMs : null,
        note: typeof r?.note === "string" ? r.note : "",
        infra: r?.infra === true,
        infraReason: r?.infraReason || null,
        reuseStatus: r?.reuseStatus || null,
        reuseReason: r?.reuseReason || null,
        reusedFromDurationMs: typeof r?.reusedFromDurationMs === "number" && Number.isFinite(r.reusedFromDurationMs) ? r.reusedFromDurationMs : null,
      }));
      const passedCount = Number.isInteger(bc.passedCount) ? bc.passedCount : entries.filter((r) => r.status === "PASSED").length;
      const failedCount = Number.isInteger(bc.failedCount) ? bc.failedCount : entries.filter((r) => r.status === "FAILED").length;
      const infraCount = Number.isInteger(bc.infraCount) ? bc.infraCount : entries.filter((r) => r.infra === true).length;
      latest = {
        status: bc.status,
        startedAt: bc.checkedAt ?? null,
        finishedAt: bc.checkedAt ?? null,
        durationMs: entries.reduce((sum, r) => sum + (r.durationMs || 0), 0),
        entries,
        reuseMode: bc.reuseSummary?.mode ?? null,
        reuseReason: bc.reuseSummary?.reason ?? null,
        reuseSummary: bc.reuseSummary && typeof bc.reuseSummary === "object" ? bc.reuseSummary : null,
        passedCount,
        failedCount,
        infraCount,
        hasInfraFailure: bc.hasInfraFailure === true || infraCount > 0,
        failureSummary: Array.isArray(bc.failureSummary) ? bc.failureSummary : [],
        fixPromptPath: typeof bc.fixPromptPath === "string" && bc.fixPromptPath.trim() ? bc.fixPromptPath.trim() : null,
      };
    }
  }

  if (!latest) return null;
  if (!latest.fixPromptPath && typeof state?.baselineCheck?.fixPromptPath === "string" && state.baselineCheck.fixPromptPath.trim()) {
    latest.fixPromptPath = state.baselineCheck.fixPromptPath.trim();
  }
  if (state?.baselineCheck?.status === "accepted" && latest.status === "failed") {
    latest.status = "accepted";
  }
  if (state?.baselineCheck && typeof state.baselineCheck === "object") {
    if (Array.isArray(state.baselineCheck.accepted)) latest.accepted = state.baselineCheck.accepted;
    if (Array.isArray(state.baselineCheck.acceptedTests)) latest.acceptedTests = state.baselineCheck.acceptedTests;
    if (Array.isArray(state.baselineCheck.resolved)) latest.resolved = state.baselineCheck.resolved;
    if (Array.isArray(state.baselineCheck.resolvedTests)) latest.resolvedTests = state.baselineCheck.resolvedTests;
  }
  const doneCount = latest.entries.filter((r) => r.status === "PASSED" || r.status === "FAILED").length;
  const totalCount = latest.entries.length;
  return {
    ...latest,
    doneCount,
    totalCount,
  };
}

export function buildPrecheckEntries(events, { indices = null } = {}) {
  const list = [];
  let open = null;
  const list0 = Array.isArray(events) ? events : [];
  for (let i = 0; i < list0.length; i++) {
    const e = list0[i];
    if (!e) continue;
    const srcIdx = indices ? indices[i] : (Number.isInteger(e._sourceIndex) ? e._sourceIndex : i);
    if (e.type === "precheck_start") {
      const commands = Array.isArray(e.commands)
        ? e.commands.filter((c) => typeof c === "string" && c.trim())
        : (typeof e.command === "string" && e.command.trim() ? [e.command.trim()] : []);
      open = {
        kind: "precheck",
        phase: e.phase ?? null,
        status: "running",
        ok: null,
        commands,
        command: e.command ?? commands[0] ?? null,
        durationMs: null,
        files: [],
        dispatch: null,
        at: e.at ?? null,
        resultAt: null,
        pid: e.pid ?? null,
        startIndex: srcIdx,
        resultIndex: null,
      };
      list.push(open);
    } else if (e.type === "precheck") {
      if (open) {
        open.status = "completed";
        open.ok = e.ok !== false;
        if (e.command != null) open.command = e.command;
        if (e.durationMs != null) open.durationMs = e.durationMs;
        if (Array.isArray(e.files)) open.files = e.files;
        open.resultAt = e.at ?? null;
        open.resultIndex = srcIdx;
        open = null;
      } else {
        list.push({
          kind: "precheck",
          phase: e.phase ?? null,
          status: "completed",
          ok: e.ok !== false,
          commands: e.command ? [e.command] : [],
          command: e.command ?? null,
          durationMs: e.durationMs ?? null,
          files: Array.isArray(e.files) ? e.files : [],
          dispatch: null,
          at: e.at ?? null,
          resultAt: e.at ?? null,
          pid: null,
          startIndex: srcIdx,
          resultIndex: srcIdx,
        });
      }
    } else if (e.type === "precheck_dispatch") {
      for (let j = list.length - 1; j >= 0; j--) {
        const cand = list[j];
        if (
          cand.status === "completed"
          && cand.ok === false
          && !cand.dispatch
          && (e.phase == null || cand.phase == null || cand.phase === e.phase)
        ) {
          cand.dispatch = {
            perFile: Array.isArray(e.perFile) ? e.perFile : [],
            wholePhasePass: e.wholePhasePass === true,
            at: e.at ?? null,
          };
          break;
        }
      }
    }
  }
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (p.status !== "running") continue;
    const hasLaterSamePhase = list.some((other, j) => j > i && other.phase === p.phase);
    if (hasLaterSamePhase) p.status = "interrupted";
  }
  return list;
}

function extractRecheckCount(e, keys) {
  if (!e || typeof e !== "object") return null;
  for (const key of keys) {
    const val = e[key];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) return Math.floor(val);
    if (Array.isArray(val)) return val.length;
  }
  return null;
}

function formatQuickRecheckLogPath(logFile) {
  if (typeof logFile !== "string") return null;
  const trimmed = logFile.trim();
  if (!trimmed) return null;
  const norm = trimmed.replace(/\\/g, "/");
  const idx = norm.indexOf("/.autopilot/");
  if (idx >= 0) return norm.slice(idx + 1);
  return norm;
}

export function buildQuickRecheckEntries(events, { indices = null } = {}) {
  const list = [];
  let open = null;
  const list0 = Array.isArray(events) ? events : [];
  for (let i = 0; i < list0.length; i++) {
    const e = list0[i];
    if (!e) continue;
    const srcIdx = indices ? indices[i] : (Number.isInteger(e._sourceIndex) ? e._sourceIndex : i);
    if (e.type === "gate_quick_recheck_start") {
      const commands = Array.isArray(e.commands)
        ? e.commands.filter((c) => typeof c === "string" && c.trim())
        : (typeof e.command === "string" && e.command.trim() ? [e.command.trim()] : []);
      open = {
        kind: "quick_recheck",
        phase: e.phase ?? null,
        status: "running",
        ok: null,
        skipped: false,
        reason: null,
        commands,
        command: e.command ?? commands[0] ?? null,
        failedCommands: [],
        selectedFileCount: extractRecheckCount(e, ["selectedFileCount", "selectedFiles", "fileCount", "files"]),
        failedFileCount: null,
        passedFileCount: null,
        logFile: formatQuickRecheckLogPath(e.logFile ?? e.log ?? e.logPath ?? null),
        durationMs: null,
        at: e.at ?? null,
        resultAt: null,
        pid: e.pid ?? null,
        startIndex: srcIdx,
        resultIndex: null,
        attempt: null,
      };
      list.push(open);
    } else if (e.type === "gate_quick_recheck") {
      const commands = Array.isArray(e.commands)
        ? e.commands.filter((c) => typeof c === "string" && c.trim())
        : (typeof e.command === "string" && e.command.trim() ? [e.command.trim()] : []);
      const failedCommands = Array.isArray(e.failedCommands)
        ? e.failedCommands.filter((c) => typeof c === "string" && c.trim())
        : [];
      const selectedFileCount = extractRecheckCount(e, ["selectedFileCount", "selectedFiles", "fileCount", "files"]);
      const failedFileCount = extractRecheckCount(e, ["failedFileCount", "failedFiles"]);
      const passedFileCount = extractRecheckCount(e, ["passedFileCount", "passedFiles"]);
      const logFile = formatQuickRecheckLogPath(e.logFile ?? e.log ?? e.logPath ?? null);
      const durationMs = (e.durationMs != null && Number.isFinite(Number(e.durationMs))) ? Number(e.durationMs) : null;
      const skipped = e.skipped === true;
      const reason = typeof e.reason === "string" && e.reason.trim() ? e.reason.trim() : null;
      if (open && (e.phase == null || open.phase == null || e.phase === open.phase)) {
        open.status = "completed";
        open.skipped = skipped;
        open.ok = skipped ? null : (e.ok === true);
        if (reason) open.reason = reason;
        if (commands.length) {
          open.commands = commands;
          if (!open.command) open.command = commands[0];
        }
        if (failedCommands.length) open.failedCommands = failedCommands;
        if (selectedFileCount != null) open.selectedFileCount = selectedFileCount;
        if (failedFileCount != null) open.failedFileCount = failedFileCount;
        if (passedFileCount != null) open.passedFileCount = passedFileCount;
        if (logFile) open.logFile = logFile;
        if (durationMs != null) open.durationMs = durationMs;
        open.resultAt = e.at ?? null;
        open.resultIndex = srcIdx;
        open = null;
      } else {
        open = null;
        list.push({
          kind: "quick_recheck",
          phase: e.phase ?? null,
          status: "completed",
          ok: skipped ? null : (e.ok === true),
          skipped,
          reason,
          commands,
          command: e.command ?? commands[0] ?? null,
          failedCommands,
          selectedFileCount,
          failedFileCount,
          passedFileCount,
          logFile,
          durationMs,
          at: e.at ?? null,
          resultAt: e.at ?? null,
          pid: null,
          startIndex: srcIdx,
          resultIndex: srcIdx,
          attempt: null,
        });
      }
    }
  }
  for (let i = 0; i < list.length; i++) {
    const q = list[i];
    if (q.status !== "running") continue;
    const hasLaterSamePhase = list.some((other, j) => j > i && other.phase === q.phase);
    if (hasLaterSamePhase) q.status = "interrupted";
  }
  return list;
}

export function quickRecheckStatusText(recheck) {
  if (!recheck) return "-";
  if (recheck.status === "running") return "RUNNING";
  if (recheck.status === "interrupted") return "INTERRUPTED";
  if (recheck.status === "completed") {
    if (recheck.skipped === true) return "SKIPPED";
    return recheck.ok === true ? "PASS" : "FAIL";
  }
  return "-";
}

// Backlog #5: `browser_status` events carry the verifier-browser readiness text
// (already formatted by browser-status.mjs). Newest last; pure.
export function buildBrowserStatusEntries(events) {
  const out = [];
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || e.type !== "browser_status" || typeof e.line !== "string" || !e.line) continue;
    out.push({ at: e.at ?? null, state: e.state ?? null, line: e.line, fix: typeof e.fix === "string" && e.fix ? e.fix : null, reason: e.reason ?? null });
  }
  return out;
}

// The `⚠ no browser check (<reason>)` NOTE tag for a verifier run: the latest
// status recorded at or before the run started (else the latest overall).
export function browserCheckNoteTag(run, model) {
  const list = Array.isArray(model?.browserStatuses) ? model.browserStatuses : [];
  if (!list.length || roleOf(run) !== "verifier") return null;
  const started = Date.parse(run?.started_at ?? run?.startedAt);
  let pick = list[list.length - 1];
  if (Number.isFinite(started)) {
    const before = list.filter((b) => Date.parse(b.at) <= started);
    if (before.length) pick = before[before.length - 1];
  }
  if (!pick || pick.state === "ok") return null;
  return `\u26a0 no browser check (${pick.reason || "browser unavailable"})`;
}

export function buildVerifierSkippedEntries(events, { indices = null } = {}) {
  const list = [];
  const list0 = Array.isArray(events) ? events : [];
  for (let i = 0; i < list0.length; i++) {
    const e = list0[i];
    if (!e || e.type !== "verifier_skipped") continue;
    list.push({
      kind: "verifier_skipped",
      phase: e.phase ?? null,
      files: Number.isFinite(Number(e.files)) ? Number(e.files) : 0,
      reason: typeof e.reason === "string" ? e.reason : null,
      verifierRunId: typeof e.verifierRunId === "string" && e.verifierRunId ? e.verifierRunId : null,
      at: e.at ?? null,
      eventIndex: indices ? indices[i] : (Number.isInteger(e._sourceIndex) ? e._sourceIndex : i),
    });
  }
  return list;
}

export function gateStatusText(gate) {
  if (!gate) return "-";
  if (gate.status === "running") return "RUNNING";
  if (gate.status === "interrupted") return "INTERRUPTED";
  if (gate.status === "completed") {
    if (gate.ok !== false) return "PASS";
    return isGatePassing(gate) ? "PASS" : "FAIL";
  }
  return "-";
}

const WATCH_EVENT_PROGRESS_KINDS = { prep: "PREP", prep_start: "PREP", start: "START", warn: "WARN" };

function fieldMapOf(text) {
  const map = {};
  for (const part of String(text ?? "").split("|")) {
    const i = part.indexOf("=");
    if (i > 0) map[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return map;
}

function unescapeJsonText(value) {
  let v = String(value ?? "");
  if (/(?<!\\)\\(?:\\\\)*$/.test(v)) v = v.slice(0, -1);
  try {
    return JSON.parse(`"${v}"`);
  } catch {
    return v
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\")
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\'/g, "'");
  }
}

function stripCodexBash(cmd) {
  let s = String(cmd ?? "").trim();
  const bashMatch = s.match(/^\/bin\/(?:ba)?sh\s+-[a-zA-Z]*c\s+/);
  if (bashMatch) s = s.slice(bashMatch[0].length).trim();
  if (s.startsWith('\\"') && s.endsWith('\\"')) {
    s = s.slice(2, -2).trim();
  } else if (s.startsWith("\\'") && s.endsWith("\\'")) {
    s = s.slice(2, -2).trim();
  } else if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  } else if (s.startsWith('"') || s.startsWith("'")) {
    s = s.slice(1);
    if (s.endsWith('"') || s.endsWith("'")) s = s.slice(0, -1);
    s = s.trim();
  } else if (s.startsWith('\\"') || s.startsWith("\\'")) {
    s = s.slice(2);
    if (s.endsWith('\\"') || s.endsWith("\\'")) s = s.slice(0, -2);
    s = s.trim();
  }
  return s.split(/\r?\n/)[0].trim();
}

function decodeActivityRegexFallback(raw) {
  const text = String(raw ?? "");
  if (/"type"\s*:\s*"command_execution"/.test(text)) {
    const m = text.match(/"command"\s*:\s*"((?:[^"\\]|\\.)*)/);
    const cmd = m ? stripCodexBash(unescapeJsonText(m[1])) : "";
    return { kind: "command", text: cmd || "command" };
  }
  if (/"type"\s*:\s*"(?:file_change|patch)"/.test(text)) {
    const m = text.match(/"(?:path|file|file_path|filePath)"\s*:\s*"((?:[^"\\]|\\.)*)/);
    const p = m ? unescapeJsonText(m[1]).split(/\r?\n/)[0].trim() : "";
    return { kind: "edit", text: p || "edit" };
  }
  if (/"type"\s*:\s*"tool_use"/.test(text)) {
    const tm = text.match(/"(?:name|tool)"\s*:\s*"((?:[^"\\]|\\.)+)"/);
    const dm = text.match(/"(?:command|file_path|filePath|pattern|path|description)"\s*:\s*"((?:[^"\\]|\\.)*)/);
    const kind = tm ? unescapeJsonText(tm[1]).toLowerCase() : "tool";
    const detail = dm ? unescapeJsonText(dm[1]).split(/\r?\n/)[0].trim() : "";
    return { kind, text: detail || kind };
  }
  if (/"tool"\s*:\s*"((?:[^"\\]|\\.)+)"/.test(text)) {
    const tm = text.match(/"tool"\s*:\s*"((?:[^"\\]|\\.)+)"/);
    const dm = text.match(/"(?:command|filePath|file_path|path|description)"\s*:\s*"((?:[^"\\]|\\.)*)/);
    const kind = tm ? unescapeJsonText(tm[1]).toLowerCase() : "tool";
    const detail = dm ? unescapeJsonText(dm[1]).split(/\r?\n/)[0].trim() : "";
    return { kind, text: detail || kind };
  }
  if (/"type"\s*:\s*"(?:agent_message|reasoning|step_start|step-start|thread\.started|turn\.started)"/.test(text)) {
    return null;
  }
  if (/"type"\s*:\s*"error"/.test(text)) {
    const m = text.match(/"(?:message|error)"\s*:\s*"((?:[^"\\]|\\.)*)/);
    const msg = m ? unescapeJsonText(m[1]) : "error";
    return { kind: "WARN", text: msg.startsWith("⚠") ? msg : `⚠ ${msg}` };
  }
  return null;
}

function stringifyActivityError(value) {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    if (typeof value.message === "string" && value.message.trim()) return value.message;
    if (typeof value.error === "string" && value.error.trim()) return value.error;
    if (typeof value.text === "string" && value.text.trim()) return value.text;
    try {
      const json = JSON.stringify(value);
      if (json && json !== "{}") return json;
    } catch {
      // fall through
    }
  }
  return value == null ? "" : String(value);
}

// Decode one `progress.log` ACTIVITY JSON snippet: a tool call becomes its
// `<tool> <first arg line>`, a genuine provider error becomes WARN, and every
// streaming-noise part (step_start/text/reasoning/…) is dropped (rule 6).
export function decodeActivityJson(raw) {
  // opencode stderr `message=loop … step=N`: a heartbeat that proves the run is
  // alive even when every sampled chunk is streaming noise (backlog #6b).
  const loop = String(raw ?? "").match(/message="?loop"?\b[\s\S]*?\bstep=(\d+)/);
  if (loop) return { kind: "STEP", text: `step ${loop[1]}` };
  const trouble = providerTroubleLabel(raw);
  let obj = null;
  try {
    obj = JSON.parse(raw);
  } catch {
    const fallback = decodeActivityRegexFallback(raw);
    if (fallback) return fallback;
    return trouble ? { kind: "WARN", text: `⚠ ${trouble}` } : null;
  }
  if (!obj || typeof obj !== "object") {
    return trouble ? { kind: "WARN", text: `⚠ ${trouble}` } : null;
  }

  // opencode: {part:{type:"tool",...}}
  const part = obj.part && typeof obj.part === "object" ? obj.part : null;
  if (part) {
    if (part.type === "tool" && part.tool) {
      const input = part.state?.input || {};
      const detail = input.command || input.filePath || input.description || "";
      return { kind: String(part.tool).toLowerCase(), text: detail ? String(detail).split("\n")[0] : String(part.tool) };
    }
    if (trouble) return { kind: "WARN", text: `⚠ ${trouble}` };
    return null;
  }

  // Codex: item.started / item.completed / error
  const topType = String(obj.type || "");
  const item = obj.item && typeof obj.item === "object" ? obj.item : null;
  const itemType = String(item?.type || "");

  if (topType === "error" || itemType === "error") {
    const candidates = [item?.message, item?.error, item?.text, obj.message, obj.error];
    let msg = "";
    for (const c of candidates) {
      const s = stringifyActivityError(c).trim();
      if (s) {
        msg = s;
        break;
      }
    }
    if (!msg) msg = "error";
    return { kind: "WARN", text: msg.startsWith("⚠") ? msg : `⚠ ${msg}` };
  }
  if (itemType === "command_execution") {
    const cmd = stripCodexBash(item.command);
    return { kind: "command", text: cmd || "command" };
  }
  if (itemType === "file_change" || itemType === "patch") {
    const paths = Array.isArray(item.changes)
      ? item.changes.map((c) => c?.path || c?.file || c?.file_path).filter(Boolean).join(" ")
      : (item.path || item.file || item.file_path || item.filePath || "");
    const firstLine = String(paths || "").split("\n")[0].trim();
    return { kind: "edit", text: firstLine || "edit" };
  }
  if (itemType === "agent_message" || itemType === "reasoning" || topType === "agent_message" || topType === "reasoning") {
    return null;
  }

  // Claude stream-json: {"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":…}}]}}
  const blocks = [];
  if (Array.isArray(obj.message?.content)) blocks.push(...obj.message.content);
  if (Array.isArray(obj.content)) blocks.push(...obj.content);
  if (obj.content_block && typeof obj.content_block === "object") blocks.push(obj.content_block);
  for (const block of blocks) {
    if (block && typeof block === "object" && (block.type === "tool_use" || block.type === "tool")) {
      const tool = String(block.name || block.tool || "").toLowerCase();
      const input = (block.input && typeof block.input === "object") ? block.input : {};
      const detail = input.command || input.file_path || input.filePath || input.pattern || input.path || input.description || "";
      return { kind: tool || "tool", text: detail ? String(detail).split("\n")[0] : (tool || "tool") };
    }
  }
  if (topType === "assistant" || topType === "thinking") {
    return null;
  }

  if (topType === "thread.started" || topType === "turn.started" || topType === "step_start" || topType === "step_finish") {
    return null;
  }

  if (trouble) return { kind: "WARN", text: `⚠ ${trouble}` };
  return null;
}

export function decodeProgressEntry(raw) {
  try {
    if (raw && typeof raw === "object") {
      if (typeof raw.kind === "string" && typeof raw.text === "string") return { at: raw.at ?? null, kind: raw.kind.toUpperCase(), text: raw.text };
      if (typeof raw.line === "string") raw = raw.line;
      else return null;
    }
    if (typeof raw !== "string") return null;
    const line = raw.trim();
    if (!line) return null;
    const ts = line.match(/^(\S+)\s\s?(.*)$/);
    const at = ts ? ts[1] : null;
    const rest = ts ? ts[2] : line;
    if (/^START \|/.test(rest)) {
      const f = fieldMapOf(rest.slice(rest.indexOf("|") + 1));
      const reasonSuffix = f.REASON ? ` · ${f.REASON}` : "";
      return { at, kind: "START", text: `role=${f.ROLE ?? "-"} · phase=${f.PHASE ?? "-"} · TASK=${stripTaskRoleSuffix(f.TASK) ?? "-"} · attempt=${f.ATTEMPT ?? "-"} · pid=${f.PID ?? "-"}${reasonSuffix}` };
    }
    if (/^FINISHED \|/.test(rest)) return { at, kind: "FINISHED", text: "run finished" };
    if (/^INTERRUPTED \|/.test(rest)) {
      const f = fieldMapOf(rest.slice(rest.indexOf("|") + 1));
      return { at, kind: "INTERRUPTED", text: f.REASON || f.STATUS || "interrupted" };
    }
    if (/^ACTIVITY \|/.test(rest)) {
      const m = rest.match(/LAST=([\s\S]*)$/);
      if (!m) return null;
      const decoded = decodeActivityJson(m[1]);
      return decoded ? { at, kind: decoded.kind, text: decoded.text } : null;
    }
    // A relay-written per-action line (backlog #6a): `ACTION | TOOL=<tool> |
    // <command or file>`. The detail is written last so a command containing `|`
    // survives; it is already single-line-sanitized by the relay.
    if (/^ACTION \|/.test(rest)) {
      const m = rest.match(/^ACTION \| TOOL=(\S+)(?:\s*\|\s*([\s\S]*))?$/);
      if (!m) return null;
      const kind = m[1].toLowerCase();
      const text = String(m[2] ?? "").split("\n")[0].trim();
      return { at, kind, text: text || m[1] };
    }
    if (/^PREPARE \|/.test(rest)) {
      const text = rest.replace(/^PREPARE \|\s*/, "").trim();
      return { at, kind: "PREP", text: text || "preparing" };
    }
    const prep = rest.match(/^PREP\b\s*(.*)$/);
    if (prep) return { at, kind: "PREP", text: prep[1] || "pre-run snapshot started" };
    const warn = rest.match(/^WARN\b\s*(.*)$/);
    if (warn) return { at, kind: "WARN", text: warn[1] || "provider trouble" };
    return null;
  } catch {
    return null;
  }
}

// The LIVE PROGRESS feed (watcher.md rule 6): decoded `progress.log` lines plus
// the per-mission watch-events (PREP/START/WARN, gate lines). Noise and raw
// JSON never survive; the newest `limit` (default 10) entries are returned.
export function decodeLiveProgress({ events = [], progress = [], gateCommand = null, limit = 10 } = {}) {
  const progressItems = [];
  const eventItems = [];
  let seq = 0;
  let activeOut = progressItems;
  const pushItem = (item) => {
    activeOut.push({ ...item, _order: seq++ });
  };
  let gateLabel = null;
  // Backlog #22: a tool call is logged twice — the relay's `ACTION` line
  // (truncated) and the `ACTIVITY` stream snippet that carries the same
  // tool_use. Keep the ACTION line, drop its ACTIVITY twin.
  const actionLines = [];
  const decodedProgress = [];
  const progressBoundaryForKind = (kind) => {
    if (kind === "START" || kind === "PREP") return "start";
    if (kind === "FINISHED" || kind === "INTERRUPTED") return "end";
    return null;
  };
  for (const raw of Array.isArray(progress) ? progress : []) {
    const entry = decodeProgressEntry(raw);
    if (!entry) continue;
    const isAction = typeof raw === "string" && /^\S+\s\s?ACTION \|/.test(raw.trim());
    const isActivity = typeof raw === "string" && /^\S+\s\s?ACTIVITY \|/.test(raw.trim());
    if (isAction) actionLines.push(entry);
    decodedProgress.push({ entry, isActivity });
  }
  const sameAction = (a, b) => {
    if (a.kind !== b.kind) return false;
    const ta = Date.parse(a.at ?? ""), tb = Date.parse(b.at ?? "");
    if (!Number.isFinite(ta) || !Number.isFinite(tb) || Math.abs(ta - tb) > 3000) return false;
    const x = String(a.text ?? "").replace(/…$/, "").trim(), y = String(b.text ?? "").replace(/…$/, "").trim();
    return x.length > 0 && y.length > 0 && (x.startsWith(y) || y.startsWith(x));
  };
  const claimed = new Set();
  for (const { entry, isActivity } of decodedProgress) {
    if (isActivity) {
      const twin = actionLines.find((a) => !claimed.has(a) && sameAction(a, entry));
      if (twin) { claimed.add(twin); continue; }
    }
    pushItem({ ...entry, _boundary: progressBoundaryForKind(entry.kind) });
  }
  const START_BOUNDARY_EVENTS = new Set([
    "start",
    "prep",
    "prep_start",
    "gate_start",
    "baseline_start",
    "precheck_start",
    "gate_quick_recheck_start",
  ]);
  const END_BOUNDARY_EVENTS = new Set([
    "finished",
    "interrupted",
    "gate_result",
    "baseline_result",
    "precheck",
    "gate_quick_recheck",
  ]);
  const eventBoundary = (type) => {
    if (START_BOUNDARY_EVENTS.has(type)) return "start";
    if (END_BOUNDARY_EVENTS.has(type)) return "end";
    return null;
  };
  activeOut = eventItems;
  for (const e of Array.isArray(events) ? events : []) {
    if (!e) continue;
    const _boundary = eventBoundary(e.type);
    if (WATCH_EVENT_PROGRESS_KINDS[e.type]) {
      const kind = WATCH_EVENT_PROGRESS_KINDS[e.type];
      const text = e.text || e.summary || e.message
        || (kind === "PREP"
          ? `role=${e.role ?? "-"} · phase=${e.phase ?? "-"} · TASK=${stripTaskRoleSuffix(e.taskRef) ?? "-"} · attempt=${e.attempt ?? "-"} · pre-run snapshot started`
          : kind === "START"
            ? `role=${e.role ?? "-"} · phase=${e.phase ?? "-"} · TASK=${stripTaskRoleSuffix(e.taskRef) ?? "-"} · attempt=${e.attempt ?? "-"} · pid=${e.pid ?? "-"}${e.reason ? ` · ${e.reason}` : ""}`
            : "provider trouble");
      pushItem({ at: e.at ?? null, kind, text, _boundary });
    } else if (e.type === "baseline_start" || e.type === "baseline_result" || e.type === "finished" || e.type === "interrupted") {
      // Hidden lifecycle boundary markers: reset WARN dedup without altering
      // visible LIVE PROGRESS rows.
      pushItem({ at: e.at ?? null, kind: e.type.toUpperCase(), text: "", _boundary, _hidden: true });
    } else if (e.type === "gate_start") {
      const fullReasonLabel = (e.fullConfirmation !== true && !e.relatedGate) ? formatFullGateReasonLabel(e.fullReason) : null;
      gateLabel = e.label || fullReasonLabel || null;
      const rawCmd = e.command || (Array.isArray(e.commands) && e.commands.length ? e.commands[0] : null) || gateCommand;
      const cmd = rawCmd ? shortenGateCommand(rawCmd) : null;
      const scripts = e.scripts ?? e.scriptCount ?? null;
      const runs = e.runs ?? e.runCount ?? e.total ?? null;
      const scope = scripts != null && runs != null ? ` · ${scripts} scripts in ${runs} runs` : "";
      const suiteLabel = gateLabel || "full test suite";
      pushItem({ at: e.at ?? null, kind: "GATE", text: `orchestrator started the ${suiteLabel}${cmd ? ` · ${cmd}` : ""}${scope}`, _boundary });
    } else if (e.type === "gate_progress") {
      const p = e.progress && typeof e.progress === "object" ? e.progress : {};
      const total = e.total ?? p.total;
      const passed = e.passed ?? p.passed;
      const failed = e.failed ?? p.failed ?? 0;
      const counts = total != null && passed != null ? `${passed}/${total} runs · ${failed} failed` : null;
      const rawFallbackCmd = e.command || gateCommand;
      const fallbackCmd = rawFallbackCmd ? shortenGateCommand(rawFallbackCmd) : null;
      const body = e.command && e.ok != null
        ? [gateCommandLines([e.command], [e])[0], counts].filter(Boolean).join(" · ")
        : counts || fallbackCmd || "progress";
      pushItem({ at: e.at ?? null, kind: "GATE", text: `${gateLabel || "full test suite"} ${body}`, _boundary });
    } else if (e.type === "gate_result") {
      const fullReasonLabel = (e.fullConfirmation !== true && !e.relatedGate) ? formatFullGateReasonLabel(e.fullReason) : null;
      const suiteLabel = e.label || fullReasonLabel || gateLabel || "full test suite";
      gateLabel = null;
      const summary = e.results?.length ? gateCommandLines(e.commands, e.results).join(" · ") : e.ok === false ? `${suiteLabel} failed` : `${suiteLabel} passed`;
      pushItem({ at: e.at ?? null, kind: "GATE", text: e.results?.length && (e.label || fullReasonLabel || suiteLabel === "final gate") ? `${suiteLabel} · ${summary}` : summary, _boundary });
    } else if (e.type === "verifier_skipped") {
      const n = Number.isFinite(Number(e.files)) ? Number(e.files) : 0;
      const reused = e.verifierRunId ? ` · reused approval ${e.verifierRunId}` : "";
      pushItem({ at: e.at ?? null, kind: "VERIFIER", text: `VERIFIER (skipped) · test-only fix after FULL CONFIRMATION FAIL (${n} files)${reused}`, _boundary });
    } else if (e.type === "gate_classification") {
      pushItem({
        at: e.at ?? null,
        kind: "GATE",
        text: formatRedGateReportLine({
          classification: e.classification,
          reason: e.reason,
          commands: e.commands,
          results: e.results,
          flakyFiles: e.flakyFiles,
          preExistingCount: e.preExistingCount,
        }),
        _boundary,
      });
    } else if (e.type === "gate_preexisting_failures") {
      const files = Array.isArray(e.files) ? e.files.join(", ") : "";
      pushItem({ at: e.at ?? null, kind: "GATE", text: `Pre-existing gate failures (${e.count ?? 0} file(s), ${e.checkCount ?? e.count ?? 0} check(s), not blocking)${files ? `: ${files}` : ""}`, _boundary });
    } else if (e.type === "fast_gate_checkpoint") {
      const phaseLabel = e.phase != null ? `Phase ${e.phase}` : null;
      const digest = typeof e.treeDigest === "string" && e.treeDigest.trim()
        ? `treeDigest=${e.treeDigest.trim().slice(0, 12)}`
        : null;
      const reason = typeof e.reason === "string" && e.reason.trim() ? e.reason.trim() : null;
      if (e.fullConfirmed === true) {
        const globs = Array.isArray(e.matchedRiskGlobs) && e.matchedRiskGlobs.length
          ? `risk=${e.matchedRiskGlobs.join(", ")}`
          : null;
        const text = [phaseLabel, "fast-gate checkpoint (FULL confirmed)", reason, globs, digest].filter(Boolean).join(" · ");
        pushItem({ at: e.at ?? null, kind: "GATE", text, _boundary });
      } else {
        const since = Number.isInteger(e.phasesSinceLastFull)
          ? `phasesSinceLastFull=${e.phasesSinceLastFull}`
          : null;
        const text = [phaseLabel, "fast-gate checkpoint (skipped FULL)", reason, since, digest].filter(Boolean).join(" · ");
        pushItem({ at: e.at ?? null, kind: "GATE", text, _boundary });
      }
    } else if (e.type === "fast_gate_final") {
      const scope = e.postFinalReview ? "post-final-review" : "mission-final";
      const reason = typeof e.reason === "string" && e.reason.trim() ? e.reason.trim() : null;
      const digest = typeof e.treeDigest === "string" && e.treeDigest.trim()
        ? `treeDigest=${e.treeDigest.trim().slice(0, 12)}`
        : null;
      let status;
      if (e.required === false) {
        status = `fast-gate ${scope} FULL skipped${reason ? ` (${reason})` : ""}`;
      } else if (e.ok === false) {
        status = `fast-gate ${scope} FULL failed`;
      } else {
        const extras = [];
        if (e.baselineExonerated) extras.push("baseline exonerated");
        if (Number.isInteger(e.repairedRounds) && e.repairedRounds > 0) {
          extras.push(`repaired in ${e.repairedRounds} round${e.repairedRounds === 1 ? "" : "s"}`);
        }
        status = `fast-gate ${scope} FULL passed${extras.length ? ` (${extras.join(", ")})` : ""}`;
      }
      const text = [status, ...(e.required !== false && reason ? [reason] : []), digest].filter(Boolean).join(" · ");
      pushItem({ at: e.at ?? null, kind: "GATE", text, _boundary });
    } else if (e.type === "fast_gate_corrupt_manifest") {
      const corruptList = Array.isArray(e.corrupt) && e.corrupt.length
        ? e.corrupt.map((c) => (c?.file ? `${c.file}${c.reason ? ` (${c.reason})` : ""}` : null)).filter(Boolean).join(", ")
        : null;
      const rawWarning = typeof e.warning === "string" && e.warning.trim() ? e.warning.trim() : null;
      const text = rawWarning
        ? (rawWarning.startsWith("⚠") ? rawWarning : `⚠ ${rawWarning}`)
        : `⚠ WARNING: Corrupt phase checkpoint manifest(s)${e.phase != null ? ` (Phase ${e.phase})` : ""}${corruptList ? `: ${corruptList}` : ""}`;
      pushItem({ at: e.at ?? null, kind: "WARN", text, _boundary });
    } else if (e.type === "precheck_start") {
      const cmd = e.command || (Array.isArray(e.commands) && e.commands.length ? e.commands.join(" && ") : null);
      pushItem({ at: e.at ?? null, kind: "PRECHECK", text: `orchestrator started precheck${cmd ? ` · ${cmd}` : ""}`, _boundary });
    } else if (e.type === "precheck") {
      if (e.ok === false) {
        const parts = ["PRECHECK fail"];
        if (e.command) parts.push(e.command);
        if (Array.isArray(e.files) && e.files.length > 0) {
          const fileCount = e.files.length;
          const errorCount = e.files.reduce((sum, f) => sum + (Number.isFinite(Number(f?.errors)) && Number(f.errors) > 0 ? Number(f.errors) : 1), 0);
          parts.push(`${fileCount} ${fileCount === 1 ? "file" : "files"}, ${errorCount} ${errorCount === 1 ? "error" : "errors"}`);
        }
        pushItem({ at: e.at ?? null, kind: "PRECHECK", text: parts.join(" · "), _precheckFail: true, _boundary });
      } else {
        const dur = formatPrecheckDuration(e.durationMs);
        pushItem({ at: e.at ?? null, kind: "PRECHECK", text: dur ? `PRECHECK pass · ${dur}` : "PRECHECK pass", _boundary });
      }
    } else if (e.type === "quota_wait") {
      const waitLine = formatQuotaWaitStatus({
        next: e.next || null,
        adapter: e.adapter || null,
        model: e.model || null,
        resumeAt: e.resumeAt || null,
        waitMs: e.waitMs,
        time: e.time || null,
        duration: e.duration || null,
      });
      if (waitLine) {
        pushItem({ at: e.at ?? null, kind: "WAIT", text: `${waitLine}${e.role ? ` · role=${e.role}` : ""}`, _boundary });
      }
    } else if (e.type === "precheck_dispatch") {
      const dispatchSummary = formatPrecheckDispatchSummary(e);
      if (dispatchSummary) {
        const prev = [...eventItems].reverse().find((item) => item._precheckFail && !item._dispatched);
        if (prev) {
          prev.text = `${prev.text} → ${dispatchSummary}`;
          prev._dispatched = true;
        } else {
          pushItem({ at: e.at ?? null, kind: "PRECHECK", text: `PRECHECK dispatch → ${dispatchSummary}`, _boundary });
        }
      }
    } else if (e.type === "gate_quick_recheck_start") {
      const sel = extractRecheckCount(e, ["selectedFileCount", "selectedFiles", "fileCount", "files"]);
      const rawCmd = e.command || (Array.isArray(e.commands) && e.commands.length ? e.commands[0] : null);
      const cmd = rawCmd ? shortenGateCommand(rawCmd) : null;
      const scope = sel != null && sel > 0 ? ` (${sel} ${sel === 1 ? "file" : "files"})` : "";
      pushItem({
        at: e.at ?? null,
        kind: "RECHECK",
        text: `orchestrator started quick re-check${scope}${cmd ? ` · ${cmd}` : ""}`,
        _boundary,
      });
    } else if (e.type === "gate_quick_recheck") {
      const sel = extractRecheckCount(e, ["selectedFileCount", "selectedFiles", "fileCount", "files"]);
      const fail = extractRecheckCount(e, ["failedFileCount", "failedFiles"]);
      const passedExplicit = extractRecheckCount(e, ["passedFileCount", "passedFiles"]);
      const dur = formatPrecheckDuration(e.durationMs);
      const logPath = formatQuickRecheckLogPath(e.logFile ?? e.log ?? e.logPath ?? null);
      if (e.skipped === true) {
        const reason = typeof e.reason === "string" && e.reason.trim() ? ` (${e.reason.trim()})` : "";
        pushItem({ at: e.at ?? null, kind: "RECHECK", text: `QUICK RE-CHECK skipped${reason}`, _boundary });
      } else if (e.ok === true) {
        const countsText = sel != null && sel > 0
          ? `${passedExplicit != null ? passedExplicit : sel}/${sel} passed`
          : null;
        const rawCmd = (Array.isArray(e.commands) && e.commands.length ? e.commands[0] : null)
          || (typeof e.command === "string" && e.command.trim() ? e.command.trim() : null);
        const cmd = !countsText && rawCmd ? shortenGateCommand(rawCmd) : null;
        const parts = ["QUICK RE-CHECK pass", countsText, cmd, dur, logPath ? `log: ${logPath}` : null].filter(Boolean);
        pushItem({ at: e.at ?? null, kind: "RECHECK", text: parts.join(" · "), _boundary });
      } else {
        let countsText = null;
        if (fail != null && fail > 0 && sel != null && sel > 0) {
          const passedCount = passedExplicit != null ? passedExplicit : Math.max(0, sel - fail);
          countsText = `${fail} failed / ${passedCount} passed (${sel} selected)`;
        } else if (fail != null && fail > 0) {
          countsText = `${fail} failed`;
        } else if (sel != null && sel > 0) {
          countsText = `${sel} selected`;
        }
        const rawCmd = (Array.isArray(e.failedCommands) && e.failedCommands.length ? e.failedCommands[0] : null)
          || (Array.isArray(e.commands) && e.commands.length ? e.commands[0] : null)
          || (typeof e.command === "string" && e.command.trim() ? e.command.trim() : null);
        const cmd = !countsText && rawCmd ? shortenGateCommand(rawCmd) : null;
        const parts = ["QUICK RE-CHECK fail", countsText, cmd, dur, "returned to implementer", logPath ? `log: ${logPath}` : null].filter(Boolean);
        pushItem({ at: e.at ?? null, kind: "RECHECK", text: parts.join(" · "), _boundary });
      }
    }
  }
  // Sort each source independently by (timestamp, _order) so same-source
  // append order is never reordered at equal timestamps (e.g. two same-second
  // baseline_start -> warn -> baseline_result sequences in events), then merge
  // with cross-source boundary tie-breaking:
  // start boundary before non-start; non-end before end boundary; else progress first.
  const compareWithinSource = (a, b) => {
    const dt = (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0);
    if (dt !== 0) return dt;
    return a._order - b._order;
  };
  progressItems.sort(compareWithinSource);
  eventItems.sort(compareWithinSource);
  const hasStartAt = (arr, fromIdx, ts) => {
    for (let i = fromIdx; i < arr.length; i += 1) {
      const item = arr[i];
      if ((Date.parse(item.at) || 0) !== ts) break;
      if (item._boundary === "start") return true;
    }
    return false;
  };
  const out = [];
  let pi = 0;
  let ei = 0;
  while (pi < progressItems.length && ei < eventItems.length) {
    const pItem = progressItems[pi];
    const eItem = eventItems[ei];
    const tp = Date.parse(pItem.at) || 0;
    const te = Date.parse(eItem.at) || 0;
    if (tp < te) {
      out.push(pItem);
      pi += 1;
    } else if (te < tp) {
      out.push(eItem);
      ei += 1;
    } else if (hasStartAt(eventItems, ei, te) && !hasStartAt(progressItems, pi, tp)) {
      out.push(eItem);
      ei += 1;
    } else if (hasStartAt(progressItems, pi, tp) && !hasStartAt(eventItems, ei, te)) {
      out.push(pItem);
      pi += 1;
    } else if (eItem._boundary === "start" && pItem._boundary !== "start") {
      out.push(eItem);
      ei += 1;
    } else if (pItem._boundary === "start" && eItem._boundary !== "start") {
      out.push(pItem);
      pi += 1;
    } else if (eItem._boundary === "end" && pItem._boundary !== "end") {
      out.push(pItem);
      pi += 1;
    } else if (pItem._boundary === "end" && eItem._boundary !== "end") {
      out.push(eItem);
      ei += 1;
    } else {
      out.push(pItem);
      pi += 1;
    }
  }
  while (pi < progressItems.length) out.push(progressItems[pi++]);
  while (ei < eventItems.length) out.push(eventItems[ei++]);
  // Item #8: collapse repeated identical WARN entries within the same run
  // before slicing to the tail limit so repeated warnings do not crowd out
  // real tool actions. Track lifecycle boundaries from source event types
  // (never coarse rendered kind) so mid-run progress events do not split a
  // run and baseline_start/baseline_result do separate baseline runs.
  let seenWarns = new Map();
  const deduped = [];
  for (const item of out) {
    if (item._boundary === "start" || item._boundary === "end") {
      seenWarns = new Map();
      if (!item._hidden) deduped.push(item);
      continue;
    }
    if (item._hidden) continue;
    if (item.kind === "WARN") {
      const key = item.text;
      const existing = seenWarns.get(key);
      if (existing) {
        const idx = deduped.indexOf(existing.entry);
        if (idx >= 0) deduped.splice(idx, 1);
        existing.count += 1;
        existing.entry.at = item.at ?? existing.entry.at;
        existing.entry.text = `${key} (×${existing.count})`;
        deduped.push(existing.entry);
      } else {
        const entry = { at: item.at, kind: item.kind, text: item.text };
        seenWarns.set(key, { entry, count: 1 });
        deduped.push(entry);
      }
      continue;
    }
    deduped.push(item);
  }
  return deduped.slice(-limit).map(({ at, kind, text }) => ({ at, kind, text }));
}

function formatPrecheckDuration(ms) {
  if (ms == null) return null;
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return null;
  if (v < 1000) return `${Math.round(v)}ms`;
  const totalSec = v / 1000;
  if (totalSec < 60) {
    return `${totalSec.toFixed(totalSec < 10 ? 1 : 0).replace(/\.0$/, "")}s`;
  }
  const sec = Math.round(totalSec);
  return `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, "0")}s`;
}

function formatPrecheckDispatchSummary(e) {
  const perFile = Array.isArray(e?.perFile) ? e.perFile : [];
  const byTask = new Map();
  const unlinkedFiles = [];
  let hasUnlinked = false;
  for (const item of perFile) {
    if (!item || typeof item !== "object") continue;
    const fileStr = typeof item.file === "string" && item.file.trim() ? item.file.trim() : null;
    if (item.kind === "task" && Array.isArray(item.taskIds) && item.taskIds.length > 0) {
      const taskKey = item.taskIds.join(", ");
      if (!byTask.has(taskKey)) byTask.set(taskKey, []);
      if (fileStr) {
        const base = path.posix.basename(fileStr.replace(/\\/g, "/"));
        if (!byTask.get(taskKey).includes(base)) byTask.get(taskKey).push(base);
      }
    } else {
      hasUnlinked = true;
      if (fileStr && !unlinkedFiles.includes(fileStr)) unlinkedFiles.push(fileStr);
    }
  }
  const clauses = [];
  for (const [taskKey, files] of byTask.entries()) {
    clauses.push(`re-run ${taskKey}${files.length ? ` (${files.join(", ")})` : ""}`);
  }
  if (hasUnlinked || (e?.wholePhasePass === true && clauses.length === 0)) {
    const shown = unlinkedFiles.map((f) => {
      const norm = f.replace(/\\/g, "/");
      const segs = norm.split("/").filter(Boolean);
      return segs.length > 3 ? path.posix.basename(norm) : norm;
    });
    clauses.push(`unlinked → 1 whole-phase run${shown.length ? ` (${shown.join(", ")})` : ""}`);
  }
  return clauses.join("; ");
}

function readGateResumeSidecar(gateLogFile, gateResume) {
  if (gateResume && typeof gateResume === "object") {
    const skipped = Number(gateResume.skipped);
    const total = Number(gateResume.total);
    if (Number.isFinite(skipped) && skipped > 0 && Number.isFinite(total) && total >= skipped) {
      return { resumedSkipped: skipped, resumedTotal: total };
    }
  }
  if (typeof gateLogFile === "string" && gateLogFile) {
    try {
      const raw = JSON.parse(fs.readFileSync(`${gateLogFile}.resume.json`, "utf8"));
      const skipped = Number(raw?.skipped);
      const total = Number(raw?.total);
      if (Number.isFinite(skipped) && skipped > 0 && Number.isFinite(total) && total >= skipped) {
        return { resumedSkipped: skipped, resumedTotal: total };
      }
    } catch {}
  }
  return null;
}

function runningGateCommand(openGate, fallbackCommand = null) {
  if (!openGate || typeof openGate !== "object") return fallbackCommand || null;
  const cmds = Array.isArray(openGate.commands) ? openGate.commands.filter((c) => typeof c === "string" && c.trim()) : [];
  if (cmds.length > 0) {
    const doneCounts = new Map();
    for (const r of Array.isArray(openGate.results) ? openGate.results : []) {
      if (typeof r?.command === "string" && r.command.trim()) {
        doneCounts.set(r.command, (doneCounts.get(r.command) || 0) + 1);
      }
    }
    for (const cmd of cmds) {
      const remaining = doneCounts.get(cmd) || 0;
      if (remaining > 0) {
        doneCounts.set(cmd, remaining - 1);
      } else {
        return cmd;
      }
    }
    return cmds[cmds.length - 1];
  }
  return openGate.command || fallbackCommand || null;
}

// The single live CURRENT RUN (watcher.md): the open orchestrator gate wins
// while it runs, else the newest run recorded `running`. Nothing is current
// once the mission is finished/cancelled/escalated or stopped.
export function detectCurrent({ runs = [], gates = [], prechecks = [], quickRechecks = [], baselineCheck = null, status = "RUNNING", gateLog = null, gateLogFile = null, gateResume = null, expectedTotal = null, expectedLabel = null, gateCommand = null, isAlive, ownerAlive } = {}) {
  const resolvedOwnerAlive = ownerAlive !== undefined
    ? ownerAlive
    : (Array.isArray(runs) ? runs.find((r) => typeof r?.ownerAlive === "boolean")?.ownerAlive : undefined);
  const probeAlive = (pid) => (resolvedOwnerAlive !== true && pid != null && typeof isAlive === "function" ? isAlive(pid) === true : undefined);
  if (status !== "RUNNING") return null;
  const baselineEntry = baselineCheck?.status === "running"
    ? baselineCheck.entries?.find((entry) => entry?.status === "RUNNING") : null;
  if (baselineEntry) {
    let baselineLog = null;
    if (baselineEntry.logFile) {
      let fd;
      try {
        fd = fs.openSync(baselineEntry.logFile, "r");
        const size = fs.fstatSync(fd).size;
        const length = Math.min(size, 4 * 1024 * 1024);
        const buffer = Buffer.alloc(length);
        fs.readSync(fd, buffer, 0, length, size - length);
        baselineLog = buffer.toString("utf8");
      } catch {} finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch {} } }
    }
    const gate = detectCurrent({
      gates: [{ status: "running", command: baselineEntry.command, at: baselineEntry.startedAt ?? baselineCheck.startedAt, pid: baselineCheck.pid, logFile: baselineEntry.logFile }],
      gateLog: baselineLog, gateLogFile: baselineEntry.logFile, isAlive, ownerAlive: resolvedOwnerAlive,
    });
    return { ...gate, kind: "baseline", checkNumber: baselineEntry.index + 1, checkTotal: baselineCheck.totalCount, checkKind: baselineEntry.kind };
  }
  const openPrecheck = [...(Array.isArray(prechecks) ? prechecks : [])].reverse().find((p) => p.status === "running");
  const openQuickRecheck = [...(Array.isArray(quickRechecks) ? quickRechecks : [])].reverse().find((q) => q.status === "running");
  const openGate = [...gates].reverse().find((g) => g.status === "running");
  const openOrchestrator = [
    openPrecheck ? { kind: "precheck", item: openPrecheck, ts: Date.parse(openPrecheck.at) || 0, prio: 2 } : null,
    openQuickRecheck ? { kind: "quick_recheck", item: openQuickRecheck, ts: Date.parse(openQuickRecheck.at) || 0, prio: 1 } : null,
    openGate ? { kind: "gate", item: openGate, ts: Date.parse(openGate.at) || 0, prio: 0 } : null,
  ].filter(Boolean).sort((a, b) => (b.ts - a.ts) || (b.prio - a.prio))[0] ?? null;
  if (openOrchestrator?.kind === "precheck") {
    return {
      kind: "precheck",
      phase: openPrecheck.phase,
      command: openPrecheck.command || (openPrecheck.commands?.[0] ?? null),
      commands: Array.isArray(openPrecheck.commands) ? openPrecheck.commands : [],
      status: "running",
      startedAt: openPrecheck.at,
      pid: openPrecheck.pid ?? null,
      pidAlive: probeAlive(openPrecheck.pid ?? null),
    };
  }
  if (openOrchestrator?.kind === "quick_recheck") {
    return {
      kind: "quick_recheck",
      phase: openQuickRecheck.phase,
      command: openQuickRecheck.command || (openQuickRecheck.commands?.[0] ?? null),
      commands: Array.isArray(openQuickRecheck.commands) ? openQuickRecheck.commands : [],
      selectedFileCount: openQuickRecheck.selectedFileCount ?? null,
      logFile: openQuickRecheck.logFile ?? null,
      status: "running",
      startedAt: openQuickRecheck.at,
      pid: openQuickRecheck.pid ?? null,
      pidAlive: probeAlive(openQuickRecheck.pid ?? null),
    };
  }
  if (openGate) {
    const isFullConfirmation = openGate.fullConfirmation === true;
    const isRelatedGate = !isFullConfirmation && Boolean(openGate.relatedGate);
    const logProgress = parseGateLogProgress(gateLog);
    let progress;
    if (logProgress) {
      progress = { ...logProgress, unit: "files" };
    } else {
      const vitestProgress = parseVitestGateLog(gateLog);
      const sidecar = readGateResumeSidecar(gateLogFile ?? openGate.logFile ?? null, gateResume);
      if (vitestProgress || sidecar) {
        const base = vitestProgress || {
          done: 0,
          passed: 0,
          failed: 0,
          skipped: 0,
          lastFile: null,
          lastMark: null,
          lastTests: null,
          passedFiles: [],
          failedFiles: [],
          failureDetails: [],
          timeoutFiles: [],
          summary: null,
        };
        const resumedSkipped = sidecar?.resumedSkipped ?? base.resumedSkipped ?? 0;
        const resumedTotal = sidecar?.resumedTotal ?? base.resumedTotal ?? null;
        let summary = base.summary;
        if (sidecar && summary?.files && !parseGateResumeMarker(gateLog)?.alreadyMerged && summary.files.total < resumedTotal) {
          summary = {
            ...summary,
            files: {
              ...summary.files,
              passed: (Number(summary.files.passed) || 0) + resumedSkipped,
              total: (Number(summary.files.total) || 0) + resumedSkipped,
            },
          };
        }
        const hasResumedTotal = resumedTotal != null && Number(resumedTotal) > 0;
        const hasLastGateTotal = !hasResumedTotal && !isRelatedGate && expectedTotal != null && Number(expectedTotal) > 0;
        progress = {
          ...base,
          summary,
          ...(resumedSkipped > 0 ? { resumedSkipped } : {}),
          ...(resumedTotal != null ? { resumedTotal } : {}),
          unit: "test files",
          expectedTotal: hasResumedTotal ? Number(resumedTotal) : (hasLastGateTotal ? expectedTotal : null),
          expectedLabel: hasResumedTotal ? null : (hasLastGateTotal ? (expectedLabel ?? null) : null),
          expectedTotalFromLastGate: hasLastGateTotal,
          expectedTotalFromResumedGate: hasResumedTotal,
        };
      } else {
        progress = { ...openGate.progress };
      }
    }
    return {
      kind: "gate",
      phase: openGate.phase,
      command: runningGateCommand(openGate, gateCommand),
      status: "running",
      startedAt: openGate.at,
      pid: openGate.pid ?? null,
      pidAlive: probeAlive(openGate.pid ?? null),
      label: openGate.label ?? null,
      relatedGate: openGate.relatedGate ?? null,
      fullConfirmation: isFullConfirmation,
      fullReason: openGate.fullReason ?? null,
      reused: openGate.reused === true,
      reusedFrom: openGate.reusedFrom ?? null,
      docsOnlySkip: openGate.docsOnlySkip ?? null,
      progress,
    };
  }
  const running = runs.filter((r) => String(r?.status || "") === "running");
  if (!running.length) return null;
  running.sort((a, b) => (new Date(b.started_at).getTime() || 0) - (new Date(a.started_at).getTime() || 0));
  const r = running[0];
  return {
    kind: "run",
    id: r.id ?? r.dirName ?? null,
    dirName: r.dirName ?? null,
    role: roleOf(r) || null,
    taskRef: runRef(r),
    phase: phaseNumberOf(r),
    attempt: attemptNumberOf(r),
    status: "running",
    model: r.displayModel ?? modelDisplay(r),
    reasoning: typeof r.reasoning === "string" && r.reasoning ? r.reasoning : null,
    variant: typeof r.variant === "string" && r.variant ? r.variant : null,
    sessionNumber: r.sessionNumber ?? null,
    session: r.sessionLabel ?? null,
    pid: r.pid ?? null,
    pidAlive: probeAlive(r.pid ?? null),
    startedAt: r.started_at ?? null,
    updatedAt: r.updated_at ?? r.updatedAt ?? null,
    snapshotBeforeAt: r.snapshotBeforeAt ?? null,
    snapshotAfterAt: r.snapshotAfterAt ?? null,
    usage: r.usage ?? null,
    note: r.note ?? null,
    lastAction: r.last_action ?? null,
  };
}

// ── Mission 094 task 1.3 — budget/state facts the PIPELINE STATE needs ──────

// The failure budgets of the pipeline, in the fixed order the report
// prints them, mapped to the `state.failureBudgets` key prefix and the
// `policy.failure_budgets` limit key (scripts/failure-contract.mjs).
// v4 layout maps: retries.implementation -> implementationFailureBudget,
// retries.precheck -> precheckFailureBudget, retries.verification -> verificationFailureBudget,
// retries.cli_errors -> adapterRetryBudget,
// retries.infrastructure -> infrastructureRetryBudget.
const BUDGET_DOMAINS = [
  ["implementation", "implementationFailureBudget", "implementation"],
  ["precheck", "precheckFailureBudget", "precheck"],
  ["verification", "verificationFailureBudget", "verification"],
  ["adapter", "adapterRetryBudget", "cli_errors"],
  ["infrastructure", "infrastructureRetryBudget", "infrastructure"],
];
const DEFAULT_BUDGET_LIMITS = {
  implementationFailureBudget: 5,
  precheckFailureBudget: 3,
  verificationFailureBudget: 5,
  adapterRetryBudget: 3,
  infrastructureRetryBudget: 3,
};

// The role whose adapter budget is live right now, from the recorded step and
// phase (the adapter is bound per role; `state.step` names the stage).
function currentRoleOf(state) {
  const step = String(state?.step || "").toLowerCase();
  const phase = String(state?.phase || "").toLowerCase();
  if (/plan_review|planreview/.test(step) || (phase === "planning" && /review/.test(step))) return "plan_reviewer";
  if (phase === "planning" || /planning/.test(step)) return "planner";
  if (/review/.test(step) || phase === "final_review") return "code_reviewer";
  if (/verif|gate/.test(step) || phase === "verifying") return "verifier";
  if (/implement|fix|task/.test(step) || /implement/.test(phase)) return "implementer";
  return null;
}

// Split a domain's spent counters into `{scope, used}` entries; a bare
// `<budgetName>` key is the mission-wide scope ("").
function budgetScopes(spent, budgetKey) {
  const out = [];
  for (const [key, value] of Object.entries(spent)) {
    if (key !== budgetKey && !key.startsWith(`${budgetKey}:`)) continue;
    out.push({ scope: key === budgetKey ? "" : key.slice(budgetKey.length + 1), used: Number(value) || 0 });
  }
  return out;
}

function sumUsed(scopes) {
  return scopes.reduce((sum, s) => sum + s.used, 0);
}

// A configured budget/allowance value: an integer >= 0, else null. Null,
// undefined, booleans and blank strings are absent (not 0), matching the
// budget resolvers.
function configuredBudgetValue(value) {
  if (value === undefined || value === null || typeof value === "boolean") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

// Sum `state.failureBudgets` entries (`<budgetName>:<scope>`) per domain and
// pair each with its `policy.failure_budgets` limit (legacy) or `layout.retries.*` (v4).
// Backlog #38: `used` is the CURRENT scope's spend (current phase for the task
// budgets, current role's adapter for the adapter budget), and `earlier` is
// everything the same domain spent in other scopes. Pure; a missing/malformed
// state or policy degrades to 0/limit-default rather than throwing.
export function buildBudgetEntries(state, policy, layout = null, { phaseName = null } = {}) {
  const spent = state && typeof state.failureBudgets === "object" && state.failureBudgets
    ? state.failureBudgets
    : {};
  const configuredLegacy = policy?.failure_budgets && typeof policy.failure_budgets === "object"
    ? policy.failure_budgets
    : {};
  const configuredLayout = layout?.retries && typeof layout.retries === "object"
    ? layout.retries
    : {};
  const phaseIndex = Number.isFinite(Number(state?.phaseIndex)) ? Number(state.phaseIndex) : null;
  const resolvedPhaseName = (typeof phaseName === "string" && phaseName.length > 0)
    ? phaseName
    : (phaseIndex != null && Array.isArray(state?.phases) && typeof state.phases[phaseIndex]?.name === "string" && state.phases[phaseIndex].name.length > 0
        ? state.phases[phaseIndex].name
        : null);
  const currentRole = currentRoleOf(state);
  return BUDGET_DOMAINS.map(([domain, legacyKey, layoutKey]) => {
    const scopes = budgetScopes(spent, legacyKey);
    const total = sumUsed(scopes);
    let used = total;
    let earlier = 0;
    if (domain === "implementation" || domain === "precheck" || domain === "verification") {
      const phaseScopes = (phaseIndex == null && !resolvedPhaseName)
        ? []
        : scopes.filter((s) => isCurrentPhaseScope(s.scope, { phaseIndex, phaseName: resolvedPhaseName }));
      let current = null;
      if (phaseScopes.length) current = phaseScopes;
      else if (scopes.length === 1 && ((phaseIndex == null && !resolvedPhaseName) || !/^task:(?:standalone|speckit):/.test(scopes[0].scope))) current = scopes;
      else if (phaseIndex == null) current = scopes.filter((s) => s.scope === "");
      if (current) {
        used = sumUsed(current);
        earlier = total - used;
      } else {
        used = 0;
        earlier = total;
      }
    } else if (domain === "adapter") {
      const roleScopes = currentRole
        ? scopes.filter((s) => s.scope.endsWith(`:${currentRole}`))
        : [];
      const pool = roleScopes.length ? roleScopes : scopes;
      if (pool.length) {
        // Several live adapter scopes: show the worst (most spent), never
        // their sum against one role's limit.
        used = pool.reduce((worst, s) => {
          if (!worst) return s;
          if (s.used !== worst.used) return s.used > worst.used ? s : worst;
          return s;
        }, null).used;
      } else {
        used = 0;
      }
      earlier = 0;
    }
    let limit = configuredLayout[layoutKey];
    if (limit === undefined || limit === null) {
      limit = configuredBudgetValue(configuredLegacy[legacyKey]) ?? DEFAULT_BUDGET_LIMITS[legacyKey];
    }
    return { domain, used, limit, earlier };
  });
}

// The mission's wall-clock start (for the `Total: … elapsed …` figure): the
// recorded planning start, else a generic start field, else the earliest run.
function missionStartedAt(state, runs) {
  const candidate = state?.planningStartedAt
    ?? state?.missionStartedAt
    ?? state?.startedAt
    ?? state?.started_at
    ?? null;
  if (candidate) return candidate;
  let earliest = null;
  for (const run of Array.isArray(runs) ? runs : []) {
    const at = run?.started_at ?? run?.startedAt ?? null;
    if (!at) continue;
    if (earliest == null || (Date.parse(at) || Infinity) < (Date.parse(earliest) || Infinity)) earliest = at;
  }
  return earliest;
}

// Backlog #10: extract model escalations from state.budgetEscalations and
// watch-events.jsonl model_escalation events.
export function extractEscalations({ state = null, events = [], phases = [] } = {}) {
  const escalations = [];
  const eventList = Array.isArray(events) ? events : [];
  const phaseDefs = Array.isArray(phases) ? phases : [];

  const resolvePhaseNumber = (scope, phaseVal) => {
    if (phaseVal != null && Number.isFinite(Number(phaseVal))) return Number(phaseVal);
    if (typeof scope === "string") {
      const m = scope.match(/phase[:-](\d+)/);
      if (m) return Number(m[1]) + 1;
      for (const p of phaseDefs) {
        if (p?.name && (scope === p.name || scope.endsWith(":" + p.name))) {
          return p.number;
        }
      }
    }
    return null;
  };

  const budgetEscalations = state?.budgetEscalations;
  const hasMatchingEvent = (scope, entry) => {
    return eventList.some((ev) => {
      if (ev?.type !== "model_escalation") return false;
      if ((ev.scope || "") !== scope) return false;
      const toMatches = !ev.to || !entry.to || matchesModel({ model: ev.to }, entry.to);
      const atMatches = !ev.at || !entry.at || entry.at === ev.at || Math.abs((Date.parse(entry.at) || 0) - (Date.parse(ev.at) || 0)) < 2000;
      return toMatches && atMatches;
    });
  };

  if (budgetEscalations && typeof budgetEscalations === "object") {
    for (const [scope, entry] of Object.entries(budgetEscalations)) {
      if (!entry || typeof entry !== "object") continue;
      if (hasMatchingEvent(scope, entry)) continue;
      const atTime = entry.at ? (Date.parse(entry.at) || 0) : 0;
      escalations.push({
        source: "failure_budget",
        role: entry.role || "implementer",
        from: entry.from,
        to: entry.to,
        budget: entry.budget,
        used: entry.used,
        limit: entry.limit,
        remaining: entry.remaining ?? (entry.limit != null && entry.used != null ? entry.limit - entry.used : null),
        scope,
        phase: resolvePhaseNumber(scope, entry.phase),
        at: entry.at,
        atTime,
      });
    }
  }

  const unavailableEscalations = state?.escalationUnavailable;
  if (unavailableEscalations && typeof unavailableEscalations === "object") {
    for (const [scope, entry] of Object.entries(unavailableEscalations)) {
      if (!entry || typeof entry !== "object") continue;
      if (hasMatchingEvent(scope, entry)) continue;
      const atTime = entry.at ? (Date.parse(entry.at) || 0) : 0;
      escalations.push({
        source: "escalation_unavailable",
        unavailable: true,
        role: entry.role || "implementer",
        from: entry.from,
        to: entry.to,
        scope,
        phase: resolvePhaseNumber(scope, entry.phase),
        at: entry.at,
        atTime,
        failureClass: entry.failureClass ?? null,
        apiErrorStatus: entry.apiErrorStatus ?? null,
        apiErrorCode: entry.apiErrorCode ?? null,
        reason: entry.reason ?? null,
      });
    }
  }

  for (const ev of eventList) {
    if (ev?.type !== "model_escalation") continue;
    const scope = ev.scope || "";
    const atTime = ev.at ? (Date.parse(ev.at) || 0) : 0;
    let stateBudget = null;
    if (scope && budgetEscalations && typeof budgetEscalations === "object") {
      const cand = budgetEscalations[scope];
      if (cand && typeof cand === "object") {
        const toMatches = !ev.to || !cand.to || matchesModel({ model: ev.to }, cand.to);
        const atMatches = Boolean(ev.at && cand.at && (ev.at === cand.at || Math.abs((Date.parse(cand.at) || 0) - (Date.parse(ev.at) || 0)) < 2000));
        if (toMatches && atMatches) {
          stateBudget = cand;
        }
      }
    }
    const budget = ev.budget ?? stateBudget?.budget ?? null;
    const used = ev.used ?? stateBudget?.used ?? null;
    const limit = ev.limit ?? stateBudget?.limit ?? null;
    const remaining = ev.remaining ?? (stateBudget?.remaining != null ? stateBudget.remaining : (limit != null && used != null ? limit - used : null));
    escalations.push({
      source: ev.source || (stateBudget ? "failure_budget" : null),
      unavailable: ev.unavailable === true || ev.source === "escalation_unavailable",
      role: ev.role || stateBudget?.role || "implementer",
      from: ev.from ?? stateBudget?.from ?? null,
      to: ev.to ?? stateBudget?.to ?? null,
      budget,
      used,
      limit,
      remaining,
      scope,
      phase: resolvePhaseNumber(scope, ev.phase ?? stateBudget?.phase),
      at: ev.at ?? stateBudget?.at,
      atTime,
      consecutive: ev.consecutive,
      failureClass: ev.failureClass ?? null,
      apiErrorStatus: ev.apiErrorStatus ?? null,
      apiErrorCode: ev.apiErrorCode ?? null,
      reason: ev.reason,
    });
  }

  escalations.sort((a, b) => a.atTime - b.atTime);
  return escalations;
}

export function matchesModel(run, to) {
  if (!to) return false;
  const toModelStr = typeof to === "object" && to ? (to.model || to.name || "") : String(to || "");
  if (!toModelStr) return false;
  const toShort = shortenModel(toModelStr).replace(/\[.*?\]$/, "").toLowerCase();
  const toRaw = toModelStr.toLowerCase();

  const candidates = [
    run?.model,
    run?.resolvedModel,
    run?.configuredModel,
    run?.displayModel,
  ].filter(Boolean);

  for (const c of candidates) {
    const raw = String(c).toLowerCase();
    const short = shortenModel(c).replace(/\[.*?\]$/, "").toLowerCase();
    if (raw === toRaw || short === toShort) return true;
    if (toShort && (short.startsWith(toShort) || toShort.startsWith(short))) return true;
    if (toRaw && (raw.startsWith(toRaw) || toRaw.startsWith(raw))) return true;
  }
  return false;
}

export function findMatchingEscalation(run, escalations = []) {
  if (!run || !Array.isArray(escalations) || !escalations.length) return null;
  const role = roleOf(run);
  const phase = phaseNumberOf(run);
  const runTime = Date.parse(run?.started_at ?? run?.startedAt) || 0;

  const matches = [];
  for (const esc of escalations) {
    if (esc.role && esc.role !== role) continue;
    if (esc.phase != null && phase != null && esc.phase !== phase) continue;
    if (esc.phase != null && phase == null) continue;
    if (esc.atTime > 0 && runTime > 0) {
      const effectiveEscTime = (runTime % 1000 === 0) ? Math.floor(esc.atTime / 1000) * 1000 : esc.atTime;
      if (runTime < effectiveEscTime) continue;
    }
    if (!matchesModel(run, esc.to)) continue;
    matches.push(esc);
  }

  if (!matches.length) return null;
  return matches[matches.length - 1];
}

export function formatEscalationReason(esc) {
  if (!esc) return "";
  const fromModel = typeof esc.from === "object" && esc.from ? (esc.from.model || esc.from.name || "") : String(esc.from || "");
  const toModel = typeof esc.to === "object" && esc.to ? (esc.to.model || esc.to.name || "") : String(esc.to || "");
  const fromDisplay = shortenModel(fromModel).replace(/\[.*?\]$/, "");
  const toDisplay = shortenModel(toModel).replace(/\[.*?\]$/, "");
  const arrow = fromDisplay && toDisplay ? `${fromDisplay} → ${toDisplay}` : (toDisplay || fromDisplay || "escalation");

  if (esc.source === "escalation_unavailable" || esc.unavailable) {
    const why = esc.apiErrorCode || esc.reason || null;
    const statusPrefix = esc.apiErrorStatus != null ? `${esc.apiErrorStatus} ` : "";
    const detail = why ? ` (${statusPrefix}${why})` : (esc.apiErrorStatus != null ? ` (${esc.apiErrorStatus})` : "");
    return `escalation model unavailable → back to ${toDisplay || toModel}${detail}`;
  }

  if (esc.source === "failure_budget" || esc.budget) {
    let budgetName = "failure budget";
    if (typeof esc.budget === "string") {
      const b = esc.budget.toLowerCase();
      if (b.includes("verification")) budgetName = "verification budget";
      else if (b.includes("implementation")) budgetName = "implementation budget";
    }
    const hasNumbers = esc.used != null && esc.limit != null && !Number.isNaN(Number(esc.used)) && !Number.isNaN(Number(esc.limit));
    if (hasNumbers) {
      const used = esc.used;
      const limit = esc.limit;
      const remaining = esc.remaining ?? (Number.isFinite(Number(limit) - Number(used)) ? (Number(limit) - Number(used)) : null);
      const roundsStr = (remaining != null && remaining > 0) ? `, last ${remaining} fix round${remaining === 1 ? "" : "s"}` : "";
      return `escalated: ${arrow} (${budgetName} ${used}/${limit}${roundsStr})`;
    }
    return `escalated: ${arrow} (${budgetName}, last fix rounds)`;
  }

  if (esc.source === "no_progress" || esc.source === "no-progress") {
    const sessions = esc.consecutive ? ` in ${esc.consecutive} sessions` : "";
    return `escalated: ${arrow} (no progress${sessions})`;
  }

  if (esc.source === "operator") {
    return `escalated: ${arrow} (operator)`;
  }

  if (esc.source) {
    const src = String(esc.source).replace(/_/g, " ");
    return `escalated: ${arrow} (${src})`;
  }

  return `escalated: ${arrow}`;
}

export function findRunEscalationReason(run, model = null) {
  if (!run || !model) return null;
  const escalations = model._extractedEscalations || model.escalations || extractEscalations({
    state: model.state,
    events: model.events,
    phases: model.phases,
  });
  const matched = findMatchingEscalation(run, escalations);
  return matched ? formatEscalationReason(matched) : null;
}

export function buildReportModel({ state = null, runs = [], events = [], eventsFile = null, phases = [], policy = {}, layout = null, workflow = null, progress = [], gateLog = null, gateLogFile = null, gateResume = null, now = null, skill = null, command = null, missionFallback = null, ownerAlive, notRunText = "", isAlive, expectedGateTotal = null, expectedGateLabel = null, interruptedReason = null } = {}) {
  const eventList = Array.isArray(events) ? events : [];
  const progressList = Array.isArray(progress) ? progress : [];
  const phaseDefs = normalizePhases(phases);

  // Backlog #6c: single pass over eventList builds ordered per-builder slices
  // with original source indices preserved.
  const gateEvents = [];
  const gateIndices = [];
  const precheckEvents = [];
  const precheckIndices = [];
  const quickRecheckEvents = [];
  const quickRecheckIndices = [];
  const baselineEvents = [];
  const verifierSkippedEvents = [];
  const verifierSkippedIndices = [];
  const browserStatusEvents = [];
  const operatorEventList = [];
  const escalationEventList = [];
  const diffStatEntries = [];
  const completedPhaseNumbers = new Set();
  let hasGlobalPhaseComplete = false;
  for (let i = 0; i < eventList.length; i++) {
    const e = eventList[i];
    if (!e || typeof e !== "object") continue;
    const srcIdx = Number.isInteger(e._sourceIndex) ? e._sourceIndex : i;
    const t = e.type;
    if (t === "gate_start" || t === "gate_progress" || t === "gate_result" || t === "gate_classification") {
      gateEvents.push(e);
      gateIndices.push(srcIdx);
    } else if (t === "precheck_start" || t === "precheck" || t === "precheck_dispatch") {
      precheckEvents.push(e);
      precheckIndices.push(srcIdx);
    } else if (t === "gate_quick_recheck_start" || t === "gate_quick_recheck") {
      quickRecheckEvents.push(e);
      quickRecheckIndices.push(srcIdx);
    } else if (t === "baseline_start" || t === "baseline_progress" || t === "baseline_result") {
      baselineEvents.push(e);
    } else if (t === "verifier_skipped") {
      verifierSkippedEvents.push(e);
      verifierSkippedIndices.push(srcIdx);
    } else if (t === "browser_status") {
      browserStatusEvents.push(e);
    } else if (t === "operator") {
      operatorEventList.push(e);
    } else if (t === "model_escalation") {
      escalationEventList.push(e);
    } else if (t === "diff_stat") {
      diffStatEntries.push({ e, index: srcIdx });
    } else if (t === "phase_complete") {
      if (e.phase == null) hasGlobalPhaseComplete = true;
      else completedPhaseNumbers.add(Number(e.phase));
    }
  }

  const escalations = extractEscalations({ state, events: escalationEventList, phases: phaseDefs });

  // Enrich every run once: disk extras, display model, provider trouble and
  // the "session k of N" scope label.
  const allowance = configuredBudgetValue(policy?.continuation_allowance);
  const roleSessionAllowance = (role) => {
    const capExtra = configuredBudgetValue(layout?.caps?.[role]?.extra_sessions ?? policy?.caps?.[role]?.extra_sessions);
    if (capExtra !== null) return capExtra;
    return allowance;
  };
  const enrichedRuns = (Array.isArray(runs) ? runs : []).map((raw) => {
    const run = enrichRun(raw);
    run.displayModel = modelDisplay(run);
    run.providerTrouble = providerTroubleLabel(run.note);
    const k = Number(run.sessionNumber);
    const roleAllowance = roleSessionAllowance(roleOf(run));
    run.sessionLabel = Number.isInteger(k) && k > 0 ? (roleAllowance !== null ? `session ${k} of ${roleAllowance + 1}` : `session ${k}`) : null;
    const matchedEsc = findMatchingEscalation(run, escalations);
    if (matchedEsc) {
      run.escalationReason = formatEscalationReason(matchedEsc);
    }
    return run;
  });

  const escalationKey = (run) => `${roleOf(run)}|${run?.taskRef ?? ""}|${phaseNumberOf(run) ?? ""}|${run?.sessionNumber ?? ""}`;
  const escalated = new Set();
  const chronological = [...enrichedRuns].sort((a, b) => (Date.parse(a?.started_at ?? a?.startedAt) || 0) - (Date.parse(b?.started_at ?? b?.startedAt) || 0));
  for (const run of chronological) {
    const key = escalationKey(run);
    const cappedEscalation = String(run?.status || "") === "capped"
      && (Boolean(run?.policyViolation) || run?.escalated === true || /GIT_MUTATION_BLOCKED|^POLICY/i.test(String(run?.failureClass || "")));
    if (cappedEscalation) escalated.add(key);
    else if (escalated.has(key)) run.retryAfterEscalation = true;
  }

  const planningRuns = [];
  const implementationRuns = [];
  const finalReviewRuns = [];
  const unclassified = [];
  for (const run of enrichedRuns) {
    const role = roleOf(run);
    if (PLANNING_ROLES.has(role)) planningRuns.push(run);
    else if (isFinalReviewRun(run, phaseDefs.length)) {
      run.task = null; // a final-review row never shows a task ref
      if (typeof run.taskRef === "string" && (run.taskRef.startsWith("final-review-") || run.taskRef.startsWith("final-fix-"))) {
        run.taskRef = null;
      }
      finalReviewRuns.push(run);
    }
    else if (IMPLEMENTATION_ROLES.has(role) || REVIEW_ROLES.has(role)) implementationRuns.push(run);
    else unclassified.push(run);
  }

  let resolvedOwnerAlive = ownerAlive;
  if (resolvedOwnerAlive === undefined) {
    const withFlag = (Array.isArray(enrichedRuns) ? enrichedRuns : []).find((r) => typeof r?.ownerAlive === "boolean");
    if (withFlag) resolvedOwnerAlive = withFlag.ownerAlive === true;
  }
  const operatorEvents = buildOperatorEvents(operatorEventList);
  const gates = buildGateEntries(gateEvents, { indices: gateIndices });
  const prechecks = buildPrecheckEntries(precheckEvents, { indices: precheckIndices });
  const quickRechecks = buildQuickRecheckEntries(quickRecheckEvents, { indices: quickRecheckIndices });
  const verifierSkipped = buildVerifierSkippedEntries(verifierSkippedEvents, { indices: verifierSkippedIndices });
  const browserStatuses = buildBrowserStatusEntries(browserStatusEvents);
  const baselineCheck = buildBaselineCheckModel(baselineEvents, state);
  const effectiveState = (state?.mission && missionFallback && !sameMission(state.mission, missionFallback))
    ? { mission: missionFallback, phase: "idle", step: "idle" }
    : state;
  const statusInfo = classifyStatus(effectiveState, { operatorEvents, runs: enrichedRuns, ownerAlive: resolvedOwnerAlive, isAlive, gates, prechecks, quickRechecks, baselineCheck, interruptedReason });
  const TERMINAL_MISSION_STATUSES = new Set(["COMPLETED", "ESCALATED", "STOPPED", "CANCELLED", "INTERRUPTED"]);
  if (resolvedOwnerAlive === false || TERMINAL_MISSION_STATUSES.has(statusInfo.status)) {
    for (const g of gates) {
      if (g.status === "running") g.status = "interrupted";
    }
    for (const p of prechecks) {
      if (p.status === "running") p.status = "interrupted";
    }
    for (const q of quickRechecks) {
      if (q.status === "running") q.status = "interrupted";
    }
    if (baselineCheck && baselineCheck.status === "running") {
      baselineCheck.status = "interrupted";
      if (statusInfo.reason) baselineCheck.interruptedReason = statusInfo.reason;
      for (const ent of Array.isArray(baselineCheck.entries) ? baselineCheck.entries : []) {
        if (ent && ent.status === "RUNNING") {
          ent.status = "INTERRUPTED";
          if (statusInfo.reason && !ent.note) ent.note = statusInfo.reason;
        }
      }
    }
  }
  const layoutGateCommands = layout?.tests?.commands
    ?? layout?.gates?.commands
    ?? policy?.gates?.commands
    ?? state?.gates?.commands
    ?? null;
  const layoutGateCommand = Array.isArray(layoutGateCommands)
    ? layoutGateCommands.filter(Boolean).join(" && ")
    : (typeof layoutGateCommands === "string" ? layoutGateCommands : null);
  const gateCommand = gates.map((g) => g.command).filter(Boolean).pop() ?? layoutGateCommand ?? null;
  // Backlog #9: a running gate that lists its commands names the one actually
  // running, never the previous gate's last command.
  for (const g of gates) {
    if (g.status === "running" && !g.command && Array.isArray(g.commands) && g.commands.length) g.command = runningGateCommand(g);
  }
  if (gateCommand) {
    for (const g of gates) {
      if (!g.command) g.command = gateCommand;
    }
  }

  // Lazy diff_stat rows (watcher.md rule 13): keep their source index and
  // recorded attempt without eagerly expanding per-file lists or building
  // unused display strings on the Markdown render path.
  const rawEventsFile = eventsFile ?? (Array.isArray(events) ? (events[RAW_EVENTS_FILE] ?? null) : null);
  const changedFilesLoader = buildChangedFilesLoader(diffStatEntries, rawEventsFile);

  const phaseIndex = Number.isFinite(Number(state?.phaseIndex)) ? Number(state.phaseIndex) : null;

  // Every phase gets a definition + its runs. Runs record the phase's POSITION
  // in TASKS.md (phaseIndex + 1), never its heading number: the planner may
  // number phases out of run order (e.g. a Phase 9 prerequisite inserted
  // between Phase 5 and Phase 6). Keep `number` as that run position so gates,
  // attempts, finding stores and state lookups keep matching, and carry the
  // heading's own number separately for display (backlog #3).
  const phaseNumbersWithRuns = new Set(implementationRuns.map(phaseNumberOf).filter((n) => n != null));
  const defs = phaseDefs.map((d, i) => ({ ...d, position: i + 1 }));
  const known = new Set(defs.map((d) => d.position));
  for (const n of [...phaseNumbersWithRuns].sort((a, b) => a - b)) {
    if (!known.has(n)) {
      known.add(n);
      defs.push({ number: n, position: n, name: `Phase ${n}`, tasks: [], done: false });
    }
  }
  defs.sort((a, b) => a.position - b.position);

  const defByPosition = new Map(defs.map((d) => [d.position, d]));
  const phasesOut = defs.map((def) => {
    const phaseRuns = implementationRuns.filter((r) => phaseNumberOf(r) === def.position);
    const attempts = buildAttempts(phaseRuns);
    return {
      number: def.position,
      headingNumber: def.number,
      name: def.name,
      tasks: def.tasks,
      done: def.done,
      status: "not_started",
      attempts,
      runs: phaseRuns,
    };
  });

  // Place each gate in the attempt whose time window contains its START. Runs
  // keep their recorded attempt and every row in an attempt is ordered by its
  // start time (renderer). Then hang the gate and changed-file rows off each
  // attempt, and derive attempt/phase statuses from the complete row + event set.
  const gatesByPhase = groupByKey(gates, (g) => g.phase);
  const prechecksByPhase = groupByKey(prechecks, (p) => p.phase);
  const quickRechecksByPhase = groupByKey(quickRechecks, (q) => q.phase);
  const verifierSkippedByPhase = groupByKey(verifierSkipped, (v) => v.phase);
  const pendingConfirmPhaseKey = state?.phaseRelatedGate?.pendingConfirmation?.phaseKey ?? null;
  for (const phase of phasesOut) {
    const phaseGates = gatesByPhase.get(phase.number) || [];
    const phasePrechecks = prechecksByPhase.get(phase.number) || [];
    const phaseQuickRechecks = quickRechecksByPhase.get(phase.number) || [];
    const phaseVerifierSkipped = verifierSkippedByPhase.get(phase.number) || [];
    for (const g of phaseGates) g.attempt = attemptForGateStart(g, phase.attempts);
    for (const p of phasePrechecks) p.attempt = attemptForGateStart(p, phase.attempts);
    for (const q of phaseQuickRechecks) q.attempt = attemptForGateStart(q, phase.attempts);
    for (const v of phaseVerifierSkipped) v.attempt = attemptForGateStart(v, phase.attempts);
    phase.gates = phaseGates;
    phase.prechecks = phasePrechecks;
    phase.quickRechecks = phaseQuickRechecks;
    phase.verifierSkipped = phaseVerifierSkipped;
    const phaseNum = phase.number;
    Object.defineProperties(phase, {
      changedFiles: {
        enumerable: true,
        configurable: true,
        get() { return changedFilesLoader.getForPhase(phaseNum); },
      },
      changedFilesText: {
        enumerable: true,
        configurable: true,
        get() {
          const list = changedFilesLoader.getForPhase(phaseNum);
          return list.length ? list[list.length - 1].text : null;
        },
      },
    });

    const phaseCompleteEvent = hasGlobalPhaseComplete || completedPhaseNumbers.has(phase.number);
    const pendingConfirmation = typeof pendingConfirmPhaseKey === "string"
      && pendingConfirmPhaseKey.endsWith(`:phase-${phase.number - 1}`);
    const phaseCompleted = Boolean(phase.done || phaseCompleteEvent);

    const gatesByAttempt = groupByKey(phaseGates, (g) => g.attempt);
    const prechecksByAttempt = groupByKey(phasePrechecks, (p) => p.attempt);
    const quickRechecksByAttempt = groupByKey(phaseQuickRechecks, (q) => q.attempt);
    const verifierSkippedByAttempt = groupByKey(phaseVerifierSkipped, (v) => v.attempt);
    phase.attempts.forEach((attempt, idx) => {
      attempt.carriedForward = (attempt.carriedForward || []).map((t) => displayCarriedTask(t, phase));
      const rawNums = attempt.rawNumbers || [attempt.number];
      let cachedAttemptChanged = null;
      const getAttemptChanged = () => {
        if (cachedAttemptChanged === null) {
          cachedAttemptChanged = changedFilesLoader.getForPhase(phaseNum).filter((d) => rawNums.includes(d.attempt));
        }
        return cachedAttemptChanged;
      };
      Object.defineProperties(attempt, {
        changedFiles: {
          enumerable: true,
          configurable: true,
          get: getAttemptChanged,
        },
        changedFilesText: {
          enumerable: true,
          configurable: true,
          get() {
            const list = getAttemptChanged();
            return list.length ? list[list.length - 1].text : null;
          },
        },
      });
      attempt.gates = gatesByAttempt.get(attempt.number) || [];
      attempt.prechecks = prechecksByAttempt.get(attempt.number) || [];
      attempt.quickRechecks = quickRechecksByAttempt.get(attempt.number) || [];
      attempt.verifierSkipped = verifierSkippedByAttempt.get(attempt.number) || [];
      const isLastAttempt = idx === phase.attempts.length - 1;
      attempt.result = attemptResult(attempt.runs, {
        gates: attempt.gates,
        prechecks: attempt.prechecks,
        quickRechecks: attempt.quickRechecks,
        verifierSkipped: attempt.verifierSkipped,
        phaseCompleted: phaseCompleted || statusInfo.status === "COMPLETED",
        pendingConfirmation: isLastAttempt && pendingConfirmation,
      });
    });

    const def = defByPosition.get(phase.number) || {
      number: phase.headingNumber,
      position: phase.number,
      name: phase.name,
      tasks: phase.tasks,
      done: phase.done,
    };
    phase.status = phaseStatus(def, phase.runs, {
      state,
      phaseIndex,
      status: statusInfo.status,
      gates: phaseGates,
      prechecks: phasePrechecks,
      quickRechecks: phaseQuickRechecks,
      verifierSkipped: phaseVerifierSkipped,
      phaseCompleted,
      pendingConfirmation,
    });
  }

  const planning = buildPlanningRuns(planningRuns, { status: statusInfo.status, phaseCount: phaseDefs.length, allRuns: enrichedRuns });
  for (const round of planning.rounds || []) {
    for (const rName of ["planner", "plan_reviewer"]) {
      const group = (round.runs || []).filter((r) => roleOf(r) === rName);
      if (group.length <= 1) continue;
      const roleAllowance = roleSessionAllowance(rName);
      group.forEach((r, idx) => {
        if (!r.sessionLabel) {
          const k = idx + 1;
          r.sessionLabel = roleAllowance !== null ? `session ${k} of ${roleAllowance + 1}` : `session ${k}`;
        }
      });
    }
  }
  const finalReviewResetByOperator = operatorEventList.some((e) => e && e.reason === "reset" && (
    e.scope === "global"
    || e.scope === "final-review"
    || /^final(?:-fix)?:/.test(String(e.contScope ?? e.key ?? ""))
  ));
  const finalReview = buildFinalReview(finalReviewRuns, { status: statusInfo.status, skipped: Boolean(state?.finalReviewSkipped), resetByOperator: finalReviewResetByOperator });

  const mission = typeof state?.mission === "string" && state.mission ? state.mission : null;
  const framework = state?.planningDetection?.framework ?? state?.framework ?? null;
  const storedRevision = statePlanningRevision(state, framework);
  if (framework === "speckit" || framework === "gsd") {
    planning.revision = storedRevision ?? 0;
  } else if (typeof state?.standalonePlanReview?.revision === "number") {
    planning.revision = state.standalonePlanReview.revision;
  }

  // For ended missions, compute the end time from statusInfo.at (cancel/stop/escalation)
  // or from the last run's end time for COMPLETED missions.
  let missionEndedAt = null;
  if (isMissionEnded(statusInfo.status)) {
    if (statusInfo.planningOnlyDone) {
      if (statusInfo.at) {
        missionEndedAt = statusInfo.at;
      } else {
        const pRuns = planningRuns.length ? planningRuns : enrichedRuns.filter((r) => PLANNING_ROLES.has(roleOf(r)));
        const ends = pRuns
          .map((r) => runEndAt(r))
          .filter(Boolean)
          .map((stamp) => ({ stamp, at: Date.parse(stamp) }))
          .filter((e) => Number.isFinite(e.at));
        if (ends.length) {
          const last = ends.reduce((max, e) => (e.at > max.at ? e : max), ends[0]);
          missionEndedAt = last.stamp;
        } else if (state?.updatedAt) {
          missionEndedAt = state.updatedAt;
        }
      }
    } else if (statusInfo.at) {
      missionEndedAt = statusInfo.at;
    } else if (statusInfo.status === "COMPLETED") {
      // For COMPLETED, use the latest run end time
      const runEnds = enrichedRuns
        .map((r) => runEndAt(r))
        .filter(Boolean)
        .map((stamp) => Date.parse(stamp))
        .filter(Number.isFinite);
      if (runEnds.length) {
        const latest = new Date(Math.max(...runEnds)).toISOString();
        missionEndedAt = latest;
      }
    }
  }

  // Display attempt: the table's attempt number (review/verify cycles of the
  // current phase), never the recorded counter that also advances on every
  // stop/resume, implementer relaunch or operator reset. Fall back to the
  // recorded number only when no phase runs exist yet.
  const rawAttempt = Number(state?.attempt);
  const currentAttempts = phaseIndex != null ? phasesOut[phaseIndex]?.attempts?.length : null;
  const displayAttempt = Number.isInteger(currentAttempts) && currentAttempts > 0
    ? currentAttempts
    : (Number.isFinite(rawAttempt) ? rawAttempt : null);

  const currentPhaseObj = phaseIndex != null ? (phasesOut[phaseIndex] ?? null) : null;
  const currentPhaseName = currentPhaseObj?.name ?? null;
  const currentPhaseStarts = (Array.isArray(currentPhaseObj?.runs) ? currentPhaseObj.runs : [])
    .map((r) => Date.parse(r?.started_at ?? r?.startedAt))
    .filter(Number.isFinite);
  const currentPhaseStartedAt = currentPhaseStarts.length
    ? Math.min(...currentPhaseStarts)
    : (Number.isFinite(Date.parse(state?.phaseStartedAt ?? "")) ? Date.parse(state.phaseStartedAt) : null);
  const operatorResetBudgetDomains = operatorResetDomains(operatorEventList, {
    phaseIndex,
    phaseName: currentPhaseName,
    phaseStartedAt: currentPhaseStartedAt,
  });

  const model = {
    mission,
    framework,
    status: statusInfo.status,
    statusInfo,
    stopLine: statusInfo.stopLine,
    planningOnlyDone: statusInfo.planningOnlyDone === true,
    stage: classifyStage(state, planning, phasesOut, finalReview, enrichedRuns, baselineCheck, gates),
    baselineCheck,
    phaseIndex,
    phaseNumber: phaseIndex != null ? phaseIndex + 1 : null,
    phaseHeadingNumber: currentPhaseObj?.headingNumber ?? null,
    phaseName: currentPhaseName,
    attempt: displayAttempt,
    policy: policy && typeof policy === "object" ? policy : {},
    layout: layout && typeof layout === "object" ? layout : null,
    state,
    workflow: workflow ?? layout?.workflow ?? policy?.workflow ?? state?.workflow ?? null,
    budgets: buildBudgetEntries(state, policy, layout, { phaseName: currentPhaseName }),
    operatorResetBudgets: [...operatorResetBudgetDomains],
    now: now ?? null,
    missionStartedAt: missionStartedAt(state, enrichedRuns),
    missionEndedAt,
    missionFallback,
    skill: skill && typeof skill === "object" ? skill : (state?.skill && typeof state.skill === "object" ? state.skill : null),
    command: command ?? state?.command ?? null,
    continuationAllowance: allowance,
    gateCommand,
    gates,
    prechecks,
    quickRechecks,
    verifierSkipped,
    browserStatuses,
    browserStatus: browserStatuses.length ? browserStatuses[browserStatuses.length - 1] : null,
    operatorEvents,
    eventsLine: formatEventsLine(operatorEvents),
    providerTrouble: enrichedRuns
      .filter((r) => r.providerTrouble)
      .map((r) => ({ run: r.id ?? r.dirName ?? null, label: r.providerTrouble })),
    // Backlog #6(b): persisted records of a primary model that disappeared
    // after start. Rendered as a loud line in PIPELINE STATE (and therefore
    // in the final WATCH-REPORT too).
    primaryModelFallbacks: primaryModelFallbackEntries(state),
    // Backlog #4 / #12: minor notes preserved from the PASSing plan-review round.
    planPassNotes: planPassNoteEntries(state),
    acceptedOfflineLimitFindings: collectAcceptedOfflineLimitFindings(state, enrichedRuns),
    operatorDecisions: Array.isArray(state?.operatorDecisions) ? state.operatorDecisions : [],
    manualTasks: Array.isArray(state?.manualTasks) ? state.manualTasks : [],
    rateLimitWait: state?.rateLimitWait ?? null,
    quotaWait: state?.quotaWait ?? null,
    networkWait: state?.networkWait ?? null,
    liveProgress: decodeLiveProgress({ events: eventList, progress: progressList, gateCommand, limit: 10 }),
    ownerAlive: resolvedOwnerAlive,
    current: detectCurrent({ runs: enrichedRuns, gates, prechecks, quickRechecks, baselineCheck, status: statusInfo.status, gateLog, gateLogFile, gateResume, expectedTotal: expectedGateTotal, expectedLabel: expectedGateLabel, gateCommand, isAlive: resolvedOwnerAlive === true ? undefined : isAlive, ownerAlive: resolvedOwnerAlive }),
    isAlive: resolvedOwnerAlive === true ? null : (typeof isAlive === "function" ? isAlive : null),
    planning,
    phases: phasesOut,
    finalReview,
    unclassified,
    runs: enrichedRuns,
    events: eventList,
    escalations,
    _extractedEscalations: escalations,
    notRunText: typeof notRunText === "string" ? notRunText : "",
  };
  Object.defineProperty(model, "changedFiles", {
    enumerable: true,
    configurable: true,
    get() { return changedFilesLoader.getAll(); },
  });
  return model;
}

// ── Mission 094 task 1.3 — PIPELINE STATE + PLANNING STAGE rendering ────────
// Everything below is PURE: it reads only the already-built `model` and returns
// text. No disk, no clock, no mutation of the model. Task 1.4/1.5 append the
// IMPLEMENTATION/FINAL REVIEW/CURRENT RUN/LIVE PROGRESS renderers and extend
// `renderReport`; the pipeline + planning output here is final.

// Compact token figure used by PRICE/CONTEXT/Caps/Total (watcher.md example):
// 270300 -> "270.3K", 750000 -> "750K", 1564100 -> "1.56M". Non-finite -> "-".
export function formatTokens(value) {
  if (value == null || value === "") return "-";
  const v = Number(value);
  if (!Number.isFinite(v)) return "-";
  const trim = (s) => (s.includes(".") ? s.replace(/\.?0+$/, "") : s);
  if (Math.abs(v) >= 1e6) return `${trim((v / 1e6).toFixed(2))}M`;
  if (Math.abs(v) >= 1000) return `${trim((v / 1000).toFixed(1))}K`;
  return String(Math.round(v));
}

// The compact token figure used by the run-row PRICE/CONTEXT cells. Unlike the
// header `formatTokens`, a whole-thousand value keeps one decimal (`24.0K`) to
// match the table chrome.
export function formatCellTokens(value) {
  if (value == null || value === "") return "-";
  const v = Number(value);
  if (!Number.isFinite(v)) return "-";
  if (Math.abs(v) >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (Math.abs(v) >= 1000) return `${(v / 1000).toFixed(1)}K`;
  return String(Math.round(v));
}

// `HH:MM:SS` from a millisecond count (mission elapsed / summed run duration).
export function formatClock(ms) {
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return "-";
  const total = Math.floor(v / 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(Math.floor(total / 3600))}:${p(Math.floor((total % 3600) / 60))}:${p(total % 60)}`;
}

function parseClock(text) {
  const m = String(text ?? "").match(/^(\d+):(\d{2}):(\d{2})$/);
  if (!m) return null;
  return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000;
}

// A run's measured working time in ms: the recorded `duration_ms` first, else
// parsed from the recorded `duration` ("HH:MM:SS"), else null (never fabricated).
export function runDurationMs(run) {
  if (run && run.duration_ms != null && Number.isFinite(Number(run.duration_ms))) return Number(run.duration_ms);
  if (run && typeof run.duration === "string") return parseClock(run.duration);
  return null;
}

// Add `ms` to a timestamp string while preserving its own UTC offset, so the
// rendered "end" keeps the clock the source wrote (never shifted to UTC).
function addMsToStamp(started, ms) {
  const m = String(started ?? "").match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/);
  if (!m) {
    const t = Date.parse(started);
    return Number.isFinite(t) ? new Date(t + ms).toISOString() : null;
  }
  const epoch = Date.parse(started);
  if (!Number.isFinite(epoch)) return null;
  const offset = m[7];
  let offMin = 0;
  if (offset !== "Z") {
    const sign = offset[0] === "-" ? -1 : 1;
    const digits = offset.slice(1).replace(":", "");
    offMin = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
  }
  const d = new Date(epoch + ms + offMin * 60000);
  const p = (n) => String(n).padStart(2, "0");
  const body = `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`;
  return `${body}${offset}`;
}

// The wall-clock a run ended (its STARTED + measured DURATION), preserving the
// run's own clock; `ended_at`/`updated_at` is used when no duration was recorded.
export function runEndAt(run) {
  if (!run) return null;
  const start = run.started_at ?? run.startedAt ?? null;
  const ms = runDurationMs(run);
  if (start && ms != null) {
    const computed = addMsToStamp(start, ms);
    if (computed) return computed;
  }
  return run.ended_at ?? run.updated_at ?? start ?? null;
}

function runPrice(run) {
  if (run?.usage?.usagePartial) return 0;
  const value = run?.usage?.priceWeighted;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function sumPrice(runs) {
  return (Array.isArray(runs) ? runs : []).reduce((sum, r) => sum + runPrice(r), 0);
}

function sumDurationMs(runs) {
  return (Array.isArray(runs) ? runs : []).reduce((sum, r) => sum + (runDurationMs(r) || 0), 0);
}

// Compact duration for a phase/attempt header: `45s`, `26m`, `1h10m`
// (minutes/hours truncated, never fabricated beyond the recorded spans).
export function formatCompactDuration(ms) {
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return "-";
  const totalSec = Math.floor(v / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  return `${Math.floor(totalMin / 60)}h${totalMin % 60}m`;
}

// One GATE/PRECHECK row's span: `at` is its start and `resultAt` its end when
// both are present and distinct; a single-event row carries the end in both
// fields plus its measured `durationMs`, so its start is end - duration. A
// running row is measured to the report clock when one is available.
function orchestratorSpan(entry, nowMs) {
  if (!entry || typeof entry !== "object") return null;
  const atMs = Date.parse(entry.at ?? entry.startedAt ?? null);
  const resMs = Date.parse(entry.resultAt ?? null);
  const durRaw = Number(entry.durationMs);
  const durMs = Number.isFinite(durRaw) && durRaw >= 0 ? durRaw : null;
  let start = null;
  let end = null;
  let duration = durMs;
  if (Number.isFinite(atMs) && Number.isFinite(resMs) && resMs === atMs && durMs != null) {
    end = resMs;
    start = resMs - durMs;
  } else {
    start = Number.isFinite(atMs) ? atMs : (Number.isFinite(resMs) && durMs != null ? resMs - durMs : (Number.isFinite(resMs) ? resMs : null));
    end = Number.isFinite(atMs) && Number.isFinite(resMs) && resMs > atMs
      ? resMs
      : (start != null && durMs != null ? start + durMs : (Number.isFinite(resMs) ? resMs : start));
  }
  if (entry.status === "running" && Number.isFinite(nowMs) && start != null && nowMs > start) {
    end = nowMs;
    duration = nowMs - start;
  } else if (duration == null && start != null && end != null && end >= start) {
    duration = end - start;
  }
  if (duration == null) duration = 0;
  return { start, end, duration };
}

// Wall time and per-kind split for a set of phase/attempt rows (agent runs
// plus GATE/PRECHECK orchestrator rows): the wall span runs from the first
// row's start to the last row's end — gate time included — falling back to
// the summed durations when no timestamps are recorded.
export function rowsTimeSummary({ runs = [], gates = [], prechecks = [], quickRechecks = [] } = {}, now = null, events = null, idleTimeIndex = null) {
  const nowMs = typeof now === "number" ? now : Date.parse(now ?? "");
  const nowFinite = Number.isFinite(nowMs) ? nowMs : null;
  let agentsMs = 0;
  let gateMs = 0;
  let precheckMs = 0;
  let quickRecheckMs = 0;
  const starts = [];
  const ends = [];
  const spans = [];
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run) continue;
    const startMs = Date.parse(run.started_at ?? run.startedAt);
    let endMs = Date.parse(runEndAt(run));
    let duration = runDurationMs(run);
    if (isRunning(run) && nowFinite != null && Number.isFinite(startMs) && nowFinite > startMs) {
      endMs = nowFinite;
      if (duration == null) duration = nowFinite - startMs;
    }
    if (duration == null && Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) duration = endMs - startMs;
    agentsMs += duration || 0;
    if (Number.isFinite(startMs)) starts.push(startMs);
    if (Number.isFinite(endMs)) ends.push(endMs);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) spans.push([startMs, endMs]);
  }
  const hasEvents = Array.isArray(events) && events.length > 0;
  const stops = hasEvents ? (idleTimeIndex ? idleTimeIndex.stops : stopMarkerTimes(events)) : [];
  const gateList = Array.isArray(gates) ? gates : [];
  let gateStarts = null;
  for (const gate of gateList) {
    const span = orchestratorSpan(gate, nowFinite);
    if (!span) continue;
    // An interrupted gate recorded no duration: it ran until the orchestrator
    // exited / escalated / was stopped (the next such marker), not to nothing.
    if (gate.status === "interrupted" && !(span.duration > 0) && span.start != null) {
      if (gateStarts === null) {
        gateStarts = gateList
          .map((g) => orchestratorSpan(g, nowFinite)?.start)
          .filter((t) => Number.isFinite(t))
          .sort((a, b) => a - b);
      }
      let nextStart = Infinity;
      for (let i = 0; i < gateStarts.length; i++) {
        if (gateStarts[i] > span.start) { nextStart = gateStarts[i]; break; }
      }
      let killedAt;
      for (let i = 0; i < stops.length; i++) {
        if (stops[i] > span.start) { killedAt = stops[i]; break; }
      }
      if (killedAt != null && killedAt < nextStart) { span.end = killedAt; span.duration = killedAt - span.start; }
    }
    gateMs += span.duration || 0;
    if (span.start != null) starts.push(span.start);
    if (span.end != null) ends.push(span.end);
    if (span.start != null && span.end != null && span.end > span.start) spans.push([span.start, span.end]);
  }
  for (const precheck of Array.isArray(prechecks) ? prechecks : []) {
    const span = orchestratorSpan(precheck, nowFinite);
    if (!span) continue;
    precheckMs += span.duration || 0;
    if (span.start != null) starts.push(span.start);
    if (span.end != null) ends.push(span.end);
    if (span.start != null && span.end != null && span.end > span.start) spans.push([span.start, span.end]);
  }
  for (const recheck of Array.isArray(quickRechecks) ? quickRechecks : []) {
    const span = orchestratorSpan(recheck, nowFinite);
    if (!span) continue;
    quickRecheckMs += span.duration || 0;
    if (span.start != null) starts.push(span.start);
    if (span.end != null) ends.push(span.end);
    if (span.start != null && span.end != null && span.end > span.start) spans.push([span.start, span.end]);
  }
  let wallMs = agentsMs + gateMs + precheckMs + quickRecheckMs;
  if (starts.length && ends.length) {
    const span = Math.max(...ends) - Math.min(...starts);
    if (Number.isFinite(span) && span >= 0) wallMs = span;
  }
  const { waitMs, stoppedMs } = idleTimeSplit(spans, events, stops, idleTimeIndex?.waits ?? null);
  return { wallMs, agentsMs, gateMs, precheckMs, quickRecheckMs, waitMs, stoppedMs };
}

// Times (ms, ascending) when the orchestrator stopped driving the mission:
// an exit, an escalation or an operator stop.
function stopMarkerTimes(events) {
  const out = [];
  for (const e of Array.isArray(events) ? events : []) {
    if (!e) continue;
    if (e.type === "orchestrator_exit" || (e.type === "operator" && (e.reason === "stop" || e.reason === "escalation"))) {
      const at = Date.parse(e.at);
      if (Number.isFinite(at)) out.push(at);
    }
  }
  return out.sort((a, b) => a - b);
}

// An uncovered stretch with no recorded stop event counts as "stopped" once
// it is this long (the orchestrator was not driving the phase).
const STOPPED_GAP_MIN_MS = 10 * 60 * 1000;

// Backlog #19: the time between the rows of a phase/attempt that no agent,
// gate or precheck covers, split into `wait` (network / rate-limit waits, from
// the operator network_wait events) and `stopped` (orchestrator not running:
// from an exit / escalation / operator stop to the next row, or any other long
// silent gap). Without events nothing is attributed, so the header keeps the
// plain agents/precheck/gate split.
function idleTimeSplit(spans, events, stops, precomputedWaits = null) {
  const list = Array.isArray(events) ? events : [];
  if (!list.length || !spans.length) return { waitMs: 0, stoppedMs: 0 };
  const sorted = spans.slice().sort((a, b) => a[0] - b[0]);
  const gaps = [];
  let covered = sorted[0][1];
  for (let i = 1; i < sorted.length; i++) {
    const s = sorted[i][0];
    const e = sorted[i][1];
    if (s > covered) gaps.push([covered, s]);
    if (e > covered) covered = e;
  }
  if (!gaps.length) return { waitMs: 0, stoppedMs: 0 };
  let waits = precomputedWaits;
  if (waits === null) {
    waits = [];
    for (const e of list) {
      const at = Date.parse(e?.at);
      if (!Number.isFinite(at)) continue;
      if (e.type === "operator" && e.reason === "network_wait") {
        const sec = Number(e.waitSec);
        if (Number.isFinite(sec) && sec > 0) waits.push([at, at + sec * 1000]);
      }
      if (e.type === "operator" && e.reason === "network_down") {
        const from = Date.parse(e.from);
        if (Number.isFinite(from) && from < at) waits.push([from, at]);
      }
    }
  }
  let waitMs = 0;
  let stoppedMs = 0;
  for (const [gs, ge] of gaps) {
    let stop = null;
    for (let i = 0; i < stops.length; i++) {
      const t = stops[i];
      if (t >= gs && t < ge) { stop = t; break; }
      if (t >= ge) break;
    }
    if (!waits.length) {
      if (stop != null) stoppedMs += Math.max(0, ge - Math.max(gs, stop));
      else if (ge - gs >= STOPPED_GAP_MIN_MS) stoppedMs += ge - gs;
      continue;
    }
    // Free parts of the gap after taking out the (merged) network waits.
    const inGap = waits.map(([s, e]) => [Math.max(s, gs), Math.min(e, ge)]).filter(([s, e]) => e > s).sort((a, b) => a[0] - b[0]);
    const free = [];
    let cursor = gs;
    for (const [s, e] of inGap) {
      if (s > cursor) free.push([cursor, s]);
      if (e > cursor) { waitMs += e - Math.max(s, cursor); cursor = e; }
    }
    if (cursor < ge) free.push([cursor, ge]);
    for (const [s, e] of free) {
      if (stop != null) stoppedMs += Math.max(0, e - Math.max(s, stop));
      else if (e - s >= STOPPED_GAP_MIN_MS) stoppedMs += e - s;
    }
  }
  return { waitMs, stoppedMs };
}

// `1h10m (agents 26m · precheck 1m · gate 37m)` — wall time with its split;
// the parenthetical is dropped when only one kind of row is present.
export function phaseTimeText({ runs = [], gates = [], prechecks = [], quickRechecks = [] } = {}, now = null, events = null, idleTimeIndex = null) {
  const hasRuns = (Array.isArray(runs) ? runs : []).length > 0;
  const hasGates = (Array.isArray(gates) ? gates : []).length > 0;
  const hasPrechecks = (Array.isArray(prechecks) ? prechecks : []).length > 0;
  const hasQuickRechecks = (Array.isArray(quickRechecks) ? quickRechecks : []).length > 0;
  if (!hasRuns && !hasGates && !hasPrechecks && !hasQuickRechecks) return "";
  const s = rowsTimeSummary({ runs, gates, prechecks, quickRechecks }, now, events, idleTimeIndex);
  const parts = [];
  if (hasRuns) parts.push(`agents ${formatCompactDuration(s.agentsMs)}`);
  if (hasPrechecks) parts.push(`precheck ${formatCompactDuration(s.precheckMs)}`);
  if (hasQuickRechecks) parts.push(`quick re-check ${formatCompactDuration(s.quickRecheckMs)}`);
  if (hasGates) parts.push(`gate ${formatCompactDuration(s.gateMs)}`);
  if (s.waitMs >= 60000) parts.push(`wait ${formatCompactDuration(s.waitMs)}`);
  if (s.stoppedMs >= 60000) parts.push(`stopped ${formatCompactDuration(s.stoppedMs)}`);
  const wall = formatCompactDuration(s.wallMs);
  return parts.length > 1 ? `${wall} (${parts.join(" · ")})` : wall;
}

function phaseTimeRows(phase) {
  const attempts = Array.isArray(phase?.attempts) ? phase.attempts : [];
  return {
    runs: Array.isArray(phase?.runs) ? phase.runs : [],
    gates: Array.isArray(phase?.gates) ? phase.gates : attempts.flatMap((a) => a?.gates || []),
    prechecks: Array.isArray(phase?.prechecks) ? phase.prechecks : attempts.flatMap((a) => a?.prechecks || []),
    quickRechecks: Array.isArray(phase?.quickRechecks) ? phase.quickRechecks : attempts.flatMap((a) => a?.quickRechecks || []),
  };
}

// FINAL REVIEW's wall-clock span: first run start to last run end (the reviews
// and their fix passes are one continuous stretch), falling back to the summed
// agent time when the timestamps are missing.
function stageSpanClock(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const starts = list.map((r) => Date.parse(r?.started_at ?? r?.startedAt)).filter(Number.isFinite);
  const ends = list.map((r) => Date.parse(runEndAt(r))).filter(Number.isFinite);
  if (starts.length && ends.length) {
    const ms = Math.max(...ends) - Math.min(...starts);
    if (Number.isFinite(ms) && ms >= 0) return formatClock(ms);
  }
  return formatClock(sumDurationMs(list));
}

// PRICE cell: compact price-weighted tokens, `~`-prefixed while running.
export function priceCell(run) {
  if (run?.usage?.usagePartial) return "-";
  const value = run?.usage?.priceWeighted;
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  const text = formatCellTokens(value);
  return run?.status === "running" ? `~${text}` : text;
}

// CONTEXT cell: peak single-turn context when recorded, else the raw
// cacheRead+input term; `~`-prefixed while running.
export function contextCell(run) {
  const usage = run?.usage;
  if (!usage || typeof usage !== "object") return "-";
  if (usage.usagePartial) return "-";
  if (usage.maxSingleTurnContext === null) return "-";
  let value = null;
  for (const key of ["peakContext", "maxSingleTurnContext"]) {
    const n = Number(usage[key]);
    if (Number.isFinite(n) && n > 0) { value = n; break; }
  }
  if (value == null) {
    const cacheRead = Number(usage.cacheRead);
    const input = Number(usage.input);
    if (Number.isFinite(cacheRead) && Number.isFinite(input)) value = cacheRead + input;
  }
  if (value == null) return "-";
  const text = formatCellTokens(value);
  return run?.status === "running" ? `~${text}` : text;
}

export function turnsCell(run) {
  const value = run?.usage?.turns;
  if (typeof value !== "number" || !Number.isFinite(value)) return "-";
  return String(Math.trunc(value));
}

// The STATUS cell for a planning/implementation/final-review run row. A run
// that finished normally shows: the verdict (APPROVED/DENIED/INCOMPLETE) for
// plan_reviewer/code_reviewer/verifier, else COMPLETED. Any other run keeps its
// run status for every role - never a verdict on an unfinished run.
const VERDICT_ROLES = new Set(["plan_reviewer", "code_reviewer", "verifier"]);

// Split a displayed status label into its bare status word and an optional
// parenthesised reason: `interrupted (orchestrator not running)` ->
// `{status: "interrupted", reason: "orchestrator not running"}`. The STATUS
// cell keeps only the bare word (so a long reason never widens the column);
// the reason moves to the NOTE (backlog #29b).
export function splitStatusLabel(label) {
  const s = String(label ?? "");
  const m = s.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
  if (m) {
    const status = m[1].trim();
    const reason = m[2].trim();
    return { status: status || null, reason: reason || null };
  }
  const bare = s.trim();
  return { status: bare || null, reason: null };
}

// The parenthesised reason a run's displayed status carries, lowercased
// (`orchestrator not running`), else null. Reads the reconciled `run.status`
// (renderWatchReport stores the long display label there).
export function statusReason(run) {
  const { reason } = splitStatusLabel(run?.status);
  return reason ? reason.toLowerCase() : null;
}

export function runStatusCell(run) {
  const { status: bare } = splitStatusLabel(run?.status);
  const status = String(bare ?? "");
  if (status === "running") return "RUNNING";
  if (status === "capped") {
    const cap = run?.cap;
    if (cap && Number.isFinite(Number(cap.used)) && Number.isFinite(Number(cap.limit))) {
      return `CAPPED (${Number(cap.used)}/${Number(cap.limit)})`;
    }
    return "CAPPED";
  }
  if (status === "completed") {
    const raw = String(run?.decision ?? "").toUpperCase();
    if (VERDICT_ROLES.has(roleOf(run)) && raw) {
      return raw === "PASS" ? "APPROVED" : raw === "FAIL" ? "DENIED" : raw;
    }
    return "COMPLETED";
  }
  return status === "interrupted" ? "INTERRUPTED"
    : status === "failed" ? "FAILED"
      : status ? status.toUpperCase() : "-";
}

// Backlog #31/#35b: snapshot durations share one format everywhere. Under one
// minute show seconds with one decimal (`0.9s`) so a sub-second snapshot never
// reads as `0:00`; from one minute up keep `m:ss`.
export function snapshotSpanText(ms) {
  const v = Number(ms);
  if (!Number.isFinite(v) || v < 0) return "-";
  if (v < 60000) return `${(v / 1000).toFixed(1)}s`;
  const total = Math.floor(v / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function snapshotCell(run) {
  if (run && typeof run.snapshot === "string" && run.snapshot) return run.snapshot;
  const beforeStart = run?.snapshotBeforeStartedAt ?? null;
  const beforeEnd = run?.snapshotBeforeAt ?? null;
  const afterStart = run?.snapshotAfterStartedAt ?? null;
  const afterEnd = run?.snapshotAfterAt ?? null;
  const fmt = (start, end) => {
    if (!start || !end) return "-";
    return snapshotSpanText(Date.parse(end) - Date.parse(start));
  };
  if (!beforeStart && !beforeEnd && !afterStart && !afterEnd) return "-";
  return `${fmt(beforeStart, beforeEnd)}/${fmt(afterStart, afterEnd)}`;
}

// A running row's DURATION is measured live against the report clock (the same
// `now` CURRENT RUN uses); a finished row keeps its recorded duration.
function durationCell(run, now = null) {
  if (isRunning(run) && now) {
    const ms = Date.parse(now) - Date.parse(run?.started_at ?? run?.startedAt);
    if (Number.isFinite(ms) && ms >= 0) return formatClock(ms);
  }
  if (run && run.duration) return String(run.duration);
  const ms = runDurationMs(run);
  return ms != null ? formatClock(ms) : "-";
}

function dateDay(at) {
  if (!at) return null;
  const stamp = formatStamp(at);
  if (stamp === "-" || !stamp.includes(" ")) return null;
  return stamp.split(" ")[0];
}

export function startedCell(run, tracker = null, missionStart = null) {
  const at = run?.started_at ?? run?.startedAt ?? (typeof run === "string" ? run : null);
  if (!at) return "-";
  const stamp = formatStamp(at);
  if (stamp === "-" || !stamp.includes(" ")) return stamp;
  const [datePart, timePart] = stamp.split(" ");
  const hhmm = timePart.slice(0, 5);
  const compareDay = tracker?.lastDay !== undefined ? tracker.lastDay : dateDay(missionStart);
  let res = hhmm;
  if (compareDay && datePart !== compareDay) {
    res = `${datePart.slice(5)} ${hhmm}`;
  }
  if (tracker) {
    tracker.lastDay = datePart;
  }
  return res;
}

function slowSnapshotNote(run) {
  const beforeStart = run?.snapshotBeforeStartedAt ?? null;
  const beforeEnd = run?.snapshotBeforeAt ?? null;
  const afterStart = run?.snapshotAfterStartedAt ?? null;
  const afterEnd = run?.snapshotAfterAt ?? null;
  const beforeSec = (beforeStart && beforeEnd) ? (Date.parse(beforeEnd) - Date.parse(beforeStart)) / 1000 : 0;
  const afterSec = (afterStart && afterEnd) ? (Date.parse(afterEnd) - Date.parse(afterStart)) / 1000 : 0;
  const maxSec = Math.max(beforeSec, afterSec);
  if (maxSec >= 10) {
    return `slow snapshot ${Math.round(maxSec)}s`;
  }
  return null;
}

// The NOTE cell a planning row carries. A recorded `note` comes first; a
// plan_reviewer always adds its findings count and minor notes; a FAILED/KILLED/
// INTERRUPTED run also carries its failure reason (backlog #29); slow snapshots
// (>= 10s) are noted.
export function planningNote(run, model) {
  const parts = [];
  const noteText = (run && typeof run.note === "string" && run.note)
    ? run.note
    : (run && typeof run.error === "string" && run.error ? run.error : (run && typeof run.failure_reason === "string" ? run.failure_reason : null));
  if (noteText) {
    parts.push(noteText);
  }
  if (roleOf(run) === "plan_reviewer") {
    if (hasVerdictDecision(run)) {
      const n = Array.isArray(run.findings) ? run.findings.length : 0;
      parts.push(`${n} finding${n === 1 ? "" : "s"}`);
      const runs = Array.isArray(model?.runs) ? model.runs : [];
      const index = runs.findIndex(r => r === run || (run.id != null && r.id === run.id));
      const scope = r => r?.gate ?? r?.planningStage ?? r?.taskRef ?? r?.task ?? null;
      const prior = index < 0 ? null : runs.slice(0, index).reverse().find(r => roleOf(r) === "plan_reviewer" && scope(r) === scope(run) && hasVerdictDecision(r));
      const repeated = planReviewRepeatPrevious(run.findings, prior?.findings, run.previous).filter(p => p.status === "not_fixed").length;
      if (repeated) parts.push(`${repeated} repeated`);
    }
    const notes = Array.isArray(run.notes) ? run.notes.length : 0;
    if (notes) parts.push(`notes: ${notes} minor`);
  }
  // Backlog 24: a normal first session is noise; show the label only for session > 1 or a capped run.
  const sessionNo = Number(/^session (\d+)/.exec(run?.sessionLabel || "")?.[1]);
  const showSession = sessionNo > 1 || String(run?.status || "") === "capped";
  if (run?.sessionLabel && showSession && (!noteText || !noteText.includes(run.sessionLabel))) {
    parts.push(run.sessionLabel);
  }
  const slowSnapshot = slowSnapshotNote(run);
  if (slowSnapshot) parts.push(slowSnapshot);
  const escReason = run?.escalationReason ?? (model ? findRunEscalationReason(run, model) : null);
  if (escReason) parts.push(escReason);
  const failureReason = failureReasonText(run, model?.runs, getRunsByRoleTask(model?.runs, model));
  if (failureReason) parts.push(failureReason);
  const staleReason = statusReason(run);
  if (staleReason) parts.push(staleReason);
  return parts.join(" · ");
}

// The single table column order shared by planning, implementation and final
// review (watcher.md Table columns): ROLE MODEL TASK STATUS TURNS CONTEXT TOKENS
// DURATION STARTED NOTE.
const TASK_CELL_MAX = 18;
function capTaskCell(value) {
  const text = String(value ?? "-");
  return text.length > TASK_CELL_MAX ? `${text.slice(0, TASK_CELL_MAX - 1)}…` : text;
}
function applyTaskCap(task, note = "") {
  const raw = String(task ?? "-");
  if (raw.length <= TASK_CELL_MAX) return { task: raw, note };
  const fullPrefix = `task: ${raw}`;
  return {
    task: capTaskCell(raw),
    note: note ? `${fullPrefix} · ${note}` : fullPrefix,
  };
}

const TABLE_COLUMNS = [
  { header: "ROLE", cell: (r) => r.role ?? "-" },
  { header: "MODEL", cell: (r) => r.model ?? "-" },
  { header: "TASK", cell: (r) => capTaskCell(r.task ?? "-") },
  { header: "STATUS", cell: (r) => r.status ?? "-" },
  { header: "TURNS", cell: (r) => r.turns ?? "-" },
  { header: "CONTEXT", cell: (r) => r.context ?? "-" },
  { header: "TOKENS", cell: (r) => r.tokens ?? r.price ?? "-" },
  { header: "DURATION", cell: (r) => r.duration ?? "-" },
  { header: "STARTED", cell: (r) => r.started ?? "-" },
  { header: "NOTE", cell: (r) => r.note ?? "" },
];

function roleCell(run) {
  const raw = run?.dirName || run?.id || "-";
  return raw.replace(/-[0-9a-fA-F]{8}$/, "");
}

// The longest run directory name the report can print: `NN-<role>`
// (two-digit sequence, a real role name).
function longestRunName() {
  const roles = [...new Set([...PLANNING_ROLES, ...REVIEW_ROLES, ...IMPLEMENTATION_ROLES])];
  return Math.max(...roles.map((role) => `NN-${role}`.length));
}

// One set of column widths for a whole report, so the planning, implementation
// and final-review tables line up with each other. ROLE and STATUS also carry
// report-independent minimums so separate reports line up too.
function reportColumnWidths(rows) {
  const widths = TABLE_COLUMNS.map((c, i) => Math.max(
    c.header.length,
    ...rows.map((row) => String(c.cell(row) ?? "").length),
  ));
  widths[0] = Math.max(widths[0], longestRunName());
  widths[2] = TASK_CELL_MAX;
  widths[3] = Math.max(widths[3], ...REPORT_STATUS_WORDS.map((word) => word.length));
  return widths;
}

// One aligned table for every stage: the header row repeated above the data
// rows (rule 2), a leading `›` in the left margin of every running row, and no
// trailing spaces on the last column. A report passes the shared `widths`; a
// direct caller without them keeps the per-table sizing.
function renderRows(rows, { indent = "    ", widths: sharedWidths = null, collectRows = null } = {}) {
  if (typeof collectRows === "function") collectRows(rows);
  const pad = typeof indent === "number" ? " ".repeat(Math.max(0, indent)) : String(indent);
  const cells = rows.map((row) => TABLE_COLUMNS.map((c) => String(c.cell(row) ?? "")));
  const widths = Array.isArray(sharedWidths) && sharedWidths.length === TABLE_COLUMNS.length
    ? sharedWidths
    : TABLE_COLUMNS.map((c, i) => (i === 2 ? TASK_CELL_MAX : Math.max(c.header.length, ...cells.map((row) => row[i].length))));
  const join = (row) => row.map((cell, i) => (i === TABLE_COLUMNS.length - 1 ? cell : cell.padEnd(widths[i]))).join("  ");
  const lines = [`${pad}${join(TABLE_COLUMNS.map((c) => c.header))}`];
  rows.forEach((row, i) => {
    // The running marker sits in the row's own left margin, two columns wide
    // before `› `, so it aligns with the table whatever its indent (rule 9).
    const prefix = row.running ? `${" ".repeat(Math.max(0, pad.length - 2))}› ` : pad;
    lines.push(`${prefix}${join(cells[i])}`.replace(/\s+$/, ""));
  });
  return lines;
}

// The planning TASK cell. Standalone PLAN/TASKS planning keeps the historical
// `plan/tasks` label (its planner writes and its reviewer reads both files).
// Standalone spec-stage runs record `spec/codemap`.
// SpecKit rows name the stage the run worked on (`spec`/`plan`/`tasks`) and
// GSD rows their stage (`discuss`/`research`/`plan`/`plan-check`), all from
// the stage recorded on the run at launch. A legacy run without that field
// keeps the old `plan/tasks` label rather than inventing a stage.
function planningStageLabel(run) {
  const raw = run?.planningStage ?? run?.stage ?? run?.planningStep ?? null;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const key = raw.trim().toLowerCase()
    .replace(/^(?:speckit|gsd)-/, "")
    .replace(/-revision-\d+$/, "")
    .replace(/-review-failed$/, "");
  return PLANNING_STAGE_LABELS[key] ?? key;
}
function reviewerGateName(run) {
  const candidates = [
    run?.gate,
    run?.planningGate,
    run?.planningStage,
    run?.stage,
    run?.planningStep,
    run?.step,
    run?.task,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      const norm = c.trim().toLowerCase()
        .replace(/^(?:speckit|gsd)-/, "")
        .replace(/-revision-\d+$/, "")
        .replace(/-review-failed$/, "");
      if (norm === "review-tasks" || norm.includes("review-tasks") || norm === "tasks") return "review-tasks";
      if (norm === "review-plan" || norm.includes("review-plan") || norm === "plan") return "review-plan";
      if (norm === "review-spec" || norm.includes("review-spec") || norm === "spec") return "review-spec";
    }
  }
  if (typeof run?.gate === "string" && run.gate.trim()) {
    const g = run.gate.trim().toLowerCase();
    if (g === "tasks") return "review-tasks";
    if (g === "plan") return "review-plan";
    if (g === "spec") return "review-spec";
    return g;
  }
  return null;
}

function plannerFindingsForRevision(run, model) {
  if (run?.planRevision === 0 && (!Array.isArray(run?.findings) || !run.findings.length)) {
    return null;
  }
  if (Array.isArray(run?.findings) && run.findings.length) return run.findings;
  if (Array.isArray(run?.reviewFeedback) && run.reviewFeedback.length) return run.reviewFeedback;
  if (Array.isArray(run?.review?.findings) && run.review.findings.length) return run.review.findings;

  const stage = planningStageLabel(run);
  const stateFeedback = model?.state?.reviewFeedback ?? run?.state?.reviewFeedback;
  if (stateFeedback && typeof stateFeedback === "object") {
    const candidateKeys = [
      stage ? `speckit-stage:${stage}` : null,
      stage === "spec" ? "speckit-stage:specify" : null,
      stage,
      "standalone-plan",
    ].filter(Boolean);
    for (const key of candidateKeys) {
      const slot = stateFeedback[key];
      const findings = slot?.findings ?? (Array.isArray(slot) ? slot : null);
      if (Array.isArray(findings) && findings.length) return findings;
    }
  }

  const runs = model?.runs ?? model?.planning?.runs ?? [];
  const idx = runs.indexOf(run);
  if (idx > 0) {
    for (let i = idx - 1; i >= 0; i--) {
      const prev = runs[i];
      if (roleOf(prev) === "plan_reviewer" && Array.isArray(prev.findings) && prev.findings.length) {
        return prev.findings;
      }
      if (roleOf(prev) === "planner") break;
    }
  }

  if (typeof run?.briefArtifacts === "string" && run.briefArtifacts) {
    return [run.briefArtifacts];
  }
  return null;
}

function planningTaskLabel(run, model = null) {
  const role = roleOf(run);
  if (role === "plan_reviewer") {
    const gate = reviewerGateName(run);
    if (gate === "review-tasks") return "spec/plan/tasks";
    if (gate === "review-plan") return "plan";
    if (gate === "review-spec") return "spec";
    return planningStageLabel(run) ?? "plan/tasks";
  }
  if (role === "planner") {
    if (run?.taskRef === "standalone-spec-planner") return "spec/codemap";
    if (run?.taskRef === "standalone-planning-planner") return "plan/tasks";
    if (typeof run?.briefArtifacts === "string" && run.briefArtifacts) {
      return run.briefArtifacts;
    }
    const findings = plannerFindingsForRevision(run, model);
    if (findings) {
      const files = artifactFilesFromFindings(findings);
      if (files) return files;
    }
    return planningStageLabel(run) ?? "plan/tasks";
  }
  return planningStageLabel(run) ?? "plan/tasks";
}

// A planning run as a shared-table row: standalone keeps `plan/tasks`, while
// SpecKit/GSD rows show the stage the run actually worked on.
function planningRow(run, model, tracker = null) {
  const capped = applyTaskCap(planningTaskLabel(run, model), planningNote(run, model));
  return {
    running: isRunning(run),
    role: roleCell(run),
    model: run?.displayModel ?? modelDisplay(run),
    task: capped.task,
    status: runStatusCell(run),
    duration: durationCell(run, model?.now ?? null),
    snapshot: snapshotCell(run),
    price: priceCell(run),
    tokens: priceCell(run),
    context: contextCell(run),
    turns: turnsCell(run),
    started: startedCell(run, tracker, model?.missionStartedAt),
    note: capped.note,
  };
}

// The capped `findings →` block under a failed reviewer row (rule 3).
export const FINDING_MAX_CHARS = 90;
export function shortenFinding(text, max = FINDING_MAX_CHARS) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  if (s.length <= max) return s;
  const cut = s.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  const body = (space > Math.floor(max / 2) ? cut.slice(0, space) : cut).replace(/[\s,;:.\-]+$/, "");
  return `${body}…`;
}

export function renderFindings(findings, { runId = null, indent = "      " } = {}) {
  const pad = typeof indent === "number" ? " ".repeat(Math.max(0, indent)) : String(indent);
  const bodyPad = " ".repeat(pad.length + "findings → ".length);
  const list = (Array.isArray(findings) ? findings : []).map(String);
  const lines = [];
  list.slice(0, 2).forEach((finding, i) => {
    const body = `${i + 1}. ${shortenFinding(finding)}`;
    lines.push(i === 0 ? `${pad}findings → ${body}` : `${bodyPad}${body}`);
  });
  if (list.length > 2) {
    const dir = runId || "<run>";
    // Backlog #35f: the overflow line starts under `2.`, which keeps it part
    // of the numbered findings block instead of looking like a new label.
    lines.push(`${bodyPad}+${list.length - 2} more → runs/${dir}/result.json`);
  }
  return lines;
}

// Backlog #3 (2026-12-11) Part 1: `=== BASELINE CHECK STAGE ===` before PLANNING STAGE.
// One live row per command: `#  KIND  COMMAND  STATUS  DURATION  NOTE`.
export function renderBaselineCheckStage(model) {
  const bc = model?.baselineCheck;
  if (!bc) return "";

  if (bc.status === "skipped") {
    if (bc.skipReason === "disabled") {
      return "=== BASELINE CHECK STAGE ===  – SKIPPED (baseline_check is off in config)";
    }
    return "=== BASELINE CHECK STAGE ===  – SKIPPED (no gate or extra commands configured)";
  }

  const entries = Array.isArray(bc.entries) ? bc.entries : [];
  const reusedCount = entries.filter((e) => e.reuseStatus === "reused").length;
  const savedMs = entries
    .filter((e) => e.reuseStatus === "reused")
    .reduce((sum, e) => sum + (typeof e.reusedFromDurationMs === "number" && Number.isFinite(e.reusedFromDurationMs) ? e.reusedFromDurationMs : 0), 0);
  const reuseHeadSuffix = reusedCount > 0
    ? (savedMs > 0 ? ` (${reusedCount} reused, saved ${formatClock(savedMs)})` : ` (${reusedCount} reused)`)
    : (bc.reuseSummary?.mode === "full_rerun" && bc.reuseSummary?.reason ? ` · full re-run (${bc.reuseSummary.reason})` : "");
  let head;
  if (bc.status === "running") {
    const stamp = formatStamp(bc.startedAt);
    const hmMatch = stamp.match(/\b(\d{2}:\d{2}):\d{2}\b/);
    const hhmm = hmMatch ? hmMatch[1] : stamp;
    const nowMs = model?.now != null
      ? (typeof model.now === "number" ? model.now : Date.parse(model.now))
      : Date.now();
    const startMs = bc.startedAt ? Date.parse(bc.startedAt) : NaN;
    const elapsedMs = Number.isFinite(nowMs) && Number.isFinite(startMs) && nowMs >= startMs ? nowMs - startMs : 0;
    head = `=== BASELINE CHECK STAGE ===  ● RUNNING since ${hhmm} · ${formatClock(elapsedMs)} · ${bc.doneCount} of ${bc.totalCount} done${reuseHeadSuffix}`;
  } else if (bc.status === "passed") {
    const atText = bc.finishedAt ? ` at ${formatStamp(bc.finishedAt)}` : "";
    head = `=== BASELINE CHECK STAGE ===  ✓ PASSED${atText} · ${bc.passedCount} of ${bc.totalCount} passed${reuseHeadSuffix}`;
  } else if (bc.status === "accepted") {
    const atText = bc.finishedAt ? ` at ${formatStamp(bc.finishedAt)}` : "";
    head = `=== BASELINE CHECK STAGE ===  ✓ ACCEPTED${atText} · ${bc.passedCount} passed, ${bc.failedCount} failed (accepted)`;
  } else if (bc.status === "interrupted") {
    const reasonText = bc.interruptedReason ? ` (${bc.interruptedReason})` : "";
    head = `=== BASELINE CHECK STAGE ===  ⚠ INTERRUPTED${reasonText} · ${bc.doneCount ?? 0} of ${bc.totalCount ?? entries.length} done`;
  } else {
    const atText = bc.finishedAt ? ` at ${formatStamp(bc.finishedAt)}` : "";
    head = `=== BASELINE CHECK STAGE ===  ✗ FAILED${atText} · ${bc.passedCount} passed, ${bc.failedCount} failed${reuseHeadSuffix}`;
  }

  const out = [head];
  if (entries.length) {
    const displayStatus = (e) => {
      if (e.reuseStatus === "reused" && e.status === "PASSED") return "REUSED";
      if (e.reuseStatus === "targeted" && e.status === "PASSED") return "TARGETED";
      if (e.reuseStatus === "targeted" && e.status === "FAILED") return "FAILED (TARGETED)";
      if (e.reuseStatus === "rerun" && e.status === "PASSED") return "RE-RUN";
      if (e.reuseStatus === "rerun" && e.status === "FAILED") return "FAILED (RE-RUN)";
      return String(e.status || "WAITING");
    };
    const rows = entries.map((e, idx) => ({
      num: String((Number.isInteger(e.index) ? e.index : idx) + 1),
      kind: String(e.kind || "gate"),
      command: String(e.command || ""),
      status: displayStatus(e),
      duration: e.status === "RUNNING"
        ? `${elapsedSince(e.startedAt ?? bc.startedAt, model?.now ?? new Date().toISOString()) ?? formatClock(0)}…`
        : (e.reuseStatus === "reused" && e.status === "PASSED"
            ? "-"
            : ((typeof e.durationMs === "number" && Number.isFinite(e.durationMs) && (e.status === "PASSED" || e.status === "FAILED"))
                ? formatClock(e.durationMs)
                : "-")),
      note: e.note ? String(e.note) : (e.reuseReason ? String(e.reuseReason) : "-"),
    }));
    const wNum = Math.max(1, ...rows.map((r) => r.num.length));
    const wKind = Math.max(4, ...rows.map((r) => r.kind.length));
    const wCmd = Math.max(7, ...rows.map((r) => r.command.length));
    const wStatus = Math.max(6, ...rows.map((r) => r.status.length));
    const wDur = Math.max(8, ...rows.map((r) => r.duration.length));
    const fmt = (r) => `  ${r.num.padEnd(wNum)}  ${r.kind.padEnd(wKind)}  ${r.command.padEnd(wCmd)}  ${r.status.padEnd(wStatus)}  ${r.duration.padEnd(wDur)}  ${r.note}`;
    out.push(fmt({ num: "#", kind: "KIND", command: "COMMAND", status: "STATUS", duration: "DURATION", note: "NOTE" }));
    for (const r of rows) out.push(fmt(r));
  }

  if (bc.status === "failed") {
    const summaryLines = formatFailureSummaryLines(bc.failureSummary || [], { indent: "    " });
    if (summaryLines.length) {
      out.push("  Failing before the mission starts:");
      out.push(...summaryLines);
    }
    out.push(`  BASELINE CHECK: ${bc.failedCount} checks already fail before the mission starts (list below).`);
    if (bc.hasInfraFailure) {
      out.push("    Fix them, commit the fixes, then run: ap run   (Recommended)");
      out.push("  Note: Infrastructure failure(s) detected — fix the environment/command first (cannot be accepted).");
    } else {
      out.push("  Choose one:");
      out.push("    1) Fix them, commit the fixes, then run: ap run   (Recommended)");
      out.push("    2) Continue with the old failures: ap run --accept-baseline");
    }
    const fixPath = bc.fixPromptPath || (model?.mission ? `.autopilot/missions/${model.mission}/BASELINE-FIX.md` : null);
    if (fixPath) {
      out.push(`  Ready-to-paste fix prompt: ${fixPath}`);
    }
  } else if (bc.status === "accepted") {
    const acceptedLines = formatAcceptedBaselineLines(bc, { indent: "    " });
    if (acceptedLines.length) {
      out.push("  Accepted baseline failures:");
      out.push(...acceptedLines);
    }
  }

  return out.join("\n");
}

// `=== PLANNING STAGE ===  ✓ PASSED at <time> · <price> · <time> (N review
// rounds, R revision of M)`; one `Round N` block per review round, each with
// its own table and the reviewer's findings under the reviewer row.
export function renderPlanningStage(model, { widths = null, collectRows = null, tracker = null } = {}) {
  const planning = model?.planning || { status: "not_started", rounds: [], runs: [], revision: null };
  const dayTracker = tracker || { lastDay: dateDay(model?.missionStartedAt) };
  const runs = Array.isArray(planning.runs) ? planning.runs : [];
  const rounds = Array.isArray(planning.rounds) ? planning.rounds : [];
  const stageRuns = runs.filter((r) => !isPostImplementationInterruptedPlanningRun(r, model?.phases?.length, model?.runs));
  const price = sumPrice(stageRuns);
  const duration = sumDurationMs(stageRuns);
  const roundsCount = rounds.filter((round) => (round.runs || []).some((r) => roleOf(r) === "plan_reviewer")).length;
  const inSpecOnly = planning.revision == null && typeof planning.specRevision === "number";
  const revision = inSpecOnly
    ? planning.specRevision
    : (typeof planning.revision === "number" ? planning.revision : 0);
  const planMaxRevisions = Number(model?.layout?.retries?.plan_revisions ?? model?.policy?.max_plan_revisions);
  const specMaxRevisions = Number(model?.layout?.retries?.spec_revisions ?? model?.policy?.max_spec_revisions);
  const maxRevisions = inSpecOnly && Number.isFinite(specMaxRevisions) ? specMaxRevisions : planMaxRevisions;

  // Rule 7 (backlog #7): nothing is shown before it starts - a planning stage
  // with no runs renders nothing, so no `○ NOT STARTED` placeholder.
  if (planning.status === "not_started" && !runs.length) return "";

  const passedAtText = () => {
    const approvingReviewer = [...stageRuns].reverse().find((r) => roleOf(r) === "plan_reviewer" && isDecision(r, "PASS"));
    const approveEnd = approvingReviewer ? runEndAt(approvingReviewer) : null;
    if (approveEnd) return ` at ${formatStamp(approveEnd)}`;
    const ends = stageRuns
      .map((run) => runEndAt(run))
      .filter(Boolean)
      .map((stamp) => ({ stamp, at: Date.parse(stamp) }))
      .filter((e) => Number.isFinite(e.at));
    if (ends.length) {
      const last = ends.reduce((max, e) => (e.at > max.at ? e : max), ends[0]);
      return ` at ${formatStamp(last.stamp)}`;
    }
    return "";
  };

  let marker;
  let atText = "";
  let detail = "";
  if (planning.status === "passed") {
    marker = "✓ PASSED";
    atText = passedAtText();
    detail = ` · ${formatTokens(price)} · ${formatClock(duration)}`;
  } else if (planning.status === "in_progress") {
    if (model?.status === "COMPLETED") {
      marker = "✓ PASSED";
      atText = passedAtText();
      detail = ` · ${formatTokens(price)} · ${formatClock(duration)}`;
    } else {
      marker = "● IN PROGRESS";
      detail = ` · ${formatTokens(price)} so far`;
    }
  } else {
    const terminal = terminalStageMarker(planning.status, price);
    if (terminal) {
      marker = terminal.marker;
      detail = terminal.detail;
    } else {
      marker = "○ NOT STARTED";
    }
  }

  let counts = "";
  if (planning.status !== "not_started") {
    const roundLabel = `${roundsCount} review round${roundsCount === 1 ? "" : "s"}`;
    const revisionLabel = Number.isFinite(maxRevisions)
      ? `${revision} revision${revision === 1 ? "" : "s"} of ${maxRevisions}`
      : `${revision} revision${revision === 1 ? "" : "s"}`;
    counts = ` (${roundLabel}, ${revisionLabel})`;
  }

  const roundApproved = (round) => (round.runs || []).some((run) => roleOf(run) === "plan_reviewer" && isDecision(run, "PASS"));
  const out = [`=== PLANNING STAGE ===  ${marker}${atText}${detail}${counts}`];
  rounds.forEach((round, i) => {
    let header = `  Round ${round.number}`;
    if (typeof round.revision === "number" && round.revision > 0) {
      const standaloneSpec = runs.some((run) => run?.taskRef?.startsWith("standalone-spec-"));
      const ref = round.runs?.find((run) => run?.taskRef)?.taskRef ?? "";
      const gate = ref.startsWith("standalone-spec-") ? "spec/codemap"
        : (standaloneSpec && ref.startsWith("standalone-planning-") ? "plan/tasks" : round.gate);
      const roundMax = (gate === "spec/codemap" && Number.isFinite(specMaxRevisions)) ? specMaxRevisions : planMaxRevisions;
      const max = Number.isFinite(roundMax) ? ` of ${roundMax}` : "";
      const gatePrefix = gate ? `${gate} ` : "";
      header += ` (${gatePrefix}revision ${round.revision}${max})`;
    }
    out.push(header);
    out.push(...renderRows((round.runs || []).map((run) => planningRow(run, model, dayTracker)), { widths, collectRows }));
    const passed = planning.status === "passed" || rounds.slice(i + 1).some(roundApproved);
    if (passed) return;
    for (const run of round.runs || []) {
      if (Array.isArray(run.findings) && run.findings.length) {
        out.push(...renderFindings(run.findings, { runId: run.dirName || run.id }));
      }
    }
  });
  return out.join("\n");
}

function label(text) {
  return `${text}:`.padEnd(8) + " ";
}

const CURRENT_RUN_LABEL_PAD = 15;
function currentRunLabel(text) {
  return `${text}:`.padEnd(CURRENT_RUN_LABEL_PAD) + " ";
}

function formatQuotaWaitStatus(w) {
  if (!w || typeof w !== "object") return null;
  if (w.next || w.adapter || w.model) {
    const next = w.next
      || (w.model ? canonicalModelId({ adapter: w.adapter || "", model: w.model }) : null)
      || (w.adapter ? `${w.adapter}/default` : "unknown");
    const time = w.time
      || (w.resumeAt ? formatStamp(w.resumeAt).slice(11, 16) : null)
      || (w.resetAt ? formatStamp(w.resetAt).slice(11, 16) : null);
    const dur = w.duration
      || (w.waitMs != null && Number.isFinite(Number(w.waitMs)) ? formatWaitDuration(Number(w.waitMs)) : null);
    return `WAITING FOR QUOTA RESET · next: ${next}${time ? ` at ${time}` : ""}${dur ? ` (in ${dur})` : ""}`;
  }
  if (w.time) return `RUNNING · waiting for rate limit reset at ${w.time}`;
  return null;
}

function statusText(model) {
  if ((!model?.status || model.status === "RUNNING") && model?.networkWait?.down) return `NETWORK DOWN since ${formatStamp(model.networkWait.downSince).slice(11, 16)} — waiting (next check in ${model.networkWait.waitSec}s)`;
  if ((!model?.status || model.status === "RUNNING") && model?.networkWait?.role) return `RUNNING · waiting for network (${model.networkWait.elapsedMin}/${model.networkWait.maxWaitMin} min, retrying ${model.networkWait.role})`;
  const quotaStatus = (!model?.status || model.status === "RUNNING")
    ? formatQuotaWaitStatus(model?.quotaWait || model?.rateLimitWait)
    : null;
  if (quotaStatus) return quotaStatus;
  if (model?.status && model.status !== "RUNNING") return model.stopLine || model.status;
  return model?.status || "RUNNING";
}

// Phase names may carry a `Phase N — ` prefix; the Stage/`Total:` lines quote
// only the descriptive remainder.
function stripPhasePrefix(name) {
  if (typeof name !== "string" || !name) return null;
  // Accept both the em dash ("Phase 2 — Wiring") and the standalone planning
  // adapter's TASKS.md heading form ("Phase 2: Wiring").
  const stripped = name.replace(/^Phase\s+\S+\s*[—–:-]\s*/, "").trim();
  return stripped || name;
}

// A phase is labelled by the number it was actually run at, but quotes the
// heading's OWN number when the planner numbered phases out of run order:
// `Phase 9 (6/9) — Prepare fixtures`. In-order phases keep the existing
// `Phase 6/9` text exactly (backlog #3).
function phaseNumberLabel(headingNumber, position, total) {
  const heading = Number(headingNumber);
  const at = Number(position);
  if (!Number.isFinite(heading) || !Number.isFinite(at) || heading === at) return `${position}/${total}`;
  return `${heading} (${position}/${total})`;
}

// Total attempts a phase allows = one more than the implementation failure
// budget (the first attempt plus `budget` retries), default 4.
function attemptLimit(model) {
  const raw = Number(model?.policy?.failure_budgets?.implementationFailureBudget);
  if (Number.isInteger(raw) && raw >= 0) return raw + 1;
  return 4;
}

function operatorResetBudget(model, domain) {
  return Array.isArray(model?.operatorResetBudgets) && model.operatorResetBudgets.includes(domain);
}

// `attempt 2 of 4`, or `attempt 6` when a budget reset pushed the table
// attempt past the limit.
function attemptText(attempt, model) {
  const limit = attemptLimit(model);
  if (Number(attempt) > limit) {
    return `attempt ${attempt}`;
  }
  return `attempt ${attempt} of ${limit}`;
}

function finalGateRunningBeforeReview(model) {
  const g = finalGateOf(model?.gates);
  return Boolean(g && g.status === "running" && !(model?.finalReview?.runs?.length));
}

function formatFinalFixRoundPhrase(used, limit, { plural = false, afterReset = false } = {}) {
  const noun = plural ? "fix rounds" : "fix round";
  if (!(Number.isFinite(limit) && limit > 0)) return `${noun} ${used}`;
  if (used > limit) {
    const suffix = afterReset ? ", after reset" : "";
    return plural ? `${noun} ${used} (limit ${limit}${suffix})` : `${noun} ${used} (limit ${limit}${suffix})`;
  }
  return `${noun} ${used} of ${limit}`;
}

export function stageText(model) {
  // Backlog #43: a finished mission has no current stage — the PIPELINE
  // STATE line reads `Stage: done` (never a stale phase/attempt or a
  // fix-round counter).
  const status = String(model?.status ?? "").toUpperCase();
  if (status === "COMPLETED" || status === COMPLETED_WITH_ACCEPTED_BASELINE || status === "CANCELLED") return "done";
  const stage = model?.stage;
  if (stage === "BASELINE CHECK") return "baseline check";
  if (stage === "STARTING") return "STARTING";
  if (stage === "PLANNING") {
    if (model?.planningOnlyDone || model?.statusInfo?.planningOnlyDone || (model?.state && planningOnlyDone(model.state, model.runs))) {
      return "PLANNING — done (tasks ready)";
    }
    return "PLANNING";
  }
  if (stage === "FINAL REVIEW") {
    const limit = Number(model?.policy?.final_review_fix_rounds);
    const used = Number(model?.finalReview?.fixRoundsUsed);
    if (Number.isFinite(limit) && limit > 0 && Number.isFinite(used) && used > 0) {
      return `FINAL REVIEW · ${formatFinalFixRoundPhrase(used, limit, { afterReset: Boolean(model?.finalReview?.resetByOperator) })}`;
    }
    if (finalGateRunningBeforeReview(model)) return "FINAL REVIEW (final gate)";
    return "FINAL REVIEW";
  }
  if (stage !== "IMPLEMENTATION") return "STARTING";
  const phase = model?.phaseNumber;
  const total = Array.isArray(model?.phases) ? model.phases.length : 0;
  const name = stripPhasePrefix(model?.phaseName);
  let text = "IMPLEMENTATION";
  if (phase != null && total > 0) {
    text += ` — Phase ${phaseNumberLabel(model?.phaseHeadingNumber, phase, total)}${name ? ` "${name}"` : ""}`;
  }
  const attempt = model?.attempt;
  if (attempt != null) text += ` · ${attemptText(attempt, model)}`;
  return text;
}

function formatBudgetEntry(model, b) {
  const base = b.used > b.limit && operatorResetBudget(model, b.domain)
    ? `${b.domain}=${b.used} (limit ${b.limit}, reset by operator)`
    : `${b.domain}=${b.used}/${b.limit}`;
  return b.earlier > 0 ? `${base} (${b.earlier} in earlier phases)` : base;
}

function formatBudgetOrFallback(model, domain, layoutKey, legacyKey) {
  const budgets = Array.isArray(model?.budgets) ? model.budgets : [];
  const b = budgets.find((x) => x.domain === domain);
  if (b) {
    return formatBudgetEntry(model, b);
  }
  const limit = model?.layout?.retries?.[layoutKey] ?? model?.policy?.failure_budgets?.[legacyKey];
  if (limit !== undefined && limit !== null) {
    return `${domain}=${limit}`;
  }
  return null;
}

function budgetsText(model) {
  const budgets = Array.isArray(model?.budgets) ? model.budgets : [];
  if (!budgets.length) return "-";
  return budgets.map((b) => formatBudgetEntry(model, b)).join("  ");
}

// Time the mission spent with no live orchestrator (backlog #35c): every
// recorded interruption or `orchestrator_exit` opens a gap that closes at the
// next run's start. Overlapping records (an exit event and the run's own
// interruption stamp) are merged so the same downtime is never subtracted
// twice. Returns null when the data cannot tell us (no stamps at all).
function missionDowntimeMs(model, start, end) {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const runs = Array.isArray(model?.runs) ? model.runs : [];
  const starts = runs
    .map((r) => Date.parse(r?.started_at ?? r?.startedAt))
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  const nextStartAfter = (at) => starts.find((t) => t > at) ?? null;
  const interruptions = [];
  for (const run of runs) {
    const at = Date.parse(run?.interrupted_at);
    if (Number.isFinite(at)) interruptions.push(at);
  }
  for (const e of getEventsByType(model?.events, model)?.get("orchestrator_exit") || []) {
    const at = Date.parse(e.at);
    if (Number.isFinite(at)) interruptions.push(at);
  }
  if (!interruptions.length) return null;
  const gaps = [];
  for (const at of interruptions.sort((a, b) => a - b)) {
    const resume = nextStartAfter(at);
    if (resume == null) continue;
    const from = Math.max(startMs, at);
    const to = Math.min(endMs, resume);
    if (to > from) gaps.push([from, to]);
  }
  gaps.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cursor = null;
  for (const [from, to] of gaps) {
    if (cursor == null || from > cursor.end) {
      total += to - from;
      cursor = { end: to };
    } else if (to > cursor.end) {
      total += to - cursor.end;
      cursor.end = to;
    }
  }
  return total;
}

function elapsedText(model) {
  const start = model?.missionStartedAt;
  if (!start) return null;
  // For ended missions, use the mission end time; for running missions, use now.
  const end = model?.missionEndedAt ?? model?.now;
  if (!end) return null;
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const downtime = missionDowntimeMs(model, start, end);
  // No interruption data: the wall-clock figure is all we have, and says so.
  if (downtime == null) return `${formatClock(ms)} wall`;
  return formatClock(Math.max(0, ms - downtime));
}

// `Retries: spec_revisions=2/3 · plan_revisions=0/10 · implementation=0/4 · verification=0/4 · final_review_fix_rounds=0/2 · extra_sessions_per_task=5 · escalate_after_not_fixed=2`
// With trouble: `... implementation=1/4 (2 in earlier phases) · ... · adapter=1/3`
const RETRY_KEYS = ["spec_revisions", "plan_revisions", "implementation", "verification", "final_review_fix_rounds", "extra_sessions_per_task", "escalate_after_not_fixed", "adapter", "infrastructure"];
function retriesText(model) {
  const layoutRetries = model?.layout?.retries && typeof model.layout.retries === "object" ? model.layout.retries : null;
  const policy = model?.policy && typeof model.policy === "object" ? model.policy : {};
  const parts = [];

  // spec_revisions — when framework is standalone AND (the mission has at least one "standalone-spec-" run OR workflow.standalone_spec === true).
  const isStandalone = (model?.framework || "").toLowerCase() === "standalone";
  const workflow = model?.workflow ?? model?.layout?.workflow ?? model?.policy?.workflow ?? model?.state?.workflow;
  const standaloneSpecConfiguredOn = Boolean(workflow && (workflow.standalone_spec === true || workflow.standaloneSpec === true));
  const hasSpecRun = typeof model?.planning?.specRevision === "number" ||
    Boolean(model?.planning?.runs?.some((r) => r.taskRef && r.taskRef.startsWith("standalone-spec-")));
  if (isStandalone && (hasSpecRun || standaloneSpecConfiguredOn)) {
    const specLimit = layoutRetries?.spec_revisions ?? policy?.max_spec_revisions;
    if (specLimit !== undefined && specLimit !== null && Number.isFinite(Number(specLimit))) {
      let used;
      if (typeof model?.planning?.specRevision === "number") {
        used = model.planning.specRevision;
      } else if (hasSpecRun) {
        used = 0;
      } else {
        used = Number(model?.state?.standaloneSpecReview?.revision) || 0;
      }
      parts.push(`spec_revisions=${used}/${specLimit}`);
    }
  }

  // plan_revisions — used = planning.revision, limit from layout.retries / policy.max_plan_revisions
  const planLimit = layoutRetries?.plan_revisions ?? policy?.max_plan_revisions;
  const planUsed = typeof model?.planning?.revision === "number" ? model.planning.revision : 0;
  if (planLimit !== undefined && planLimit !== null && Number.isFinite(Number(planLimit))) {
    parts.push(`plan_revisions=${planUsed}/${planLimit}`);
  }

  // implementation
  const implPart = formatBudgetOrFallback(model, "implementation", "implementation", "implementationFailureBudget");
  if (implPart) parts.push(implPart);

  // precheck
  const precheckPart = formatBudgetOrFallback(model, "precheck", "precheck", "precheckFailureBudget");
  if (precheckPart) parts.push(precheckPart);

  // verification
  const verifPart = formatBudgetOrFallback(model, "verification", "verification", "verificationFailureBudget");
  if (verifPart) parts.push(verifPart);

  // final_review_fix_rounds — used = model.finalReview.fixRoundsUsed (0 when absent), limit from layout/policy
  const frLimit = layoutRetries?.final_review_fix_rounds ?? policy?.final_review_fix_rounds;
  if (frLimit !== undefined && frLimit !== null && Number.isFinite(Number(frLimit))) {
    const frLimitNum = Number(frLimit);
    const frUsed = Number(model?.finalReview?.fixRoundsUsed) || 0;
    if (frLimitNum > 0 && frUsed > frLimitNum) {
      const suffix = model?.finalReview?.resetByOperator ? ", after reset" : "";
      parts.push(`final_review_fix_rounds=${frUsed} (limit ${frLimitNum}${suffix})`);
    } else {
      parts.push(`final_review_fix_rounds=${frUsed}/${frLimit}`);
    }
  }

  // extra_sessions_per_task — limit only
  const extraLimit = layoutRetries?.extra_sessions_per_task ?? policy?.continuation_allowance;
  if (extraLimit !== undefined && extraLimit !== null && Number.isFinite(Number(extraLimit))) {
    parts.push(`extra_sessions_per_task=${extraLimit}`);
  }

  // escalate_after_not_fixed — limit only (omit when absent)
  const escLimit = layoutRetries?.escalate_after_not_fixed ?? policy?.escalate_after_not_fixed;
  if (escLimit !== undefined && escLimit !== null && Number.isFinite(Number(escLimit))) {
    parts.push(`escalate_after_not_fixed=${escLimit}`);
  }

  // adapter — from model.budgets, ONLY when used > 0
  const adapterBudget = (Array.isArray(model?.budgets) ? model.budgets : []).find((b) => b.domain === "adapter");
  if (adapterBudget && adapterBudget.used > 0) {
    parts.push(formatBudgetEntry(model, adapterBudget));
  }

  // infrastructure — from model.budgets, ONLY when used > 0
  const infraBudget = (Array.isArray(model?.budgets) ? model.budgets : []).find((b) => b.domain === "infrastructure");
  if (infraBudget && infraBudget.used > 0) {
    parts.push(formatBudgetEntry(model, infraBudget));
  }

  return parts.length ? parts.join(" · ") : "-";
}

function splitPart(name, runs, inProgress) {
  return `${name} ${formatTokens(sumPrice(runs))}${inProgress ? " so far" : ""}`;
}

// `Total: <price> · elapsed <time> (call backstop <mins>m) (planning <p> · phase N <p> · final review <p>)`
// One-role-call backstop from `layout.time_limits.call_backstop_minutes` (v4,
// old `mission_timeout_minutes` still read) or `policy.relay_timeout_ms` (legacy).
export function totalText(model) {
  const allRuns = Array.isArray(model?.runs) ? model.runs : [];
  const parts = [];
  const ended = isMissionEnded(model?.status);
  const planningRuns = model?.planning?.runs || [];
  if (planningRuns.length) parts.push(splitPart("planning", planningRuns, !ended && model?.stage === "PLANNING"));
  for (const phase of model?.phases || []) {
    if ((phase.runs || []).length) {
      const current = !ended && model?.stage === "IMPLEMENTATION" && phase.number === model?.phaseNumber;
      parts.push(splitPart(`phase ${phase.number}`, phase.runs, current));
    }
  }
  const finalRuns = model?.finalReview?.runs || [];
  if (finalRuns.length) {
    const finalInProgress = !ended && model?.stage === "FINAL REVIEW" && model?.finalReview?.status !== "passed";
    parts.push(splitPart("final review", finalRuns, finalInProgress));
  }

  let line = formatTokens(sumPrice(allRuns));
  const elapsed = elapsedText(model);
  if (elapsed) line += ` · elapsed ${elapsed}`;

  // One-role-call backstop (never a whole-mission limit).
  const layoutTimeLimits = model?.layout?.time_limits && typeof model.layout.time_limits === "object" ? model.layout.time_limits : null;
  const policy = model?.policy && typeof model.policy === "object" ? model.policy : {};
  let callBackstopMins = layoutTimeLimits?.call_backstop_minutes ?? layoutTimeLimits?.mission_timeout_minutes;
  if (callBackstopMins === undefined || callBackstopMins === null) {
    if (policy.relay_timeout_ms != null && Number.isFinite(policy.relay_timeout_ms)) {
      callBackstopMins = Math.round(policy.relay_timeout_ms / 60000);
    }
  }
  if (callBackstopMins != null && Number.isFinite(callBackstopMins) && callBackstopMins > 0) {
    line += ` (call backstop ${callBackstopMins}m)`;
  }

  if (parts.length) line += ` (${parts.join(" · ")})`;
  return line;
}

// `Caps: planner 750K/40t/2s · plan_reviewer 300K/30t/1s · … (tokens/turns/sessions per session)` from
// `layout.caps.<role>.max_tokens/max_turns/extra_sessions` (v4) with legacy `policy.caps` fallback.
const CAP_ROLE_ORDER = ["planner", "plan_reviewer", "implementer", "code_reviewer", "verifier"];
export function capsText(model) {
  const layoutCaps = model?.layout?.caps && typeof model.layout.caps === "object" ? model.layout.caps : null;
  const legacyCaps = model?.policy?.caps && typeof model.policy.caps === "object" ? model.policy.caps : {};
  const freeModelMaxTurns = model?.layout?.roles?.free_models?.max_turns ?? model?.policy?.free_model_turns_cap ?? null;

  function getCap(role, key) {
    const v4 = layoutCaps?.[role]?.[key];
    if (v4 !== undefined && v4 !== null) return v4;
    const legacyKey = key === "max_turns" ? "max_turns" : key === "max_tokens" ? "max_tokens" : key === "extra_sessions" ? "extra_sessions" : key;
    return legacyCaps[role]?.[legacyKey] ?? legacyCaps[role]?.[key.replace("_", "")] ?? null;
  }

  const known = CAP_ROLE_ORDER.filter((role) => layoutCaps?.[role] || legacyCaps[role]);
  const extra = [...new Set([...Object.keys(layoutCaps || {}), ...Object.keys(legacyCaps)])].filter((role) => !CAP_ROLE_ORDER.includes(role) && role !== "implementer" && role !== "task_size_target_turns" && role !== "max_phase_tasks" && role !== "min_phase_tasks" && role !== "mission_token_backstop" && role !== "final_review_max_turns");
  const roles = [...known, ...extra];
  if (!roles.length && freeModelMaxTurns == null) return "-";

  const parts = roles.map((role) => {
    const maxTokens = getCap(role, "max_tokens");
    const maxTurns = getCap(role, "max_turns");
    const extraSessions = getCap(role, "extra_sessions");
    const tokensStr = maxTokens != null ? formatTokens(maxTokens) : "?";
    const turnsStr = maxTurns != null ? `${maxTurns}t` : "?t";
    const sessionsStr = extraSessions != null ? `${extraSessions}s` : "?s";
    return `${role} ${tokensStr}/${turnsStr}/${sessionsStr}`;
  });

  let result = `${parts.join(" · ")} (tokens/turns/sessions per session)`;
  if (freeModelMaxTurns != null) {
    result += ` · free-model max turns: ${freeModelMaxTurns}`;
  }
  return result;
}

// `Skill:` names the skill copy the orchestrator runs. autopilot records it on
// the mission state (`skill-copy.mjs`) at run start as {version, mode, path};
// older runs have no record and keep the explicit not-recorded label.
export function skillText(model) {
  const skill = model?.skill;
  if (skill && (skill.version || skill.mode || skill.path)) {
    const mode = skill.mode || "production";
    const at = skill.syncedAt ? formatStamp(skill.syncedAt).slice(0, 16) : null;
    const head = [skill.version, mode, skill.path || "-"].filter((value) => value != null && value !== "").join(" · ");
    return `${head}${at ? ` (synced ${at})` : ""}`;
  }
  return "unknown · skill copy location not recorded";
}

// Labels for planning framework: standalone -> "standalone", speckit -> "SpecKit", gsd -> "GSD".
export function frameworkLabel(framework) {
  if (!framework || typeof framework !== "string") return null;
  const lower = framework.trim().toLowerCase();
  if (lower === "standalone") return "standalone";
  if (lower === "speckit") return "SpecKit";
  if (lower === "gsd") return "GSD";
  return framework;
}

// `Command:` names the entry command that started the run. autopilot records
// it on the mission state (`skill-copy.mjs` recordCommand) at run start as
// {name, stopAfter}; older runs have no record and print nothing. When the
// mission's framework is known, it is appended (e.g. ` · SpecKit`). When
// state.command is missing but the framework is known, prints `- · SpecKit`.
// When both are missing, prints nothing (returns null).
export function commandText(model) {
  const name = model?.command?.name;
  const fLabel = frameworkLabel(model?.framework);
  if (!name) {
    if (fLabel) return `- · ${fLabel}`;
    return null;
  }
  const stopAfter = model.command.stopAfter;
  const base = `ap ${name} (${stopAfter ? `stops after ${stopAfter}` : "full loop"})`;
  if (fLabel) return `${base} · ${fLabel}`;
  return base;
}

function formatMinuteStamp(val) {
  if (!val) return "-";
  const stamp = formatStamp(val);
  if (stamp === "-" || !stamp.includes(" ")) return stamp;
  const [d, t] = stamp.split(" ");
  return `${d} ${t.slice(0, 5)}`;
}

function missionStartTimestamp(model) {
  return model?.missionStartedAt
    ?? model?.state?.planningStartedAt
    ?? (Array.isArray(model?.runs) && model.runs.length ? (model.runs[0]?.started_at ?? model.runs[0]?.startedAt) : null);
}

function missionEndTimestamp(model) {
  if (model?.missionEndedAt) return model.missionEndedAt;
  if (model?.planningOnlyDone || model?.statusInfo?.planningOnlyDone) {
    const runs = model?.planning?.runs || (Array.isArray(model?.runs) ? model.runs.filter((r) => PLANNING_ROLES.has(roleOf(r))) : []);
    const ends = runs
      .map((r) => runEndAt(r))
      .filter(Boolean)
      .map((stamp) => ({ stamp, at: Date.parse(stamp) }))
      .filter((e) => Number.isFinite(e.at));
    if (ends.length) {
      const last = ends.reduce((max, e) => (e.at > max.at ? e : max), ends[0]);
      return last.stamp;
    }
    if (model?.state?.updatedAt) return model.state.updatedAt;
  }
  return null;
}

function startedHeaderText(model) {
  const start = missionStartTimestamp(model);
  const startFmt = formatMinuteStamp(start);
  const status = String(model?.status || "").toUpperCase();
  const isFinished = ["COMPLETED", "CANCELLED", "ESCALATED"].includes(status) || model?.planningOnlyDone || model?.statusInfo?.planningOnlyDone;
  const end = missionEndTimestamp(model);
  if (isFinished && end) {
    const endFmt = formatMinuteStamp(end);
    return `${startFmt} · finished ${endFmt}`;
  }
  return startFmt;
}

// `Browser:` header line (+ indented `fix:` line) from the latest
// `browser_status` event; nothing before the first verifier check.
function browserHeaderLines(model) {
  const b = model?.browserStatus;
  if (!b || typeof b.line !== "string") return [];
  const lines = [label("Browser") + b.line];
  if (b.fix) lines.push(" ".repeat(label("Browser").length) + `fix: ${b.fix}`);
  return lines;
}

// `=== [<stamp> — ]PIPELINE STATE ===` block (watcher.md Sections): mission,
// started, status, command, stage, retries, totals, caps, skill copy and the Events
// line. No current-run detail leaks in here.
export function renderPipelineState(model, { stamp = null } = {}) {
  const head = stamp ? `=== ${stamp} — PIPELINE STATE ===` : "=== PIPELINE STATE ===";
  const missionName = model?.mission ?? model?.missionFallback ?? "-";
  const commandLine = commandText(model);
  const lines = [
    head,
    `Mission: ${missionName}`,
    label("Started") + startedHeaderText(model),
    label("Status") + statusText(model),
    ...(commandLine ? [label("Command") + commandLine] : []),
    label("Stage") + stageText(model),
    ...browserHeaderLines(model),
    label("Retries") + retriesText(model),
    label("Total") + totalText(model),
    label("Caps") + capsText(model),
    label("Skill") + skillText(model),
  ];
  // Backlog #6(b): one loud line per role whose primary model vanished after
  // the mission started. Kept out of the deduplicated mini sections on
  // purpose — this is an operator-visible warning, not run detail.
  for (const entry of Array.isArray(model?.primaryModelFallbacks) ? model.primaryModelFallbacks : []) {
    lines.push(formatPrimaryModelFallbackLine(entry));
  }
  if (model?.eventsLine) lines.push(label("Events") + model.eventsLine);
  return lines.join("\n");
}

// ── Mission 094 task 1.4 — IMPLEMENTATION STAGE + FINAL REVIEW STAGE ────────
// Still PURE: reads the built model only and returns text.

// Rule 15: a run row at ≥70% of its role's `policy.caps.<role>` cap gets
// `⚠ high usage (<used> of <cap> cap)`. Never fabricated when no cap exists.
// Backlog s15 #8: final-review code_reviewer rows are turn-capped only (no
// token cap is applied), so label them with their real cap instead of the
// code_reviewer token cap.
function isFinalReviewCodeReviewerRow(run, noteHint = null) {
  if (roleOf(run) !== "code_reviewer") return false;
  if (noteHint === "final review") return true;
  if (run?.phase === "final_review") return true;
  const ref = String(runRef(run) || "");
  return ref.startsWith("final-review-");
}

export function highUsageText(run, model, { noteHint = null } = {}) {
  if (run?.usage?.usagePartial) return null;
  const caps = model?.policy?.caps && typeof model.policy.caps === "object" ? model.policy.caps : {};
  const cap = caps[roleOf(run)] || {};
  const limit = Number(cap.max_tokens ?? cap.maxTokens);
  // Backlog #4: the cap is enforced on the largest single-turn context, not on
  // the price-weighted total, so warn on that measure. No context data -> no claim.
  let context = null;
  for (const key of ["peakContext", "maxSingleTurnContext"]) {
    const n = Number(run?.usage?.[key]);
    if (Number.isFinite(n) && n > 0) { context = n; break; }
  }
  if (!Number.isFinite(limit) || limit <= 0 || context == null) return null;
  if (context / limit < 0.7) return null;
  if (isFinalReviewCodeReviewerRow(run, noteHint)) {
    const weighted = Number(run?.usage?.priceWeighted);
    const shown = Number.isFinite(weighted) ? weighted : context;
    return `⚠ high usage (${formatTokens(shown)}; final review is turn-capped)`;
  }
  return `⚠ near cap (context ${formatTokens(context)} of ${formatTokens(limit)})`;
}

// Failure classes in plain lower words for the run NOTE (backlog #29). The
// map covers every class the pipeline records (scripts/failure-contract.mjs
// FAILURE_CLASSES plus the orchestrator's `class:` literals); a class not
// listed falls back to its name lowercased with `_` -> space. Never fabricated.
const FAILURE_CLASS_LABELS = {
  CLI_UNAVAILABLE: "cli unavailable",
  PROCESS_START_FAILED: "process start failed",
  PROCESS_EXIT_NONZERO: "process exited nonzero",
  TIMEOUT: "timed out",
  PERMISSION_DENIED: "permission denied",
  PATH_UNSUPPORTED: "unsupported path",
  INVOCATION_MISMATCH: "invocation mismatch",
  STRUCTURED_OUTPUT_MISSING: "structured output missing",
  STRUCTURED_OUTPUT_INVALID: "structured output invalid",
  READ_ONLY_VIOLATION: "read-only violation",
  GIT_MUTATION_BLOCKED: "git mutation blocked",
  GIT_COMMIT_DETECTED: "git commit detected",
  READ_ONLY_CONTAINMENT_UNAVAILABLE: "read-only containment unavailable",
  COMMAND_FAILED: "command failed",
  SERVER_UNAVAILABLE: "server unavailable",
  NETWORK_UNAVAILABLE: "network unavailable",
  RATE_LIMITED: "rate limited",
  AUTH_REQUIRED: "authentication required (log in)",
  ACCOUNT_ACCESS_REFUSED: "account/subscription access refused",
  PROVIDER_ERROR: "provider error",
  IDLE_HANG: "idle hang",
  IMPLEMENTATION_REJECTED: "implementation rejected",
  VERIFICATION_REJECTED: "verification rejected",
  PLANNING_REJECTED: "planning rejected",
  INTERNAL_CONTRACT_ERROR: "internal contract error",
  ORCHESTRATOR_FATAL: "orchestrator fatal",
  UNEXPECTED_ERROR: "unexpected error",
};

// `RATE_LIMITED` -> `rate limited`; an unknown class -> its lowercased name
// with `_` -> space. Null/empty input is never fabricated.
export function failureClassText(cls) {
  const s = String(cls ?? "").trim();
  if (!s) return null;
  const known = FAILURE_CLASS_LABELS[s.toUpperCase()];
  if (known) return known;
  return s.toLowerCase().replace(/_/g, " ");
}

// The next run of the same role and task after `run`, by start time. Used to
// name the fallback model the orchestrator switched to after a failure
// (backlog #29). Returns null when there is no such run. The task scope must be
// known (`taskRef`), so a run without one is never matched across tasks.
function nextRunOf(run, runs, runsByRoleTask = null) {
  const taskRef = runRef(run);
  if (taskRef == null) return null;
  const role = roleOf(run);
  const start = Date.parse(run?.started_at ?? run?.startedAt);
  const phase = phaseNumberOf(run);
  const index = runsByRoleTask || buildRunsByRoleTask(runs);
  const bucket = index?.get(`${role}|${taskRef}`);
  if (!bucket || !bucket.length) return null;
  for (let i = 0; i < bucket.length; i++) {
    const x = bucket[i];
    if (x.r === run) continue;
    if (Number.isFinite(start) && x.at <= start) continue;
    if (phase != null && x.phase != null && x.phase !== phase) continue;
    return x.r;
  }
  return null;
}

// The failure reason a FAILED/KILLED/INTERRUPTED row carries in its NOTE
// (backlog #29): the failure class in plain lower words, plus `→ <model>` only
// when the NEXT run of the same role and task uses a different model. Returns
// null for any other status or when result.json carries no failure class.
export function failureReasonText(run, runs, runsByRoleTask = null) {
  const label = failureClassText(run?.failureClass);
  if (!label) return null;
  const status = String(run?.status || "").toLowerCase();
  if (!["failed", "killed", "interrupted"].includes(status)) return null;
  const next = nextRunOf(run, runs, runsByRoleTask);
  const nextModel = next ? modelDisplay(next) : null;
  const ownModel = modelDisplay(run);
  if (nextModel && nextModel !== "-" && nextModel !== ownModel) return `${label} → ${nextModel}`;
  return label;
}

// Backlog #35a: a run stopped by a dying orchestrator keeps a lasting reason
// even after a new orchestrator is alive (the live `orchestrator not running`
// label only exists while the owner is dead). SIGTERM/stale-process records and
// an `orchestrator_exit` event in the run's window all mean the same thing.
function orchestratorKilledText(run, model) {
  const status = String(splitStatusLabel(run?.status).status || "").toLowerCase();
  if (!["interrupted", "killed"].includes(status)) return null;
  const reason = String(run?.interruption_reason ?? "");
  if (/sigterm|sigkill|stale|dead process|killed|orchestrat/i.test(reason)) return "orchestrator killed";
  const exitEvents = getEventsByType(model?.events, model)?.get("orchestrator_exit");
  if (!exitEvents || !exitEvents.length) return null;
  const start = Date.parse(run?.started_at ?? run?.startedAt);
  const end = Date.parse(run?.interrupted_at);
  const next = nextRunOf(run, model?.runs, getRunsByRoleTask(model?.runs, model));
  const nextStart = Date.parse(next?.started_at ?? next?.startedAt);
  if (Number.isFinite(start)) {
    for (const e of exitEvents) {
      const at = Date.parse(e.at);
      if (!Number.isFinite(at) || at < start) continue;
      if (Number.isFinite(end) && at > end + 60000) continue;
      if (!Number.isFinite(end) && Number.isFinite(nextStart) && at > nextStart) continue;
      return "orchestrator killed";
    }
  }
  return null;
}

function sameRunScope(a, b) {
  return roleOf(a) === roleOf(b)
    && runRef(a) === runRef(b)
    && phaseNumberOf(a) === phaseNumberOf(b)
    && String(a?.sessionNumber ?? "") === String(b?.sessionNumber ?? "");
}

// Backlog #35a: the first run of the same role/task/session after an
// orchestrator-killed interruption is its `retry` (otherwise the two rows look
// like a duplicate).
function retryText(run, model) {
  const start = Date.parse(run?.started_at ?? run?.startedAt);
  if (!Number.isFinite(start)) return null;
  const key = `${roleOf(run)}|${runRef(run)}|${phaseNumberOf(run) ?? ""}|${String(run?.sessionNumber ?? "")}`;
  const bucket = getRunsByScope(model?.runs, model)?.get(key);
  if (!bucket || !bucket.length) return null;
  let last = null;
  for (let i = 0; i < bucket.length; i++) {
    const x = bucket[i];
    if (x.r !== run && x.at < start) { last = x.r; break; }
  }
  if (!last) return null;
  return ["interrupted", "killed"].includes(String(splitStatusLabel(last?.status).status || "").toLowerCase())
    && orchestratorKilledText(last, model)
    ? "retry"
    : null;
}

function formatRunReasonForNote(run) {
  const raw = typeof run?.reason === "string" ? run.reason.trim() : "";
  if (!raw) return null;
  const ref = runRef(run);
  if (ref) {
    const escaped = String(ref).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const stripped = raw.replace(new RegExp(`^re-run\\s+${escaped}\\s*:\\s*`, "i"), "re-run: ");
    if (stripped !== raw) return stripped;
  }
  return raw;
}

function findingMatchKey(text) {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/^(?:f\d+\s*:\s*|\d+\.\s*)/i, "")
    .replace(/\.+$/, "")
    .trim();
}

function sameFindingText(a, b) {
  const ka = findingMatchKey(a);
  const kb = findingMatchKey(b);
  if (!ka || !kb) return false;
  return ka === kb || ka.includes(kb) || kb.includes(ka);
}

// Every finding a review's fix round received, in F-number order: the
// reviewer's new findings first (F1..), then the earlier findings it marked
// `not_fixed` in `previous` (the next F numbers). A not_fixed finding the
// reviewer already re-raised in `findings` is listed once, as a new finding.
// Counting or listing only the new findings leaves the carried F numbers
// pointing at nothing (backlog #3 review count).
export function reviewFixRoundFindings(run) {
  const fresh = (Array.isArray(run?.findings) ? run.findings : [])
    .map((f) => String(f?.text ?? f))
    .filter((t) => t.trim());
  const carried = [];
  for (const p of normalizePreviousStatuses(run?.previous)) {
    if (p.status !== "not_fixed") continue;
    if (fresh.some((f) => sameFindingText(f, p.finding))) continue;
    if (carried.some((f) => sameFindingText(f, p.finding))) continue;
    carried.push(p.finding);
  }
  return { findings: [...fresh, ...carried], newCount: fresh.length, notFixedCount: carried.length };
}

function findingsCountLabel(fixFindings) {
  const total = fixFindings.findings.length;
  if (fixFindings.notFixedCount === 0) return `${total} finding${total === 1 ? "" : "s"}`;
  if (fixFindings.newCount === 0) return `${total} finding${total === 1 ? "" : "s"} (${fixFindings.notFixedCount} not fixed)`;
  return `${total} findings (${fixFindings.newCount} new + ${fixFindings.notFixedCount} not fixed)`;
}

// The NOTE cell of an implementation/phase-review row: the role hint, the
// finding count, the recorded note, the `session k of N` scope, the failure
// reason (backlog #29), the high-usage ⚠ (rule 15), provider-trouble ⚠ (rule 11)
// and slow snapshots (>= 10s).
export function implementationNote(run, model, noteHint = null) {
  const parts = [];
  const role = roleOf(run);
  const fixFindings = reviewFixRoundFindings(run);
  const findingsCount = fixFindings.findings.length;
  if (noteHint === "final review") {
    parts.push("final review");
    if (hasVerdictDecision(run)) {
      parts.push(findingsCountLabel(fixFindings));
    }
  } else {
    if (role === "code_reviewer") parts.push("phase review");
    else if (role === "verifier") parts.push("phase verify");
    if (hasVerdictDecision(run) && findingsCount > 0) parts.push(findingsCountLabel(fixFindings));
  }
  const notesCount = Array.isArray(run?.notes) ? run.notes.length : 0;
  if (notesCount > 0) parts.push(`notes: ${notesCount} minor`);
  const acceptedOfflineCount = Array.isArray(run?.previous)
    ? normalizePreviousStatuses(run.previous).filter((p) => p.status === "accepted_offline_limit").length
    : 0;
  if (acceptedOfflineCount > 0) parts.push(`${acceptedOfflineCount} accepted (offline limit)`);
  const noteText = typeof run?.note === "string" ? run.note.trim() : (typeof run?.error === "string" ? run.error.trim() : (typeof run?.failure_reason === "string" ? run.failure_reason.trim() : ""));
  const label = run?.providerTrouble ?? null;
  if (noteText) {
    if (label && !noteText.includes(label) && !noteText.includes("⚠")) { parts.push(noteText); parts.push(`⚠ ${label}`); }
    else if (label && noteText.includes(label) && !noteText.includes("⚠")) parts.push(`⚠ ${label}`);
    else parts.push(noteText);
  } else if (label) {
    parts.push(`⚠ ${label}`);
  }
  const slowSnapshot = slowSnapshotNote(run);
  if (slowSnapshot) parts.push(slowSnapshot);
  const cappedEscalation = String(run?.status || "") === "capped"
    && (Boolean(run?.policyViolation) || run?.escalated === true || /GIT_MUTATION_BLOCKED|^POLICY/i.test(String(run?.failureClass || "")));
  if (cappedEscalation) {
    const reason = run.policyViolation || run.failureClass || "escalated";
    parts.push(`capped · escalated (${String(reason).replace(/_/g, " ").toLowerCase()})`);
  }
  if (IMPLEMENTATION_ROLES.has(role)) {
    const rerunReason = formatRunReasonForNote(run);
    if (rerunReason && (!noteText || !noteText.includes(rerunReason))) {
      parts.push(rerunReason);
    }
  }
  // Backlog 24: show the label only for session > 1 or a capped run.
  const sessionNo = Number(/^session (\d+)/.exec(run?.sessionLabel || "")?.[1]);
  if (run?.sessionLabel && (sessionNo > 1 || String(run?.status || "") === "capped")) parts.push(run.sessionLabel);
  const escReason = run?.escalationReason ?? (model ? findRunEscalationReason(run, model) : null);
  if (escReason) parts.push(escReason);
  const staleReason = statusReason(run);
  if (staleReason) parts.push(staleReason);
  const killedReason = orchestratorKilledText(run, model);
  // While the owner-dead label already says `orchestrator not running`, do not
  // repeat the same fact; the lasting reason takes over once it is alive.
  if (killedReason && killedReason !== staleReason && !/orchestrat/i.test(staleReason || "")) parts.push(killedReason);
  const failureReason = failureReasonText(run, model?.runs, getRunsByRoleTask(model?.runs, model));
  if (failureReason) parts.push(failureReason);
  const retry = retryText(run, model);
  if (retry) parts.push(retry);
  if (run?.retryAfterEscalation) parts.push("retry after escalation");
  const high = highUsageText(run, model, { noteHint });
  if (high) parts.push(high);
  const noBrowser = noteHint === "final review" ? null : browserCheckNoteTag(run, model);
  if (noBrowser) parts.push(noBrowser);
  return parts.join(" · ");
}

// A run row of an implementation/final-review table; `task` overrides the
// display ref (final review uses the mission-wide task range).
function implementationRow(run, model, { task = undefined, noteHint = null, extraNote = null, tracker = null } = {}) {
  const baseNote = implementationNote(run, model, noteHint);
  const usualNote = [baseNote, extraNote].filter(Boolean).join(" · ");
  const capped = applyTaskCap(task !== undefined ? task : (runRef(run) ?? "-"), usualNote);
  return {
    running: String(run?.status || "") === "running",
    task: capped.task,
    role: roleCell(run),
    model: run?.displayModel ?? modelDisplay(run),
    status: runStatusCell(run),
    duration: durationCell(run, model?.now ?? null),
    snapshot: snapshotCell(run),
    price: priceCell(run),
    tokens: priceCell(run),
    context: contextCell(run),
    turns: turnsCell(run),
    started: startedCell(run, tracker, model?.missionStartedAt),
    note: capped.note,
  };
}

// A `GATE (orchestrator)` row (rule 10): no model/price/context/turns; the
// command and `passed/total` runs come from the gate events. STARTED is when
// the gate started (DURATION is its measured run time).
function gateCountsOf(gate) {
  if (!gate || typeof gate !== "object") return null;
  if (gate.counts) return gate.counts;
  const lf = gate.logFile ?? gate.log ?? gate.logPath ?? gate.path ?? gate.gateLog ?? null;
  if (typeof lf === "string" && lf) {
    try {
      const c = gateLogCounts(lf);
      if (c) return c;
    } catch {}
  }
  return null;
}
function gateEffectiveLabel(gate) {
  if (!gate || typeof gate !== "object") return null;
  if (gate.fullConfirmation === true) {
    return formatFullConfirmationLabel(gate);
  }
  if (gate.relatedGate && typeof gate.relatedGate === "object") {
    const carriedSuffix = formatRelatedAnchorSuffix(gate.relatedGate.carriedFrom);
    const fileCount = Number.isFinite(Number(gate.relatedGate.fileCount))
      ? Math.max(0, Math.floor(Number(gate.relatedGate.fileCount)))
      : (Array.isArray(gate.relatedGate.files) ? gate.relatedGate.files.length : 0);
    const base = gate.label || formatRelatedGateLabel(fileCount, {
      pendingConfirmation: true,
      dataFiles: gate.relatedGate.dataFiles ?? null,
      pathReaders: gate.relatedGate.pathReaders ?? null,
      pathReaderCount: gate.relatedGate.pathReaderCount ?? null,
      sinceGreenCheckpoint: Boolean(gate.relatedGate.sinceGreenCheckpoint),
    });
    const greenSuffix = gate.relatedGate.sinceGreenCheckpoint ? " · since green checkpoint" : "";
    const withCarried = carriedSuffix && !base.includes(carriedSuffix) ? `${base}${carriedSuffix}` : base;
    return greenSuffix && !withCarried.includes(greenSuffix) ? `${withCarried}${greenSuffix}` : withCarried;
  }
  const fullReasonLabel = formatFullGateReasonLabel(gate.fullReason);
  if (fullReasonLabel) {
    return (gate.label && gate.label !== fullReasonLabel)
      ? `${fullReasonLabel} · ${gate.label}`
      : fullReasonLabel;
  }
  return gate.label || null;
}

function gateDocsOnlySkipPrefix(gate) {
  if (!gate?.docsOnlySkip) return null;
  return typeof gate.docsOnlySkip === "string"
    ? `${DOCS_ONLY_SKIP_NOTE} (green ref ${gate.docsOnlySkip})`
    : DOCS_ONLY_SKIP_NOTE;
}

function gateReusedPrefix(gate) {
  if (gate?.reused !== true) return null;
  const from = gate.reusedFrom;
  const orig = from
    ? ` — original run ${from.at ? formatStamp(from.at) : "?"}${from.durationMs != null ? `, ${formatClock(from.durationMs)}` : ""}`
    : "";
  return `REUSED (resume — no run)${orig}`;
}

export function gateRowLabel(gate) {
  if (!gate || typeof gate !== "object") return null;
  const parts = [
    gateReusedPrefix(gate),
    gateDocsOnlySkipPrefix(gate),
    gateEffectiveLabel(gate),
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(" · ") : null;
}

export function gateRow(gate, model, task, tracker = null) {
  const running = gate.status === "running";
  const p = gate.progress || {};
  const cmd = gate.command ? ` (${gate.command})` : "";
  const effectiveLabel = gateEffectiveLabel(gate);
  const suiteLabel = effectiveLabel || "full test suite";
  let note;
  if (gate.status === "completed") {
    const counts = gateCountsOf(gate);
    const isVitest = counts && counts.style === "vitest" && counts.tests;
    if (isVitest) {
      const t = counts.tests;
      const f = counts.files;
      if (gate.ok === false) {
        const fileWord = (f.failed === 1) ? "file" : "files";
        note = `${suiteLabel}${cmd} · ${t.failed} failed / ${t.total} tests (${f.failed} ${fileWord} failed)`;
      } else {
        note = `${suiteLabel}${cmd} · ${t.passed}/${t.total} tests passed (${f.passed}/${f.total} files, ${t.skipped} skipped)`;
      }
    } else if (counts && (counts.files || counts.total != null)) {
      const f = counts.files || {};
      const passed = (f.passed != null ? f.passed : counts.passed) ?? "-";
      const total = (f.total != null ? f.total : counts.total) ?? "-";
      const failed = (f.failed != null ? f.failed : counts.failed) ?? "?";
      if (gate.ok === false) {
        note = `${suiteLabel}${cmd} · ${passed}/${total} runs · ${failed} failed`;
        if (gate.failingFile) note += ` · ${gate.failingFile}`;
      } else {
        note = `${suiteLabel}${cmd} · ${passed}/${total} runs passed`;
      }
    } else if (p.total != null || p.passed != null) {
      // legacy progress without counts style: keep runs wording
      const passed = p.passed ?? "-";
      const total = p.total ?? "-";
      if (gate.ok === false) {
        note = `${suiteLabel}${cmd} · ${passed}/${total} runs · ${p.failed ?? "?"} failed`;
        if (gate.failingFile) note += ` · ${gate.failingFile}`;
      } else {
        note = `${suiteLabel}${cmd} · ${passed}/${total} runs passed`;
      }
    } else {
      // no counts available: omit counts entirely (never -/-)
      note = `${suiteLabel}${cmd}`;
    }
  } else if (running) {
    note = p.total != null
      ? `${suiteLabel}${cmd} · ${p.passed ?? 0}/${p.total} runs · running`
      : `${suiteLabel}${cmd} · running`;
  } else if (gate.status === "interrupted") {
    note = p.total != null
      ? `${suiteLabel}${cmd} · ${p.passed ?? 0}/${p.total} runs · interrupted`
      : `${suiteLabel}${cmd} · interrupted`;
  } else {
    note = `${suiteLabel}${cmd} · runs before verify`;
  }
  if (gate.results?.length && (gate.commands?.length || gate.results.some(r => r.logFile || r.tail || r._hadTail || r.exitCode != null || r._summaryCounts !== undefined || r._summaryFailureLines !== undefined))) {
    const cmdText = gateCommandLines(gate.commands, gate.results).join(" · ");
    note = effectiveLabel ? `${effectiveLabel} · ${cmdText}` : cmdText;
  }
  const docsSkipPrefix = gateDocsOnlySkipPrefix(gate);
  if (docsSkipPrefix) note = `${docsSkipPrefix} · ${note}`;
  const isExonerated = gate.redGate?.classification === "BASELINE_EXONERATED"
    || gate.baselineExonerated === true
    || hasLegacyBaselineExoneratedText(gate);
  if (gate.ok === false && isExonerated) {
    const flakyFromResults = Array.isArray(gate.results)
      ? gate.results.flatMap((r) => (Array.isArray(r?.flakyFiles) ? r.flakyFiles : []))
      : [];
    const flakyFiles = Array.isArray(gate.redGate?.flakyFiles) && gate.redGate.flakyFiles.length
      ? gate.redGate.flakyFiles
      : (Array.isArray(gate.flakyFiles) && gate.flakyFiles.length ? gate.flakyFiles : flakyFromResults);
    const preExistingCount = gate.redGate?.preExistingCount ?? gate.preExistingCount ?? null;
    const header = formatExoneratedGateHeader({
      reason: gate.redGate?.reason ?? gate.reason ?? null,
      flakyFiles,
      preExistingCount,
      preExistingFailures: gate.redGate?.preExistingFailures ?? gate.preExistingFailures ?? null,
      preExistingCheckCount: gate.redGate?.preExistingCheckCount ?? null,
    });
    note = note ? `${header} · ${note}` : header;
  } else if (gate.ok === false && gate.redGate?.classification) {
    const header = gate.redGate.classification === "ISOLATED"
      ? "GATE FAIL — verification continued (isolated)"
      : `GATE FAIL — verification skipped (blocking: ${gate.redGate.reason || "unknown"})`;
    note = note ? `${header} · ${note}` : header;
  } else if (gate.ok === true) {
    const flakyFromResults = Array.isArray(gate.results)
      ? gate.results.flatMap((r) => (Array.isArray(r?.flakyFiles) ? r.flakyFiles : []))
      : [];
    if (flakyFromResults.length > 0) {
      const header = formatExoneratedGateHeader({ flakyFiles: flakyFromResults, preExistingCount: 0 });
      note = note ? `${header} · ${note}` : header;
    }
  }
  if (gate.ok === false) {
    const inventory = gate.results?.find(r => r.inventory?.artifactPath)?.inventory;
    if (inventory) {
      const counts = inventory.totals ? `${inventory.totals.failedFiles} failed files / ${inventory.totals.failedTests} failed tests` : `inventory incomplete: ${inventory.inventoryReason}`;
      const artifact = `logs/${path.basename(inventory.artifactPath)}`;
      note += ` · ${counts} · artifact: [${artifact}](${artifact})`;
    }
  }
  let duration = gate.durationMs != null ? formatClock(gate.durationMs) : "-";
  if (running && model?.now && gate.at) {
    const live = durationCell({ status: "running", started_at: gate.at }, model.now);
    if (live !== "-") duration = live;
  }
  const reusedPrefix = gateReusedPrefix(gate);
  if (reusedPrefix) {
    note = `${reusedPrefix} · ${note}`;
    duration = "-";
  }
  const capped = applyTaskCap(task ?? "-", note);
  return {
    running,
    task: capped.task,
    role: "GATE (orchestrator)",
    model: "-",
    status: gateStatusText(gate),
    duration,
    snapshot: "-", price: "-", tokens: "-", context: "-", turns: "-",
    started: startedCell(gate.at ? gate.at : (gate.resultAt ? gate.resultAt : null), tracker, model?.missionStartedAt),
    note: capped.note,
  };
}

function shortenPrecheckCmd(cmd) {
  const raw = String(cmd ?? "").trim();
  if (!raw) return "";
  const m = raw.match(/^(?:npm|pnpm|yarn|bun)(?:\s+--?[a-zA-Z0-9_-]+(?:=\S+|\s+\S+)?)*\s+(?:run\s+)?(\S.*)$/);
  return (m && m[1] ? m[1].trim() : raw);
}

function precheckCommandLabel(precheck) {
  if (precheck?.ok === false && typeof precheck?.command === "string" && precheck.command.trim()) {
    return shortenPrecheckCmd(precheck.command);
  }
  const cmds = Array.isArray(precheck?.commands)
    ? precheck.commands.map(shortenPrecheckCmd).filter(Boolean)
    : [];
  if (cmds.length > 0) return cmds.join(", ");
  if (typeof precheck?.command === "string" && precheck.command.trim()) {
    return shortenPrecheckCmd(precheck.command);
  }
  return "precheck";
}

function shortenPrecheckPath(file) {
  const norm = String(file ?? "").replace(/\\/g, "/").trim();
  if (!norm) return "";
  const segs = norm.split("/").filter(Boolean);
  if (segs.length <= 3) return norm;
  return `${segs[0]}/${segs[1]}/…/${segs[segs.length - 1]}`;
}

export function precheckRow(precheck, model, task, tracker = null) {
  const running = precheck.status === "running";
  const cmdLabel = precheckCommandLabel(precheck);
  let note;
  if (precheck.status === "completed") {
    if (precheck.ok === false) {
      const files = Array.isArray(precheck.files) ? precheck.files : [];
      let countsPart = null;
      if (files.length > 0) {
        const fileCount = files.length;
        const errorCount = files.reduce((sum, f) => {
          const n = Number(f?.errors);
          return sum + (Number.isFinite(n) && n > 0 ? n : 1);
        }, 0);
        countsPart = `${fileCount} ${fileCount === 1 ? "file" : "files"}, ${errorCount} ${errorCount === 1 ? "error" : "errors"}`;
      }
      let dispatchPart = null;
      if (precheck.dispatch) {
        const perFile = Array.isArray(precheck.dispatch.perFile) ? precheck.dispatch.perFile : [];
        const taskIds = [];
        let hasUnlinked = false;
        for (const item of perFile) {
          if (!item || typeof item !== "object") continue;
          if (item.kind === "task" && Array.isArray(item.taskIds) && item.taskIds.length > 0) {
            for (const tid of item.taskIds) {
              const s = String(tid || "").trim();
              if (s && !taskIds.includes(s)) taskIds.push(s);
            }
          } else {
            hasUnlinked = true;
          }
        }
        const clauses = [];
        if (taskIds.length > 0) clauses.push(`re-run ${taskIds.join(", ")}`);
        if (hasUnlinked || (precheck.dispatch.wholePhasePass === true && clauses.length === 0)) {
          clauses.push("1 whole-phase run");
        }
        if (clauses.length > 0) dispatchPart = clauses.join("; ");
      }
      const body = countsPart ? `${cmdLabel} · ${countsPart}` : cmdLabel;
      note = dispatchPart ? `${body} → ${dispatchPart}` : body;
    } else {
      note = cmdLabel;
    }
  } else if (running) {
    note = `${cmdLabel} · running`;
  } else if (precheck.status === "interrupted") {
    note = `${cmdLabel} · interrupted`;
  } else {
    note = cmdLabel;
  }

  let durationMs = precheck.durationMs;
  if (durationMs == null && precheck.at && precheck.resultAt) {
    const startMs = Date.parse(precheck.at);
    const endMs = Date.parse(precheck.resultAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      durationMs = endMs - startMs;
    }
  }
  let duration = durationMs != null ? formatClock(durationMs) : "-";
  if (running && model?.now && precheck.at) {
    const live = durationCell({ status: "running", started_at: precheck.at }, model.now);
    if (live !== "-") duration = live;
  }
  const capped = applyTaskCap(task ?? "-", note);
  return {
    running,
    task: capped.task,
    role: "PRECHECK (orchestrator)",
    model: "-",
    status: gateStatusText(precheck),
    duration,
    snapshot: "-", price: "-", tokens: "-", context: "-", turns: "-",
    started: startedCell(precheck.at ? precheck.at : (precheck.resultAt ? precheck.resultAt : null), tracker, model?.missionStartedAt),
    note: capped.note,
  };
}

function parseRecheckCount(v) {
  if (v == null || v === "" || typeof v === "boolean") return null;
  if (typeof v === "string" && !v.trim()) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

export function quickRecheckRow(recheck, model, task, tracker = null) {
  const running = recheck.status === "running";
  const sel = parseRecheckCount(recheck.selectedFileCount);
  const fail = parseRecheckCount(recheck.failedFileCount);
  const passedExplicit = parseRecheckCount(recheck.passedFileCount);
  const logDisplay = formatQuickRecheckLogPath(recheck.logFile ?? null);
  const logPart = logDisplay ? `log: [${logDisplay}](${logDisplay})` : null;
  const primaryCmd = (Array.isArray(recheck.failedCommands) && recheck.failedCommands.length ? recheck.failedCommands[0] : null)
    || recheck.command
    || (Array.isArray(recheck.commands) && recheck.commands.length ? recheck.commands[0] : null);
  const cmdLabel = primaryCmd ? shortenGateCommand(primaryCmd) : null;

  const noteParts = [];
  if (recheck.status === "completed") {
    if (recheck.skipped === true) {
      noteParts.push(recheck.reason ? `skipped: ${recheck.reason}` : "skipped");
    } else if (recheck.ok === true) {
      if (sel != null && sel > 0) {
        const failedCount = fail != null ? fail : 0;
        const passedCount = passedExplicit != null ? passedExplicit : Math.max(0, sel - failedCount);
        noteParts.push(`${passedCount} passed / ${failedCount} failed (${sel} selected)`);
      } else if (cmdLabel) {
        noteParts.push(cmdLabel);
      }
      noteParts.push("subset check only");
      if (logPart) noteParts.push(logPart);
    } else {
      if (fail != null && fail > 0 && sel != null && sel > 0) {
        const passedCount = passedExplicit != null ? passedExplicit : Math.max(0, sel - fail);
        noteParts.push(`${fail} failed / ${passedCount} passed (${sel} selected)`);
      } else if (fail != null && fail > 0) {
        noteParts.push(`${fail} failed ${fail === 1 ? "file" : "files"}`);
      } else if (sel != null && sel > 0) {
        noteParts.push(`${sel} selected`);
      } else if (cmdLabel) {
        noteParts.push(cmdLabel);
      }
      noteParts.push("returned to implementer");
      if (logPart) noteParts.push(logPart);
    }
  } else if (running) {
    if (sel != null && sel > 0) noteParts.push(`${sel} ${sel === 1 ? "file" : "files"} selected`);
    else if (cmdLabel) noteParts.push(cmdLabel);
    noteParts.push("running");
    if (logPart) noteParts.push(logPart);
  } else if (recheck.status === "interrupted") {
    if (sel != null && sel > 0) noteParts.push(`${sel} selected`);
    else if (cmdLabel) noteParts.push(cmdLabel);
    noteParts.push("interrupted");
    if (logPart) noteParts.push(logPart);
  } else if (cmdLabel) {
    noteParts.push(cmdLabel);
  }
  const note = noteParts.join(" · ");

  let durationMs = recheck.durationMs;
  if (
    durationMs == null
    && recheck.at
    && recheck.resultAt
    && (recheck.startIndex == null || recheck.resultIndex == null || recheck.startIndex !== recheck.resultIndex)
  ) {
    const startMs = Date.parse(recheck.at);
    const endMs = Date.parse(recheck.resultAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
      durationMs = endMs - startMs;
    }
  }
  let duration = durationMs != null ? formatClock(durationMs) : "-";
  if (running && model?.now && recheck.at) {
    const live = durationCell({ status: "running", started_at: recheck.at }, model.now);
    if (live !== "-") duration = live;
  }
  const capped = applyTaskCap(task ?? "-", note);
  return {
    running,
    task: capped.task,
    role: "RECHECK (orchestrator)",
    model: "-",
    status: quickRecheckStatusText(recheck),
    duration,
    snapshot: "-", price: "-", tokens: "-", context: "-", turns: "-",
    started: startedCell(recheck.at ? recheck.at : (recheck.resultAt ? recheck.resultAt : null), tracker, model?.missionStartedAt),
    note: capped.note,
  };
}

export function renderPrecheckErrors(precheck, { indent = "      " } = {}) {
  if (!precheck || precheck.status !== "completed" || precheck.ok !== false) return [];
  const targetByFile = new Map();
  const perFile = Array.isArray(precheck.dispatch?.perFile) ? precheck.dispatch.perFile : [];
  for (const item of perFile) {
    if (!item || typeof item !== "object" || typeof item.file !== "string" || !item.file.trim()) continue;
    const key = item.file.replace(/\\/g, "/").trim();
    if (item.kind === "task" && Array.isArray(item.taskIds) && item.taskIds.length > 0) {
      targetByFile.set(key, item.taskIds.join(", "));
    } else {
      targetByFile.set(key, "unlinked");
    }
  }
  const rawFiles = Array.isArray(precheck.files) && precheck.files.length > 0
    ? precheck.files
    : perFile.filter((item) => item && typeof item.file === "string" && item.file.trim()).map((item) => ({ file: item.file, errors: null }));
  if (!rawFiles.length) return [];

  const pad = typeof indent === "number" ? " ".repeat(Math.max(0, indent)) : String(indent);
  const bodyPad = " ".repeat(pad.length + "errors → ".length);
  const lines = [];
  rawFiles.slice(0, 3).forEach((entry, i) => {
    const rawFile = typeof entry === "string" ? entry : (entry?.file ?? "");
    const normKey = String(rawFile).replace(/\\/g, "/").trim();
    const shortPath = shortenPrecheckPath(normKey) || "<file>";
    const lineNum = entry && typeof entry === "object" && entry.line != null && entry.line !== "" ? entry.line : null;
    const loc = lineNum != null ? `${shortPath}:${lineNum}` : shortPath;
    const codeStr = entry && typeof entry === "object"
      ? String(entry.code ?? entry.tsCode ?? "").trim()
      : "";
    const msgRaw = entry && typeof entry === "object"
      ? String(entry.message ?? entry.firstError ?? "").trim()
      : "";
    const detailRaw = [codeStr, msgRaw].filter(Boolean).join(" ");
    const detail = detailRaw ? shortenFinding(detailRaw, 60) : "";
    const errCount = entry && typeof entry === "object" && Number.isFinite(Number(entry.errors)) && Number(entry.errors) > 0
      ? Number(entry.errors)
      : null;
    const countPart = errCount != null ? `(${errCount} ${errCount === 1 ? "error" : "errors"})` : "";
    const target = targetByFile.get(normKey) ?? (entry && typeof entry === "object" && entry.task ? String(entry.task) : null);
    const main = [loc, detail, countPart].filter(Boolean).join(" ");
    const body = `${i + 1}. ${main}${target ? ` → ${target}` : ""}`;
    lines.push(i === 0 ? `${pad}errors → ${body}` : `${bodyPad}${body}`);
  });
  if (rawFiles.length > 3) {
    lines.push(`${bodyPad}+${rawFiles.length - 3} more`);
  }
  return lines;
}

// The implementation rows of one attempt: its runs and its gate rows merged by
// start time, each in the attempt whose window contains that start. Each entry
// carries its own run's findings so the renderer can hang the `findings →`
// block directly under the row that produced it (bug c).
export function verifierSkippedRow(entry, model, task, tracker = null) {
  const files = Number.isFinite(Number(entry?.files)) ? Number(entry.files) : 0;
  const base = entry?.reason && entry.reason !== "test_only_fix_after_confirmation_fail"
    ? `${entry.reason} (${files} files)`
    : `test-only fix after FULL CONFIRMATION FAIL (${files} files)`;
  const note = entry?.verifierRunId ? `${base} · reused approval ${entry.verifierRunId}` : base;
  const capped = applyTaskCap(task ?? "-", note);
  return {
    running: false,
    task: capped.task,
    role: "VERIFIER (skipped)",
    model: "-",
    status: "SKIPPED",
    duration: "-",
    snapshot: "-", price: "-", tokens: "-", context: "-", turns: "-",
    started: startedCell(entry?.at ?? null, tracker, model?.missionStartedAt),
    note: capped.note,
  };
}

function attemptRows(attempt, model, phase, tracker = null) {
  const allRefs = phaseTaskRefs(phase);
  const range = taskRange(allRefs);
  const entries = [];
  for (const run of attempt.runs || []) {
    const rawTask = IMPLEMENTATION_ROLES.has(roleOf(run))
      ? (runRef(run) ?? "-")
      : (normalizeRunTaskRef(runRef(run), allRefs) ?? range ?? "-");
    const formatted = formatTaskCellAndNote(rawTask, { allRefs, phase, model });
    entries.push({
      ts: Date.parse(run.started_at ?? run.startedAt) || 0,
      seq: entries.length,
      run,
      task: formatted.task,
      extraNote: formatted.notePart,
      findings: reviewFixRoundFindings(run).findings,
      runId: run.dirName || run.id || null,
    });
  }
  for (const g of attempt.gates || []) {
    entries.push({ ts: Date.parse(g.at ?? g.resultAt) || 0, seq: entries.length, gate: g, task: range ?? "-", extraNote: null, findings: [] });
  }
  for (const p of attempt.prechecks || []) {
    entries.push({ ts: Date.parse(p.at ?? p.resultAt) || 0, seq: entries.length, precheck: p, task: range ?? "-", extraNote: null, findings: [] });
  }
  for (const q of attempt.quickRechecks || []) {
    entries.push({ ts: Date.parse(q.at ?? q.resultAt) || 0, seq: entries.length, quickRecheck: q, task: range ?? "-", extraNote: null, findings: [] });
  }
  const lastGateBeforeConfirm = [...(attempt.gates || [])].reverse().find((g) => g.fullConfirmation !== true);
  const fallbackVTs = lastGateBeforeConfirm ? (Date.parse(lastGateBeforeConfirm.resultAt ?? lastGateBeforeConfirm.at) || 0) : 0;
  for (const v of attempt.verifierSkipped || []) {
    entries.push({ ts: Date.parse(v.at) || fallbackVTs, seq: entries.length, verifierSkipped: v, task: range ?? "-", extraNote: null, findings: [] });
  }
  entries.sort((a, b) => (a.ts - b.ts) || (a.seq - b.seq));
  for (const e of entries) {
    if (e.run) e.row = implementationRow(e.run, model, { task: e.task, extraNote: e.extraNote, tracker });
    else if (e.gate) e.row = gateRow(e.gate, model, e.task, tracker);
    else if (e.precheck) e.row = precheckRow(e.precheck, model, e.task, tracker);
    else if (e.quickRecheck) e.row = quickRecheckRow(e.quickRecheck, model, e.task, tracker);
    else if (e.verifierSkipped) e.row = verifierSkippedRow(e.verifierSkipped, model, e.task, tracker);
  }
  return entries;
}

// The phase's task refs in display order. The standalone adapter's TASKS.md
// keeps the ref in the item text ("**4.2** …"), so fall back to that number.
function phaseTaskDisplayRefs(phase) {
  return (phase?.tasks || []).map((t, i) => {
    if (typeof t.ref === "string" && t.ref) return t.ref;
    const fromText = taskRefFromText(t.text);
    if (fromText) return fromText;
    const m = String(t.text ?? "").match(/^\*{0,2}\s*(\d+(?:\.\d+)?(?:[a-z]\d*)?)/i);
    if (m) return `T${m[1]}`;
    return `T${phase.headingNumber ?? phase.number}.${i + 1}`;
  });
}

function attemptCarriedTasks(attempt, phase) {
  const raw = [
    ...(Array.isArray(attempt?.carriedForward) ? attempt.carriedForward : []),
    ...(Array.isArray(attempt?.carriedForwardTasks) ? attempt.carriedForwardTasks : []),
    ...(Array.isArray(attempt?.runs) ? attempt.runs.flatMap((r) => r.carriedForwardTasks || []) : []),
  ];
  const set = new Set();
  for (const item of raw) {
    const disp = displayCarriedTask(item, phase);
    for (const part of String(disp).split(",")) {
      const trimmed = part.trim();
      if (trimmed) set.add(trimmed);
    }
  }
  return set;
}

function phaseFindingTasksRecord(model, phase) {
  const state = model?.state ?? model;
  const store = state?.reviewFindingTasks;
  if (!store || typeof store !== "object") return null;

  const phaseIndex = phase?.number != null
    ? phase.number - 1
    : (Number.isFinite(Number(model?.phaseIndex)) ? Number(model.phaseIndex) : null);

  if (phaseIndex != null && Number.isInteger(phaseIndex)) {
    const framework = model?.framework ?? state?.planningDetection?.framework ?? state?.framework ?? null;
    if (framework === "speckit" && store[`speckit-phase:${phaseIndex}`]) {
      return store[`speckit-phase:${phaseIndex}`];
    }
    if (framework === "standalone" && store[`standalone-phase:${phaseIndex}`]) {
      return store[`standalone-phase:${phaseIndex}`];
    }
    const candidate = store[`speckit-phase:${phaseIndex}`]
      ?? store[`standalone-phase:${phaseIndex}`]
      ?? store[`phase:${phaseIndex}`]
      ?? store[String(phaseIndex)];
    if (candidate) return candidate;
  }
  if (phase?.name && store[phase.name]) return store[phase.name];
  return null;
}

function formatPlannedEntryReason(entry) {
  if (!entry || typeof entry !== "object") return "planned";
  const globLabel = (glob) => String(glob).split("/").filter((part) => part && !/[*?]/.test(part)).at(-1) || String(glob);
  const globs = Array.isArray(entry.matchedGlobs) ? entry.matchedGlobs.filter(Boolean) : [];
  const reasons = Array.isArray(entry.reasons)
    ? entry.reasons
    : (typeof entry.reason === "string" && entry.reason ? [entry.reason] : []);
  const labels = [...new Set(globs.map(globLabel))];
  if (reasons.includes("final_phase") && !labels.includes("final")) labels.push("final");
  if (reasons.includes("periodic_cadence") && !labels.includes("periodic")) labels.push("periodic");
  if (!labels.length && reasons.includes("risk_path")) labels.push("risk");
  if (!labels.length && reasons.length) labels.push(...reasons);
  return labels.length ? labels.join(", ") : "planned";
}

function fastGateScheduleLine(model) {
  const fg = model?.state?.fastGate;
  if (!fg || fg.cadence !== "risk_or_final") return null;
  const line = typeof fg.plannedScheduleLine === "string" && fg.plannedScheduleLine.trim()
    ? fg.plannedScheduleLine.trim()
    : formatPlannedFullScheduleLine(Array.isArray(fg.plannedSchedule) ? fg.plannedSchedule : [], {
        cadence: fg.cadence,
        everyNPhases: Number.isFinite(Number(fg.everyNPhases)) ? Number(fg.everyNPhases) : 0,
      });
  return `  Fast gate:    ${line}`;
}

// The single `next:` line under the running phase's table (backlog #9): the
// next implementation task, then the still-missing attempt steps in order
// (phase review -> full test suite -> phase verify). Nothing is shown during
// the final verify (nothing is left), and the line is dropped for a stopped
// phase (its status is terminal, not in_progress).
export function nextStepsLine(model, phase, attempt) {
  if (model?.stage !== "IMPLEMENTATION") return null;
  const current = model?.current;
  if (!current) return null;
  const fg = model?.state?.fastGate;
  const isRiskOrFinal = fg?.cadence === "risk_or_final";
  const plannedSchedule = isRiskOrFinal && Array.isArray(fg?.plannedSchedule) ? fg.plannedSchedule : [];
  const curPhaseNum = phase?.headingNumber ?? phase?.number ?? model?.phaseNumber ?? null;
  const curPhasePos = phase?.number ?? model?.phaseNumber ?? null;
  const curPhaseIdx = curPhasePos != null ? curPhasePos - 1 : (Number.isInteger(model?.phaseIndex) ? model.phaseIndex : null);
  const matchesPlanned = (e) => {
    if (!e || typeof e !== "object") return false;
    if (curPhaseIdx != null && Number.isInteger(e.phaseIndex)) {
      return e.phaseIndex === curPhaseIdx;
    }
    if (curPhaseNum != null && e.phaseNumber === curPhaseNum) return true;
    if (curPhasePos != null && e.phaseNumber === curPhasePos) return true;
    return false;
  };
  const currentPlannedEntry = isRiskOrFinal ? (plannedSchedule.find(matchesPlanned) ?? null) : null;
  const nextPlannedEntry = isRiskOrFinal && !currentPlannedEntry
    ? (plannedSchedule.find((e) => {
        if (!e || typeof e !== "object") return false;
        if (curPhaseIdx != null && Number.isInteger(e.phaseIndex)) return e.phaseIndex > curPhaseIdx;
        if (curPhaseNum != null && Number.isFinite(Number(e.phaseNumber))) return Number(e.phaseNumber) > Number(curPhaseNum);
        return false;
      }) ?? null)
    : null;
  const allRuns = attempt?.runs || [];
  const allGates = attempt?.gates || [];
  const runStart = (r) => Date.parse(r?.started_at ?? r?.startedAt);
  // A failed gate only starts a new pipeline once an implementer actually returns.
  const retryAfter = allGates.reduce((latest, g) => {
    const end = Date.parse(g?.resultAt ?? g?.at);
    if (g?.status === "completed" && g.ok === false && !isGatePassing(g)
      && Number.isFinite(end) && allRuns.some((r) => roleOf(r) === "implementer" && runStart(r) > end)) {
      return Math.max(latest, end);
    }
    return latest;
  }, 0);
  const runs = retryAfter ? allRuns.filter((r) => runStart(r) > retryAfter) : allRuns;
  const gates = retryAfter ? allGates.filter((g) => Date.parse(g.at ?? g.resultAt) > retryAfter) : allGates;
  const hasFullGate = gates.some((g) => g && (g.fullConfirmation === true || (!g.relatedGate && !g.docsOnlySkip)));
  if (current.role === "verifier" && (!isRiskOrFinal || !currentPlannedEntry || hasFullGate)) return null;
  const parts = [];
  if (current.kind === "run" && current.role === "implementer" && current.taskRef) {
    const refs = (phase?.tasks || []).length ? phaseTaskDisplayRefs(phase) : phaseTaskRefs(phase);
    const i = refs.indexOf(String(current.taskRef));
    if (i >= 0) {
      const isRound1 = (attempt?.number ?? model?.attempt) === 1;
      const findingRecord = !isRound1 ? phaseFindingTasksRecord(model, phase) : null;
      const usableRecord =
        findingRecord != null &&
        typeof findingRecord === "object" &&
        findingRecord.allMapped === true &&
        Array.isArray(findingRecord.affected) &&
        findingRecord.affected.length > 0;

      let remainingToRun;
      if (usableRecord) {
        const affectedRefs = new Set();
        for (const item of findingRecord.affected) {
          const disp = displayCarriedTask(item, phase);
          for (const part of String(disp).split(",")) {
            const trimmed = part.trim();
            if (trimmed) affectedRefs.add(trimmed);
          }
        }
        remainingToRun = refs.slice(i + 1).filter((ref) => affectedRefs.has(ref));
      } else {
        const carriedSet = attemptCarriedTasks(retryAfter ? { runs } : attempt, phase);
        remainingToRun = refs.slice(i + 1).filter((ref) => !carriedSet.has(ref));
      }

      if (remainingToRun.length > 0) {
        const next = remainingToRun[0];
        const more = remainingToRun.length - 1;
        parts.push(`${next}${more > 0 ? ` (+${more} more task${more === 1 ? "" : "s"})` : ""}`);
      }
    }
  }
  if (!runs.some((r) => roleOf(r) === "code_reviewer")) parts.push("phase review");
  if (!gates.length) parts.push(isRiskOrFinal ? "related gate" : "full test suite");
  const hasVerifierOrSkipped = runs.some((r) => roleOf(r) === "verifier")
    || (attempt?.verifierSkipped || []).some((v) => !retryAfter || Date.parse(v.at) > retryAfter)
    || gates.some((g) => g.fullConfirmation === true);
  if (!hasVerifierOrSkipped) parts.push("phase verify");
  if (isRiskOrFinal && currentPlannedEntry && !hasFullGate) {
    parts.push(`FULL (${formatPlannedEntryReason(currentPlannedEntry)})`);
  }
  if (!parts.length) return null;
  let suffix = "";
  if (isRiskOrFinal && !currentPlannedEntry && nextPlannedEntry) {
    const nextNum = nextPlannedEntry.phaseNumber ?? (Number.isInteger(nextPlannedEntry.phaseIndex) ? nextPlannedEntry.phaseIndex + 1 : null);
    if (nextNum != null) {
      suffix = ` (next planned FULL: P${nextNum} · ${formatPlannedEntryReason(nextPlannedEntry)})`;
    }
  }
  return `next: ${parts.join(" → ")}${suffix}`;
}

// The mission-wide task refs in phase order (final-review task range).
function missionTaskRefs(model) {
  const refs = [];
  for (const phase of model?.phases || []) {
    for (const ref of phaseTaskRefs(phase)) if (!refs.includes(ref)) refs.push(ref);
  }
  return refs;
}

function missionTaskRange(model) {
  return taskRange(missionTaskRefs(model));
}

// `  Phase N/M — <name>  ✓ PASSED · <price> · <wall time> (agents … ·
// precheck … · gate …)` / `● IN PROGRESS (attempt k of L) · <price> ·
// <wall time> so far` / `○ NOT STARTED`. The time is the phase wall span
// (first row start → last row end, GATE/PRECHECK rows included), not the
// summed agent durations (backlog #5 phase time).
function phaseHeader(phase, model) {
  const total = Array.isArray(model?.phases) ? model.phases.length : 0;
  const name = stripPhasePrefix(phase.name);
  const head = `  Phase ${phaseNumberLabel(phase.headingNumber, phase.number, total)}${name ? ` — ${name}` : ""}`;
  const timeText = phaseTimeText(phaseTimeRows(phase), model?.now, model?.events, model?.[RENDER_INDEXES]?.idleTimeIndex ?? null);
  if (phase.status === "passed") {
    if (!(phase.runs || []).length) return `${head}  ✓ PASSED`;
    return `${head}  ✓ PASSED · ${formatTokens(sumPrice(phase.runs))} · ${timeText || formatClock(sumDurationMs(phase.runs))}`;
  }
  const terminal = terminalStageMarker(phase.status, sumPrice(phase.runs));
  if (terminal) return `${head}  ${terminal.marker}${terminal.detail}${timeText ? ` · ${timeText}` : ""}`;
  if (phase.status === "in_progress") {
    if (model?.status === "COMPLETED") {
      return `${head}  ✓ PASSED · ${formatTokens(sumPrice(phase.runs))} · ${timeText || formatClock(sumDurationMs(phase.runs))}`;
    }
    let extra = "";
    if (model.stage === "IMPLEMENTATION" && phase.number === model.phaseNumber && model.attempt != null) {
      extra = ` (${attemptText(model.attempt, model)})`;
    }
    return timeText
      ? `${head}  ● IN PROGRESS${extra} · ${formatTokens(sumPrice(phase.runs))} · ${timeText} so far`
      : `${head}  ● IN PROGRESS${extra} · ${formatTokens(sumPrice(phase.runs))} so far`;
  }
  return `${head}  ○ NOT STARTED`;
}

// `✗ DENIED by verifier · <price>` / `● IN PROGRESS (after verifier DENIED ·
// verification budget u/l) · <price> so far` / `✓ PASSED · <price>` /
// `→ fixes done · <price>` for an earlier attempt that ended without a verdict.
// Only the LAST attempt of a phase that is still running may carry the mission's
// terminal marker (bug a): an earlier attempt that ended normally is the fix
// round that closed the previous denial, never the mission status.
function attemptHeader(attempt, phase, index, model, isLast = false) {
  const price = sumPrice(attempt.runs || []);
  const timeText = phaseTimeText(
    { runs: attempt.runs || [], gates: attempt.gates || [], prechecks: attempt.prechecks || [], quickRechecks: attempt.quickRechecks || [] },
    model?.now,
    model?.events,
    model?.[RENDER_INDEXES]?.idleTimeIndex ?? null,
  );
  const withTime = (base) => (timeText ? `${base} · ${timeText}` : base);
  if (attempt.result === "DENIED") {
    return withTime(`✗ DENIED by ${denyingRole(attempt.runs)} · ${formatTokens(price)}`);
  }
  if (attempt.result === "PASS") return withTime(`✓ PASSED · ${formatTokens(price)}`);
  const terminal = isLast ? terminalStageMarker(model?.status, price) : null;
  if (terminal) return withTime(`${terminal.marker}${terminal.detail}`);
  if (!isLast) return withTime(`→ fixes done · ${formatTokens(price)}`);
  let paren = "";
  const prev = phase.attempts[index - 1];
  if (prev && prev.result === "DENIED") {
    const by = denyingRole(prev.runs);
    const domain = by === "verifier" ? "verification" : "implementation";
    const budget = (model?.budgets || []).find((b) => b.domain === domain);
    const reset = operatorResetBudget(model, domain) ? " (reset by operator)" : "";
    const detail = budget ? ` · ${domain} budget ${budget.used}/${budget.limit}${reset}` : "";
    paren = ` (after ${by} DENIED${detail})`;
  }
  return timeText
    ? `● IN PROGRESS${paren} · ${formatTokens(price)} · ${timeText} so far`
    : `● IN PROGRESS${paren} · ${formatTokens(price)} so far`;
}

function denyingRole(runs) {
  const deniers = (runs || [])
    .map((r, i) => ({ r, i, t: Date.parse(r?.started_at ?? r?.startedAt) }))
    .filter((x) => REVIEW_ROLES.has(roleOf(x.r)) && isDecision(x.r, "FAIL"))
    .sort((a, b) => (((Number.isFinite(a.t) ? a.t : 0) - (Number.isFinite(b.t) ? b.t : 0)) || (a.i - b.i)));
  return deniers.length ? roleOf(deniers[deniers.length - 1].r) : "review";
}

function restoreGlobalFindingNumbers(attempt, previousAttempt) {
  const review = [...(previousAttempt?.runs || [])].reverse().find((run) => roleOf(run) === "code_reviewer" && isDecision(run, "FAIL"));
  const reviewFindings = review ? reviewFixRoundFindings(review).findings : [];
  if (!reviewFindings.length) return attempt;
  const runs = attempt.runs.map((run) => {
    if (!run.taskFindingTexts?.length || !/re-run .*: review findings? F\d/i.test(run.reason || "")) return run;
    const indexes = run.taskFindingTexts.map((finding) => reviewFindings.indexOf(finding));
    if (indexes.some((index) => index < 0 || reviewFindings.indexOf(reviewFindings[index]) !== reviewFindings.lastIndexOf(reviewFindings[index]))) return run;
    const ids = indexes.map((index) => `F${index + 1}`);
    const suffix = ids.length > 3 ? ` (+${ids.length - 3})` : "";
    const reason = run.reason.replace(/review findings? F\d+(?:, F\d+)*(?: \(\+\d+\))?/, `review finding${ids.length === 1 ? "" : "s"} ${ids.slice(0, 3).join(", ")}${suffix}`);
    return { ...run, reason };
  });
  return Object.create(attempt, { runs: { value: runs, enumerable: true, configurable: true, writable: true } });
}

// `=== IMPLEMENTATION STAGE ===` with one block per phase: a `✓/●/○` header
// with the phase totals, one table per attempt (with its result when a phase
// has more than one), the DENIED attempt's findings + carried-forward +
// changed-files lines, CAPPED `session k of N`, and GATE rows. Rows appear
// only once they have started; each sits in the attempt containing its start.
export function renderImplementationStage(model, { widths = null, collectRows = null, tracker = null } = {}) {
  // Rule 7 (backlog #7): nothing is shown before it starts - a phase with no
  // runs is omitted entirely, so no `○ NOT STARTED` header and no section while
  // the mission is still planning.
  const started = (model?.phases || []).filter((p) => p.status !== "not_started" && (p.runs || []).length > 0);
  if (!started.length) return "";
  const dayTracker = tracker || { lastDay: dateDay(model?.missionStartedAt) };
  const out = ["=== IMPLEMENTATION STAGE ==="];
  const fgLine = fastGateScheduleLine(model);
  if (fgLine) out.push(fgLine);
  const isRiskOrFinal = model?.state?.fastGate?.cadence === "risk_or_final";
  if (isRiskOrFinal && Array.isArray(model?.state?.fastGate?.corruptManifestWarnings) && model.state.fastGate.corruptManifestWarnings.length) {
    const warnings = model.state.fastGate.corruptManifestWarnings
      .map((w) => (w?.file ? `${w.file}${w.reason ? ` (${w.reason})` : ""}` : null))
      .filter(Boolean)
      .join(", ");
    if (warnings) out.push(`  ⚠ Corrupt checkpoint manifest(s): ${warnings}`);
  }
  started.forEach((phase, phaseIndex) => {
    // Backlog #35e: the first phase header follows the section header with no
    // blank line; the blank line separates later phases from their predecessor.
    if (phaseIndex > 0) out.push("");
    out.push(phaseHeader(phase, model));
    const attempts = phase.attempts || [];
    const showAttemptHeaders = attempts.length > 1;
    // Backlog #211: the table sits one level deeper only when an `Attempt N`
    // header actually exists above it. With a single attempt there is no
    // header, so the table stays at four and its findings/carried-forward
    // lines at six (and `next:` aligns with the table either way).
    const tableIndent = showAttemptHeaders ? "      " : "    ";
    const detailIndent = showAttemptHeaders ? "        " : "      ";
    const passIndex = attempts.findIndex((a) => a.result === "PASS");
    let emittedNext = false;
    attempts.forEach((attempt, i) => {
      const isLast = i === attempts.length - 1;
      const findingsPassed = phase.status === "passed" || (passIndex !== -1 && i <= passIndex);
      const runningAttempt = model?.stage === "IMPLEMENTATION"
        && phase.number === model?.phaseNumber
        && phase.status === "in_progress"
        && isLast;
      if (showAttemptHeaders) out.push(`    Attempt ${attempt.number}  ${attemptHeader(attempt, phase, i, model, isLast)}`);
      const entries = attemptRows(restoreGlobalFindingNumbers(attempt, attempts[i - 1]), model, phase, dayTracker);
      if (entries.length) {
        const lines = renderRows(entries.map((e) => e.row), { indent: tableIndent, widths, collectRows });
        out.push(lines[0]);
        entries.forEach((entry, j) => {
          out.push(lines[j + 1]);
          // Bug c: a run's findings sit directly under its own row, one level
          // deeper than the attempt's table (backlog #35g).
          if (!findingsPassed && Array.isArray(entry.findings) && entry.findings.length) {
            out.push(...renderFindings(entry.findings.map((f) => String(f.text ?? f)), { runId: entry.runId, indent: detailIndent }));
          }
          if (entry.precheck && entry.precheck.status === "completed" && entry.precheck.ok === false) {
            out.push(...renderPrecheckErrors(entry.precheck, { indent: detailIndent }));
          }
        });
      }
      if (!findingsPassed && Array.isArray(attempt.carriedForward) && attempt.carriedForward.length) {
        const findings = [i > 0 ? attempts[i - 1].findings : [], attempt.findings || []].flat();
        const findingText = findings.map((f) => String(f.text ?? f)).join(" ");
        const record = phaseFindingTasksRecord(model, phase);
        const ownership = model?.state?.taskOwnership || {};
        const taskIds = record?.taskIds || Object.keys(ownership);
        const mapped = mapFindingsToTasks({
          findings: findings.map((f) => {
            const text = String(f.text ?? f);
            const location = findingFile(text);
            return location ? { location, problem: text } : text;
          }),
          taskIds, factsByTask: record?.factsByTask, taskOwnership: ownership,
        });
        const namedRefs = new Set(mapped.filter((entry) => entry.source === "file" || entry.source === "declared")
          .flatMap((entry) => entry.taskIds.map((id) => displayCarriedTask(id, phase))));
        const rerunRefs = new Set((attempt.runs || []).filter((run) => IMPLEMENTATION_ROLES.has(roleOf(run)))
          .map((run) => displayCarriedTask(runRef(run), phase)));
        // Backlog #212: named tasks first, then the unnamed group with ONE
        // note at its end, instead of repeating the note after every task.
        const named = [];
        const unnamed = [];
        for (const task of attempt.carriedForward) {
          const ref = String(task);
          if (rerunRefs.has(ref)) continue;
          (namedRefs.has(ref) || findingText.includes(ref) ? named : unnamed).push(ref);
        }
        const groups = [];
        if (named.length) groups.push(named.join(", "));
        if (unnamed.length) groups.push(`${unnamed.join(", ")} (not named by the findings)`);
        if (groups.length) out.push(`${detailIndent}carried forward → ${groups.join(" · ")}`);
      }
      if (runningAttempt) {
        const nextLine = nextStepsLine(model, phase, attempt);
        if (nextLine) {
          // Table -> one blank line -> `next:` (last line under the running phase).
          out.push("");
          out.push(`${tableIndent}${nextLine}`);
          emittedNext = true;
          return;
        }
      }
    });
    if (!emittedNext && isRiskOrFinal) {
      const cpEvents = getEventsByType(model?.events, model)?.get("fast_gate_checkpoint") || [];
      let cpEvent = null;
      for (let i = cpEvents.length - 1; i >= 0; i--) {
        if (Number(cpEvents[i]?.phase) === phase.number) { cpEvent = cpEvents[i]; break; }
      }
      if (cpEvent) {
        const reason = typeof cpEvent.reason === "string" && cpEvent.reason.trim() ? cpEvent.reason.trim() : null;
        const globs = cpEvent.fullConfirmed === true && Array.isArray(cpEvent.matchedRiskGlobs) && cpEvent.matchedRiskGlobs.length
          ? `risk=${cpEvent.matchedRiskGlobs.join(", ")}`
          : null;
        const digest = typeof cpEvent.treeDigest === "string" && cpEvent.treeDigest.trim()
          ? `treeDigest=${cpEvent.treeDigest.trim().slice(0, 12)}`
          : null;
        const status = cpEvent.fullConfirmed === true ? "FULL confirmed" : "skipped FULL";
        const detail = [reason, globs, digest].filter(Boolean).join(" · ");
        out.push(`    fast-gate → ${status}${detail ? ` (${detail})` : ""}`);
      }
    }
    if (model?.stage === "IMPLEMENTATION" && phase.number === model?.phaseNumber && phase.status === "in_progress" && model.notRunText) {
      out.push("");
      for (const line of model.notRunText.split("\n")) {
        out.push(`    ${line}`);
      }
    }
  });
  return out.join("\n");
}

// `=== FINAL REVIEW STAGE ===` (rule 16; never `Phase N`): result line with
// fix rounds, then one `Round N` block per review (a denied review's fix pass
// under `Fix round k of N` with its gate + changed-files lines).
export function renderFinalReviewStage(model, { widths = null, collectRows = null, tracker = null } = {}) {
  const fr = model?.finalReview || { status: "not_started", rounds: [], runs: [] };
  const dayTracker = tracker || { lastDay: dateDay(model?.missionStartedAt) };
  const limitRaw = Number(model?.policy?.final_review_fix_rounds);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : null;
  const runs = fr.runs || [];
  // workflow.final_review=false: state carries the marker and there are no runs.
  if (fr.status === "skipped") return "=== FINAL REVIEW STAGE ===  – SKIPPED (workflow.final_review=false)";
  const finalGates = (model?.gates || []).filter((g) => g.phase == null);
  // Rule 7 (backlog #7): the final-review section does not exist until the
  // stage starts - no `○ NOT STARTED` placeholder while implementation runs.
  if (fr.status === "not_started" && !runs.length && !finalGates.length) return "";

  const fixRoundsUsed = (fr.rounds || []).filter(isFinalReviewFixRound).length;
  const afterReset = Boolean(fr.resetByOperator);
  const fixText = ` (${formatFinalFixRoundPhrase(fixRoundsUsed, limit, { plural: true, afterReset })})`;
  let head;
  if (fr.status === "passed") {
    const ends = runs
      .map((run) => runEndAt(run))
      .filter(Boolean)
      .map((stamp) => ({ stamp, at: Date.parse(stamp) }))
      .filter((e) => Number.isFinite(e.at));
    let atText = "";
    if (ends.length) {
      const last = ends.reduce((max, e) => (e.at > max.at ? e : max), ends[0]);
      atText = ` at ${formatStamp(last.stamp)}`;
    }
    head = `=== FINAL REVIEW STAGE ===  ✓ PASSED${atText} · ${formatTokens(sumPrice(runs))} · ${stageSpanClock(runs)}${fixText}`;
  } else {
    const terminal = terminalStageMarker(fr.status, sumPrice(runs));
    if (terminal) {
      head = `=== FINAL REVIEW STAGE ===  ${terminal.marker}${terminal.detail}`;
    } else if (fr.status === "in_progress" || runs.some(isRunning)) {
      if (model?.status === "COMPLETED") {
        head = `=== FINAL REVIEW STAGE ===  ✓ PASSED · ${formatTokens(sumPrice(runs))} · ${stageSpanClock(runs)}${fixText}`;
      } else {
        head = `=== FINAL REVIEW STAGE ===  ● IN PROGRESS · ${formatTokens(sumPrice(runs))} so far`;
      }
    } else {
      head = "=== FINAL REVIEW STAGE ===  ○ NOT STARTED";
    }
  }

  const range = missionTaskRange(model);
  const allRefs = missionTaskRefs(model);
  const hasImplRounds = (fr.rounds || []).some((r) => (r.runs || []).some((x) => IMPLEMENTATION_ROLES.has(roleOf(x))));
  // Backlog #10: a "final gate" run that started after a fix round began is the
  // gate re-run following that fix, so it is shown inside that fix round (time
  // order: gate -> fix round -> gate) instead of above it.
  const gateTs = (g) => Date.parse(g.at ?? g.resultAt) || 0;
  const fixStartTs = (round) => Math.min(...(round.runs || []).filter((x) => IMPLEMENTATION_ROLES.has(roleOf(x))).map((x) => Date.parse(x.started_at ?? x.startedAt) || 0));
  const fixRoundStarts = (fr.rounds || []).map((r) => ((r.runs || []).some((x) => IMPLEMENTATION_ROLES.has(roleOf(x))) ? fixStartTs(r) : null));
  const firstFixStart = fixRoundStarts.filter((t) => t != null && t > 0).reduce((m, t) => Math.min(m, t), Infinity);
  const labelledFinalGates = hasImplRounds ? finalGates.filter((g) => g.label === "final gate") : finalGates;
  const preReviewFinalGates = hasImplRounds
    ? labelledFinalGates.filter((g) => !(gateTs(g) > firstFixStart))
    : finalGates;
  const gatesAfterFix = hasImplRounds ? labelledFinalGates.filter((g) => gateTs(g) > firstFixStart) : [];
  const gatesForFixRound = (roundIndex) => {
    const start = fixRoundStarts[roundIndex];
    if (start == null) return [];
    const nextStart = fixRoundStarts.slice(roundIndex + 1).find((t) => t != null);
    return gatesAfterFix.filter((g) => gateTs(g) >= start && (nextStart == null || gateTs(g) < nextStart));
  };
  const failedGateCommand = (g) => {
    const failed = (g.results || []).find((x) => x && x.ok === false);
    return failed?.command ?? g.command ?? g.commands?.[0] ?? null;
  };
  // What triggered the fix round: a failed final gate (no reviewer ran in this round) or review findings.
  const fixTrigger = (roundIndex, hadReviewers) => {
    if (hadReviewers) return " — final review findings";
    const start = fixRoundStarts[roundIndex] ?? 0;
    const failedGate = labelledFinalGates
      .filter((g) => gateTs(g) <= start && g.status !== "running" && g.ok === false && !isGatePassing(g))
      .sort((x, y) => gateTs(y) - gateTs(x))[0];
    if (!failedGate) return "";
    const cmd = failedGateCommand(failedGate);
    return cmd ? ` — final gate failed (${cmd})` : " — final gate failed";
  };
  const fixRoundFinalGates = hasImplRounds
    ? finalGates.filter((g) => g.label !== "final gate")
    : [];
  const scopeOf = (run) => {
    const ref = runRef(run);
    if (!ref || ref.startsWith("final-review-") || ref.startsWith("final-fix-")) {
      return { task: range ?? "-", notePart: null };
    }
    const rawTask = IMPLEMENTATION_ROLES.has(roleOf(run))
      ? ref
      : (normalizeRunTaskRef(ref, allRefs) ?? range ?? "-");
    return formatTaskCellAndNote(rawTask, { allRefs, model });
  };
  const roundApproved = (round) => (round.runs || []).some((r) => REVIEW_ROLES.has(roleOf(r)) && isDecision(r, "PASS"));
  const out = [head];
  if (preReviewFinalGates.length) {
    out.push("  Final gate");
    out.push(...renderRows(preReviewFinalGates.map((g) => gateRow(g, model, range ?? "-", dayTracker)), { widths, collectRows }));
  }
  let reviewFix = 0;
  let gateFix = 0;
  let reviewRoundNo = 0;
  (fr.rounds || []).forEach((round, roundIndex) => {
    const reviewers = (round.runs || []).filter((r) => REVIEW_ROLES.has(roleOf(r)));
    const implRuns = (round.runs || []).filter((r) => IMPLEMENTATION_ROLES.has(roleOf(r)));
    // Backlog #10: a review round exists only once a reviewer ran in it (a fix
    // pass that follows a failed final gate has no review round of its own).
    if (reviewers.length) {
      reviewRoundNo += 1;
      out.push(`  Round ${reviewRoundNo}`);
      out.push(...renderRows(reviewers.map((r) => {
        const scoped = scopeOf(r);
        return implementationRow(r, model, { task: scoped.task, extraNote: scoped.notePart, noteHint: "final review", tracker: dayTracker });
      }), { widths, collectRows }));
    }
    const findingsPassed = fr.status === "passed" || (fr.rounds || []).slice(roundIndex + 1).some(roundApproved);
    if (!findingsPassed) {
      for (const r of reviewers) {
        const merged = reviewFixRoundFindings(r).findings;
        if (merged.length) {
          out.push(...renderFindings(merged.map((f) => String(f.text ?? f)), { runId: r.dirName || r.id || null }));
        }
      }
    }
    if (implRuns.length) {
      let heading;
      if (reviewers.length > 0) {
        reviewFix += 1;
        const phrase = formatFinalFixRoundPhrase(reviewFix, limit, { afterReset });
        heading = `  ${phrase[0].toUpperCase()}${phrase.slice(1)}`;
      } else {
        gateFix += 1;
        heading = (limit && gateFix <= limit) ? `  Fix round ${gateFix} of ${limit}` : `  Fix round ${gateFix}`;
      }
      out.push(heading + fixTrigger(roundIndex, reviewers.length > 0));
      const entries = [
        ...implRuns.map((r) => {
          const scoped = scopeOf(r);
          return { ts: Date.parse(r.started_at ?? r.startedAt) || 0, seq: 0, run: r, task: scoped.task, extraNote: scoped.notePart };
        }),
        ...[...fixRoundFinalGates, ...gatesForFixRound(roundIndex)].map((g) => ({ ts: Date.parse(g.at ?? g.resultAt) || 0, seq: 1, gate: g, task: range ?? "-", extraNote: null })),
      ];
      entries.sort((a, b) => (a.ts - b.ts) || (a.seq - b.seq));
      for (const e of entries) {
        if (e.run) e.row = implementationRow(e.run, model, { task: e.task, extraNote: e.extraNote, tracker: dayTracker });
        else if (e.gate) e.row = gateRow(e.gate, model, e.task, dayTracker);
      }
      out.push(...renderRows(entries.map((e) => e.row), { widths, collectRows }));
    }
  });
  return out.join("\n");
}

// ── Mission 094 task 1.5 — CURRENT RUN + LIVE PROGRESS rendering ────────────
// Still PURE: reads the built model only and returns text.

// The per-role token cap (`policy.caps.<role>.max_tokens`) for a current run.
function capForRole(model, role) {
  if (!role) return null;
  const layoutCaps = model?.layout?.caps && typeof model.layout.caps === "object" ? model.layout.caps : null;
  const legacyCaps = model?.policy?.caps && typeof model.policy.caps === "object" ? model.policy.caps : {};
  const raw = layoutCaps?.[role]?.max_tokens ?? layoutCaps?.[role]?.maxTokens ?? legacyCaps[role]?.max_tokens ?? legacyCaps[role]?.maxTokens ?? (role === "implementer" ? model?.policy?.per_task_max_tokens : null);
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// The per-role turns cap (`policy.caps.<role>.max_turns`) for a current run.
function turnsCapForRole(model, role) {
  if (!role) return null;
  const layoutCaps = model?.layout?.caps && typeof model.layout.caps === "object" ? model.layout.caps : null;
  const legacyCaps = model?.policy?.caps && typeof model.policy.caps === "object" ? model.policy.caps : {};
  const raw = layoutCaps?.[role]?.max_turns ?? layoutCaps?.[role]?.maxTurns ?? legacyCaps[role]?.max_turns ?? legacyCaps[role]?.maxTurns ?? (role === "implementer" ? model?.policy?.per_task_max_turns : null);
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// The compact CURRENT RUN stage line: `IMPLEMENTATION · Phase 2/3 · attempt 2`
// (no phase name, no attempt limit — the PIPELINE STATE `Stage:` line carries
// those). FINAL REVIEW may add its fix round; PLANNING is bare.
export function currentStageText(model) {
  const stage = model?.stage;
  if (stage === "BASELINE CHECK") return "baseline check";
  if (stage === "STARTING") return "STARTING";
  if (stage === "PLANNING") return "PLANNING";
  if (stage === "FINAL REVIEW") {
    const limit = Number(model?.policy?.final_review_fix_rounds);
    const used = Number(model?.finalReview?.fixRoundsUsed);
    let text = finalGateRunningBeforeReview(model) ? "FINAL REVIEW (final gate)" : "FINAL REVIEW";
    if (Number.isFinite(limit) && limit > 0 && Number.isFinite(used) && used > 0) {
      text += ` · ${formatFinalFixRoundPhrase(used, limit, { afterReset: Boolean(model?.finalReview?.resetByOperator) })}`;
    }
    return text;
  }
  const phase = model?.phaseNumber;
  const total = Array.isArray(model?.phases) ? model.phases.length : 0;
  let text = "IMPLEMENTATION";
  if (phase != null && total > 0) text += ` · Phase ${phaseNumberLabel(model?.phaseHeadingNumber, phase, total)}`;
  if (model?.attempt != null) text += ` · attempt ${model.attempt}`;
  return text;
}

// `HH:MM:SS` wall time from `startedAt` to the report clock (`now`).
function elapsedSince(startedAt, now) {
  if (!startedAt || !now) return null;
  const ms = Date.parse(now) - Date.parse(startedAt);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return formatClock(ms);
}

// The pre-run snapshot duration, in the SNAPSHOT column's format
// (`snapshotBeforeAt - started_at`; backlog #35b).
function prepSnapshotClock(current) {
  const before = current?.snapshotBeforeAt;
  const start = current?.startedAt;
  if (!before || !start) return null;
  const ms = Date.parse(before) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return snapshotSpanText(ms);
}

// `(8s ago)` / `(2m ago)` relative to the report clock.
function agoText(at, now) {
  if (!at || !now) return null;
  const ms = Date.parse(now) - Date.parse(at);
  if (!Number.isFinite(ms) || ms < 0) return null;
  const s = Math.round(ms / 1000);
  return s < 120 ? `${s}s ago` : `${Math.floor(s / 60)}m ago`;
}

// `=== CURRENT RUN ===` (watcher.md Sections, rule 5): details of the one live
// run only; nothing is printed when no run is current. The orchestrator gate
// variant shows the command and `N/M runs · N passed · F failed`. Its numbers
// match the run's table row.
function currentPidAlive(current, model) {
  if (model?.ownerAlive === true) return undefined;
  if (current?.pidAlive !== undefined) return current.pidAlive;
  if (current?.pid != null && typeof model?.isAlive === "function") return model.isAlive(current.pid) === true;
  return undefined;
}

function currentGateRunLabel(current) {
  if (current?.kind === "baseline") {
    return `BASELINE (orchestrator, no agent) · check ${current.checkNumber} of ${current.checkTotal} · ${current.checkKind}`;
  }
  const gateLike = current && typeof current === "object"
    ? (current.status ? current : { ...current, status: "running" })
    : null;
  const label = gateRowLabel(gateLike);
  return label
    ? `GATE (orchestrator, no agent) · ${label}`
    : "GATE (orchestrator, no agent)";
}

export function renderCurrentRun(model) {
  const current = model?.current;
  if (!current) return "";
  const now = model?.now ?? null;
  const pidAlive = currentPidAlive(current, model);
  const out = ["=== CURRENT RUN ==="];

  if (current.kind === "precheck") {
    out.push(currentRunLabel("stage") + currentStageText(model));
    const rawCmd = current.command || (Array.isArray(current.commands) && current.commands[0]) || "(orchestrator precheck)";
    const cmd = shortenGateCommand(rawCmd);
    out.push(currentRunLabel("run") + `PRECHECK (orchestrator) · ${cmd} · ${pidAlive === false ? "INTERRUPTED" : "RUNNING"}`);
    const fullCmd = Array.isArray(current.commands) && current.commands.length > 1
      ? current.commands.map((c) => shortenGateCommand(c)).join(" && ")
      : cmd;
    out.push(currentRunLabel("command") + fullCmd);
    let status = pidAlive === false ? "INTERRUPTED" : "RUNNING";
    if (current.pid != null) status += pidAlive === false ? ` · pid ${current.pid} (dead)` : ` · pid ${current.pid} (alive)`;
    out.push(currentRunLabel("status") + status);
    const started = current.startedAt ? formatStamp(current.startedAt) : null;
    const elapsed = elapsedSince(current.startedAt, now);
    out.push(currentRunLabel("started") + (started || "-") + (elapsed ? ` · elapsed ${elapsed}` : ""));
    return out.join("\n");
  }

  if (current.kind === "quick_recheck") {
    out.push(currentRunLabel("stage") + currentStageText(model));
    const countText = current.selectedFileCount != null && current.selectedFileCount > 0
      ? ` (${current.selectedFileCount} ${current.selectedFileCount === 1 ? "file" : "files"})`
      : "";
    const statusWord = pidAlive === false ? "INTERRUPTED" : "RUNNING";
    out.push(currentRunLabel("run") + `QUICK RE-CHECK (orchestrator, no agent)${countText} · ${statusWord}`);
    const fullCmd = Array.isArray(current.commands) && current.commands.length > 1
      ? current.commands.map((c) => shortenGateCommand(c)).join(" && ")
      : shortenGateCommand(current.command || (Array.isArray(current.commands) && current.commands[0]) || "(orchestrator quick re-check)");
    out.push(currentRunLabel("command") + fullCmd);
    let status = statusWord;
    if (current.pid != null) status += pidAlive === false ? ` · pid ${current.pid} (dead)` : ` · pid ${current.pid} (alive)`;
    out.push(currentRunLabel("status") + status);
    const started = current.startedAt ? formatStamp(current.startedAt) : null;
    const elapsed = elapsedSince(current.startedAt, now);
    out.push(currentRunLabel("started") + (started || "-") + (elapsed ? ` · elapsed ${elapsed}` : ""));
    if (current.logFile) {
      out.push(currentRunLabel("log") + formatQuickRecheckLogPath(current.logFile));
    }
    return out.join("\n");
  }

  if (current.kind === "gate" || current.kind === "baseline") {
    out.push(currentRunLabel("stage") + currentStageText(model));
    out.push(currentRunLabel("run") + currentGateRunLabel(current));
    const cmd = current.command || model?.gateCommand || "(orchestrator gate)";
    out.push(currentRunLabel("command") + shortenGateCommand(cmd));
    let status = pidAlive === false ? "INTERRUPTED" : "RUNNING";
    if (current.pid != null) status += pidAlive === false ? ` · pid ${current.pid} (dead)` : ` · pid ${current.pid} (alive)`;
    out.push(currentRunLabel("status") + status);
    const started = current.startedAt ? formatStamp(current.startedAt) : null;
    const elapsed = elapsedSince(current.startedAt, now);
    out.push(currentRunLabel("started") + (started || "-") + (elapsed ? ` · elapsed ${elapsed}` : ""));
    const p = current.progress || {};
    const isRelatedGate = Boolean(current.relatedGate && current.fullConfirmation !== true);
    const effectiveExpectedTotal = (isRelatedGate && !p.expectedTotalFromResumedGate)
      ? null
      : p.expectedTotal;
    if (p.unit === "test files" || p.done != null || p.summary != null) {
      const indent = " ".repeat(currentRunLabel("progress").length);
      const resumedSkipped = Number.isFinite(Number(p.resumedSkipped)) && Number(p.resumedSkipped) > 0
        ? Number(p.resumedSkipped)
        : 0;
      if (p.summary?.files) {
        const f = p.summary.files;
        out.push(currentRunLabel("progress") + `${f.total}/${f.total} test files · ${f.passed} passed · ${f.failed} failed · ${f.skipped} skipped`);
        if (resumedSkipped > 0) {
          out.push(`${indent}(includes ${resumedSkipped} passed files skipped from the interrupted run)`);
        }
        if (p.summary.tests) {
          const t = p.summary.tests;
          const parts = [`${Number(t.passed || 0)} passed`];
          if (Number(t.failed) > 0) parts.push(`${Number(t.failed)} failed`);
          if (Number(t.skipped) > 0) parts.push(`${Number(t.skipped)} skipped`);
          out.push(`${indent}tests: ${parts.join(" · ")} (${Number(t.total ?? t.passed)})`);
        }
      } else if (effectiveExpectedTotal != null && Number(effectiveExpectedTotal) > 0) {
        const doneCount = Number(p.done || 0) + resumedSkipped;
        const passedCount = Number(p.passed || 0) + resumedSkipped;
        const shownTotal = Math.max(Number(effectiveExpectedTotal), doneCount);
        out.push(currentRunLabel("progress") + `${doneCount}/~${shownTotal} test files · ${passedCount} passed · ${p.failed} failed · ${p.skipped} skipped`);
        if (p.expectedTotalFromResumedGate) {
          out.push(`${indent}(~${shownTotal} = total of this resumed gate)`);
        } else if (p.expectedTotalFromLastGate !== false) {
          out.push(`${indent}(~${shownTotal} = total from the last gate${p.expectedLabel ? `, ${p.expectedLabel}` : ""})`);
        }
        if (resumedSkipped > 0) {
          out.push(`${indent}(includes ${resumedSkipped} passed files skipped from the interrupted run)`);
        }
        if (p.lastFile) {
          const mark = p.lastMark === "PASS" ? "✓" : (p.lastMark === "FAIL" ? "×" : (p.lastMark || "✓"));
          const testsStr = p.lastTests != null ? ` (${p.lastTests} test${p.lastTests === 1 ? "" : "s"})` : "";
          out.push(`${indent}last: ${mark} ${p.lastFile}${testsStr}`);
        }
      } else {
        const doneCount = Number(p.done || 0) + resumedSkipped;
        const passedCount = Number(p.passed || 0) + resumedSkipped;
        const failedCount = Number(p.failed || 0);
        const skippedCount = Number(p.skipped || 0);
        if (isRelatedGate) {
          const parts = [`${doneCount} test files`, `${passedCount} passed`, `${failedCount} failed`];
          if (skippedCount > 0) parts.push(`${skippedCount} skipped`);
          out.push(currentRunLabel("progress") + parts.join(" · "));
        } else {
          out.push(currentRunLabel("progress") + `${doneCount} test files done · ${passedCount} passed · ${failedCount} failed · ${skippedCount} skipped (total unknown yet)`);
        }
        if (resumedSkipped > 0) {
          out.push(`${indent}(includes ${resumedSkipped} passed files skipped from the interrupted run)`);
        }
        if (p.lastFile) {
          const mark = p.lastMark === "PASS" ? "✓" : (p.lastMark === "FAIL" ? "×" : (p.lastMark || "✓"));
          const testsStr = p.lastTests != null ? ` (${p.lastTests} test${p.lastTests === 1 ? "" : "s"})` : "";
          out.push(`${indent}last: ${mark} ${p.lastFile}${testsStr}`);
        }
      }
      if (Array.isArray(p.failedFiles) && p.failedFiles.length) {
        for (const file of p.failedFiles.slice(0, 5)) {
          out.push(`${indent}failed: × ${file}`);
        }
      }
    } else if (Number.isFinite(Number(p.total)) && Number(p.total) > 0 && Number.isFinite(Number(p.passed))) {
      const failed = Number.isFinite(Number(p.failed)) ? Number(p.failed) : 0;
      out.push(currentRunLabel("progress") + `${Number(p.position ?? p.passed)}/${Number(p.total)} ${p.unit === "files" ? "files" : "runs"} · ${Number(p.passed)} passed · ${failed} failed`);
    }
    return out.join("\n");
  }

  out.push(currentRunLabel("stage") + currentStageText(model));
  // Backlog #35d: use the run's table/folder name, never the bare uuid.
  out.push(currentRunLabel("run") + (current.dirName ?? current.id ?? "-"));
  const roleParts = [];
  if (current.role) roleParts.push(current.role);
  if (current.taskRef) roleParts.push(`task ${stripTaskRoleSuffix(current.taskRef)}`);
  if (current.model && current.model !== "-") roleParts.push(`model ${current.model}`);
  if (current.model && current.model !== "-") {
    if (current.reasoning) roleParts.push(`reasoning ${current.reasoning}`);
    if (current.variant && current.variant !== current.reasoning) roleParts.push(`variant ${current.variant}`);
  }
  if (current.session) roleParts.push(current.session);
  if (roleParts.length) out.push(currentRunLabel("role") + roleParts.join(" · "));

  let status = pidAlive === false ? "INTERRUPTED" : "RUNNING";
  if (current.pid != null) {
    status += pidAlive === false ? ` · pid ${current.pid} (dead)` : ` · pid ${current.pid} (alive)`;
  } else {
    const preparing = typeof current.lastAction === "string" && /^preparing:\s*/.test(current.lastAction)
      ? current.lastAction.replace(/^preparing:\s*/, "")
      : null;
    if (preparing) status += ` · PREPARING ${preparing} (no CLI process yet)`;
    const silenceMs = current.updatedAt && now ? Date.parse(now) - Date.parse(current.updatedAt) : null;
    if (!preparing && Number.isFinite(silenceMs) && silenceMs >= 10 * 60 * 1000) {
      status += ` · ⚠ silent ${Math.floor(silenceMs / 60000)}m, no child process`;
    }
  }
  out.push(currentRunLabel("status") + status);

  const started = current.startedAt ? formatStamp(current.startedAt) : null;
  const elapsed = elapsedSince(current.startedAt, now);
  out.push(currentRunLabel("started") + (started || "-") + (elapsed ? ` · elapsed ${elapsed}` : ""));

  if (current.updatedAt) {
    const ago = agoText(current.updatedAt, now);
    out.push(currentRunLabel("last activity") + formatStamp(current.updatedAt) + (ago ? ` (${ago})` : ""));
  }

  const usageParts = [];
  const price = priceCell(current);
  if (price && price !== "-") usageParts.push(`${price} tokens`);
  const cap = capForRole(model, current.role) ?? (Number.isFinite(Number(current?.usage?.contextWindow)) ? Number(current.usage.contextWindow) : null);
  const context = contextCell(current);
  if (context && context !== "-") usageParts.push(`context ${context}${cap ? ` of ${formatTokens(cap)} cap` : ""}`);
  const turns = turnsCell(current);
  const turnsCap = turnsCapForRole(model, current.role);
  if (turns && turns !== "-") usageParts.push(turnsCap ? `${turns} of ${turnsCap} turns` : `${turns} turns`);
  out.push(currentRunLabel("usage so far") + (usageParts.length ? usageParts.join(" · ") : "usage not recorded"));
  return out.join("\n");
}

// `=== LIVE PROGRESS (last 10 actions) ===` (watcher.md rule 6): one decoded
// `<stamp>  <KIND>  <summary>` line each; raw JSON and streaming noise never
// appear (dropped in `decodeLiveProgress`). Omitted when there is no feed.
export function renderLiveProgress(model) {
  const entries = Array.isArray(model?.liveProgress) ? model.liveProgress : [];
  // While a run is live the section is always shown (backlog #6c): an empty
  // feed reads "waiting for the first action" rather than being omitted.
  const live = model?.status === "RUNNING" && Boolean(model?.current);
  if (!entries.length && !live) return "";
  const out = ["=== LIVE PROGRESS (last 10 actions) ==="];
  if (!entries.length) {
    out.push("waiting for the first action");
    return out.join("\n");
  }
  const kindWidth = Math.max(8, ...entries.map((e) => String(e.kind ?? "").length + 1));
  for (const e of entries) {
    const stamp = e.at ? formatStamp(e.at) : "-";
    const kind = String(e.kind ?? "").padEnd(kindWidth);
    out.push(`${stamp}  ${kind}${e.text ?? ""}`);
  }
  return out.join("\n");
}

// Backlog #4 / #12: plan-review notes tracked with status.
export function renderPlanPassNotes(model) {
  const notes = Array.isArray(model?.planPassNotes) ? model.planPassNotes : [];
  if (!notes.length) return "";
  const lines = formatPlanPassNotesLines(notes);
  return [
    "=== Plan-review notes ===",
    ...lines,
  ].join("\n");
}

// Backlog #11: operator decisions recorded with `ap note`.
export function renderOperatorDecisions(model) {
  const list = Array.isArray(model?.operatorDecisions) ? model.operatorDecisions.filter((d) => d && typeof d.text === "string" && d.text.trim()) : [];
  if (!list.length) return "";
  return [
    "=== Operator decisions ===",
    ...list.map((d) => `- ${d.text.trim()}${d.at ? ` (${String(d.at).slice(0, 10)})` : ""}`),
  ].join("\n");
}

function collectAcceptedOfflineLimitFindings(state, runs = []) {
  const seen = new Set();
  const out = [];
  const add = (finding, scope = null) => {
    const text = String(finding ?? "").replace(/\s+/g, " ").trim();
    if (!text) return;
    const key = text.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ finding: text, ...(scope ? { scope } : {}) });
  };
  const fromState = Array.isArray(state?.acceptedOfflineLimitFindings) ? state.acceptedOfflineLimitFindings : [];
  for (const item of fromState) {
    if (item && typeof item === "object") add(item.finding, item.scope || item.role || null);
    else if (typeof item === "string") add(item);
  }
  for (const histKey of ["codeReviewHistory", "verifierHistory"]) {
    const hist = state?.[histKey];
    if (!hist || typeof hist !== "object") continue;
    for (const [scope, rounds] of Object.entries(hist)) {
      if (!Array.isArray(rounds)) continue;
      for (const round of rounds) {
        for (const p of normalizePreviousStatuses(round?.previous)) {
          if (p.status === "accepted_offline_limit") add(p.finding, scope);
        }
      }
    }
  }
  for (const run of Array.isArray(runs) ? runs : []) {
    const scope = run?.task || run?.dirName || run?.id || null;
    for (const p of normalizePreviousStatuses(run?.previous)) {
      if (p.status === "accepted_offline_limit") add(p.finding, scope);
    }
  }
  return out;
}

export function renderAcceptedOfflineLimit(model) {
  const list = Array.isArray(model?.acceptedOfflineLimitFindings)
    ? model.acceptedOfflineLimitFindings
    : collectAcceptedOfflineLimitFindings(model?.state, model?.runs);
  if (!list.length) return "";
  return [
    "=== Findings accepted (offline limit) ===",
    ...list.map((item) => {
      const prefix = item.scope ? `[${item.scope}] ` : "";
      return `- ${prefix}${item.finding} — accepted (offline limit)`;
    }),
  ].join("\n");
}

// Backlog #3: manual tasks skipped for the operator.
export function renderManualTasks(model) {
  const list = Array.isArray(model?.manualTasks) ? model.manualTasks.filter((t) => t && typeof t.text === "string" && t.text.trim()) : [];
  if (!list.length) return "";
  return [
    "=== Manual tasks (for the operator) ===",
    ...list.map((t) => {
      const phasePrefix = t.phase ? `[${t.phase}] ` : (Number.isInteger(t.phaseIndex) ? `[Phase ${t.phaseIndex + 1}] ` : "");
      return `- ${phasePrefix}${t.text.trim()} (${t.note || "manual — for the operator"})`;
    }),
  ].join("\n");
}

// The whole report. Tasks 1.5 append the current-run and live-progress sections.
export function renderReport(model, { stamp = null } = {}) {
  const indexedModel = withRenderIndexes(model);
  // Backlog #23: one width per column for the whole report. Collect every
  // table's rows first (the stage renderers are pure), then render each stage
  // with that shared width set so rounds/phases never change the alignment.
  const allRows = [];
  const collectRows = (rows) => allRows.push(...rows);
  const collectTracker = { lastDay: dateDay(indexedModel?.missionStartedAt) };
  renderPlanningStage(indexedModel, { collectRows, tracker: collectTracker });
  renderImplementationStage(indexedModel, { collectRows, tracker: collectTracker });
  renderFinalReviewStage(indexedModel, { collectRows, tracker: collectTracker });
  const widths = reportColumnWidths(allRows);
  // Rule 7 (backlog #7): a stage section that has not started renders nothing
  // and is omitted, so a planning-stage report carries no IMPLEMENTATION or
  // FINAL REVIEW header.
  const renderTracker = { lastDay: dateDay(indexedModel?.missionStartedAt) };
  const stages = [
    renderPipelineState(indexedModel, { stamp }),
    renderBaselineCheckStage(indexedModel),
    renderPlanningStage(indexedModel, { widths, tracker: renderTracker }),
    renderImplementationStage(indexedModel, { widths, tracker: renderTracker }),
    renderFinalReviewStage(indexedModel, { widths, tracker: renderTracker }),
  ].filter((section) => section && section.trim());
  const sections = [stages.join("\n\n")];
  const current = renderCurrentRun(indexedModel);
  if (current) sections.push("", current);
  const progress = renderLiveProgress(indexedModel);
  if (progress) sections.push("", progress);
  const passNotes = renderPlanPassNotes(indexedModel);
  if (passNotes) sections.push("", passNotes);
  const decisions = renderOperatorDecisions(indexedModel);
  if (decisions) sections.push("", decisions);
  const manual = renderManualTasks(indexedModel);
  if (manual) sections.push("", manual);
  const acceptedOffline = renderAcceptedOfflineLimit(indexedModel);
  if (acceptedOffline) sections.push("", acceptedOffline);
  return sections.join("\n");
}
