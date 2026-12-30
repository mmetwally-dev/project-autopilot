// Per-role fallback decision — pure contract module.
//
// Maps (role config, sticky active state, failure class) to "switch to the
// next fallback" or "escalate". Only a run classified RATE_LIMITED (or
// quota-exhausted reported under that class) may switch; every other failure
// class returns `{action: "none"}` so the caller keeps today's behavior.
//
// Deliberately pure:
// - no imports of any kind (no filesystem, process, network, state, or
//   config modules) — takes values in, returns a decision object out;
// - never mutates its inputs; returned entries are fresh copies.
//
// Shapes:
// - roleConfig: `{adapter, model, reasoning?, variant?, fallbacks?: [...]}`.
//   Each fallback entry is `{adapter, model, reasoning?, variant?}` in
//   declared order (index 0 is tried first).
// - activeModel: `null`/`undefined` (role still on its primary) or the
//   sticky entry currently in effect (as persisted in
//   `s.activeRoleModels[role]` by the runtime wiring).
// - failureClass: the classified failure class string (e.g. "RATE_LIMITED").

export const RATE_LIMITED_FAILURE_CLASS = "RATE_LIMITED";
export const IDLE_HANG_FAILURE_CLASS = "IDLE_HANG";
export const PROVIDER_ERROR_FAILURE_CLASS = "PROVIDER_ERROR";
export const AUTH_REQUIRED_FAILURE_CLASS = "AUTH_REQUIRED";
export const ACCOUNT_ACCESS_REFUSED_FAILURE_CLASS = "ACCOUNT_ACCESS_REFUSED";
// Backlog #8: a write-role run denied a command it needed can use a fallback model.
export const PERMISSION_DENIED_FAILURE_CLASS = "PERMISSION_DENIED";
export const INVOCATION_MISMATCH_FAILURE_CLASS = "INVOCATION_MISMATCH";
export const AGY_INVALID_MODEL_REASON = "agy_invalid_model_selection";

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function copyModelEntry(entry) {
  if (!isRecord(entry)) return null;
  const out = {};
  if (entry.adapter !== undefined) out.adapter = entry.adapter;
  if (entry.model !== undefined) out.model = entry.model;
  if (entry.reasoning !== undefined) out.reasoning = entry.reasoning;
  if (entry.variant !== undefined) out.variant = entry.variant;
  return out;
}

function primaryOf(roleConfig) {
  if (!isRecord(roleConfig)) return null;
  return copyModelEntry(roleConfig);
}

function fallbackListOf(roleConfig) {
  if (!isRecord(roleConfig) || !Array.isArray(roleConfig.fallbacks)) return [];
  return roleConfig.fallbacks.filter(isRecord).map(copyModelEntry);
}

function sameModelEntry(a, b) {
  if (!isRecord(a) || !isRecord(b)) return false;
  return a.adapter === b.adapter
    && a.model === b.model
    && (a.reasoning ?? null) === (b.reasoning ?? null)
    && (a.variant ?? null) === (b.variant ?? null);
}

// Backlog #42: opencode model ids already carry their provider prefix
// (`opencode/beam-free`), so `${adapter}/${model}` must never be applied
// blindly — that produced `opencode/opencode/beam-free` in exhausted-model
// keys and config-change comparisons. One canonical spelling everywhere.
export function canonicalModelId(entry) {
  if (!isRecord(entry)) return null;
  const adapter = entry.adapter ?? "";
  const model = entry.model ?? "";
  if (!adapter && !model) return null;
  return model.startsWith(`${adapter}/`) ? model : `${adapter}/${model}`;
}

export function describeModel(entry) {
  return canonicalModelId(entry) ?? "unconfigured";
}

// Resolve the effective adapter/model/reasoning/variant for a role: the
// sticky active entry when present, otherwise the primary. Returns a fresh
// copy (or null when the role config itself is missing).
export function resolveEffectiveRoleModel(roleConfig, activeModel = null) {
  if (isRecord(activeModel)) return copyModelEntry(activeModel);
  return primaryOf(roleConfig);
}

// Backlog #18: mission-wide list of models a role already found RATE_LIMITED.
// Shape: `{ "<adapter>/<model>": {at: ISO, reason: "RATE_LIMITED", by: role} }`.
// An entry stays active for the same retry window as the sticky fallback
// (policy.fallback_retry_primary_minutes, default 60 min), so every role skips
// a model another role already paid a failed run for.
const modelKey = (entry) => canonicalModelId(entry);

function retryWindowMinutes(policy) {
  const mins = Number(policy?.fallback_retry_primary_minutes);
  return Number.isFinite(mins) && mins > 0 ? mins : FALLBACK_RETRY_PRIMARY_MINUTES;
}

export const DEFAULT_DAILY_RESET_TIME = "03:00";

