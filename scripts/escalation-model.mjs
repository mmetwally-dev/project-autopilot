// Stronger "escalation model" for ONE fix round (backlog Pending #22).
//
// Roles that FIX things (planner, implementer) may carry an optional
// roles.<role>.escalation_model {adapter, model, reasoning?, variant?}. When a
// reviewer reports a previous finding as not_fixed (the structured "previous"
// record of the AUTOPILOT_REVIEW sentinel: plan_reviewer, code_reviewer,
// verifier), i.e. the SAME finding was raised again in consecutive review
// rounds of one scope, the NEXT fix round of that role runs on the escalation
// model and the role then returns to its normal (or active fallback) model.
// How many consecutive not_fixed reports are required is
// retries.escalate_after_not_fixed (default 3: the free model gets another
// fix attempt; 1 is the original behaviour). At most
// one escalation per scope (planner: planning stage; implementer: phase), recorded
// in s.escalationSwitches[scopeKey] so a restart never repeats it. New
// findings alone never trigger it. Absent escalation_model = feature off.
//
// State: s.escalationSwitches[scopeKey] = {role, source, finding, at};
//        s.escalationPending[role]      = {scopeKey, to, from}  (consumed when the
//        next reviewer/verifier of that role family starts);
//        s.verifierHistory[key]         = [{round, findings, previous}].
import { normalizeFindings, normalizeFindingsWithSource } from "./review-feedback.mjs";
import { normalizePreviousStatuses } from "./code-review-rounds.mjs";
import { loadMissionKnownFailures, filterReviewRoundsByKnownFailures } from "./mission-known-failures.mjs";

export const ESCALATION_ROLES = Object.freeze(["planner", "implementer"]);
// Reviewer role -> the fixing role it judges.
export const ESCALATION_REVIEWER_OF = Object.freeze({ plan_reviewer: "planner", code_reviewer: "implementer", verifier: "implementer" });

const VERIFIER_KEY = "verifierHistory";

export const VERIFIER_EXHAUSTIVE_LINE =
  'This is verification round 1 — make it EXHAUSTIVE: check every requirement and every task in scope (including full coverage lists such as every route x role), and report every gap you find now in "findings", not one at a time. Later rounds only verify the fixes and the changed code.';

export const VERIFIER_VERIFY_LINE =
  'If earlier verifier findings are listed below, check each one against the CURRENT code first and report the outcome in the final sentinel as "previous":[{"finding":"<the previous finding text, shortened>","status":"fixed"|"not_fixed"|"accepted_offline_limit"}] (one entry per previous finding; keep a not_fixed one in "findings" too; use "accepted_offline_limit" instead of "fixed" when a finding is accepted under the offline-tool limit).';

export const VERIFIER_DOC_FR_LINE = (frs) =>
  `This phase updates documentation against the spec. Before deciding, check EACH of these FRs against the changed docs (doc text vs spec/contract) and report every gap in this round: ${frs.join(", ")}.`;

export const VERIFIER_DOC_LATER_LINE =
  "This phase updates documentation: in this round raise a new finding only if the fix introduced it or it would actually break execution; gaps in doc text that did not change since the previous round go in notes, not findings.";

// FR ids named by the phase tasks that update docs (a task text naming *.md, docs/** or CHANGELOG), deduped and sorted.
export function docFrsOfTasks(tasks) {
  const frs = new Set();
  for (const t of Array.isArray(tasks) ? tasks : []) {
    const text = typeof t?.text === "string" ? t.text : "";
    if (!/\.md\b|\bdocs\/|\bCHANGELOG/.test(text)) continue;
    for (const fr of text.match(/FR-\d+/g) || []) frs.add(fr);
  }
  return [...frs].sort();
}

function isRecord(v) { return Boolean(v) && typeof v === "object" && !Array.isArray(v); }

const ESCALATION_MODEL_KEYS = new Set(["cli", "adapter", "model", "reasoning", "variant"]);

