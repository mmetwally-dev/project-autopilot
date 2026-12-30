// TASK-20 step 1 — which task(s) does each review finding concern?
//
// A FAIL verdict today tells the retry "what is wrong" but never "which of the
// phase's unfinished tasks it is about", so step 2 (keep finished tasks on
// FAIL) and step 3 (inject findings only into the named tasks) have nothing to
// act on. This module builds that mapping and owns the persisted record
// (`state.reviewFindingTasks[key]`).
//
// Step 1 was deliberately record-only. Step 2 (TASK-21) reads the record
// back in the implementation loops via `carryDecision()`: the
// `roleProgress` wipe, the `retryFindings` injection, and the resume cursor
// stay untouched — unflagged tasks are replayed through the normal
// `commitTaskResult` path instead of re-running.
//
// Pure module, in the style of the `role-progress-*.mjs` family: no
// filesystem, process, or state-file access. `saveFindingTasks`/
// `loadFindingTasks`/`clearFindingTasks*` take the already-loaded state
// object, exactly like review-feedback.mjs's own helpers do.
//
// One naming trap worth stating once, here, where both halves live:
//
//   * `taskLabel(index)` is 1-BASED — a reviewer reads "T1" as "the first task
//     in the list I was shown".
//   * a stable task ID's `T` segment (`standalone:P1:T0:<hash>`) is 0-BASED,
//     because it is the array ordinal.
//
// So label "T1" ↔ ordinal 0 ↔ the ID at `taskIds[0]`. The conversion exists in
// exactly two functions (`taskLabel`, `labelToIndex`); every call site uses
// them and none re-derives the offset inline.
import fs from "node:fs";
import path from "node:path";
import { gateFailureImpactPaths, groupScopedGateRepairs } from "./gate-failure-routing.mjs";
import {
  normalizeFindingsWithSource,
  loadReviewFeedback,
  DEFECT_PATTERN_FIX_INSTRUCTION,
} from "./review-feedback.mjs";
import { findingPathsFromText } from "./finding-batches.mjs";
import {
  handoffNoteCitedExcerpts,
} from "./per-task-budget.mjs";
import {
  ensureMissionKnownFailures,
  isKnownFailureFinding,
  normalizeKnownFailurePath,
  parseGateFindingText,
} from "./mission-known-failures.mjs";
import {
  ROLE_PROGRESS_SUMMARY_MAX_CHARS,
  ROLE_PROGRESS_MAX_FILES,
} from "./phase-stage-checkpoint.mjs";
import {
  isManualCheckMarker,
  splitManualCheckFindings,
} from "./task-requirements.mjs";
import { stableTaskId } from "./role-progress-ids.mjs";
import { taskDisplayRef } from "./role-progress-prompt.mjs";
import { sanitizeKeySegment } from "./implementation-baseline.mjs";
import { prepareTaskInvocation, commitTaskResult } from "./role-progress-commit.mjs";
import { parseTaskResultContract } from "./task-result-contract.mjs";

export {isManualCheckMarker, splitManualCheckFindings};

// Same state key review-feedback.mjs uses for its own slot, so the two records
// are addressed by the same caller-chosen key and can never drift apart.
export const FINDING_TASKS_STATE_KEY = "reviewFindingTasks";
export const TASK_OWNERSHIP_STATE_KEY = "taskOwnership";

const SOURCES = Object.freeze(["declared", "file", "cross-phase", "phase", "none"]);

// Sources that attribute a finding to named tasks. Anything else —
// `"none"` and any future source — fails `allMapped` closed in
// `affectedTaskIds`, so a finding that is not mapped to a task can never
// silently narrow the retry to a subset of tasks. Backlog #8: `"phase"` is
// mapped because phase-wide findings route to exactly one task.
const MAPPED_SOURCES = Object.freeze(["declared", "file", "cross-phase", "phase"]);

// "T<index+1>". The index is a 0-based position in the reviewer's task list.
export function taskLabel(index) {
  if (!Number.isInteger(index) || index < 0) {
    throw new TypeError(`task label requires a non-negative integer index (received ${JSON.stringify(index)})`);
  }
  return `T${index + 1}`;
}

// Inverse of taskLabel(). Accepts the bare label ("T3", "t3") and the bracketed
// form a reviewer actually sees in the task list ("[T3]"); anything else —
// including a full stable task ID and the 0-based `T0` — resolves to -1 so the
// caller drops it instead of guessing.
export function labelToIndex(label) {
  if (typeof label !== "string") return -1;
  // Balanced brackets only: `[T3]` and `T3` are the two forms a reviewer
  // actually writes, while `[T3` / `T3]` are half-formatted text and must
  // not be silently accepted as a task reference.
  const match = /^(?:\[T(\d+)\]|T(\d+))$/i.exec(label.trim());
  if (!match) return -1;
  const n = Number(match[1] ?? match[2]);
  if (!Number.isInteger(n) || n < 1) return -1;
  return n - 1;
}

// The location fields renderFinding() reads, in the same order. Deliberately
// the SAME rule for strings as for objects: a plain-string finding carries its
// whole message in one field, so there is no reliable path to extract from it
// and guessing one would attribute the finding to the wrong task.
function findingLocation(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "";
  const value = raw.location ?? raw.file ?? raw.path ?? raw.gateFailure?.file ?? "";
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
}

// Repository-relative comparison form: forward slashes, no trailing `:line` /
// `:line:col`, no leading `./` or `/`. Applied to BOTH sides of the match, so
// a Windows-authored `src\a.js:12:4` finding still equals the
// `src/a.js` fact recorded by the attribution map.
function comparablePath(value) {
  let text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) return "";
  text = text.replace(/\\/g, "/");
  text = text.replace(/:\d+(:\d+)?$/, "");
  text = text.replace(/^\.\/+/, "").replace(/^\/+/, "");
  return text;
}

// Resolution step 1 — declared. The finding names the tasks itself, either as
// reviewer labels ("T2") or as full stable IDs. Unknown values are dropped
// silently (a reviewer that invented "T9" must not fail the mapping); the
// ONE surviving match is the FIRST in taskIds order, so the result does not
// depend on the order the reviewer happened to write them in — every finding
// resolves to exactly one owner.
function declaredTaskIds(raw, taskIds) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  if (!Array.isArray(raw.tasks)) return [];
  const chosen = new Set();
  for (const value of raw.tasks) {
    if (typeof value !== "string") continue;
    if (taskIds.includes(value)) { chosen.add(value); continue; }
    const index = labelToIndex(value);
    if (index >= 0 && index < taskIds.length) chosen.add(taskIds[index]);
  }
  return taskIds.filter(id => chosen.has(id)).slice(0, 1);
}

function taskFilesForId(id, factsByTask, taskOwnership) {
  const f1 = factsByTask?.[id]?.files;
  const f2 = taskOwnership?.[id]?.files;
  const set = new Set();
  if (Array.isArray(f1)) {
    for (const f of f1) { const c = comparablePath(f); if (c) set.add(c); }
  }
  if (Array.isArray(f2)) {
    for (const f of f2) { const c = comparablePath(f); if (c) set.add(c); }
  }
  return set;
}

function taskThatChangedFile(file, taskIds, factsByTask, taskOwnership) {
  if (!file || !Array.isArray(taskIds)) return null;
  for (const id of taskIds) {
    const files = taskFilesForId(id, factsByTask, taskOwnership);
    if (files.has(file)) return id;
  }
  return null;
}

// Resolution step 2 — file. Exact match only: a location that does not name a
// file some completed task actually owns maps to nothing (step 3), because a
// wrong attribution is worse than none. When several tasks own the cited file
// the FIRST in taskIds order owns the finding, exactly like the declared path.
function fileTaskIds(raw, taskIds, factsByTask, taskOwnership) {
  const file = comparablePath(findingLocation(raw));
  if (!file) return [];
  return taskIds.filter(id => {
    const files = taskFilesForId(id, factsByTask, taskOwnership);
    return files.has(file);
  }).slice(0, 1);
}

// Record mission-wide task file ownership across phases so an exact cited file
// owned by an earlier phase can be resolved deterministically without fuzzy matching.
export function recordTaskOwnership(state, {taskId, phaseIndex, phaseNumber, phaseName, taskText, files, summary} = {}) {
  if (!state || typeof state !== "object" || !taskId || typeof taskId !== "string") return null;
  if (!state[TASK_OWNERSHIP_STATE_KEY] || typeof state[TASK_OWNERSHIP_STATE_KEY] !== "object") {
    state[TASK_OWNERSHIP_STATE_KEY] = {};
  }
  const existingEntry = state[TASK_OWNERSHIP_STATE_KEY][taskId];
  const existingFiles = (existingEntry && Array.isArray(existingEntry.files)) ? existingEntry.files : [];
  const cleanFiles = [...new Set([
    ...existingFiles.map(comparablePath).filter(Boolean),
    ...(Array.isArray(files) ? files.map(comparablePath).filter(Boolean) : []),
  ])];
  const entry = {
    taskId,
    phaseIndex: Number.isInteger(phaseIndex) ? phaseIndex : (existingEntry?.phaseIndex ?? null),
    phaseNumber: Number.isInteger(phaseNumber) ? phaseNumber : (Number.isInteger(phaseIndex) ? phaseIndex + 1 : (existingEntry?.phaseNumber ?? null)),
    phaseName: typeof phaseName === "string" ? phaseName : (existingEntry?.phaseName ?? ""),
    taskText: typeof taskText === "string" ? taskText : (existingEntry?.taskText ?? ""),
    files: cleanFiles,
    summary: typeof summary === "string" ? summary : (existingEntry?.summary ?? ""),
    at: new Date().toISOString(),
  };
  state[TASK_OWNERSHIP_STATE_KEY][taskId] = entry;
  return entry;
}