export function nextResetTime(sinceMs, resetTimeStr = DEFAULT_DAILY_RESET_TIME) {
  const timeStr = typeof resetTimeStr === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(resetTimeStr)
    ? resetTimeStr
    : DEFAULT_DAILY_RESET_TIME;
  const [hourStr, minStr] = timeStr.split(":");
  const hour = parseInt(hourStr, 10);
  const min = parseInt(minStr, 10);
  const d = new Date(sinceMs);
  const reset = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, min, 0, 0);
  if (d.getTime() >= reset.getTime()) {
    reset.setDate(reset.getDate() + 1);
  }
  return reset.getTime();
}

function nextLocal0300(sinceMs) {
  return nextResetTime(sinceMs, DEFAULT_DAILY_RESET_TIME);
}

function parseResetTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const trimmed = raw.trim();
    const num = Number(trimmed);
    if (Number.isFinite(num) && num > 0 && String(num) === trimmed) {
      return num < 1e11 ? num * 1000 : num;
    }
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

// Backlog #4: extract an explicit exhaustion expiry ISO timestamp from
// rate-limit evidence (opencode FreeUsageLimitError retryAfterMs in structured
// event or stderr text, claude rate_limit_event resetsAt in epoch seconds, or
// codex retryAt ISO). Returns an ISO string or null.
export function extractExhaustedUntilIso(evidence, nowMs = Date.now()) {
  const baseMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const list = Array.isArray(evidence) ? evidence : (evidence ? [evidence] : []);
  for (const item of list) {
    if (!isRecord(item)) continue;
    const rawRetryAfter = item.retryAfterMs
      ?? item.event?.error?.retryAfterMs
      ?? item.event?.error?.data?.retryAfterMs
      ?? item.event?.retryAfterMs;
    if (rawRetryAfter != null) {
      const ms = Number(rawRetryAfter);
      if (Number.isFinite(ms) && ms > 0) {
        return new Date(baseMs + ms).toISOString();
      }
    }
    for (const txt of [item.message, item.text, item.event?.text, item.event?.message, item.event?.result?.error, item.event?.result?.error?.message, item.event?.result?.message, item.event?.result?.text, item.event?.error, item.event?.error?.message, item.event?.error?.data?.message]) {
      if (typeof txt !== "string" || !txt) continue;
      const duration = txt.match(/\bresets?\s+(?:in|after)\s+(?:(\d+)h\s*)?(?:(\d+)m\s*)?(?:(\d+)s\b)?/i);
      if (duration && (duration[1] || duration[2] || duration[3])) {
        const ms = (Number(duration[1] || 0) * 3600 + Number(duration[2] || 0) * 60 + Number(duration[3] || 0)) * 1000;
        if (ms > 0 && Number.isFinite(new Date(baseMs + ms).getTime())) return new Date(baseMs + ms).toISOString();
      }
      const clock = txt.match(/\btry again at\s+(\d{1,2}):(\d{2})\s*(AM|PM)\b/i);
      if (clock && Number(clock[1]) >= 1 && Number(clock[1]) <= 12 && Number(clock[2]) < 60) {
        const reset = new Date(baseMs);
        reset.setHours(Number(clock[1]) % 12 + (clock[3].toUpperCase() === "PM" ? 12 : 0), Number(clock[2]), 0, 0);
        if (reset.getTime() <= baseMs) reset.setDate(reset.getDate() + 1);
        return reset.toISOString();
      }
      const timestamp = txt.match(/\bresets? at\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i);
      if (timestamp && Number.isFinite(Date.parse(timestamp[1]))) return new Date(Date.parse(timestamp[1])).toISOString();
      const m = txt.match(/["']?retryAfterMs["']?\s*[:=]\s*(\d+)/i);
      if (m) {
        const ms = Number(m[1]);
        if (Number.isFinite(ms) && ms > 0) {
          return new Date(baseMs + ms).toISOString();
        }
      }
    }
    const rawResetsAt = item.resetsAt
      ?? item.event?.resetsAt
      ?? item.rate_limit_info?.resetsAt
      ?? item.event?.rate_limit_info?.resetsAt;
    if (rawResetsAt != null) {
      const ms = parseResetTimestampMs(rawResetsAt);
      if (ms != null) return new Date(ms).toISOString();
    }
    const rawRetryAt = item.retryAt ?? item.event?.retryAt;
    if (rawRetryAt != null) {
      const ms = parseResetTimestampMs(rawRetryAt);
      if (ms != null) return new Date(ms).toISOString();
    }
  }
  return null;
}

// Record a RATE_LIMITED model in the mission map. Returns a fresh map; the
// input is never mutated.
export function markExhausted(map, entry, role, nowIso, reasonOrOpts = null) {
  const out = isRecord(map) ? {...map} : {};
  const key = modelKey(entry);
  if (!key) return out;
  const atIso = typeof nowIso === "string" ? nowIso : new Date().toISOString();
  const baseMs = Date.parse(atIso);
  const effectiveNowMs = Number.isFinite(baseMs) ? baseMs : Date.now();
  const isFree = reasonOrOpts === FREE_QUOTA_REASON
    || reasonOrOpts === "free"
    || (isRecord(reasonOrOpts) && (reasonOrOpts.quota === "free" || reasonOrOpts.reason === FREE_QUOTA_REASON || reasonOrOpts.freeQuota));
  let untilIso = null;
  if (isRecord(reasonOrOpts)) {
    if (reasonOrOpts.until != null) {
      const ms = parseResetTimestampMs(reasonOrOpts.until);
      if (ms != null) untilIso = new Date(ms).toISOString();
    }
    if (!untilIso && reasonOrOpts.retryAfterMs != null) {
      const ms = Number(reasonOrOpts.retryAfterMs);
      if (Number.isFinite(ms) && ms > 0) untilIso = new Date(effectiveNowMs + ms).toISOString();
    }
    if (!untilIso && reasonOrOpts.resetsAt != null) {
      const ms = parseResetTimestampMs(reasonOrOpts.resetsAt);
      if (ms != null) untilIso = new Date(ms).toISOString();
    }
    if (!untilIso && reasonOrOpts.evidence) {
      untilIso = extractExhaustedUntilIso(reasonOrOpts.evidence, effectiveNowMs);
    }
  }
  out[key] = {
    at: atIso,
    reason: RATE_LIMITED_FAILURE_CLASS,
    by: typeof role === "string" && role ? role : "unknown",
    ...(isFree ? {quota: "free"} : {}),
    ...(untilIso ? {until: untilIso} : {}),
  };
  return out;
}

function isExhaustedRecordActive(record, policy, nowMs) {
  if (!isRecord(record)) return false;
  if (record.until != null) {
    const untilMs = Date.parse(record.until);
    if (Number.isFinite(untilMs)) return nowMs < untilMs;
  }
  const at = Date.parse(record.at);
  if (!Number.isFinite(at)) return false;
  if (record.quota === "free" || record.reason === FREE_QUOTA_REASON) {
    const resetTimeStr = policy?.daily_reset_time ?? DEFAULT_DAILY_RESET_TIME;
    return nowMs < nextResetTime(at, resetTimeStr);
  }
  return nowMs - at < retryWindowMinutes(policy) * 60000;
}

// True while the entry exists and is younger than its `until` or retry window.
export function isExhausted(map, entry, policy, nowMs = Date.now()) {
  if (!isRecord(map) || !isRecord(entry)) return false;
  const record = map[modelKey(entry)];
  return isExhaustedRecordActive(record, policy, nowMs);
}

// Drop expired entries. Returns a fresh map; the input is never mutated.
export function pruneExhausted(map, policy, nowMs = Date.now()) {
  const out = {};
  if (!isRecord(map)) return out;
  for (const [key, record] of Object.entries(map)) {
    if (isExhaustedRecordActive(record, policy, nowMs)) out[key] = record;
  }
  return out;
}

// Pre-run skip: when the effective model is exhausted and a later fallback is
// still usable, return a switch decision WITHOUT spending a run on the
// exhausted model. When the effective model is fine, or every remaining
// candidate is exhausted too, return `{action: "none"}` so today's run (and
// its failure/escalation path) happens unchanged.
export function skipExhaustedRoleModel({role, roleConfig, activeModel = null, exhausted = null, policy = null, nowMs = Date.now()} = {}) {
  const effective = resolveEffectiveRoleModel(roleConfig, activeModel);
  if (!isExhausted(exhausted, effective, policy, nowMs)) {
    return {action: "none", reason: `${role || "unknown"}: effective model is not exhausted`};
  }
  const primary = primaryOf(roleConfig);
  const fallbacks = fallbackListOf(roleConfig);
  let currentIndex = 0;
  if (isRecord(activeModel)) {
    if (primary && sameModelEntry(activeModel, primary)) {
      currentIndex = 0;
    } else {
      const found = fallbacks.findIndex((entry) => sameModelEntry(entry, activeModel));
      currentIndex = found === -1 ? 0 : found + 1;
    }
  }
  const next = fallbacks.slice(currentIndex).find((entry) => !isExhausted(exhausted, entry, policy, nowMs)) ?? null;
  if (!next) {
    return {action: "none", reason: `${role || "unknown"}: effective model exhausted and no fallback is usable`};
  }
  return {
    action: "switch",
    next,
    reason: `${role || "unknown"}: effective model ${describeModel(effective)} exhausted; switch to ${describeModel(next)}`,
  };
}

// Decide what a classified relay failure means for per-role fallback.
//
// Signature: `decideRoleFallback({role, roleConfig, activeModel, failureClass})`.
// - `role`: role name string (used in reasons and the log line only).
// - `roleConfig`: primary + ordered `fallbacks` (see above).
// - `activeModel`: sticky entry currently in effect, or null for primary.
// - `failureClass`: classified failure class string.
// - `exhausted` / `policy` / `nowMs` (optional): mission-wide exhausted map
//   (backlog #18); active fallbacks are skipped in the chain walk.
//
// Returns a decision object — never a boolean:
// - `{action: "switch", next, reason}` — RATE_LIMITED with an untried
//   fallback left: run the same run at once on `next` (fresh copy).
// - `{action: "escalate", reason}` — RATE_LIMITED with no fallback left
//   (or no fallbacks configured): keep today's escalate-and-stop.
// - `{action: "none", reason}` — any other class: no switch, caller
//   behavior unchanged.
//
// AUTH_REQUIRED (the CLI is logged out) switches only to a fallback on a
// DIFFERENT adapter: another model on the same adapter shares the same dead
// credentials, so it is never retried. With no other-adapter fallback it
// escalates at once with the log-in instruction.
//
// IDLE_HANG with `noOutput: true` (the run produced 0 bytes for its whole
// life) is treated like RATE_LIMITED for the switch (sticky, next untried
// fallback) but, with nothing left to switch to, returns `{action: "none"}`
// (today's retry-same-model behavior) instead of escalating. IDLE_HANG after
// output, or without the flag, is always `{action: "none"}`.
export function decideRoleFallback({role, roleConfig, activeModel = null, failureClass, failureReason = null, noOutput = false, exhausted = null, policy = null, nowMs = Date.now()} = {}) {
  const name = typeof role === "string" && role ? role : "unknown";
  const silentHang = failureClass === IDLE_HANG_FAILURE_CLASS && noOutput === true;
  const providerError = failureClass === PROVIDER_ERROR_FAILURE_CLASS;
  const authRequired = failureClass === AUTH_REQUIRED_FAILURE_CLASS;
  const accountAccessRefused = failureClass === ACCOUNT_ACCESS_REFUSED_FAILURE_CLASS;
  const permissionDenied = failureClass === PERMISSION_DENIED_FAILURE_CLASS;
  const agyInvalidModel = failureClass === INVOCATION_MISMATCH_FAILURE_CLASS && failureReason === AGY_INVALID_MODEL_REASON;
  if (failureClass !== RATE_LIMITED_FAILURE_CLASS && !silentHang && !providerError && !authRequired && !accountAccessRefused && !permissionDenied && !agyInvalidModel) {
    return {
      action: "none",
      reason: `${name}: failure class ${String(failureClass)} is not RATE_LIMITED; no fallback switch`,
    };
  }
  const fallbacks = fallbackListOf(roleConfig);
  const label = silentHang
    ? "IDLE_HANG (no output)"
    : authRequired
      ? "AUTH_REQUIRED"
      : accountAccessRefused
        ? "ACCOUNT_ACCESS_REFUSED"
        : permissionDenied
          ? "PERMISSION_DENIED"
          : providerError
            ? "PROVIDER_ERROR"
            : agyInvalidModel
              ? "INVOCATION_MISMATCH (agy_invalid_model_selection)"
              : "RATE_LIMITED";
  if (fallbacks.length === 0) {
    if (silentHang) {
      return {action: "none", reason: `${name}: ${label} with no fallbacks configured; normal retry`};
    }
    return {
      action: "escalate",
      reason: authRequired
        ? `${name}: ${label} with no fallback on another adapter; log in required`
        : accountAccessRefused
          ? `${name}: ${label} with no fallback on another adapter; check subscription or billing`
          : `${name}: ${label} with no fallbacks configured; human intervention required`,
    };
  }
  // Sticky order: the current position is the active entry when it matches
  // a known entry, else the primary (covers null active and stale state
  // after a config change — never fail closed to escalate while an untried
  // fallback exists).
  const primary = primaryOf(roleConfig);
  let currentIndex = 0;
  if (isRecord(activeModel)) {
    if (primary && sameModelEntry(activeModel, primary)) {
      currentIndex = 0;
    } else {
      const found = fallbacks.findIndex((entry) => sameModelEntry(entry, activeModel));
      currentIndex = found === -1 ? 0 : found + 1;
    }
  }
  const from = currentIndex === 0 ? primary : fallbacks[currentIndex - 1];
  // AUTH_REQUIRED and ACCOUNT_ACCESS_REFUSED are scoped to the CLI's own
  // credentials/subscription, so a fallback model on the SAME adapter cannot
  // help — only a different adapter (another CLI) can. Never retry the same
  // adapter/account, even through a configured sibling.
  const requiresDifferentAdapter = authRequired || accountAccessRefused;
  const next = fallbacks.slice(currentIndex).find((entry) =>
    (!requiresDifferentAdapter || entry.adapter !== from?.adapter) && !isExhausted(exhausted, entry, policy, nowMs)) ?? null;
  if (!next) {
    if (silentHang) {
      return {action: "none", reason: `${name}: ${label} with all ${fallbacks.length} fallback(s) exhausted; normal retry`};
    }
    return {
      action: "escalate",
      reason: authRequired
        ? `${name}: ${label} with no untried fallback on another adapter; log in required`
        : accountAccessRefused
          ? `${name}: ${label} with no untried fallback on another adapter; check subscription or billing`
          : `${name}: ${label} with all ${fallbacks.length} fallback(s) exhausted; human intervention required`,
    };
  }
  return {
    action: "switch",
    next: copyModelEntry(next),
    reason: `${name}: ${label} on ${describeModel(from)}; switch to ${describeModel(next)}`,
  };
}

// Decide how the at-once re-run after a fallback switch launches.
//
// Same adapter session resume is only valid when the fallback runs on the
// SAME adapter (`from.adapter === to.adapter`) AND that adapter supports
// exact-session resume (`resumeSupported === true`, computed by the caller
// from the fallback adapter's declared `resume_session` args). Anything
// else starts a new session with the same brief/inputs/hand-off note.
//
// Pure like the rest of this module: `resumeSupported` is a boolean in,
// never a live adapter lookup here.
//
// Returns `{mode: "same-session"|"new-session", resume: boolean, reason}`.
// `resume` is the session flag the re-run must use; `mode` names it for
// logs and tests.
export function decideRoleFallbackRetry({from, to, resumeSupported = false} = {}) {
  const name = (isRecord(to) && typeof to.adapter === "string" && to.adapter)
    || (isRecord(from) && typeof from.adapter === "string" && from.adapter)
    || "unknown";
  const sameAdapter = isRecord(from) && isRecord(to)
    && typeof from.adapter === "string" && from.adapter !== ""
    && from.adapter === to.adapter;
  if (sameAdapter && resumeSupported === true) {
    return {
      mode: "same-session",
      resume: true,
      reason: `${name}: fallback keeps adapter ${from.adapter} with resume support; re-run resumes the same session`,
    };
  }
  const why = !sameAdapter
    ? `${name}: fallback changes adapter ${describeModel(from)} → ${describeModel(to)}; re-run starts a new session with the same brief/inputs/hand-off note`
    : `${name}: adapter ${from.adapter} has no exact-session resume support; re-run starts a new session with the same brief/inputs/hand-off note`;
  return {mode: "new-session", resume: false, reason: why};
}

// Fresh sticky fallback state for a new mission: roles start on their
// primary again. The runtime holds this map at `s.activeRoleModels`.
export function resetRoleFallbacks() {
  return {};
}

// Backlog #17: the sticky entry must not outlive its cause. It records the
// configured primary it was derived from (`derivedFrom`) and when (`since`);
// a changed primary (operator edited the config) or an entry older than the
// retry window ends it so the primary is tried again.
export const FALLBACK_RETRY_PRIMARY_MINUTES = 60;
export const FREE_QUOTA_REASON = "free_quota_exhausted"; // same value as idle-hang-watchdog.mjs FREE_QUOTA_REASON; kept local because this module must stay import-free

// Only independent role starts re-probe an authentication failure. Recursive
// fallback and session retries must finish on the selected model first.
export function retryAuthFallbackAtRoleStart(state, role, {fallbackDepth = 0, sessionRetry = false, isWrapUp = false} = {}) {
  if (fallbackDepth || sessionRetry || isWrapUp || state.activeRoleModels?.[role]?.reason !== AUTH_REQUIRED_FAILURE_CLASS) return false;
  delete state.activeRoleModels[role];
  if (state.triedFreeModels) delete state.triedFreeModels[role];
  return true;
}

const primaryId = (roleConfig) => canonicalModelId(roleConfig);

// Stamp a fresh sticky entry (the chosen fallback) with its provenance.
export function stampStickyFallback(next, roleConfig, nowIso, reasonOrOpts = null) {
  const out = copyModelEntry(next);
  if (!out) return out;
  if (isRecord(roleConfig)) out.derivedFrom = {adapter: roleConfig.adapter, model: roleConfig.model};
  out.since = nowIso;
  const reason = typeof reasonOrOpts === "string" ? reasonOrOpts : reasonOrOpts?.reason;
  if (reason) out.reason = reason;
  if (isRecord(reasonOrOpts) && typeof reasonOrOpts.until === "string" && reasonOrOpts.until) {
    out.until = reasonOrOpts.until;
  }
  return out;
}

// Decide whether a role's sticky entry must be cleared now. Returns null (keep)
// or `{why: "config"|"age", message}`. Legacy entries without `derivedFrom`
// are never cleared by a config change (unknown), only by age; entries without
// a parseable `since` are never cleared by age.
export function staleStickyFallback({role, roleConfig, activeModel, policy, nowMs = Date.now(), configMtimeMs = null} = {}) {
  if (!isRecord(activeModel)) return null;
  const df = activeModel.derivedFrom;
  if (isRecord(df)) {
    const was = canonicalModelId(df);
    const now = primaryId(roleConfig);
    if (now && was !== now) return {why: "config", message: `fallback cleared: ${role} config primary changed (${was} → ${now})`};
    const activeId = canonicalModelId(activeModel);
    if (activeId) {
      const primary = primaryId(roleConfig);
      const fallbacks = Array.isArray(roleConfig?.fallbacks) ? roleConfig.fallbacks : [];
      const inFallbacks = fallbacks.some((entry) => canonicalModelId(entry) === activeId);
      const escalation = roleConfig?.escalation ?? roleConfig?.escalation_model ?? null;
      const isEscalation = Boolean(escalation && canonicalModelId(escalation) === activeId);
      if (activeId !== primary && !inFallbacks && !isEscalation) {
        return {
          why: "config",
          message: `fallback cleared: ${role} active fallback ${describeModel(activeModel)} is no longer in the config's fallbacks; retrying primary ${describeModel(roleConfig)}`,
        };
      }
    }
  } else {
    // Backlog #42: pre-#17 sticky entries recorded no `derivedFrom`, so a
    // primary change could never be proven. Clear one when the config file
    // was written after the fallback was selected — the operator edited the
    // config during the mission, and the current primary must win.
    const since = Date.parse(activeModel.since);
    if (Number.isFinite(since) && Number.isFinite(configMtimeMs) && configMtimeMs > since) {
      return {why: "config", message: `fallback cleared: ${role} config changed after the fallback was selected; retrying primary ${describeModel(roleConfig)}`};
    }
  }
  const mins = Number(policy?.fallback_retry_primary_minutes);
  const windowMin = Number.isFinite(mins) && mins > 0 ? mins : FALLBACK_RETRY_PRIMARY_MINUTES;
  if (activeModel.until != null) {
    const untilMs = Date.parse(activeModel.until);
    if (Number.isFinite(untilMs)) {
      if (nowMs < untilMs) return null;
      return {why: "age", message: `fallback cleared: ${role} retrying primary ${describeModel(roleConfig)} (quota reset at ${activeModel.until})`};
    }
  }
  const since = Date.parse(activeModel.since);
  if (Number.isFinite(since)) {
    if (activeModel.quota === "free" || activeModel.reason === FREE_QUOTA_REASON) {
      const resetTimeStr = policy?.daily_reset_time ?? DEFAULT_DAILY_RESET_TIME;
      if (nowMs < nextResetTime(since, resetTimeStr)) {
        return null;
      }
      return {why: "age", message: `fallback cleared: ${role} retrying primary ${describeModel(roleConfig)} (daily quota reset at ${resetTimeStr})`};
    }
    if (nowMs - since >= windowMin * 60000) {
      // Backlog #5: opencode model ids already carry their `opencode/`
      // provider prefix, so `${adapter}/${model}` would print it twice.
      return {why: "age", message: `fallback cleared: ${role} retrying primary ${describeModel(roleConfig)} (fallback active ${windowMin}+ min)`};
    }
  }
  return null;
}

// Clear one role's sticky entry (e.g. operator reset mid-mission).
// Returns a fresh map; the input is never mutated.
export function clearRoleFallback(activeRoleModels, role) {
  const out = isRecord(activeRoleModels) ? {...activeRoleModels} : {};
  if (typeof role === "string") delete out[role];
  return out;
}

// Render the required run log/console line:
// `fallback: <role> <old adapter/model> → <new adapter/model> (reason)`.
// Pure string builder so wiring and tests share one format.
export function formatRoleFallbackLog({role, from, to, reason} = {}) {
  const name = typeof role === "string" && role ? role : "unknown";
  const suffix = reason ? ` (${String(reason)})` : "";
  return `fallback: ${name} ${describeModel(from)} → ${describeModel(to)}${suffix}`;
}

export function formatExhaustedSkipLog({role, from, to, reason, by, ago} = {}) {
  return `${formatRoleFallbackLog({role, from, to, reason})} — ${describeModel(from)} not run: still rate-limited (hit by ${by ?? "unknown"} ${ago} min ago); running ${describeModel(to)}`;
}

function roleChainChanged(oldRole, newRole) {
  if (!isRecord(oldRole) || !isRecord(newRole)) return oldRole !== newRole;
  if (!sameModelEntry(primaryOf(oldRole), primaryOf(newRole))) return true;
  const oldFb = fallbackListOf(oldRole);
  const newFb = fallbackListOf(newRole);
  if (oldFb.length !== newFb.length) return true;
  for (let i = 0; i < oldFb.length; i++) {
    if (!sameModelEntry(oldFb[i], newFb[i])) return true;
  }
  return false;
}

// Backlog #8: when a live config reload changes a role's primary model or
// fallbacks while a sticky fallback is active for that role, keep
// exhaustedModels intact and re-resolve against the NEW chain (primary first,
// then fallbacks in order) using the same isExhausted() check as the fallback
// picker. Clears the sticky entry when the primary itself is not exhausted.
export function reResolveStickyFallbacksOnConfigReload({
  oldRoles,
  newRoles,
  activeRoleModels,
  exhaustedModels,
  policy,
  nowMs = Date.now(),
  nowIso = new Date(nowMs).toISOString(),
} = {}) {
  const nextActive = isRecord(activeRoleModels) ? {...activeRoleModels} : {};
  const changes = [];
  if (!isRecord(activeRoleModels) || !isRecord(newRoles)) {
    return {activeRoleModels: nextActive, changes};
  }
  for (const [role, active] of Object.entries(activeRoleModels)) {
    if (!isRecord(active)) continue;
    const oldRole = isRecord(oldRoles) ? oldRoles[role] : null;
    const newRole = newRoles[role];
    if (!isRecord(newRole)) continue;
    if (!roleChainChanged(oldRole, newRole)) continue;

    const primary = primaryOf(newRole);
    const fallbacks = fallbackListOf(newRole);
    const chain = primary ? [primary, ...fallbacks] : [...fallbacks];
    const picked = chain.find((entry) => !isExhausted(exhaustedModels, entry, policy, nowMs)) ?? null;
    if (!picked) continue;

    const pickedIsPrimary = Boolean(primary && sameModelEntry(picked, primary));
    if (pickedIsPrimary) {
      delete nextActive[role];
      if (!sameModelEntry(active, primary)) {
        changes.push({
          role,
          from: describeModel(active),
          to: describeModel(primary),
          cleared: true,
          logLine: `fallback re-resolved after config reload: ${describeModel(active)} → ${describeModel(primary)}`,
        });
      }
    } else if (!sameModelEntry(active, picked)) {
      const opts = {};
      if (active.reason) opts.reason = active.reason;
      if (active.until) opts.until = active.until;
      nextActive[role] = stampStickyFallback(picked, newRole, nowIso, opts);
      changes.push({
        role,
        from: describeModel(active),
        to: describeModel(picked),
        cleared: false,
        logLine: `fallback re-resolved after config reload: ${describeModel(active)} → ${describeModel(picked)}`,
      });
    } else {
      nextActive[role] = {...active, derivedFrom: {adapter: newRole.adapter, model: newRole.model}};
    }
  }
  return {activeRoleModels: nextActive, changes};
}

// Backlog #9: bounded probe backoff schedule (minutes) when a RATE_LIMITED
// candidate has no explicit `until` timestamp.
export const QUOTA_PROBE_BACKOFF_MINUTES = Object.freeze([5, 15, 30]);

export function probeBackoffMs(triedBackoffCount = 0, scheduleMinutes = QUOTA_PROBE_BACKOFF_MINUTES) {
  const schedule = Array.isArray(scheduleMinutes) && scheduleMinutes.length > 0
    ? scheduleMinutes
    : QUOTA_PROBE_BACKOFF_MINUTES;
  const rawCount = Number(triedBackoffCount);
  const idx = Number.isFinite(rawCount) && rawCount > 0
    ? Math.min(Math.floor(rawCount), schedule.length - 1)
    : 0;
  const minutes = Number(schedule[idx]);
  return Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes * 60_000) : 0;
}

export function formatWaitDuration(waitMs) {
  const ms = Number(waitMs);
  if (!Number.isFinite(ms) || ms <= 0) return "0s";
  if (ms < 60_000) return `${Math.max(1, Math.ceil(ms / 1000))}s`;
  const totalSeconds = Math.round(ms / 1000);
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 10 && seconds > 0) return `${totalMinutes}m ${seconds}s`;
  const roundedMinutes = Math.round(ms / 60_000);
  if (roundedMinutes < 60) return `${roundedMinutes}m`;
  const hours = Math.floor(roundedMinutes / 60);
  const mins = roundedMinutes % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

function normalizePermanentFailureKeys(permanentFailures) {
  const set = new Set();
  if (!permanentFailures) return set;
  const addItem = (item) => {
    if (typeof item === "string" && item) set.add(item);
    else if (isRecord(item)) {
      const id = canonicalModelId(item);
      if (id) set.add(id);
    }
  };
  if (permanentFailures instanceof Set || Array.isArray(permanentFailures)) {
    for (const item of permanentFailures) addItem(item);
  } else if (isRecord(permanentFailures)) {
    for (const [k, v] of Object.entries(permanentFailures)) {
      if (v) set.add(k);
    }
  }
  return set;
}

function isTemporaryRateLimitedRecord(record) {
  if (!isRecord(record)) return false;
  if (record.permanent === true) return false;
  if (record.reason == null) return true;
  return record.reason === RATE_LIMITED_FAILURE_CLASS || record.reason === FREE_QUOTA_REASON;
}

// Backlog #9: when all configured candidates for a role are exhausted, pick
// the temporarily RATE_LIMITED candidate (primary + configured fallbacks) with
// the earliest reset timestamp (`min(until)`). Permanent failures are always
// skipped; if no candidate is temporarily RATE_LIMITED, returns action: "none".
// Missing/unparseable `until` uses bounded probe backoff (5m -> 15m -> 30m).
export function selectEarliestQuotaResetCandidate({
  roleConfig,
  exhausted = null,
  policy = null,
  nowMs = Date.now(),
  triedBackoffCount = 0,
  permanentFailures = null,
  backoffScheduleMinutes = QUOTA_PROBE_BACKOFF_MINUTES,
} = {}) {
  const effectiveNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const permanentSet = normalizePermanentFailureKeys(permanentFailures);
  const candidates = [];
  const seenKeys = new Set();

  const primary = primaryOf(roleConfig);
  const primaryKey = canonicalModelId(primary);
  if (primary && primaryKey) {
    seenKeys.add(primaryKey);
    candidates.push({entry: primary, key: primaryKey, isPrimary: true});
  }
  for (const fb of fallbackListOf(roleConfig)) {
    const fbKey = canonicalModelId(fb);
    if (!fbKey || seenKeys.has(fbKey)) continue;
    seenKeys.add(fbKey);
    candidates.push({entry: fb, key: fbKey, isPrimary: false});
  }

  const eligible = [];
  for (const item of candidates) {
    if (permanentSet.has(item.key)) continue;
    const record = isRecord(exhausted) ? exhausted[item.key] : null;
    if (!isTemporaryRateLimitedRecord(record)) continue;

    const parsedUntilMs = record.until != null ? parseResetTimestampMs(record.until) : null;
    if (parsedUntilMs != null && parsedUntilMs < effectiveNow - 60_000) continue;
    const missingUntil = parsedUntilMs == null;
    const waitMs = missingUntil
      ? probeBackoffMs(triedBackoffCount, backoffScheduleMinutes)
      : Math.max(0, parsedUntilMs - effectiveNow);
    const resumeAtMs = missingUntil ? (effectiveNow + waitMs) : parsedUntilMs;
    eligible.push({
      candidate: copyModelEntry(item.entry),
      key: item.key,
      isPrimary: item.isPrimary,
      waitMs,
      resumeAtMs,
      resumeAtIso: new Date(resumeAtMs).toISOString(),
      missingUntil,
    });
  }

  if (eligible.length === 0) {
    return {
      action: "none",
      reason: "no_rate_limited_candidate",
      candidate: null,
      key: null,
      isPrimary: false,
      waitMs: 0,
      resumeAtMs: null,
      resumeAtIso: null,
      missingUntil: false,
    };
  }

  let best = eligible[0];
  for (let i = 1; i < eligible.length; i += 1) {
    if (eligible[i].resumeAtMs < best.resumeAtMs) {
      best = eligible[i];
    }
  }

  const rawCap = policy?.max_quota_wait_minutes;
  const capMinutes = Number(rawCap);
  const hasCap = rawCap !== undefined && rawCap !== null && rawCap !== ""
    && Number.isFinite(capMinutes) && capMinutes > 0;
  if (hasCap && best.waitMs > capMinutes * 60_000) {
    return {
      action: "escalate",
      reason: "exceeds_max_quota_wait",
      candidate: best.candidate,
      key: best.key,
      isPrimary: best.isPrimary,
      waitMs: best.waitMs,
      maxQuotaWaitMinutes: capMinutes,
      resumeAtMs: best.resumeAtMs,
      resumeAtIso: best.resumeAtIso,
      missingUntil: best.missingUntil,
      message: `earliest quota reset for ${describeModel(best.candidate)} is in ${formatWaitDuration(best.waitMs)}, exceeding policy.max_quota_wait_minutes (${capMinutes}m)`,
    };
  }

  return {
    action: "wait",
    reason: best.missingUntil ? "quota_probe_backoff" : "earliest_quota_reset",
    candidate: best.candidate,
    key: best.key,
    isPrimary: best.isPrimary,
    waitMs: best.waitMs,
    resumeAtMs: best.resumeAtMs,
    resumeAtIso: best.resumeAtIso,
    missingUntil: best.missingUntil,
  };
}