/**
 * True when an escalation_model entry is a plain object with only known keys
 * and all of cli/adapter/model/reasoning/variant missing or "".
 * Returns false for null, non-objects, unknown keys, or any non-empty value.
 */
export function isEmptyEscalationModel(em) {
  if (!isRecord(em)) return false;
  for (const [k, v] of Object.entries(em)) {
    if (!ESCALATION_MODEL_KEYS.has(k)) return false;
    if (v !== undefined && v !== null && v !== "") return false;
  }
  return true;
}

export function normalizeEscalationModel(raw) {
  if (!isRecord(raw) || typeof raw.adapter !== "string" || !raw.adapter || typeof raw.model !== "string" || !raw.model) return null;
  const out = { adapter: raw.adapter, model: raw.model };
  if (typeof raw.reasoning === "string" && raw.reasoning) out.reasoning = raw.reasoning;
  if (typeof raw.variant === "string" && raw.variant) out.variant = raw.variant;
  return out;
}

// ---- verifier round history (same shape as codeReviewHistory) ----
function vslot(state, key) {
  const list = state?.[VERIFIER_KEY]?.[key];
  return Array.isArray(list) ? list : [];
}
export function recordVerifierRound(state, key, findings, previous = []) {
  if (!state || typeof state !== "object" || !key) return 0;
  const normalized = normalizeFindings(findings);
  if (!isRecord(state[VERIFIER_KEY])) state[VERIFIER_KEY] = {};
  const list = vslot(state, key).slice();
  const identities = normalizeFindingsWithSource(findings).map(({text, raw}) => ({text, ...findingLocation(raw, text)}));
  list.push({ round: list.length + 1, findings: normalized, previous: normalizePreviousStatuses(previous), identities });
  state[VERIFIER_KEY][key] = list;
  return list.length;
}
export function clearVerifierHistory(state, key) {
  if (!isRecord(state?.[VERIFIER_KEY])) return;
  if (key) delete state[VERIFIER_KEY][key]; else delete state[VERIFIER_KEY];
  if (state[VERIFIER_KEY] && !Object.keys(state[VERIFIER_KEY]).length) delete state[VERIFIER_KEY];
}
// Verifier brief lines: exhaustive rule on the first verification of a scope;
// later rounds verify earlier findings.
export function verifierRoundLines(state, key, opts = {}) {
  const docFrs = opts.docFrs || [];
  const knownEntries = loadMissionKnownFailures(state)?.entries || [];
  const rawRounds = vslot(state, key).filter(r => Array.isArray(r?.findings) && r.findings.length);
  const rounds = knownEntries.length
    ? filterReviewRoundsByKnownFailures(rawRounds, knownEntries).rounds
    : rawRounds;
  if (!rounds.length) return docFrs.length ? [VERIFIER_EXHAUSTIVE_LINE, VERIFIER_DOC_FR_LINE(docFrs)] : [VERIFIER_EXHAUSTIVE_LINE];
  const body = rounds.map(r => `Round ${r.round}:\n${r.findings.map((f, i) => `${i + 1}. ${f}`).join("\n")}`).join("\n\n").slice(-8000);
  return [VERIFIER_VERIFY_LINE, ...(docFrs.length ? [VERIFIER_DOC_LATER_LINE] : []), `Earlier verifier findings (verify each):\n${body}`];
}