export function loadTaskOwnership(state) {
  const raw = state?.[TASK_OWNERSHIP_STATE_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (!id || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (!Array.isArray(entry.files)) continue;
    out[id] = {
      taskId: id,
      phaseIndex: Number.isInteger(entry.phaseIndex) ? entry.phaseIndex : null,
      phaseNumber: Number.isInteger(entry.phaseNumber) ? entry.phaseNumber : null,
      phaseName: typeof entry.phaseName === "string" ? entry.phaseName : "",
      taskText: typeof entry.taskText === "string" ? entry.taskText : "",
      files: entry.files.map(comparablePath).filter(Boolean),
      summary: typeof entry.summary === "string" ? entry.summary : "",
      at: typeof entry.at === "string" ? entry.at : null,
    };
  }
  return out;
}

export function clearTaskOwnership(state) {
  if (state?.[TASK_OWNERSHIP_STATE_KEY] && typeof state[TASK_OWNERSHIP_STATE_KEY] === "object") {
    delete state[TASK_OWNERSHIP_STATE_KEY];
  }
}

function matchTask(tasks, taskRef) {
  if (!Array.isArray(tasks) || !taskRef) return -1;
  const target = String(taskRef).trim();
  const targetLower = target.toLowerCase();
  const targetNoT = targetLower.replace(/^t/, "");

  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    if (!t) continue;
    // 1. Check direct taskDisplayRef
    const dRef = taskDisplayRef(t, i);
    if (dRef && dRef.toLowerCase() === targetLower) return i;

    // 2. Cleaned text taskDisplayRef
    const rawText = String(t.text ?? t.title ?? "");
    const cleanedText = rawText.replace(/^\s*-\s*\[[xX ]?\]\s*/, "").trim();
    if (cleanedText !== rawText) {
      const cleanedDRef = taskDisplayRef({...t, text: cleanedText}, i);
      if (cleanedDRef && cleanedDRef.toLowerCase() === targetLower) return i;
    }

    // 3. Exact or normalized id/ref
    const ids = [t.id, t.ref, t.taskRef, t.taskLabel, t.taskId].filter(Boolean).map(x => String(x).trim());
    for (const candidate of ids) {
      if (candidate.toLowerCase() === targetLower) return i;
      if (candidate.toLowerCase().replace(/^t/, "") === targetNoT) return i;
    }

    // 4. Patterns in task text
    const textToCheck = cleanedText || rawText;
    const mOwned = /^T?(\d+(?:\.\d+)*(?:[a-z])?)\b/i.exec(textToCheck);
    if (mOwned) {
      const refOwned = mOwned[1].toLowerCase();
      if (refOwned === targetNoT || `t${refOwned}` === targetLower) return i;
    }
    const mPlan = /^\*{0,2}(\d+\.\d+)\b/.exec(textToCheck);
    if (mPlan) {
      const refPlan = mPlan[1].toLowerCase();
      if (refPlan === targetNoT || `t${refPlan}` === targetLower) return i;
    }
  }

  // 5. Fallback: taskDisplayRef without leading 'T'
  for (let i = 0; i < tasks.length; i++) {
    const dRef = taskDisplayRef(tasks[i], i);
    if (dRef && dRef.toLowerCase().replace(/^t/, "") === targetNoT) return i;
  }

  return -1;
}

// Rebuild task ownership for missions started before task ownership existed.
// Scans completed earlier phases from persisted result.json runs files without
// overwriting existing entries.
export function rebuildTaskOwnership(state, options = {}) {
  if (!state || typeof state !== "object") return 0;
  const currentPhaseIndex = Number.isInteger(options.currentPhaseIndex)
    ? options.currentPhaseIndex
    : (Number.isInteger(options.phaseIndex) ? options.phaseIndex : (Number.isInteger(state.phaseIndex) ? state.phaseIndex : 0));
  const currentPhaseNumber = currentPhaseIndex + 1;
  const log = typeof options.log === "function" ? options.log : console.log;

  // Check if completed earlier phases already have ownership entries in state
  const existingOwnership = loadTaskOwnership(state);
  const earlierEntriesExist = Object.values(existingOwnership).some((entry) => {
    return Number.isInteger(entry.phaseIndex) && entry.phaseIndex < currentPhaseIndex;
  });

  if (earlierEntriesExist && !options.force) {
    return 0; // Earlier phases already have ownership entries
  }

  if (state._taskOwnershipRebuilt && !options.force) {
    return 0;
  }
  state._taskOwnershipRebuilt = true;

  const runsDir = options.runsDir
    || (options.repoRoot && (options.mission || state.mission)
        ? path.join(options.repoRoot, ".autopilot", "missions", sanitizeKeySegment(options.mission || state.mission), "runs")
        : null);

  if (!runsDir || !fs.existsSync(runsDir)) {
    log("no per-task file data exists for old phases; skipping task ownership rebuild");
    return 0;
  }

  let dirEntries;
  try {
    dirEntries = fs.readdirSync(runsDir, { withFileTypes: true });
  } catch {
    log("no per-task file data exists for old phases; skipping task ownership rebuild");
    return 0;
  }

  const phaseList = Array.isArray(options.phaseList)
    ? options.phaseList
    : (Array.isArray(state.phases) ? state.phases : []);

  const framework = options.framework || state.framework || "standalone";
  const mission = options.mission || state.mission || "";
  const repoRoot = options.repoRoot || state.repoRoot || process.cwd();

  const candidates = new Map(); // taskId -> candidate object
  let skippedRunsCount = 0;

  for (const entry of dirEntries) {
    if (!entry.isDirectory()) continue;
    const resultFile = path.join(runsDir, entry.name, "result.json");
    if (!fs.existsSync(resultFile)) continue;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(resultFile, "utf8"));
    } catch {
      continue;
    }

    if (!data || typeof data !== "object") continue;
    if (data.role !== "implementer" || data.status !== "completed") continue;
    if (!Array.isArray(data.touchedFiles) || data.touchedFiles.length === 0) continue;

    const phaseNum = Number(data.phase);
    if (!Number.isInteger(phaseNum) || phaseNum < 1 || phaseNum >= currentPhaseNumber) continue;

    const phaseIdx = phaseNum - 1;
    const phase = phaseList[phaseIdx];
    const tasks = Array.isArray(phase?.tasks) ? phase.tasks : [];

    const matchedOrd = matchTask(tasks, data.taskRef);
    if (matchedOrd === -1) {
      skippedRunsCount++;
      continue;
    }

    const task = tasks[matchedOrd];
    const taskId = (typeof task?.id === "string" && /^[^:]+:P[0-9]+:T[0-9]+:[0-9a-f]+$/.test(task.id))
      ? task.id
      : stableTaskId(
          {
            framework,
            mission: mission || data.mission || "",
            phaseIndex: phaseIdx,
            phaseNumber: phaseNum,
            phaseName: phase?.name || "",
            repoRoot,
          },
          { file: task.file, text: task.text },
          matchedOrd
        );

    const cleanFiles = data.touchedFiles.map(comparablePath).filter(Boolean);
    if (cleanFiles.length === 0) continue;

    if (!candidates.has(taskId)) {
      candidates.set(taskId, {
        taskId,
        phaseIndex: phaseIdx,
        phaseNumber: phaseNum,
        phaseName: phase?.name || "",
        taskText: task.text || "",
        files: cleanFiles,
        summary: data.finalMessage || data.summary || "",
      });
    } else {
      const existing = candidates.get(taskId);
      existing.files = [...new Set([...existing.files, ...cleanFiles])];
      if (!existing.summary && (data.finalMessage || data.summary)) {
        existing.summary = data.finalMessage || data.summary;
      }
    }
  }

  if (candidates.size === 0) {
    log("no per-task file data exists for old phases; skipping task ownership rebuild");
    return 0;
  }

  let rebuiltCount = 0;
  for (const [taskId, cand] of candidates) {
    recordTaskOwnership(state, cand);
    rebuiltCount++;
  }

  if (rebuiltCount > 0) {
    log(`task ownership rebuilt for ${rebuiltCount} tasks from earlier phases (${skippedRunsCount} runs skipped: no task match)`);
  } else {
    log("no per-task file data exists for old phases; skipping task ownership rebuild");
  }

  return rebuiltCount;
}

// Find a unique task outside the current phase that owned the exact cited file,
// or when several tasks outside the current phase owned the exact cited file
// (and none in the current phase), return a synthetic targeted repair owner.
// Never infers an owner from fuzzy or partial filename matching.
//
// NOTE (backlog #8 (c)): A gate failure that is only hook/test timeouts in a
// file the current phase did not touch is a candidate for the pre-existing/flaky
// path (re-run that file once on the pre-phase code) before blaming the phase.
export function findExactFileOwner(location, taskOwnership, currentTaskIds = []) {
  const file = comparablePath(location);
  if (!file) return null;
  const ownership = taskOwnership && typeof taskOwnership === "object" ? taskOwnership : {};
  const currentSet = new Set(Array.isArray(currentTaskIds) ? currentTaskIds : []);
  const matches = [];
  for (const entry of Object.values(ownership)) {
    if (!entry || typeof entry !== "object" || !entry.taskId) continue;
    if (Array.isArray(entry.files) && entry.files.some(f => comparablePath(f) === file)) {
      if (currentSet.has(entry.taskId)) {
        // An owner exists in the current phase — not a cross-phase repair.
        return null;
      }
      matches.push(entry);
    }
  }
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1) {
    // Backlog #8 (b): multiple earlier owners and none in current phase.
    // Deterministic synthetic repair id: cross-phase-file:<path>. Runs once
    // per file and provides all owner tasks as context.
    const sorted = [...matches].sort((a, b) => {
      const pDiff = (a.phaseIndex ?? 0) - (b.phaseIndex ?? 0);
      if (pDiff !== 0) return pDiff;
      return String(a.taskId).localeCompare(String(b.taskId));
    });
    const mostRecent = sorted[sorted.length - 1];
    return {
      taskId: `cross-phase-file:${file}`,
      file,
      synthetic: true,
      phaseIndex: mostRecent.phaseIndex,
      phaseNumber: mostRecent.phaseNumber,
      phaseName: mostRecent.phaseName,
      ownerTasks: sorted.map(m => m.taskId),
      allOwners: sorted,
    };
  }
  return null;
}

// Resolution per finding: declared → file → cross-phase → phase → none, first
// hit wins, and exactly ONE owner at most.
//
// When a finding cites an exact file location uniquely owned by an earlier task
// in missionTaskOwnership, it resolves as "cross-phase" rather than falling
// through to "phase" or "none", so a cross-phase defect gets one targeted repair
// instead of re-launching every open task in the current phase.
function resolveFinding(raw, taskIds, factsByTask, taskOwnership, { origin = null } = {}) {
  const declared = declaredTaskIds(raw, taskIds);
  if (declared.length) return {taskIds: declared, source: "declared"};
  const byFile = fileTaskIds(raw, taskIds, factsByTask, taskOwnership);
  if (byFile.length) return {taskIds: byFile, source: "file"};
  const loc = findingLocation(raw);
  if (taskOwnership && loc) {
    const owner = findExactFileOwner(loc, taskOwnership, taskIds);
    if (owner) {
      return {
        taskIds: [owner.taskId],
        source: "cross-phase",
        ownerTaskId: owner.taskId,
        ownerPhaseIndex: owner.phaseIndex,
        ownerPhaseName: owner.phaseName,
        file: comparablePath(loc),
        ...(Array.isArray(owner.ownerTasks) ? {ownerTasks: [...owner.ownerTasks]} : {}),
      };
    }
  }
  const isExplicitPhase = raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray(raw.tasks) && raw.tasks.length === 0;
  const isUnownedFile = origin !== "gate" && Boolean(loc);
  if (isExplicitPhase || isUnownedFile) {
    const preferredId = (loc ? taskThatChangedFile(comparablePath(loc), taskIds, factsByTask, taskOwnership) : null)
      ?? (taskIds.length ? taskIds[0] : null);
    return {
      taskIds: preferredId ? [preferredId] : [],
      source: "phase",
    };
  }
  return {taskIds: [], source: "none"};
}

