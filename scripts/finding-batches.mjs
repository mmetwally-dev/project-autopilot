export const MAX_FINDINGS_PER_FIX_RUN_DEFAULT = 4;
export const FIX_FINDING_BATCHES_STATE_KEY = "fixFindingBatches";

export function findingFile(finding) {
  const raw = finding?.raw ?? finding;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const location = raw.location ?? raw.file ?? raw.path;
    if (typeof location === "string" && location.trim()) {
      return location.trim().replace(/:\d+(?::\d+)?$/, "").replaceAll("\\", "/");
    }
  }
  const text = String(finding?.text ?? finding ?? "").trim();
  const match = /^(?:[A-Za-z]:)?([^:\n]+\.[A-Za-z0-9_-]+)(?::\d+(?::\d+)?)?\s*:/.exec(text);
  return match ? match[1].replaceAll("\\", "/") : "";
}

export function resolveMaxFindingsPerFixRun(policy = {}) {
  const configured = Number(policy?.max_findings_per_fix_run);
  return Number.isInteger(configured) && configured >= 1
    ? configured
    : MAX_FINDINGS_PER_FIX_RUN_DEFAULT;
}

const MAPPED_FINDING_SOURCES = Object.freeze(["declared", "file", "cross-phase", "phase"]);
// Braces and commas are part of a brace-expanded finding path
// (`tests/a.{x,y}.test.ts`), so the path character class must accept them.
const FINDING_PATH_RE = /(?:^|[\s("'`])((?:[A-Za-z0-9_.@+~()[\]{}#,-]+\/)*[A-Za-z0-9_.@+~()[\]{}#,-]+\.[A-Za-z0-9_-]+)(?::\d+(?::\d+)?)?/g;
const MAX_EXPANDED_FINDING_PATHS = 64;

function comparableFindingPath(value) {
  let text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) return "";
  text = text.replace(/\\/g, "/");
  text = text.replace(/:\d+(?::\d+)?$/, "");
  text = text.replace(/^\.\/+/, "").replace(/^\/+/, "");
  return text;
}

// `T8.1` / `T8.1.2` looks like a path to FINDING_PATH_RE but is a task ref,
// never a file. Skip it so a finding that opens with a task tag still exposes
// the file after it.
function looksLikeTaskRef(value) {
  return /^T\d+(?:\.\d+)*$/i.test(value);
}

// Bash-style brace expansion: `a.{x,y}.ts` → `a.x.ts`, `a.y.ts`. Nested groups
// and several groups are expanded left to right. A comma outside braces also
// separates paths (`a.ts,b.ts`), matching the "brace/comma path" spelling.
function expandBraces(value) {
  const open = value.indexOf("{");
  if (open === -1) return [value];
  let depth = 0;
  let close = -1;
  for (let i = open; i < value.length; i += 1) {
    if (value[i] === "{") depth += 1;
    else if (value[i] === "}") {
      depth -= 1;
      if (depth === 0) { close = i; break; }
    }
  }
  if (close === -1) return [value];
  const prefix = value.slice(0, open);
  const body = value.slice(open + 1, close);
  const suffix = value.slice(close + 1);
  const parts = [];
  let nested = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    if (body[i] === "{") nested += 1;
    else if (body[i] === "}") nested -= 1;
    else if (body[i] === "," && nested === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  if (parts.length <= 1) return expandBraces(`${prefix}${body}${suffix}`);
  const out = [];
  for (const part of parts) out.push(...expandBraces(`${prefix}${part}${suffix}`));
  return out;
}

// Every repository-relative path a single cited path spells. Braces and
// comma lists are expanded before owner lookup, so one finding that names
// seven files can be routed to seven tasks instead of one.
export function expandFindingPaths(value) {
  const base = comparableFindingPath(value);
  if (!base) return [];
  const out = [];
  for (const expanded of expandBraces(base)) {
    for (const piece of expanded.split(",")) {
      const candidate = comparableFindingPath(piece);
      if (!candidate || !candidate.includes(".") || looksLikeTaskRef(candidate)) continue;
      if (!out.includes(candidate)) out.push(candidate);
      if (out.length >= MAX_EXPANDED_FINDING_PATHS) return out;
    }
  }
  return out;
}

// Scan a text for path-like tokens and expand each one. `firstOnly` keeps the
// original "first cited path" rule for a finding, so a later incidental path
// in the message can never change the owner; task text scanning uses every
// token so a task's verify/test files are all known.
function scanFindingPaths(text, {firstOnly = false} = {}) {
  if (typeof text !== "string" || !text) return [];
  // A gate-failure string repeats the gate command before the failing file
  // (`npx vitest run --exclude "tests/unit/x.test.ts": tests/unit/y.test.ts`).
  // Blank the exclusion arguments so their quoted paths can never be mistaken
  // for the file the finding is actually about.
  const cleaned = text.replace(/(--(?:exclude|ignore)[=\s]+)(?:"[^"]*"|'[^']*'|\S+)/gi, "$1 ");
  FINDING_PATH_RE.lastIndex = 0;
  const out = [];
  let match;
  while ((match = FINDING_PATH_RE.exec(cleaned)) !== null) {
    const candidate = comparableFindingPath(match[1]);
    if (!candidate || !candidate.includes(".") || /^https?:/i.test(candidate) || looksLikeTaskRef(candidate)) continue;
    for (const expanded of expandFindingPaths(candidate)) {
      if (!out.includes(expanded)) out.push(expanded);
    }
    if (firstOnly) return out;
  }
  return out;
}

// Every path a task's own line names (its text and, when present, its verify
// field). A verify test file that does not exist yet is still the task's file,
// which is exactly the run-241 case.
export function findingPathsFromText(text) {
  return scanFindingPaths(text);
}

// The first repository-path-like token in a finding. Structured findings name
// it in location/file/path; a plain-string gate finding carries it in the
// message (`Phase gate FAIL (…): tests/unit/x.docs.test.ts > …`), which is the
// case that used to fan out because findingLocation() returns "" for strings.
// Used only to choose a fix-round OWNER, never to attribute a finding at record
// time (the mapping record remains the source of truth).
function findingPaths(finding) {
  const raw = finding?.raw ?? finding;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const location = raw.location ?? raw.file ?? raw.path;
    if (typeof location === "string" && location.trim()) return expandFindingPaths(location);
  }
  const rawText = typeof finding === "string"
    ? finding
    : String(finding?.text ?? finding?.problem ?? finding?.message ?? "").trim();
  if (!rawText) return [];
  return scanFindingPaths(rawText, {firstOnly: true});
}

function findingTaskIds(record) {
  return Array.isArray(record?.taskIds)
    ? record.taskIds.filter(id => typeof id === "string" && id)
    : [];
}

function entryDeclaredOwners(entry) {
  return entry && typeof entry === "object" && Array.isArray(entry.taskIds)
    ? [...new Set(entry.taskIds.filter(id => typeof id === "string" && id))].sort()
    : [];
}

function taskFilesForTask(taskId, record, phaseTasks) {
  const set = new Set();
  const facts = record?.factsByTask?.[taskId]?.files;
  if (Array.isArray(facts)) {
    for (const file of facts) {
      const normalized = comparableFindingPath(file);
      if (normalized) set.add(normalized);
    }
  }
  const index = Array.isArray(record?.taskIds) ? record.taskIds.indexOf(taskId) : -1;
  const task = index >= 0 && Array.isArray(phaseTasks) ? phaseTasks[index] : null;
  if (task && typeof task === "object" && !Array.isArray(task)) {
    for (const source of [task.text, task.verify]) {
      if (typeof source !== "string" || !source) continue;
      for (const file of findingPathsFromText(source)) set.add(file);
    }
  }
  return set;
}

function taskOwnsFindingFile(taskId, file, record, phaseTasks) {
  return taskFilesForTask(taskId, record, phaseTasks).has(file);
}

// Backlog #4 cause A / backlog #3: an unlinked finding reaches the task(s) that
// own the cited file(s), never every task on its own. The cited path is brace-
// expanded first (`a.{x,y}.ts` → `a.x.ts`, `a.y.ts`), so one finding naming
// several tasks' verify files goes to EVERY one of those tasks — each fixes its
// own part. Each expanded file still has exactly ONE owner: the FIRST task in
// taskIds order that owns it, so a single file named by two tasks goes to the
// first, as before #3. The owners are the union over files (deduped, taskIds
// order). When no task owns any cited file, the first phase task remains the
// single phase-level owner (the same fallback backlog #8 uses for an unowned
// file). Every result is in taskIds order, so grouping and the batch record
// agree deterministically.
function unlinkedFindingOwners(index, findings, record, phaseTasks) {
  const taskIds = findingTaskIds(record);
  if (!taskIds.length) return [];
  const files = findingPaths(findings?.[index]);
  if (files.length) {
    const owners = new Set();
    for (const file of files) {
      const owner = taskIds.find(taskId => taskOwnsFindingFile(taskId, file, record, phaseTasks));
      if (owner) owners.add(owner);
    }
    if (owners.size) return taskIds.filter(taskId => owners.has(taskId));
  }
  return [taskIds[0]];
}

function effectiveFindingOwners(entry, index, findings, record, phaseTasks) {
  const source = entry && typeof entry === "object" ? entry.source : undefined;
  if (record?.origin === "gate" && record.inventoryComplete === true && ["none", "cross-phase"].includes(source)) return [];
  const declared = entryDeclaredOwners(entry);
  if (declared.length && MAPPED_FINDING_SOURCES.includes(source)) return declared;
  if (source === "phase") {
    const taskIds = findingTaskIds(record);
    return taskIds.length ? [taskIds[0]] : [];
  }
  return unlinkedFindingOwners(index, findings, record, phaseTasks);
}

function normalizeBatchEntry(entry, index, findings, record, phaseTasks) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
  if (record?.origin === "gate" && record.inventoryComplete === true && ["none", "cross-phase"].includes(entry.source)) return entry;
  const declared = entryDeclaredOwners(entry);
  if (declared.length && MAPPED_FINDING_SOURCES.includes(entry.source)) return entry;
  const owners = effectiveFindingOwners(entry, index, findings, record, phaseTasks);
  if (!owners.length) return entry;
  return {...entry, source: "phase", taskIds: owners};
}

export function resetFixFindingBatch(state, key, findingCount) {
  if (!state || typeof state !== "object" || !key) return null;
  if (!state[FIX_FINDING_BATCHES_STATE_KEY] || typeof state[FIX_FINDING_BATCHES_STATE_KEY] !== "object") {
    state[FIX_FINDING_BATCHES_STATE_KEY] = {};
  }
  const total = Math.max(0, Number(findingCount) || 0);
  if (total === 0) {
    clearFixFindingBatch(state, key);
    return null;
  }
  const slot = {total, remainingIndexes: Array.from({length: total}, (_, index) => index)};
  state[FIX_FINDING_BATCHES_STATE_KEY][key] = slot;
  return slot;
}

export function clearFixFindingBatch(state, key) {
  const batches = state?.[FIX_FINDING_BATCHES_STATE_KEY];
  if (!batches || typeof batches !== "object") return;
  delete batches[key];
  if (!Object.keys(batches).length) delete state[FIX_FINDING_BATCHES_STATE_KEY];
}

export function currentFixFindingBatch(state, key, findings, limit, record, phaseTasks) {
  const list = Array.isArray(findings) ? findings : [];
  const max = Number.isInteger(limit) && limit >= 1 ? limit : MAX_FINDINGS_PER_FIX_RUN_DEFAULT;
  let stored = state?.[FIX_FINDING_BATCHES_STATE_KEY]?.[key];
  if (!stored || stored.total !== list.length || !Array.isArray(stored.remainingIndexes)) {
    stored = resetFixFindingBatch(state, key, list.length);
  }
  const pending = stored && stored.total === list.length && Array.isArray(stored.remainingIndexes)
    ? stored.remainingIndexes.filter(index => Number.isInteger(index) && index >= 0 && index < list.length)
    : Array.from({length: list.length}, (_, index) => index);
  if (!pending.length) return {findings: [], indexes: [], remaining: 0};

  const entries = Array.isArray(record?.entries) && record.entries.length === list.length ? record.entries : null;
  const groups = new Map();
  for (const index of pending) {
    const entry = entries?.[index];
    const owners = effectiveFindingOwners(entry, index, list, record, phaseTasks);
    const groupKey = JSON.stringify(owners);
    if (!groups.has(groupKey)) groups.set(groupKey, []);
    groups.get(groupKey).push(index);
  }
  // Backlog #4 cause B: a group that does not fit must be SKIPPED, not stop
  // the whole packing loop. Later groups that fit still join this batch, so a
  // single 1-finding task no longer runs alone merely because the next owner
  // group was larger than the cap. Pending order is otherwise unchanged. The
  // #576 rule stays intact: a task's group is never split unless that group
  // alone exceeds `max` (the only oversized group gets the cap and the rest
  // goes to the next batch).
  const indexes = [];
  for (const group of groups.values()) {
    if (group.length > max) {
      if (indexes.length) continue;
      indexes.push(...group.slice(0, max));
      continue;
    }
    if (indexes.length + group.length > max) continue;
    indexes.push(...group);
  }
  indexes.sort((a, b) => a - b);
  return {
    findings: indexes.map(index => list[index]),
    indexes,
    remaining: pending.length - indexes.length,
  };
}

export function advanceFixFindingBatch(state, key, batch) {
  const slot = state?.[FIX_FINDING_BATCHES_STATE_KEY]?.[key];
  if (!slot || !batch || !Array.isArray(batch.indexes)) return false;
  const completed = new Set(batch.indexes);
  slot.remainingIndexes = (slot.remainingIndexes || []).filter(index => !completed.has(index));
  return slot.remainingIndexes.length > 0;
}

export function findingRecordForBatch(record, indexes, factsByTask, findings, phaseTasks) {
  if (!record || !Array.isArray(record.entries) || !Array.isArray(indexes)) return null;
  const list = Array.isArray(findings) ? findings : [];
  const entries = indexes
    .map(index => normalizeBatchEntry(record.entries[index], index, list, record, phaseTasks))
    .filter(Boolean);
  if (entries.length !== indexes.length) return null;
  const affected = new Set(entries.flatMap(entry => entry.source !== "cross-phase" && Array.isArray(entry.taskIds) ? entry.taskIds : []));
  const facts = factsByTask && typeof factsByTask === "object" ? factsByTask : record.factsByTask;
  const allMapped = entries.length > 0 && entries.every(entry =>
    ["declared", "file", "cross-phase", "phase"].includes(entry?.source) && Array.isArray(entry.taskIds) && entry.taskIds.length > 0);
  const carry = {};
  const blockedCarry = new Set(Array.isArray(record.blockedCarryTaskIds) ? record.blockedCarryTaskIds : []);
  const canCarry = record.carryAllowed === false
    ? false
    : (record.origin === "gate" && record.inventoryComplete === true
      ? record.carryAllowed === true && entries.length > 0
      : allMapped);
  if (canCarry) {
    for (const taskId of record.taskIds || []) {
      if (affected.has(taskId) || blockedCarry.has(taskId) || !facts?.[taskId]) continue;
      carry[taskId] = structuredClone(facts[taskId]);
    }
  }
  return {
    ...record,
    entries,
    affected: [...affected],
    carry,
    allMapped,
    ...(record.origin === "gate" && record.inventoryComplete === true ? {scopedGateRepairs: (record.scopedGateRepairs || []).filter(group => group.indexes.some(index => indexes.includes(index))).map(group => ({...group, indexes: group.indexes.filter(index => indexes.includes(index)).map(index => indexes.indexOf(index))}))} : {}),
  };
}

export function prepareFixFindingBatch({state, key, findings, record, policy, phaseTasks} = {}) {
  const batch = currentFixFindingBatch(state, key, findings, resolveMaxFindingsPerFixRun(policy), record, phaseTasks);
  return {
    batch,
    findings: batch.findings.length ? batch.findings : findings,
    record: batch.indexes.length ? findingRecordForBatch(record, batch.indexes, record?.factsByTask, findings, phaseTasks) : record,
  };
}

export function completeFixFindingBatch({state, key, context, checkpoint, emptyProgress} = {}) {
  const batch = context?.batch;
  if (!batch?.findings?.length) return {continueImplementation: false, remaining: 0};
  if (batch.remaining <= 0) {
    clearFixFindingBatch(state, key);
    return {continueImplementation: false, remaining: 0};
  }
  const storedRecord = state?.reviewFindingTasks?.[key];
  if (storedRecord && checkpoint?.roleProgress?.implementer?.factsByTask) {
    storedRecord.factsByTask = structuredClone(checkpoint.roleProgress.implementer.factsByTask);
  }
  advanceFixFindingBatch(state, key, batch);
  checkpoint.roleProgress = emptyProgress();
  checkpoint.runningStage = null;
  return {continueImplementation: true, remaining: batch.remaining};
}