// Keep only bounded, structured identifiers alongside the existing rendered history.
// A successful fix cycle precedes each subsequent verifier round. Do not rely
// on the verifier calling the prior wording not_fixed: it may call it fixed and
// introduce a wider correction instead.
function findingLocation(raw, text) {
  const obj = raw && typeof raw === "object" ? raw : {};
  const source = String(obj.location ?? obj.file ?? obj.path ?? text);
  const match = source.match(/(?:(?:^|[\s`])\((?=[^()\s/]+(?:\/|\.[\w-]+(?=[:\s`]|$)))|^|[\s`(])((?:[\w.@+~\[\]()-]+\/)*[\w.@+~\[\]()-]+\.[\w-]+)(?::(?:L)?(\d+)(?:\s*(?:-|–|:|\.\.)\s*(?:L)?(\d+))?)?/i);
  const explicit = [obj.task, obj.taskId, ...(Array.isArray(obj.tasks) ? obj.tasks : []), ...(Array.isArray(obj.taskIds) ? obj.taskIds : [])];
  const tasks = explicit.filter(v => typeof v === "string" && v.trim()).map(v => v.trim().toLowerCase());
  for (const m of String(text).matchAll(/\b(?:task[\s:#-]*)?(T\d+(?:[.-]\d+)*(?:[a-z]\d*)?)\b/gi)) tasks.push(m[1].toLowerCase());
  return {file: match?.[1] || null, start: match?.[2] ? Number(match[2]) : null, end: match?.[2] ? Number(match[3] || match[2]) : null, tasks: [...new Set(tasks)].slice(0, 40)};
}

function sameLocation(a, b) {
  if (!a.file && !b.file) {
    const pathLike = /[^\s`]+\/[^\s`]+\.[\w-]+/;
    return !pathLike.test(a.text || "") && !pathLike.test(b.text || "")
      && Boolean(a.tasks?.some(t => b.tasks?.includes(t)));
  }
  if (!a.file || a.file !== b.file) return false;
  if (!a.start || !b.start) return false;
  return a.start <= b.end + 10 && b.start <= a.end + 10;
}

export function verifierWideningEscalation({history = [], threshold = 3} = {}) {
  const limit = Number.isInteger(threshold) && threshold >= 2 ? threshold : 3;
  const rounds = Array.isArray(history) ? history : [];
  if (rounds.length < limit) return {escalate: false};
  // Walk adjacent rounds, preserving separate candidate chains.
  let chains = (rounds.at(-1)?.identities || []).filter(x => rounds.at(-1).findings?.includes(x.text)).map(x => [x]);
  for (let i = rounds.length - 2; i >= 0 && chains.length; i--) {
    const candidates = (rounds[i]?.identities || []).filter(x => rounds[i].findings?.includes(x.text));
    chains = candidates.flatMap(x => {
      const chain = chains.find(c => sameLocation(c[0], x));
      return chain ? [[x, ...chain]] : [];
    });
    if (chains.length && rounds.length - i >= limit) {
      return {escalate: true, finding: chains[0].at(-1).text, count: rounds.length - i, firstRound: rounds[i].round, lastRound: rounds.at(-1).round, threshold: limit};
    }
  }
  return {escalate: false};
}

export function formatVerifierWideningMessage({finding, count, firstRound, lastRound, phaseName} = {}) {
  const summary = String(finding || "").replace(/\s+/g, " ").trim().slice(0, 240);
  return `Verifier repeatedly reported a finding at the same location or task in ${count} consecutive verification rounds (${firstRound}–${lastRound})${phaseName ? ` in ${phaseName}` : ""}: ${summary}. STOP — human intervention required. Use ap note to bound the scope or ap finding drop to remove the finding, then ap run.`;
}

// ---- escalation trigger / pending / consume ----
// A round's "previous" record that holds a not_fixed entry = the same finding
// was raised in two consecutive rounds. Returns the stuck finding text or null.
export function stuckFinding(previous) {
  const list = normalizePreviousStatuses(previous);
  const hit = list.find(p => p.status === "not_fixed");
  return hit ? hit.finding : null;
}

function findingKey(text) {
  return String(text || "").toLowerCase().replace(/\s+/g, " ").replace(/[.。]+$/g, "").trim();
}

function sameFinding(a, b) {
  const x = findingKey(a);
  const y = findingKey(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
}

function previousStatusFor(previous, finding) {
  const list = normalizePreviousStatuses(previous);
  const hit = list.find(p => sameFinding(p.finding, finding));
  return hit ? hit.status : null;
}

// How many consecutive review rounds reported `finding` as not fixed.
// `history` is the scope's round list, oldest first; its last entry is the
// round whose `previous` was just recorded. A missing status in an older
// round breaks the streak (the finding was new or already fixed then).
export function consecutiveNotFixedReports(previous, history, finding) {
  const first = normalizePreviousStatuses(previous).find(p => sameFinding(p.finding, finding));
  if (!first || first.status !== "not_fixed") return 0;
  let count = 1;
  const rounds = Array.isArray(history) ? history : [];
  for (let i = rounds.length - 2; i >= 0; i--) {
    if (previousStatusFor(rounds[i]?.previous, finding) !== "not_fixed") break;
    count++;
  }
  return count;
}

// Backlog #3: when the verifier reports the same finding as not_fixed in
// retries.escalate_after_not_fixed + VERIFIER_REPEAT_STOP_EXTRA_ROUNDS
// consecutive verify rounds (default 3 + 2 = 5: the escalated model also
// failed 2 rounds on that finding), escalate to the operator instead of
// burning another fix round.
export const VERIFIER_REPEAT_STOP_EXTRA_ROUNDS = 2;

export function verifierRepeatEscalation({ previous, history = [], round = null, minConsecutiveNotFixed = 3 } = {}) {
  const rounds = Array.isArray(history) ? history : [];
  const effectiveRound = Number.isInteger(round) ? round : rounds.length;
  const threshold = Math.max(1, Number.isInteger(minConsecutiveNotFixed) ? minConsecutiveNotFixed : 3);
  const stopThreshold = threshold + VERIFIER_REPEAT_STOP_EXTRA_ROUNDS;
  if (!(effectiveRound >= 2)) {
    return { escalate: false, finding: null, count: 0, threshold };
  }
  const notFixedList = normalizePreviousStatuses(previous).filter(p => p.status === "not_fixed");
  if (!notFixedList.length) {
    return { escalate: false, finding: null, count: 0, threshold };
  }
  let bestFinding = null;
  let bestCount = 0;
  for (const entry of notFixedList) {
    const count = consecutiveNotFixedReports(previous, rounds, entry.finding);
    if (count > bestCount) {
      bestCount = count;
      bestFinding = entry.finding;
    }
  }
  if (bestCount >= stopThreshold) {
    return { escalate: true, finding: bestFinding, count: bestCount, threshold };
  }
  return { escalate: false, finding: bestFinding, count: bestCount, threshold };
}

export function formatVerifierRepeatEscalationMessage({ finding, count, threshold, phaseName = null } = {}) {
  const summary = String(finding || "").replace(/\s+/g, " ").trim().slice(0, 240);
  const where = phaseName ? ` in ${phaseName}` : "";
  const effectiveThreshold = Number.isInteger(threshold) ? threshold : 3;
  const stopAt = effectiveThreshold + VERIFIER_REPEAT_STOP_EXTRA_ROUNDS;
  return `Verifier reported the same finding as not_fixed in ${count} consecutive verify rounds${where} (retries.escalate_after_not_fixed=${effectiveThreshold}+${VERIFIER_REPEAT_STOP_EXTRA_ROUNDS}=${stopAt}, ${VERIFIER_REPEAT_STOP_EXTRA_ROUNDS} rounds after model escalation): ${summary}. STOP — human intervention required.`;
}

// Call after a FAIL round was recorded. Mutates state (escalationSwitches +
// escalationPending) and returns {role, scopeKey, source, finding, to} or null.
// `effectiveFrom` is only carried into the result for logging.
// `minConsecutiveNotFixed` is `retries.escalate_after_not_fixed`: 1 keeps the
// original behaviour (first not_fixed report escalates); 3 (the default) waits
// for the same finding to be reported not fixed in three consecutive reviews.
export function isEscalationUnavailableForScope(state, role = "implementer", scope = null) {
  if (!isRecord(state)) return false;
  if (scope && isRecord(state.budgetEscalations) && state.budgetEscalations[scope]?.unavailable) return true;
  if (isRecord(state.escalationUnavailable)) {
    if (scope && state.escalationUnavailable[scope]) return true;
    const phaseIdx = state.phaseIndex != null ? Number(state.phaseIndex) : null;
    const phaseNumber = phaseIdx != null && Number.isFinite(phaseIdx) ? phaseIdx + 1 : null;
    const phaseName = state.currentPhase?.name || null;
    const aliases = new Set([scope].filter(Boolean));
    if (phaseIdx != null && Number.isFinite(phaseIdx)) {
      aliases.add(`standalone:phase-${phaseIdx}`);
      aliases.add(`standalone-phase:${phaseIdx}`);
      aliases.add(`speckit-phase:${phaseIdx}`);
    }
    if (phaseName) aliases.add(`speckit:${phaseName}`);
    for (const [key, entry] of Object.entries(state.escalationUnavailable)) {
      if (!isRecord(entry)) continue;
      if (role && entry.role && entry.role !== role) continue;
      if (aliases.has(key)) return true;
      if (phaseNumber != null && entry.phase != null && Number(entry.phase) === phaseNumber) return true;
    }
  }
  return false;
}

export function scheduleEscalation(state, config, { role, scopeKey, source, previous, history = [], round = 2, effectiveFrom = null, minConsecutiveNotFixed = 1 } = {}) {
  // Round 1 has no earlier round to be stuck on.
  if (!(Number(round) >= 2)) return null;
  if (!isRecord(state) || !ESCALATION_ROLES.includes(role) || !scopeKey) return null;
  if (isEscalationUnavailableForScope(state, role, scopeKey)) return null;
  const to = normalizeEscalationModel(config?.roles?.[role]?.escalation_model);
  if (!to) return null;
  const finding = stuckFinding(previous);
  if (!finding) return null;
  const threshold = Math.max(1, Number.isInteger(minConsecutiveNotFixed) ? minConsecutiveNotFixed : 1);
  if (consecutiveNotFixedReports(previous, history, finding) < threshold) return null;
  if (isRecord(state.escalationSwitches) && state.escalationSwitches[scopeKey]) return null;
  state.escalationSwitches = { ...(isRecord(state.escalationSwitches) ? state.escalationSwitches : {}), [scopeKey]: { role, source: source || null, finding, at: new Date().toISOString() } };
  state.escalationPending = { ...(isRecord(state.escalationPending) ? state.escalationPending : {}), [role]: { scopeKey, to, from: effectiveFrom } };
  return { role, scopeKey, source: source || null, finding, to, from: effectiveFrom };
}

// The escalation model the role's next run must use, or null.
export function pendingEscalationModel(state, config, role) {
  const p = state?.escalationPending?.[role];
  if (!isRecord(p) || p.unavailable) return null;
  if (isEscalationUnavailableForScope(state, role, p.scopeKey)) return null;
  // Removed from config mid-mission -> no escalation.
  return normalizeEscalationModel(config?.roles?.[role]?.escalation_model);
}

// A reviewer/verifier starting means the fix round is over: drop the pending
// escalation of the role it judges. Returns the fixing role cleared, or null.
export function consumeEscalationFor(state, reviewerRole) {
  const fixer = ESCALATION_REVIEWER_OF[reviewerRole];
  if (!fixer || !isRecord(state?.escalationPending) || !state.escalationPending[fixer]) return null;
  const rest = { ...state.escalationPending };
  delete rest[fixer];
  if (Object.keys(rest).length) state.escalationPending = rest; else delete state.escalationPending;
  return fixer;
}

// ---- no-progress escalation (backlog #8) ----
// consumeEscalationFor drops the pending flag when the reviewer starts;
// endNoProgressRound clears the spent no-progress record so the NEXT fix
// round of the same task may escalate once again (restart within the same
// round still does not repeat it).
export function endNoProgressRound(state) {
  if (!isRecord(state?.noProgressEscalations)) return [];
  const keys = Object.keys(state.noProgressEscalations);
  delete state.noProgressEscalations;
  return keys;
}

// Pure helper: schedule one run on the escalation model when a task made no
// file progress in consecutive sessions. Returns null when the role has no
// escalation_model, or when this scope already used its escalation.
export function scheduleNoProgressEscalation(state, config, { role, scopeKey, taskId, consecutive, from } = {}) {
  if (!isRecord(state) || !role || !scopeKey) return null;
  if (isEscalationUnavailableForScope(state, role, scopeKey)) return null;
  const to = normalizeEscalationModel(config?.roles?.[role]?.escalation_model);
  if (!to) return null;
  if (isRecord(state.noProgressEscalations) && state.noProgressEscalations[scopeKey]) return null;
  state.noProgressEscalations = {
    ...(isRecord(state.noProgressEscalations) ? state.noProgressEscalations : {}),
    [scopeKey]: {
      role,
      taskId,
      at: new Date().toISOString(),
      consecutive,
      from: displayModel(from),
      to: displayModel(to)
    }
  };
  state.escalationPending = { ...(isRecord(state.escalationPending) ? state.escalationPending : {}), [role]: { scopeKey, to, from: from ?? null, reason: "no_progress" } };
  return { role, to, from: from ?? null, taskId, consecutive };
}

export function displayModel(e) {
  if (typeof e === "string" && e.trim()) return e.trim();
  return isRecord(e) && e.model ? (String(e.model).startsWith(`${e.adapter}/`) ? e.model : `${e.adapter}/${e.model}`) : "configured model";
}

export function formatNoProgressStopMessage({ subject, consecutive, limit, contScope, escalation = null } = {}) {
  const hasEscalationDetail =
    isRecord(escalation) &&
    Number.isFinite(escalation.consecutive) &&
    typeof escalation.from === "string" &&
    escalation.from.length > 0 &&
    typeof escalation.to === "string" &&
    escalation.to.length > 0;
  if (hasEscalationDetail) {
    const total = escalation.consecutive + Number(consecutive);
    return `${subject} changed no file in ${total} sessions (${escalation.consecutive} on ${escalation.from}, ${consecutive} on escalation model ${escalation.to}; policy.no_progress_generations=${limit} plus one escalation session). STOP — human intervention required: read the task hand-off note, then\nResume: ap reset --scope ${contScope} then ap run`;
  }
  return `${subject} changed no file in ${consecutive} consecutive sessions (policy.no_progress_generations=${limit}). STOP — human intervention required: read the task hand-off note, then\nResume: ap reset --scope ${contScope} then ap run`;
}

export function formatEscalationLog({ role, from, to, finding, source } = {}) {
  const f = String(finding || "").replace(/\s+/g, " ").slice(0, 160);
  return `escalation: ${role} ${displayModel(from)} → ${displayModel(to)} for one fix round (${source || "reviewer"} reported the same finding not fixed: ${f})`;
}

export function formatNoProgressEscalationLog({ role, from, to, taskId, consecutive } = {}) {
  return `escalation: ${role} ${displayModel(from)} → ${displayModel(to)} for task ${taskId} (no file changed in ${consecutive} sessions)`;
}

// Pure decision helper for stopOnNoProgress: decide whether to continue,
// escalate to the stronger model, or stop (die).
export function noProgressDecision({ consecutive, limit, isTaskSite, escalatedForScope, pendingForScope } = {}) {
  const c = Number(consecutive) || 0;
  const l = Number(limit) || 0;
  if (isTaskSite && pendingForScope && c > 0) return "stop";
  if (c < l) return "continue";
  if (isTaskSite && !escalatedForScope) return "escalate";
  return "stop";
}

// Pure helper for failure-budget escalation: decide whether to switch to the
// escalation model, keep running on it, or do nothing.
export function budgetEscalationDecision({ used, limit, hasEscalationModel, alreadySwitched } = {}) {
  if (alreadySwitched) return "keep";
  if (!hasEscalationModel) return "none";
  const remaining = Number(limit) - Number(used);
  if (Number.isFinite(remaining) && remaining >= 1 && remaining <= 2) return "switch";
  return "none";
}

export function formatBudgetEscalationLog({ role = "implementer", from, to, limit, used, budget } = {}) {
  const remaining = Number(limit) - Number(used);
  return `escalation: ${role} ${displayModel(from)} → ${displayModel(to)} for the last ${remaining} fix rounds before the budget runs out (${budget} ${used}/${limit})`;
}

export function budgetEscalationModel(state, config, scopeKey = null) {
  if (!state?.budgetEscalations || typeof state.budgetEscalations !== "object") return null;
  let key = scopeKey;
  if (key) {
    if (!state.budgetEscalations[key]) {
      if (state.budgetEscalations[`task:${key}`]) {
        key = `task:${key}`;
      } else if (key.startsWith("task:") && state.budgetEscalations[key.slice(5)]) {
        key = key.slice(5);
      } else {
        return null;
      }
    }
  } else {
    if (state.phaseIndex != null && state.budgetEscalations[`standalone:phase-${state.phaseIndex}`]) {
      key = `standalone:phase-${state.phaseIndex}`;
    } else if (state.currentPhase?.name && state.budgetEscalations[`speckit:${state.currentPhase.name}`]) {
      key = `speckit:${state.currentPhase.name}`;
    } else {
      return null;
    }
  }
  if (!key || !isRecord(state.budgetEscalations[key]) || state.budgetEscalations[key].unavailable) return null;
  return normalizeEscalationModel(config?.roles?.implementer?.escalation_model);
}

// Backlog #11: when the escalation model fails on infrastructure/adapter errors,
// mark it unavailable for this scope so the next try of the fix round goes back
// to the role's normal model (or fallbacks).
export function markEscalationUnavailable(state, role = "implementer", scope = null) {
  if (!state || typeof state !== "object") return;
  if (state.escalationPending && isRecord(state.escalationPending[role])) {
    const rest = { ...state.escalationPending };
    delete rest[role];
    if (Object.keys(rest).length) state.escalationPending = rest;
    else delete state.escalationPending;
  }
  if (state.budgetEscalations && typeof state.budgetEscalations === "object") {
    let key = scope;
    if (key) {
      if (!state.budgetEscalations[key]) {
        if (state.budgetEscalations[`task:${key}`]) key = `task:${key}`;
        else if (key.startsWith("task:") && state.budgetEscalations[key.slice(5)]) key = key.slice(5);
      }
      if (key && state.budgetEscalations[key]) {
        state.budgetEscalations[key].unavailable = true;
      }
    } else {
      for (const k of Object.keys(state.budgetEscalations)) {
        if (state.budgetEscalations[k]?.role === role) {
          state.budgetEscalations[k].unavailable = true;
        }
      }
    }
  }
}

export function formatEscalationUnavailableLog(to) {
  return `escalation model unavailable → back to ${displayModel(to)}`;
}

export function implementerModelFor(state, config, scope = null) {
  const pending = pendingEscalationModel(state, config, "implementer");
  if (pending) return pending;
  const budget = budgetEscalationModel(state, config, scope);
  if (budget) return budget;
  const raw = config?.roles?.implementer;
  if (!raw) return null;
  return { adapter: raw.adapter, model: raw.model, ...(raw.reasoning ? { reasoning: raw.reasoning } : {}), ...(raw.variant ? { variant: raw.variant } : {}) };
}

export function clearBudgetEscalation(state, scope) {
  if (!state?.budgetEscalations || typeof state.budgetEscalations !== "object") return false;
  if (!scope) return false;
  let cleared = false;
  if (scope in state.budgetEscalations) {
    delete state.budgetEscalations[scope];
    cleared = true;
  }
  const taskScope = scope.startsWith("task:") ? scope.slice(5) : `task:${scope}`;
  if (taskScope in state.budgetEscalations) {
    delete state.budgetEscalations[taskScope];
    cleared = true;
  }
  if (!Object.keys(state.budgetEscalations).length) {
    delete state.budgetEscalations;
  }
  if (state.escalationUnavailable && typeof state.escalationUnavailable === "object") {
    if (scope in state.escalationUnavailable) delete state.escalationUnavailable[scope];
    if (taskScope in state.escalationUnavailable) delete state.escalationUnavailable[taskScope];
    if (!Object.keys(state.escalationUnavailable).length) delete state.escalationUnavailable;
  }
  return cleared;
}