// The mapping, aligned 1:1 with normalizeFindings(findings) — same entries
// kept, same entries dropped, same order. Alignment is obtained by iterating
// normalizeFindingsWithSource()'s output rather than by re-implementing the
// drop/cap rules here, so a finding that normalization throws away (no problem
// statement) or the list it truncates (MAX_FINDINGS / MAX_TOTAL_CHARS) can
// never shift the indices the two functions disagree about.
//
// Manual check markers (network-gated and browser checks) are extracted and
// retained as notes/manual-check evidence, never treated as unlinked findings.
//
// `factsByTask` must be the PRE-WIPE
// `checkpoint.roleProgress.implementer.factsByTask`: by the time
// applyCheckpointTransition() runs on a FAIL, that map is empty.
export function mapFindingsToTasks({findings, taskIds, factsByTask, taskOwnership, origin = null, inventoryComplete = false} = {}) {
  const ids = (Array.isArray(taskIds) ? taskIds : []).filter(id => typeof id === "string" && id);
  const facts = factsByTask && typeof factsByTask === "object" ? factsByTask : {};
  const {implementationFindings} = splitManualCheckFindings(findings);
  const normOpts = origin === "gate" && inventoryComplete === true ? {completeInventory: true} : undefined;
  return normalizeFindingsWithSource(implementationFindings, normOpts).map(({raw}) => resolveFinding(raw, ids, facts, taskOwnership, {origin}));
}

// The union of every mapped task, in `taskIds` order (never in finding order,
// so the record is stable while a reviewer reorders its findings), plus
// `allMapped` and any cross-phase repairs.
//
// `allMapped` is the fail-closed signal step 2 will read:
//   * false as soon as ANY entry is not a non-empty `MAPPED_SOURCES` entry —
//     a finding we could not attribute to a task (`"none"`), an explicitly
//     phase-wide finding (`"phase"`), or anything malformed must not
//     silently narrow the retry to a subset of tasks;
//   * false for an EMPTY entry list too. "No findings recorded" carries no
//     locality information at all, so it must mean "redo everything" (today's
//     behaviour) rather than "redo nothing". That is also exactly what the
//     verifier gate failure with no findings stores.
export function affectedTaskIds(entries, taskIds) {
  const ids = (Array.isArray(taskIds) ? taskIds : []).filter(id => typeof id === "string" && id);
  const list = Array.isArray(entries) ? entries : [];
  const chosen = new Set();
  const crossPhase = [];
  const seenCrossPhase = new Set();
  let allMapped = list.length > 0;
  for (const entry of list) {
    if (!entry || typeof entry !== "object" || !Array.isArray(entry.taskIds) ||
        !(MAPPED_SOURCES.includes(entry.source) && entry.taskIds.length > 0)) {
      allMapped = false;
      continue;
    }
    if (entry.source === "cross-phase") {
      for (const id of entry.taskIds) {
        if (typeof id === "string" && !seenCrossPhase.has(id)) {
          seenCrossPhase.add(id);
          crossPhase.push({
            taskId: id,
            ownerTaskId: entry.ownerTaskId ?? id,
            ownerPhaseIndex: entry.ownerPhaseIndex ?? null,
            ownerPhaseName: entry.ownerPhaseName ?? "",
            file: entry.file ?? "",
            ...(Array.isArray(entry.ownerTasks) ? {ownerTasks: [...entry.ownerTasks]} : {}),
          });
        }
      }
      continue;
    }
    for (const id of entry.taskIds) if (typeof id === "string") chosen.add(id);
  }
  return {taskIds: ids.filter(id => chosen.has(id)), allMapped, crossPhase};
}

// Compute the mapping from the RAW verdict findings (never the rendered
// strings — task tags are flattened away by renderFinding()) and persist it
// under the same key saveReviewFeedback() just used. Call this immediately
// after saveReviewFeedback() and BEFORE applyCheckpointTransition(), while
// factsByTask still holds the pre-wipe file ownership.
//
// TASK-21 step 2 (carry forward): the record additionally snapshots what a
// retry may replay without re-running. `revision` is the checkpoint's
// revision AT FAIL TIME (the FAIL sites call before the transition, so this
// is the old revision N); the retry at revision N+1 replays from it.
// `carryAllowed` is true at every code-review and verifier FAIL site
// (TASK-21 step 2, c-gap 2): a red gate command is only evidence that the
// phase is not done, while the findings recorded with it name the tasks, so
// the unaffected ones may be carried. The fail-closed rule stays with
// `allMapped` — an empty entry list (a gate failure with no findings) or any
// unmapped/phase-wide finding records an EMPTY carry, i.e. "redo everything".
// `carry` holds the
// `factsByTask[id]` of every task in `taskIds` NOT in `affected`, filled
// only when `allMapped === true`, `carryAllowed === true`, and the task has
// a facts entry; otherwise `{}` (redo everything, today's behaviour).
export function recordFindingTasks(state, key, {phaseTaskDigest, findings, taskIds, factsByTask, revision, carryAllowed, taskOwnership, origin = null, repoRoot, inventoryComplete, allGateFailures = null, mixedGateFindings = false} = {}) {
  if (!state || typeof state !== "object" || !key) return null;
  const ids = (Array.isArray(taskIds) ? taskIds : []).filter(id => typeof id === "string" && id);
  const ownership = taskOwnership ?? loadTaskOwnership(state);
  const {implementationFindings, manualChecks} = splitManualCheckFindings(findings);
  const normOpts = origin === "gate" && inventoryComplete === true ? {completeInventory: true} : undefined;
  const normalized = normalizeFindingsWithSource(implementationFindings, normOpts);
  const facts = factsByTask && typeof factsByTask === "object" && !Array.isArray(factsByTask) ? factsByTask : {};
  const entries = normalized.map(({raw}) => ({...resolveFinding(raw, ids, facts, ownership, {origin: origin === "gate" && mixedGateFindings && !raw?.gateFailure ? "verifier" : origin}), ...(origin === "gate" && mixedGateFindings ? {gateFinding: Boolean(raw?.gateFailure)} : {})}));
  const filesByTask = origin === "gate"
    ? new Map(ids.map(id => [id, taskFilesForId(id, facts, ownership)]))
    : null;
  const changedFiles = filesByTask
    ? [...new Set([...filesByTask.values()].flatMap(files => [...files]))]
    : [];
  if (origin === "gate" && repoRoot) {
    for (let i = 0; i < normalized.length; i++) {
      const failure = normalized[i].raw?.gateFailure;
      if (!failure || entries[i]?.source === "declared") continue;
      const paths = gateFailureImpactPaths({failure, repoRoot, changedFiles});
      const candidates = ids.filter(id => paths.some(file => filesByTask.get(id).has(file)));
      if (candidates.length) entries[i] = {...entries[i], taskIds: candidates, source: "file"};
    }
  }
  const {taskIds: affected, allMapped, crossPhase} = affectedTaskIds(entries, ids);
  // Defense-in-depth for complete gate inventories: detect cap truncation and
  // also block carry for any task owning or impacted by a failure in the full
  // redGate.failures list (even if a failure exceeded a feedback cap).
  let truncatedByCap = false;
  if (origin === "gate" && inventoryComplete === true && implementationFindings.length > normalized.length) {
    const unbounded = normalizeFindingsWithSource(implementationFindings, {
      maxFindings: implementationFindings.length + 1,
      maxTotalChars: Number.MAX_SAFE_INTEGER,
    });
    truncatedByCap = unbounded.length > normalized.length;
  }
  const extraBlockedCarryTasks = new Set();
  if (origin === "gate" && inventoryComplete === true && Array.isArray(allGateFailures) && allGateFailures.length && filesByTask) {
    for (const failure of allGateFailures) {
      const fPath = comparablePath(failure?.file);
      if (fPath) {
        for (const id of ids) {
          if (filesByTask.get(id).has(fPath)) extraBlockedCarryTasks.add(id);
        }
      }
      if (repoRoot) {
        const paths = gateFailureImpactPaths({failure, repoRoot, changedFiles});
        for (const id of ids) {
          if (paths.some(file => filesByTask.get(id).has(file))) extraBlockedCarryTasks.add(id);
        }
      }
    }
  }
  const effectiveCarryAllowed = carryAllowed === true && !truncatedByCap;
  const rev = Number.isInteger(revision) && revision >= 1 ? revision : null;
  const carry = {};
  const independentUnmapped = origin === "gate" && mixedGateFindings && normalized.some(({raw}, i) => !raw?.gateFailure && !MAPPED_SOURCES.includes(entries[i]?.source));
  if (entries.length > 0 && !independentUnmapped && (allMapped || (origin === "gate" && inventoryComplete === true)) && effectiveCarryAllowed && rev !== null) {
    const affectedSet = new Set([...affected, ...extraBlockedCarryTasks]);
    for (const id of ids) {
      if (affectedSet.has(id)) continue;
      const entry = facts[id];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      carry[id] = JSON.parse(JSON.stringify(entry));
    }
  }
  const normalizedRaws = normalized.map(item => item.raw);
  const blockedList = [...extraBlockedCarryTasks].filter(id => !affected.includes(id));
  const record = {
    phaseTaskDigest: typeof phaseTaskDigest === "string" ? phaseTaskDigest : null,
    taskIds: ids,
    entries,
    affected,
    crossPhase: crossPhase ?? [],
    ...(origin === "gate" && typeof inventoryComplete === "boolean" ? {inventoryComplete} : {}),
    ...(typeof carryAllowed === "boolean" || truncatedByCap ? {carryAllowed: effectiveCarryAllowed} : {}),
    ...(origin === "gate" && inventoryComplete === true ? {scopedGateRepairs: groupScopedGateRepairs(entries.map((entry, i) => !mixedGateFindings || normalizedRaws[i]?.gateFailure || entry.source === "cross-phase" ? entry : null), normalizedRaws)} : {}),
    ...(blockedList.length ? {blockedCarryTaskIds: blockedList} : {}),
    manualChecks: manualChecks ?? [],
    allMapped,
    revision: rev,
    carry,
    factsByTask: facts && typeof facts === "object" && !Array.isArray(facts)
      ? JSON.parse(JSON.stringify(facts))
      : {},
    ...(typeof origin === "string" && origin.trim() ? {origin: origin.trim()} : {}),
    at: new Date().toISOString(),
  };
  if (!state[FINDING_TASKS_STATE_KEY] || typeof state[FINDING_TASKS_STATE_KEY] !== "object") {
    state[FINDING_TASKS_STATE_KEY] = {};
  }
  state[FINDING_TASKS_STATE_KEY][key] = record;
  return record;
}

