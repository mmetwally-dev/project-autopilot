export const MAX_FINDINGS_PER_FIX_RUN_DEFAULT = 4;
export const FIX_FINDING_BATCHES_STATE_KEY = "fixFindingBatches";

function findingFile(finding) {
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

export function currentFixFindingBatch(state, key, findings, limit) {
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

  const firstFile = findingFile(list[pending[0]]);
  const indexes = [];
  if (firstFile) {
    for (const index of pending) {
      if (indexes.length >= max) break;
      if (findingFile(list[index]) === firstFile) indexes.push(index);
    }
  }
  for (const index of pending) {
    if (indexes.length >= max) break;
    if (!indexes.includes(index)) indexes.push(index);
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

export function findingRecordForBatch(record, indexes, factsByTask) {
  if (!record || !Array.isArray(record.entries) || !Array.isArray(indexes)) return null;
  const entries = indexes.map(index => record.entries[index]).filter(Boolean);
  if (entries.length !== indexes.length) return null;
  const affected = new Set(entries.flatMap(entry => Array.isArray(entry.taskIds) ? entry.taskIds : []));
  const facts = factsByTask && typeof factsByTask === "object" ? factsByTask : record.factsByTask;
  const allMapped = entries.length > 0 && entries.every(entry =>
    ["declared", "file", "cross-phase", "phase"].includes(entry?.source) && Array.isArray(entry.taskIds) && entry.taskIds.length > 0);
  const carry = {};
  if (allMapped) {
    for (const taskId of record.taskIds || []) {
      if (affected.has(taskId) || !facts?.[taskId]) continue;
      carry[taskId] = structuredClone(facts[taskId]);
    }
  }
  return {
    ...record,
    entries,
    affected: [...affected],
    carry,
    allMapped,
  };
}

export function prepareFixFindingBatch({state, key, findings, record, policy} = {}) {
  const batch = currentFixFindingBatch(state, key, findings, resolveMaxFindingsPerFixRun(policy));
  return {
    batch,
    findings: batch.findings.length ? batch.findings : findings,
    record: batch.indexes.length ? findingRecordForBatch(record, batch.indexes, record?.factsByTask) : record,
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
