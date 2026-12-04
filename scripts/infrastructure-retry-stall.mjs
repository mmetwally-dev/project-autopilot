import crypto from "node:crypto";

export const IDENTICAL_INFRASTRUCTURE_RETRY_LIMIT = 2;
export const INFRASTRUCTURE_RETRY_STALL_STATE_KEY = "infrastructureRetryStalls";

export function handoffNoteHash(note) {
  return crypto.createHash("sha256").update(String(note ?? "")).digest("hex");
}

export function recordInfrastructureRetryStall(state, {failure, taskKey, note} = {}) {
  if (!state || typeof state !== "object" || !taskKey) return {stop: false, retries: 0};
  if (!failure || !["adapter", "infrastructure"].includes(failure.domain)) return {stop: false, retries: 0};
  const hash = handoffNoteHash(note);
  const signature = `${failure.domain}:${failure.class}:${hash}`;
  if (!state[INFRASTRUCTURE_RETRY_STALL_STATE_KEY] || typeof state[INFRASTRUCTURE_RETRY_STALL_STATE_KEY] !== "object") {
    state[INFRASTRUCTURE_RETRY_STALL_STATE_KEY] = {};
  }
  const previous = state[INFRASTRUCTURE_RETRY_STALL_STATE_KEY][taskKey];
  const failures = previous?.signature === signature ? previous.failures + 1 : 1;
  state[INFRASTRUCTURE_RETRY_STALL_STATE_KEY][taskKey] = {signature, failures, noteHash: hash};
  const retries = Math.max(0, failures - 1);
  return {stop: retries >= IDENTICAL_INFRASTRUCTURE_RETRY_LIMIT, retries, failures, noteHash: hash};
}

export function clearInfrastructureRetryStallsForTask(state, taskRef) {
  const stalls = state?.[INFRASTRUCTURE_RETRY_STALL_STATE_KEY];
  if (!stalls || typeof stalls !== "object" || !taskRef) return;
  for (const key of Object.keys(stalls)) {
    if (key.endsWith(`:${taskRef}`)) delete stalls[key];
  }
  if (!Object.keys(stalls).length) delete state[INFRASTRUCTURE_RETRY_STALL_STATE_KEY];
}

export function infrastructureRetryStallMessage({failure, scope, retries} = {}) {
  return `${failure?.domain ?? "infrastructure"}/${failure?.class ?? "UNKNOWN"} (${scope ?? "task"}): stopped after ${retries ?? IDENTICAL_INFRASTRUCTURE_RETRY_LIMIT} identical infrastructure retries with an unchanged hand-off note; human intervention required.`;
}