// Fail-closed on LOAD, not only on save — the same posture loadReviewFeedback()
// takes. state.json is user-editable, may predate this code, and is never
// trusted blindly: a missing or malformed slot, a digest that no longer
// describes the phase the record was taken from, or an entry list that is not
// index-for-index aligned with the findings still stored for that key all
// return null (nothing to act on) rather than a repaired guess. Nothing in the
// implementation loops consumes this yet — step 2 will.
export function loadFindingTasks(state, key, {phaseTaskDigest} = {}) {
  const slot = state?.[FINDING_TASKS_STATE_KEY]?.[key];
  if (!slot || typeof slot !== "object" || Array.isArray(slot)) return null;
  if (!Array.isArray(slot.taskIds) || !Array.isArray(slot.entries) || !Array.isArray(slot.affected)) return null;
  if (typeof slot.allMapped !== "boolean") return null;
  if (typeof slot.phaseTaskDigest !== "string" || typeof phaseTaskDigest !== "string") return null;
  if (slot.phaseTaskDigest !== phaseTaskDigest) return null;
  if (slot.taskIds.some(id => typeof id !== "string" || !id)) return null;
  if (slot.affected.some(id => !slot.taskIds.includes(id))) return null;
  for (const entry of slot.entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    if (!SOURCES.includes(entry.source) || !Array.isArray(entry.taskIds)) return null;
    if (entry.source !== "cross-phase" && entry.taskIds.some(id => !slot.taskIds.includes(id))) return null;
    if (entry.source === "cross-phase" && (entry.taskIds.length === 0 || entry.taskIds.some(id => typeof id !== "string" || !id))) return null;
  }
  // TASK-21: the carry record is only usable by the revision the FAIL
  // created (N+1 reads N's record). A missing or non-positive revision —
  // including every record written before this field existed — fails closed
  // to null, never to a guess.
  if (!Number.isInteger(slot.revision) || slot.revision < 1) return null;
  // TASK-21: a malformed `carry` fails closed to `{}` (redo everything),
  // never to null and never to a repaired guess. Each entry must carry a
  // string summary within the same bound validateFactEntry enforces, a
  // string-array files within the same bound, and a key inside `taskIds`
  // but outside `affected`.
  let carry = {};
  const rawCarry = slot.carry;
  if (rawCarry !== undefined && rawCarry !== null) {
    let valid = rawCarry && typeof rawCarry === "object" && !Array.isArray(rawCarry);
    const idsSet = valid ? new Set(slot.taskIds) : null;
    const affectedSet = valid ? new Set(slot.affected) : null;
    if (valid) {
      for (const [id, entry] of Object.entries(rawCarry)) {
        if (!idsSet.has(id) || affectedSet.has(id)) { valid = false; break; }
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) { valid = false; break; }
        if (typeof entry.summary !== "string" || entry.summary.length > ROLE_PROGRESS_SUMMARY_MAX_CHARS) { valid = false; break; }
        const files = entry.files ?? [];
        if (!Array.isArray(files) || files.length > ROLE_PROGRESS_MAX_FILES) { valid = false; break; }
        if (files.some(f => typeof f !== "string" || f.length > ROLE_PROGRESS_SUMMARY_MAX_CHARS)) { valid = false; break; }
      }
    }
    if (valid) carry = JSON.parse(JSON.stringify(rawCarry));
  }
  let factsByTask = {};
  if (slot.factsByTask && typeof slot.factsByTask === "object" && !Array.isArray(slot.factsByTask)) {
    let validFacts = true;
    for (const [id, entry] of Object.entries(slot.factsByTask)) {
      if (!slot.taskIds.includes(id) || !entry || typeof entry !== "object" || Array.isArray(entry)) {
        validFacts = false;
        break;
      }
    }
    if (validFacts) factsByTask = JSON.parse(JSON.stringify(slot.factsByTask));
  }
  // The record is only meaningful while it describes the findings that are
  // still stored for the same key.
  if (slot.entries.length !== loadReviewFeedback(state, key).length) return null;
  // TASK-22: never trust the stored `allMapped`/`affected` as-is — recompute
  // both from the loaded entries and fail closed to null on disagreement, so
  // a hand-edited or older state.json cannot claim `true` next to a
  // `"phase"`/`"none"` entry and smuggle a carry through. Placed after all
  // the shape checks above, so the recompute only ever sees validated
  // arrays (`affectedTaskIds` guards every input and cannot throw); the safe
  // fallback is null, and `carryDecision` answers `no-record` on null, which
  // means redo everything.
  const recomputed = affectedTaskIds(slot.entries, slot.taskIds);
  if (recomputed.allMapped !== slot.allMapped ||
      JSON.stringify(recomputed.taskIds) !== JSON.stringify(slot.affected)) {
    return null;
  }
  return {
    phaseTaskDigest: slot.phaseTaskDigest,
    taskIds: [...slot.taskIds],
    entries: slot.entries.map(entry => ({
      taskIds: [...entry.taskIds],
      source: entry.source,
      ...(typeof entry.gateFinding === "boolean" ? {gateFinding: entry.gateFinding} : {}),
      ...(entry.ownerTaskId ? {ownerTaskId: entry.ownerTaskId} : {}),
      ...(entry.ownerPhaseIndex != null ? {ownerPhaseIndex: entry.ownerPhaseIndex} : {}),
      ...(entry.ownerPhaseName ? {ownerPhaseName: entry.ownerPhaseName} : {}),
      ...(entry.file ? {file: entry.file} : {}),
      ...(Array.isArray(entry.ownerTasks) ? {ownerTasks: [...entry.ownerTasks]} : {}),
    })),
    affected: [...slot.affected],
    crossPhase: Array.isArray(slot.crossPhase) ? JSON.parse(JSON.stringify(slot.crossPhase)) : [],
    ...(slot.origin === "gate" && typeof slot.inventoryComplete === "boolean" ? {inventoryComplete: slot.inventoryComplete} : {}),
    ...(typeof slot.carryAllowed === "boolean" ? {carryAllowed: slot.carryAllowed} : {}),
    ...(slot.origin === "gate" && slot.inventoryComplete === true ? {scopedGateRepairs: Array.isArray(slot.scopedGateRepairs) ? structuredClone(slot.scopedGateRepairs) : []} : {}),
    ...(Array.isArray(slot.blockedCarryTaskIds) && slot.blockedCarryTaskIds.length ? {blockedCarryTaskIds: [...slot.blockedCarryTaskIds]} : {}),
    manualChecks: Array.isArray(slot.manualChecks) ? [...slot.manualChecks] : [],
    completedCrossPhaseRepairs: slot.completedCrossPhaseRepairs && typeof slot.completedCrossPhaseRepairs === "object"
      ? JSON.parse(JSON.stringify(slot.completedCrossPhaseRepairs))
      : {},
    allMapped: slot.allMapped,
    revision: slot.revision,
    carry,
    factsByTask,
    ...(typeof slot.origin === "string" && slot.origin.trim() ? {origin: slot.origin.trim()} : {}),
  };
}

// The files a task's own VERIFY COMMAND names: the text after `verify:` in
// task.text (or the separate task.verify field). Used by backlog #3 (b): a
// finding that cites the task's own verify/test file is that task's to fix,
// never read-only "already handled" context, even when the record gave it to
// another task. Deliberately NOT the rest of the task text (a shared source
// file merely mentioned there is read-only context) and NOT the task's
// recorded touched-file facts — those may overlap a neighbour's finding
// legitimately and must stay read-only too.
function taskVerifyCommandTexts(task) {
  const sources = [];
  if (typeof task.verify === "string" && task.verify.trim()) sources.push(task.verify);
  if (typeof task.text === "string" && task.text) {
    // The LAST `verify:` in the line wins, so an earlier prose mention cannot
    // hide the actual command the task runs.
    const re = /\bverify\s*:/gi;
    let start = -1;
    let match;
    while ((match = re.exec(task.text)) !== null) start = match.index + match[0].length;
    if (start >= 0) sources.push(task.text.slice(start));
  }
  return sources;
}

function taskLineFiles(taskId, phaseTasks, record) {
  const index = Array.isArray(record?.taskIds) ? record.taskIds.indexOf(taskId) : -1;
  const task = index >= 0 && Array.isArray(phaseTasks) ? phaseTasks[index] : null;
  if (!task || typeof task !== "object" || Array.isArray(task)) return new Set();
  const files = new Set();
  for (const source of taskVerifyCommandTexts(task)) {
    for (const file of findingPathsFromText(source)) files.add(file);
  }
  return files;
}

function findingCitedFiles(finding) {
  if (typeof finding === "string") return findingPathsFromText(finding);
  if (!finding || typeof finding !== "object" || Array.isArray(finding)) return [];
  return findingPathsFromText([finding.location, finding.file, finding.path, finding.text, finding.problem, finding.message]
    .filter(value => typeof value === "string" && value)
    .join(" "));
}

function taskLineCitesFindingFile(taskId, finding, phaseTasks, record) {
  const ownFiles = taskLineFiles(taskId, phaseTasks, record);
  if (!ownFiles.size) return false;
  return findingCitedFiles(finding).some(file => ownFiles.has(file));
}

// TASK-24 step 4 — which findings does ONE re-run task's brief get?
//
// `findings` is the `loadReviewFeedback` output (rendered strings, in
// order); `record.entries[i]` is index-aligned with `findings[i]`
// (TASK-20 guarantees it). Returns `{own, phaseWide, unlinked,
// handled, fallback}`.
//
// The groups are separate on purpose, each with its own comment
// below, so a later change (for example, re-asking the reviewer to tag
// `none` findings) touches only `unlinked`:
//
// - `own`: `declared`/`file` findings that name this task.
// - `phaseWide`: `source:"phase"`. The reviewer intentionally said the
//   finding concerns the whole phase (`tasks: []`). It reaches every
//   re-run task because it genuinely applies to all of them.
// - `unlinked`: `source:"none"`, or any unknown future source. The tag
//   was missing (a reviewer mistake) and no file matched. A fix batch
//   normalizes these to ONE owner before `findingsForTask` sees them
//   (see finding-batches.mjs), so they never fan out to every task. This
//   group remains for a raw/legacy record that reaches this function
//   without batch preparation; it is a fail-safe that never silently
//   drops a finding, and must never be described as phase-wide.
// - `handled`: `declared`/`file` findings whose ONE owner is another
//   task (mission 052 (a)). Read-only context only — the finding is
//   already owned and must not be fixed here, so it never reaches
//   `fixPassBriefExcerpts`. Each entry is `{taskLabel, finding}`, with
//   the owner's 1-based label from its position in `record.taskIds`.
//   Backlog #3 (b) exception: a finding that cites a verify/test file this
//   task's own verify command names joins `own` instead, because a missing
//   file is exactly why that task's local check failed. A shared source file
//   merely mentioned in the task text (outside its verify command) is not
//   this task's own file and stays read-only here.
//
// Fallback (today's behaviour: return all `findings` in `own` with
// `fallback: true`) when the record cannot be trusted for this task:
// `record` is null, `revision !== record.revision + 1`, or
// `record.entries.length !== findings.length`. Otherwise each
// `findings[i]` is sorted by explicit checks; a mapped finding for
// another task is read-only context, never work. Order within each
// group is the original finding order; finding text is never invented
// or rewritten.
export function findingsForTask({findings, record, taskId, revision, phaseTasks} = {}) {
  const list = Array.isArray(findings) ? [...findings] : [];
  const fallbackResult = () => ({own: [...list], phaseWide: [], unlinked: [], handled: [], fallback: true});
  if (!record || typeof record !== "object" || Array.isArray(record)) return fallbackResult();
  if (!Number.isInteger(revision) || !Number.isInteger(record.revision) || revision !== record.revision + 1) {
    return fallbackResult();
  }
  if (!Array.isArray(record.entries) || record.entries.length !== list.length) return fallbackResult();
  // `own`: declared/file findings that name this task.
  const own = [];
  // `phaseWide`: source "phase" — intentionally whole-phase, delivered to
  // every re-run task because it genuinely applies to all of them.
  const phaseWide = [];
  // `unlinked`: source "none" or any unknown future source — a fail-safe
  // only for a raw/legacy record. A fix batch assigns one owner before
  // this function is called (finding-batches.mjs), so a normal re-run
  // never gets the same unlinked finding in every task's brief.
  const unlinked = [];
  // `handled`: mapped findings owned by ANOTHER task — read-only
  // context, never work for this task (mission 052 (a)).
  const handled = [];
  // The 1-based label of every owner named by one entry. The record's
  // `taskIds` array stays the source of truth for the ordinal, so the
  // label a reviewer sees and the label the brief shows can never drift.
  // A legacy record may hold SEVERAL ids per entry (the per-entry array
  // is the stored schema); all of their labels are joined rather than
  // trusting a single owner.
  const ownerLabels = (taskIds) => {
    const known = Array.isArray(record.taskIds) ? record.taskIds : [];
    const labels = [];
    for (const id of taskIds) {
      if (typeof id !== "string" || !id) continue;
      const index = known.indexOf(id);
      if (index < 0) { labels.push(Array.isArray(phaseTasks) ? displayTaskLabel(id, known, phaseTasks) : id); continue; }
      if (Array.isArray(phaseTasks) && phaseTasks[index]) {
        labels.push(taskDisplayRef(phaseTasks[index], index));
        continue;
      }
      const pos = taskLabel(index);
      labels.push(id === pos ? pos : `${pos} (${id})`);
    }
    return labels.join(", ");
  };
  for (let i = 0; i < list.length; i += 1) {
    const entry = record.entries[i];
    const source = entry && typeof entry === "object" ? entry.source : undefined;
    const taskIds = entry && typeof entry === "object" && Array.isArray(entry.taskIds) ? entry.taskIds : [];
    if (record.origin === "gate" && record.inventoryComplete === true && ["cross-phase", "none"].includes(source) && (entry.gateFinding !== false || source === "cross-phase")) continue;
    if (MAPPED_SOURCES.includes(source) && taskIds.length > 0) {
      if (typeof taskId === "string" && taskId && taskIds.includes(taskId)) own.push(list[i]);
      // Backlog #3 (b): a task re-run because its own local check failed
      // must not be told "another task already handled this" when the
      // finding cites this task's own verify/test file (a missing test file
      // is exactly why its local check failed). Such a finding is this
      // task's to fix, so it joins `own` instead of `handled`.
      else if (taskLineCitesFindingFile(taskId, list[i], phaseTasks, record)) own.push(list[i]);
      // Another task owns this finding: it belongs to that task's brief
      // and to nobody else's work. It is kept as read-only context so
      // the implementer can see the whole picture without redoing it.
      else handled.push({taskLabel: ownerLabels(taskIds), finding: list[i]});
    } else if (source === "phase") {
      phaseWide.push(list[i]);
    } else {
      unlinked.push(list[i]);
    }
  }
  return {own, phaseWide, unlinked, handled, fallback: false};
}

// Classify whether a retry round's saved review/verifier findings consist only
// of unlinked findings (not linked to any task and not phase-wide), so the
// phase can run ONE whole-phase implementer pass instead of re-running every
// task in the phase. Cross-phase findings are allowed alongside unlinked ones
// because runPhaseCrossPhaseRepairs handles them separately.
export function classifyUnlinkedReviewFindings({findings, record, revision} = {}) {
  const list = Array.isArray(findings) ? findings : [];
  if (!list.length || !record || typeof record !== "object" || Array.isArray(record)) {
    return {eligible: false, unlinkedFindings: [], hasCrossPhase: false};
  }
  if (!Number.isInteger(revision) || !Number.isInteger(record.revision) || revision !== record.revision + 1) {
    return {eligible: false, unlinkedFindings: [], hasCrossPhase: false};
  }
  if (!Array.isArray(record.entries) || record.entries.length !== list.length) {
    return {eligible: false, unlinkedFindings: [], hasCrossPhase: false};
  }
  let hasTaskLinked = false;
  let hasPhaseWide = false;
  let hasCrossPhase = false;
  const unlinkedFindings = [];
  for (let i = 0; i < list.length; i += 1) {
    const entry = record.entries[i];
    const source = entry && typeof entry === "object" ? entry.source : undefined;
    const taskIds = entry && typeof entry === "object" && Array.isArray(entry.taskIds) ? entry.taskIds : [];
    if ((source === "declared" || source === "file") && taskIds.length > 0) {
      hasTaskLinked = true;
    } else if (source === "phase") {
      hasPhaseWide = true;
    } else if (source === "cross-phase" && taskIds.length > 0) {
      hasCrossPhase = true;
    } else {
      unlinkedFindings.push(list[i]);
    }
  }
  return {
    eligible: unlinkedFindings.length > 0 && !hasTaskLinked && !hasPhaseWide,
    unlinkedFindings,
    hasCrossPhase,
  };
}

// The read-only section text for a `handled` group. Pure string work:
// the group is `{taskLabel, finding}` pairs straight out of
// `findingsForTask`, and the text names the owning task and says the
// finding must NOT be fixed here — an implementer that redoes another
// task's fix duplicates the change and breaks the review.
// Returns "" for an empty (or entirely malformed) group, so a caller can
// append it unconditionally.
export const HANDLED_FINDINGS_HEADING =
  "Findings already handled by another task in this phase (read-only — do not fix them here):";
export function renderHandledFindings(handled) {
  if (!Array.isArray(handled)) return "";
  const lines = [];
  for (const entry of handled) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const finding = typeof entry.finding === "string" ? entry.finding.trim() : "";
    if (!finding) continue;
    const label = typeof entry.taskLabel === "string" ? entry.taskLabel.trim() : "";
    lines.push(label ? `- Already handled by ${label} — do not fix it here: ${finding}` : `- ${finding}`);
  }
  if (!lines.length) return "";
  return `${HANDLED_FINDINGS_HEADING}\n${lines.join("\n")}`;
}

// TASK-21 step 2 — one pure carry/re-run decision per task on a retry.
//
// Returns `{carry: boolean, facts?, reason}`. `carry: true` ONLY when all of
// these hold (`reason` names the first check that fails):
//  1. `record` is non-null (the caller loads it via `loadFindingTasks`,
//     which already rejects a foreign digest and a stale or unaligned
//     record) and still describes this phase's task list.
//  2. `revision === record.revision + 1` — the record may only be used by
//     the revision the FAIL created. An older record must never carry.
//  3. `record.carry[taskId]` exists (carry only ever holds tasks outside
//     `affected`, so a named task fails here), AND its
//     `taskLocalCheck?.status` is not `"failed"` — a task whose own local
//     check failed was not actually fine, so re-run it instead of carrying
//     a known failure forward.
//  4. Overlap rule: no task in `record.affected` already completed in the
//     current revision (`progress.implementer.completedTaskIds`) has current
//     `factsByTask[A].files` intersecting `record.carry[taskId].files`
//     (compared via `comparablePath`, so `:line` and backslashes
//     normalize). Meaning: if the redone fix touched a file this task
//     owns, redo this task too.
//     Known limit (documented, not fixed): an affected task that comes
//     LATER in the plan hasn't run yet when an earlier task is carried.
//     The scoped code re-review (TASK-23) is the backstop: any change the
//     fix makes to a carried task's files is in the fix diff it reviews.
//
// `facts` is a deep copy of `record.carry[taskId]`, so the caller can
// commit it without aliasing the persisted record.
export function carryDecision({record, taskId, progress, revision, phaseTaskDigest} = {}) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return {carry: false, reason: "no-record"};
  }
  if (typeof phaseTaskDigest === "string" && record.phaseTaskDigest !== phaseTaskDigest) {
    return {carry: false, reason: "digest-mismatch"};
  }
  if (!Number.isInteger(revision) || !Number.isInteger(record.revision) || revision !== record.revision + 1) {
    return {carry: false, reason: "revision-mismatch"};
  }
  if (typeof taskId !== "string" || !taskId) {
    return {carry: false, reason: "bad-task"};
  }
  if (Array.isArray(record.affected) && record.affected.includes(taskId)) {
    return {carry: false, reason: "affected"};
  }
  const entry = record.carry && typeof record.carry === "object" ? record.carry[taskId] : undefined;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return {carry: false, reason: "no-carry-entry"};
  }
  if (entry.taskLocalCheck && typeof entry.taskLocalCheck === "object" && entry.taskLocalCheck.status === "failed") {
    return {carry: false, reason: "local-check-failed"};
  }
  const implementer = progress && typeof progress === "object" ? progress.implementer : undefined;
  if (!implementer || typeof implementer !== "object" || !Array.isArray(implementer.completedTaskIds)) {
    return {carry: false, reason: "bad-progress"};
  }
  const currentFacts = implementer.factsByTask && typeof implementer.factsByTask === "object" ? implementer.factsByTask : {};
  const owned = new Set(
    (Array.isArray(entry.files) ? entry.files : []).map(comparablePath).filter(Boolean),
  );
  if (owned.size > 0) {
    const overlapTaskIds = [];
    const overlapFiles = [];
    const seenOverlapFiles = new Set();
    for (const affectedId of (Array.isArray(record.affected) ? record.affected : [])) {
      if (!implementer.completedTaskIds.includes(affectedId)) continue;
      const current = currentFacts[affectedId];
      const currentFiles = current && Array.isArray(current.files) ? current.files : [];
      for (const file of currentFiles) {
        const normalized = comparablePath(file);
        if (normalized && owned.has(normalized)) {
          if (!overlapTaskIds.includes(affectedId)) overlapTaskIds.push(affectedId);
          if (!seenOverlapFiles.has(normalized)) {
            seenOverlapFiles.add(normalized);
            overlapFiles.push(typeof file === "string" ? file : normalized);
          }
        }
      }
    }
    if (record.completedCrossPhaseRepairs && typeof record.completedCrossPhaseRepairs === "object") {
      for (const [repId, rep] of Object.entries(record.completedCrossPhaseRepairs)) {
        const repFiles = rep && Array.isArray(rep.files) ? rep.files : [];
        for (const file of repFiles) {
          const normalized = comparablePath(file);
          if (normalized && owned.has(normalized)) {
            if (!overlapTaskIds.includes(repId)) overlapTaskIds.push(repId);
            if (!seenOverlapFiles.has(normalized)) {
              seenOverlapFiles.add(normalized);
              overlapFiles.push(typeof file === "string" ? file : normalized);
            }
          }
        }
      }
    }
    if (overlapTaskIds.length > 0) {
      return {carry: false, reason: "overlap", overlap: {taskIds: [...overlapTaskIds], files: [...overlapFiles]}};
    }
  }
  return {carry: true, facts: JSON.parse(JSON.stringify(entry)), reason: "carry"};
}

export function pendingCrossPhaseRepairs(record) {
  if (!record || typeof record !== "object") return [];
  const list = Array.isArray(record.crossPhase) ? record.crossPhase : [];
  const completed = record.completedCrossPhaseRepairs && typeof record.completedCrossPhaseRepairs === "object"
    ? record.completedCrossPhaseRepairs
    : {};
  return list.filter(item => item && item.taskId && !completed[item.taskId]);
}

export function markCrossPhaseRepairCompleted(state, key, taskId, {files} = {}) {
  const record = state?.[FINDING_TASKS_STATE_KEY]?.[key];
  if (!record || typeof record !== "object") return false;
  if (!record.completedCrossPhaseRepairs || typeof record.completedCrossPhaseRepairs !== "object") {
    record.completedCrossPhaseRepairs = {};
  }
  record.completedCrossPhaseRepairs[taskId] = {
    status: "completed",
    at: new Date().toISOString(),
    files: Array.isArray(files) ? files.map(comparablePath).filter(Boolean) : [],
  };
  return true;
}

export function buildCrossPhaseRepairPrompt({owner, findingText, file, taskRef, ownerTasks} = {}) {
  const fileStr = file ? `File: ${file}\n` : "";
  const taskRefStr = taskRef ? ` [${taskRef}]` : "";
  const tasks = Array.isArray(ownerTasks) && ownerTasks.length > 0
    ? ownerTasks
    : (Array.isArray(owner?.ownerTasks) && owner.ownerTasks.length > 0
        ? owner.ownerTasks
        : (owner?.taskId ? [owner.taskId] : []));
  let regressionIntro;
  if (tasks.length > 1) {
    regressionIntro = `A regression was detected in a file owned by earlier tasks: ${tasks.join(", ")}.`;
  } else {
    regressionIntro = `A regression was detected in a file owned by earlier task ${owner?.taskId || tasks[0] || "unknown"}.`;
  }
  return [
    `Cross-phase targeted repair${taskRefStr}:`,
    regressionIntro,
    fileStr,
    `Reviewer feedback from the previous attempt that MUST be addressed — fix this finding in the cited file (${DEFECT_PATTERN_FIX_INSTRUCTION}):`,
    findingText || "Fix the reported regression.",
  ].filter(Boolean).join("\n\n");
}

export async function executePendingCrossPhaseRepairs({
  state,
  key,
  phaseTaskDigest,
  framework,
  relay,
  config,
  phaseRequirements,
  perTaskLimits,
  feedback,
  onPolicyViolation,
  saveState,
  afterRepair,
  findingRecord: findingRecordOverride,
  reviewFindings: reviewFindingsOverride,
} = {}) {
  const digest = phaseTaskDigest || state?.[FINDING_TASKS_STATE_KEY]?.[key]?.phaseTaskDigest;
  const findingRecord = findingRecordOverride || loadFindingTasks(state, key, {phaseTaskDigest: digest});
  const pendingRepairs = pendingCrossPhaseRepairs(findingRecord);
  if (!pendingRepairs.length) return {repaired: false, count: 0, lastResult: null};
  
  const ownership = loadTaskOwnership(state);
  const knownEntries = ensureMissionKnownFailures(state)?.record?.entries || [];
  const failedGateFailures = Array.isArray(state?.failedGate?.[key]?.failures) ? state.failedGate[key].failures : null;
  let count = 0;
  let lastRepairResult = null;
  for (const repair of pendingRepairs) {
    const repairOwnership = ownership[repair.taskId];
    const repairRef = repairOwnership?.taskId || repair.taskId;
    const allFeedback = Array.isArray(reviewFindingsOverride) ? reviewFindingsOverride : loadReviewFeedback(state, key);
    const matchedFindings = (findingRecord?.entries || [])
      .map((e, idx) => ({entry: e, text: allFeedback[idx]}))
      .filter(({entry}) => entry.source === "cross-phase" && entry.taskIds?.includes(repair.taskId))
      .map(({text}) => text)
      .filter(Boolean);
    const filteredMatched = knownEntries.length
      ? matchedFindings.filter((text) => !isKnownFailureFinding(text, knownEntries, {failedGateFailures}))
      : matchedFindings;
    if (matchedFindings.length > 0 && filteredMatched.length === 0) {
      markCrossPhaseRepairCompleted(state, key, repair.taskId, {files: []});
      if (typeof saveState === "function") saveState(state);
      continue;
    }
    let repairFindingsText = filteredMatched.join("\n");
    if (!repairFindingsText && typeof feedback === "string" && feedback.trim()) {
      const rawLines = feedback.split(/\r?\n/).filter((l) => l.trim());
      const nonKnownLines = knownEntries.length
        ? rawLines.filter((line) => !isKnownFailureFinding(line, knownEntries, {failedGateFailures}))
        : rawLines;
      if (rawLines.length > 0 && nonKnownLines.length === 0) {
        markCrossPhaseRepairCompleted(state, key, repair.taskId, {files: []});
        if (typeof saveState === "function") saveState(state);
        continue;
      }
      const normRepairFile = normalizeKnownFailurePath(repair.file);
      if (normRepairFile) {
        const fileScoped = nonKnownLines.filter((line) => {
          const parsed = parseGateFindingText(line);
          if (parsed.isGateFail && parsed.file) return parsed.file === normRepairFile;
          return line.includes(normRepairFile);
        });
        repairFindingsText = (fileScoped.length ? fileScoped : nonKnownLines).join("\n");
      } else {
        repairFindingsText = nonKnownLines.join("\n");
      }
    }
    console.log(`  Launching targeted cross-phase repair for task ${repair.taskId} (${repair.file || "unspecified file"})...`);
    const repairPrompt = buildCrossPhaseRepairPrompt({
      owner: repairOwnership || {taskId: repair.taskId, ownerTasks: repair.ownerTasks},
      findingText: repairFindingsText || feedback,
      file: repair.file,
      taskRef: repairRef,
      ownerTasks: repair.ownerTasks,
    });
    const repairImpl = await relay("implementer", repairPrompt, config, state, {
      resume: false,
      requirements: phaseRequirements,
      timeoutMs: perTaskLimits?.perTaskTimeoutMs,
      taskRef: repairRef,
      capEnabled: true,
      contScope: `task:${framework}:cross-phase:${repair.taskId}`,
    });
    if (repairImpl?.policyViolation) {
      if (typeof onPolicyViolation === "function") {
        onPolicyViolation(repairImpl);
      }
      return {repaired: false, count, policyViolation: repairImpl.policyViolation, lastResult: repairImpl};
    }
    const touched = (repairImpl && Array.isArray(repairImpl.touchedFiles))
      ? repairImpl.touchedFiles
      : (repair.file ? [repair.file] : []);
    markCrossPhaseRepairCompleted(state, key, repair.taskId, {files: touched});
    if (repairOwnership) {
      recordTaskOwnership(state, {
        taskId: repair.taskId,
        phaseIndex: repairOwnership.phaseIndex,
        phaseNumber: repairOwnership.phaseNumber,
        phaseName: repairOwnership.phaseName,
        taskText: repairOwnership.taskText,
        files: [...new Set([...(repairOwnership.files || []), ...touched])],
        summary: repairOwnership.summary,
      });
    } else if (Array.isArray(repair.ownerTasks) && repair.ownerTasks.length > 0) {
      for (const ownerId of repair.ownerTasks) {
        const o = ownership[ownerId];
        if (o) {
          recordTaskOwnership(state, {
            taskId: ownerId,
            phaseIndex: o.phaseIndex,
            phaseNumber: o.phaseNumber,
            phaseName: o.phaseName,
            taskText: o.taskText,
            files: [...new Set([...(o.files || []), ...touched])],
            summary: o.summary,
          });
        }
      }
    }
    if (typeof saveState === "function") {
      saveState(state);
    }
    if (typeof afterRepair === "function") {
      afterRepair(repair);
    }
    count += 1;
    lastRepairResult = repairImpl;
    console.log(`  ✓ Targeted cross-phase repair completed for ${repair.taskId}`);
  }
  return {repaired: count > 0, count, lastResult: lastRepairResult};
}

// A record that outlives its findings is the bug class this codebase has
// already paid for, so every clear of a review-feedback slot clears the record
// under the SAME key in the same breath.
export function clearFindingTasks(state, key) {
  if (state?.[FINDING_TASKS_STATE_KEY] && typeof state[FINDING_TASKS_STATE_KEY] === "object") {
    delete state[FINDING_TASKS_STATE_KEY][key];
  }
}

export function clearFindingTasksByPrefix(state, prefix) {
  const slots = state?.[FINDING_TASKS_STATE_KEY];
  if (!slots || typeof slots !== "object") return;
  if (!prefix || typeof prefix !== "string") return;
  for (const k of Object.keys(slots)) {
    if (k.startsWith(prefix)) delete slots[k];
  }
}

// Mission 050 Phase 1 task 1.1 — pure fix-pass block renderer.
//
// Findings plus readFile in; excerpts plus edit-first instruction out.
// Reuses handoffNoteCitedExcerpts (scripts/per-task-budget.mjs), which
// already parses `path/N:N` / `path:N-M` / `path:~N`, and extends it with
// ONLY two extra spellings, normalizing each to the colon form before
// delegating: the space-tilde form `path ~N` / `path ~N-M` (e.g.
// `scripts/a.mjs ~10-20`) and the parenthesised line form
// `path (line N)` / `path (lines N-M)` (e.g.
// `scripts/autopilot.mjs finalizeMissionComplete (line 103)`).
// The parenthesised form tolerates symbol/prose words between the path and
// the `(line …)` marker — but never a colon (so a finding citing both
// `path:N` and `path (line M)` keeps the colon reference and is never
// normalized twice) and never a second path-like token (`[\w.-]+\.[A-Za-z0-9]+`,
// negative lookahead inside the gap), so `See scripts/a.mjs and the helper
// in scripts/b.mjs (line 50).` attaches the line to `scripts/b.mjs` — the
// path nearest the marker — instead of pointing the fix pass at `scripts/a.mjs`. Bounds (maxRanges / maxLines / maxChars / context)
// and skip-unreadable behaviour are inherited from the delegate, never
// re-implemented here.
//
// `findings` is the rendered-finding string list (loadReviewFeedback /
// findingsForTask output); a bare string or an array is accepted, and
// non-string entries contribute their location/file/path/message text so
// object-form findings still cite. Returns the excerpts followed by the
// single edit-first instruction; when nothing is citable the excerpts
// are empty and only the instruction is returned. Never throws on a bad
// reader — the delegate degrades to no excerpts.
export const FIX_PASS_EDIT_FIRST_INSTRUCTION =
  "edit these locations first; read other code only if the fix needs it";
// Space-tilde `path ~N` / `path ~N-M` and parenthesised
// `path (line N)` / `path (lines N-M)` both normalize to the colon form
// the delegate already understands.
const FIX_PASS_SPACE_TILDE_REF = /(?<![\w/.@+~\[\]()-])((?:[\w.@+~\[\]()-]+\/)*[\w.@+~\[\]()-]+\.[A-Za-z0-9]+)\s+~(\d+(?:-\d+)?)/g;
const FIX_PASS_PAREN_LINE_REF = /(?<![\w/.@+~\[\]()-])((?:[\w.@+~\[\]()-]+\/)*[\w.@+~\[\]()-]+\.[A-Za-z0-9]+)(?:(?![\w.-]+\.[A-Za-z0-9]+)[^():\r\n]){0,120}?\(\s*lines?\s+(\d+)(?:\s*-\s*(\d+))?\s*\)/g;
export function fixPassBriefExcerpts(findings, readFile, options = {}) {
  const parts = Array.isArray(findings)
    ? findings.map((entry) => {
        if (typeof entry === "string") return entry;
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          return [entry.location, entry.file, entry.path, entry.message, entry.problem, entry.text]
            .filter((v) => typeof v === "string" && v)
            .join(" ");
        }
        return "";
      })
    : [typeof findings === "string" ? findings : ""];
  const text = parts.filter(Boolean).join("\n");
  const normalized = text
    .replace(FIX_PASS_SPACE_TILDE_REF, "$1:$2")
    .replace(
      FIX_PASS_PAREN_LINE_REF,
      (match, file, from, to) => `${file}:${from}${to ? `-${to}` : ""}`,
    );
  const excerpts = typeof readFile === "function"
    ? handoffNoteCitedExcerpts(normalized, readFile, options)
    : "";
  return excerpts
    ? `${excerpts}\n${FIX_PASS_EDIT_FIRST_INSTRUCTION}`
    : FIX_PASS_EDIT_FIRST_INSTRUCTION;
}

// ── Backlog rv #3: Combined overlap re-verify session ───────────────────────
// When a code-review fix revision would re-run >=2 tasks ONLY for reason
// "overlap" (no own/phase-wide/unlinked findings, not local-check-failed),
// group them into ONE combined re-verify session instead of launching one
// implementer session per task. A single overlap task keeps today's
// single-session path. Scanning stops at any affected / local-check-failed /
// finding-bearing / skipped task so roleProgress's strict sequential cursor
// is never violated; intervening carry:true tasks are carried in-order inside
// `span` and trailing carry:true tasks are trimmed for normal loop handling.
export function collectOverlapReverifyBatch({
  phaseTaskIds,
  phaseTasks,
  startIndex,
  findingRecord,
  taskFindings,
  progress,
  revision,
  phaseTaskDigest,
  skipTaskIds = null,
} = {}) {
  const empty = {eligible: false, overlapTasks: [], span: [], fixingTaskIds: [], changedFiles: []};
  if (!Array.isArray(phaseTaskIds) || !Number.isInteger(startIndex) || startIndex < 0 || startIndex >= phaseTaskIds.length) {
    return empty;
  }
  if (!findingRecord || !Array.isArray(taskFindings) || taskFindings.length === 0) {
    return empty;
  }
  const overlapTasks = [];
  const span = [];
  for (let i = startIndex; i < phaseTaskIds.length; i += 1) {
    const tid = phaseTaskIds[i];
    if (skipTaskIds && skipTaskIds.has(tid)) break;
    const d = carryDecision({
      record: findingRecord,
      taskId: tid,
      progress,
      revision,
      phaseTaskDigest,
    });
    if (d.carry) {
      span.push({kind: "carry", taskId: tid, taskIndex: i, decision: d});
      continue;
    }
    if (d.reason === "overlap" && d.overlap) {
      const grouped = findingsForTask({
        findings: taskFindings,
        record: findingRecord,
        taskId: tid,
        revision,
        phaseTasks,
      });
      if (!grouped.fallback && grouped.own.length === 0 && grouped.phaseWide.length === 0 && grouped.unlinked.length === 0) {
        const entry = {kind: "overlap", taskId: tid, taskIndex: i, decision: d, grouped};
        overlapTasks.push(entry);
        span.push(entry);
        continue;
      }
      break;
    }
    break;
  }
  while (span.length > 0 && span[span.length - 1].kind === "carry") {
    span.pop();
  }
  if (overlapTasks.length < 2) {
    return {eligible: false, overlapTasks, span: [], fixingTaskIds: [], changedFiles: []};
  }
  const fixingTaskIds = [];
  const changedFiles = [];
  const seenFiles = new Set();
  for (const entry of overlapTasks) {
    for (const fid of (entry.decision?.overlap?.taskIds || [])) {
      if (!fixingTaskIds.includes(fid)) fixingTaskIds.push(fid);
    }
    for (const file of (entry.decision?.overlap?.files || [])) {
      const norm = comparablePath(file) || file;
      if (norm && !seenFiles.has(norm)) {
        seenFiles.add(norm);
        changedFiles.push(file);
      }
    }
  }
  return {eligible: true, overlapTasks, span, fixingTaskIds, changedFiles};
}

export function buildCombinedOverlapReverifyBrief({
  framework = "standalone",
  phaseNumber = 1,
  phaseName = "",
  phaseTotal = null,
  phaseBriefPath = "",
  phaseTaskIds = [],
  phaseTasks = [],
  overlapTasks = [],
  fixingTaskIds = [],
  changedFiles = [],
  handledBlock = "",
  earlierCodeRounds = "",
  handoffNotePath = "",
  anchoredTestsNote = "",
  operatorNote = "",
  resumeNote = "",
  autoRejectNote = "",
} = {}) {
  const fixLabels = (fixingTaskIds || []).map((id) => displayTaskLabel(id, phaseTaskIds, phaseTasks)).join(", ");
  const filesList = (changedFiles || []).join(", ");
  const taskLines = (overlapTasks || []).map((entry) => {
    const idx = entry.taskIndex;
    const task = Array.isArray(phaseTasks) ? phaseTasks[idx] : null;
    const ref = taskDisplayRef(task, idx);
    const text = typeof task?.text === "string" && task.text.trim() ? task.text.trim() : ref;
    return `- ${ref}: ${text}`;
  }).join("\n");

  const header = `Combined overlap re-verify (${framework} — Phase ${phaseNumber}${phaseTotal ? ` of ${phaseTotal}` : ""}${phaseName ? `: ${phaseName}` : ""})`;
  const sections = [
    header,
    phaseBriefPath ? `Phase brief: ${phaseBriefPath}` : "",
    `The fix for task(s) ${fixLabels || "(prior fix)"} changed file(s) owned by ${overlapTasks.length} tasks: ${filesList}. That fix is already done — do not redo it. Re-verify each listed task; repair only what the change broke; do not redo the fix.`,
    `Tasks to re-verify (each with its acceptance criteria / verify line):\n${taskLines}`,
    handoffNotePath ? `Shared hand-off note path (if needed): ${handoffNotePath}` : "",
    handledBlock || "",
    earlierCodeRounds || "",
    anchoredTestsNote || "",
    operatorNote || "",
    resumeNote ? resumeNote.trim() : "",
    autoRejectNote ? autoRejectNote.trim() : "",
    `When done, end your final response line with a single-line JSON sentinel:\nAUTOPILOT_TASK_RESULT={"summary":"<brief summary of re-verification and any repairs>","taskLocalCheck":{"command":"<verify command run>","status":"passed","exitCode":0,"summary":"<check result>"}}`,
  ].filter(Boolean);
  return sections.join("\n\n");
}

export async function runCombinedOverlapReverify({
  overlapBatch,
  initialPrep,
  progress,
  runId,
  revision,
  phaseTaskDigest,
  phaseTaskIds,
  invokeRelay,
  computeAttributedFiles,
  onCommitTask,
  onCarryTask,
} = {}) {
  const relayResult = await invokeRelay();
  if (relayResult?.policyViolation) {
    return {ok: false, policyViolation: relayResult.policyViolation, relayResult};
  }
  if (!relayResult || relayResult.capped || relayResult.status !== "completed") {
    const reason = relayResult?.capped
      ? `capped:${relayResult.capped.type || "cap"}`
      : `status:${relayResult?.status || "unknown"}`;
    return {ok: false, fallback: true, reason, relayResult};
  }
  const parsed = parseTaskResultContract(relayResult.finalMessage ?? "");
  if (!parsed.ok) {
    return {ok: false, fallback: true, reason: `parse:${parsed.code || "invalid"}`, relayResult};
  }
  if (parsed.taskLocalCheck?.status === "attempted") {
    return {ok: false, fallback: true, reason: "voluntary_stop", relayResult};
  }
  let attributed = [];
  if (typeof computeAttributedFiles === "function") {
    attributed = computeAttributedFiles();
  }
  let currentProgress = progress;
  for (let sIdx = 0; sIdx < overlapBatch.span.length; sIdx += 1) {
    const item = overlapBatch.span[sIdx];
    let itemPrep;
    if (sIdx === 0 && initialPrep?.ok) {
      itemPrep = initialPrep;
      currentProgress = initialPrep.progress;
    } else {
      itemPrep = prepareTaskInvocation({
        progress: currentProgress,
        role: "implementer",
        runId,
        revision,
        phaseTaskDigest,
        taskId: item.taskId,
        taskIds: phaseTaskIds,
      });
      if (!itemPrep.ok) {
        return {ok: false, commitError: itemPrep, stage: "prepare", taskId: item.taskId, relayResult};
      }
      currentProgress = itemPrep.progress;
    }
    if (item.kind === "carry") {
      const normalized = {
        role: "implementer",
        runId,
        revision,
        phaseTaskDigest,
        taskId: item.taskId,
        status: "completed",
        facts: item.decision.facts,
      };
      const committed = commitTaskResult({
        progress: currentProgress,
        expected: itemPrep.expected,
        result: normalized,
      });
      if (!committed.ok) {
        return {ok: false, commitError: committed, stage: "carry", taskId: item.taskId, relayResult};
      }
      currentProgress = committed.progress;
      if (typeof onCarryTask === "function") onCarryTask(item, normalized, currentProgress);
    } else {
      const normalized = {
        role: "implementer",
        runId,
        revision,
        phaseTaskDigest,
        taskId: item.taskId,
        status: "completed",
        facts: {
          summary: parsed.summary,
          files: attributed,
          taskLocalCheck: parsed.taskLocalCheck,
          ...(parsed.trailingNote ? {trailingNote: parsed.trailingNote} : {}),
        },
      };
      const committed = commitTaskResult({
        progress: currentProgress,
        expected: itemPrep.expected,
        result: normalized,
      });
      if (!committed.ok) {
        return {ok: false, commitError: committed, stage: "commit", taskId: item.taskId, relayResult};
      }
      currentProgress = committed.progress;
      if (typeof onCommitTask === "function") onCommitTask(item, normalized, attributed, currentProgress);
    }
  }
  return {
    ok: true,
    progress: currentProgress,
    relayResult,
    parsed,
    attributed,
    coveredTaskIds: overlapBatch.overlapTasks.map((t) => t.taskId),
  };
}

export function shortenPathForReason(filePath) {
  const norm = comparablePath(filePath);
  if (!norm) return "";
  const parts = norm.split("/").filter(Boolean);
  if (parts.length > 3 && norm.length > 42) {
    return `${parts[0]}/${parts[1]}/…/${parts[parts.length - 1]}`;
  }
  return norm;
}

function findingTextOf(raw) {
  if (typeof raw === "string") return raw.trim();
  if (!raw || typeof raw !== "object") return "";
  return String(raw.text ?? raw.problem ?? raw.message ?? "").trim();
}

function classifyFindingOrigin(raw, fallbackOrigin = null) {
  const text = findingTextOf(raw);
  if (fallbackOrigin === "precheck" || /\bPre-check\b/i.test(text)) return "precheck";
  if (fallbackOrigin === "verifier" || raw?.source === "verifier" || raw?.verifier === true || /\bverifier\b/i.test(text)) return "verifier";
  if (fallbackOrigin === "gate" || /^(?:Verification\s+)?gate\b/i.test(text)) return "gate";
  return fallbackOrigin || "review";
}

function findingRefId(raw, index) {
  if (raw && typeof raw === "object") {
    const id = raw.id ?? raw.findingId ?? raw.code ?? null;
    if (typeof id === "string" && id.trim()) return id.trim();
  }
  const text = findingTextOf(raw);
  const m = /\b(F\d+|V\d+)\b/.exec(text);
  if (m) return m[1];
  return Number.isInteger(index) && index >= 0 ? `F${index + 1}` : null;
}

function displayTaskLabel(id, phaseTaskIds, phaseTasks) {
  if (!id) return "";
  if (Array.isArray(phaseTaskIds) && Array.isArray(phaseTasks)) {
    const idx = phaseTaskIds.indexOf(id);
    if (idx >= 0 && phaseTasks[idx]) {
      return taskDisplayRef(phaseTasks[idx], idx);
    }
  }
  return /^T\d+(?:\.\d+)*$/i.test(String(id)) ? String(id) : "an earlier task";
}

export function buildOverlapReverifyText(overlap, phaseTaskIds, phaseTasks) {
  const labels = (overlap.taskIds ?? []).map(id => displayTaskLabel(id, phaseTaskIds, phaseTasks)).join(", ");
  const files = (overlap.files ?? []).join(", ");
  return `This task is being re-run because the fix for task(s) ${labels} changed file(s) it owns: ${files}. That fix is already done — do not redo it. Re-verify this task against its acceptance criteria and repair only what the change broke.`;
}

export function buildImplementerRerunReason({
  taskRef = null,
  taskId = null,
  findingRecord = null,
  findings = [],
  findingIndexes = null,
  carried = null,
  wholePhasePass = false,
  unlinkedCount = null,
  phaseTaskIds = [],
  phaseTasks = [],
  sourceKind = null,
  hasRetryFeedback = false,
} = {}) {
  const list = Array.isArray(findings) ? findings : [];
  if (wholePhasePass) {
    const count = Number.isInteger(unlinkedCount) && unlinkedCount >= 0
      ? unlinkedCount
      : list.length;
    if (count > 0) {
      return `whole-phase run: ${count} unlinked ${count === 1 ? "finding" : "findings"}`;
    }
    return "whole-phase run: unlinked findings";
  }

  const label = taskRef || displayTaskLabel(taskId, phaseTaskIds, phaseTasks) || "task";
  const originHint = sourceKind || findingRecord?.origin || null;
  const entries = Array.isArray(findingRecord?.entries) ? findingRecord.entries : [];

  const matched = [];
  if (taskId && entries.length > 0) {
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry || entry.source === "none" || !Array.isArray(entry.taskIds)) continue;
      if (entry.taskIds.includes(taskId)) {
        matched.push({ index: i, entry, raw: list[i] ?? null });
      }
    }
  }

  if (matched.length > 0) {
    const first = matched[0];
    const kind = classifyFindingOrigin(first.raw, originHint);
    if (kind === "precheck") {
      const files = [...new Set(
        matched
          .map((m) => shortenPathForReason(findingLocation(m.raw)))
          .filter(Boolean)
      )];
      if (files.length === 1) return `re-run ${label}: precheck error in ${files[0]}`;
      if (files.length > 1) return `re-run ${label}: precheck errors in ${files.slice(0, 2).join(", ")}${files.length > 2 ? ` (+${files.length - 2})` : ""}`;
      return `re-run ${label}: precheck error`;
    }
    if (kind === "verifier") {
      if (matched.length === 1) {
        const refId = (first.raw && typeof first.raw === "object" && (first.raw.id || first.raw.findingId))
          ? String(first.raw.id || first.raw.findingId).trim()
          : null;
        return refId ? `re-run ${label}: verifier finding ${refId}` : `re-run ${label}: verifier finding`;
      }
      return `re-run ${label}: ${matched.length} verifier findings`;
    }
    if (kind === "gate") {
      const files = [...new Set(
        matched
          .map((m) => shortenPathForReason(findingLocation(m.raw)))
          .filter(Boolean)
      )];
      if (files.length >= 1) return `re-run ${label}: gate failure in ${files[0]}`;
      return `re-run ${label}: gate failure`;
    }
    const ids = [...new Set(matched.map((m) => findingRefId(m.raw, findingIndexes?.[m.index] ?? m.index)).filter(Boolean))];
    if (ids.length === 1) return `re-run ${label}: review finding ${ids[0]}`;
    if (ids.length > 1) return `re-run ${label}: review findings ${ids.slice(0, 3).join(", ")}${ids.length > 3 ? ` (+${ids.length - 3})` : ""}`;
    return `re-run ${label}: review finding`;
  }

  if (carried?.reason === "overlap") {
    const overlapLabels = (Array.isArray(carried.overlap?.taskIds) ? carried.overlap.taskIds : [])
      .map((id) => displayTaskLabel(id, phaseTaskIds, phaseTasks))
      .filter(Boolean);
    return overlapLabels.length
      ? `re-run ${label}: overlap with ${overlapLabels.join(", ")}`
      : `re-run ${label}: file overlap`;
  }
  if (carried?.reason === "local-check-failed") {
    return `re-run ${label}: local check failed`;
  }

  if (list.length > 0) {
    const kind = classifyFindingOrigin(list[0], originHint);
    if (kind === "precheck") {
      const file = shortenPathForReason(findingLocation(list[0]));
      return file ? `re-run ${label}: precheck error in ${file}` : `re-run ${label}: precheck error`;
    }
    if (kind === "verifier") {
      return list.length === 1 ? `re-run ${label}: verifier finding` : `re-run ${label}: ${list.length} verifier findings`;
    }
    if (kind === "gate") {
      const file = shortenPathForReason(findingLocation(list[0]));
      return file ? `re-run ${label}: gate failure in ${file}` : `re-run ${label}: gate failure`;
    }
    const id = findingRefId(list[0], findingIndexes?.[0] ?? 0);
    return id ? `re-run ${label}: review finding ${id}` : `re-run ${label}: review finding`;
  }

  if (hasRetryFeedback) {
    return `re-run ${label}: retry feedback`;
  }

  return null;
}
