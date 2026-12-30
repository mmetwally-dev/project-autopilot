// Escalation naming — the single source for how a disallowed attempt failure is
// named, in both the persisted `s.step` and the die() detail a human reads.
//
// Extracted because those two had already drifted apart: `s.step` read
// "<budget>_exhausted" for a failure whose real reason was that no retry could
// help, while the message said "exhausted" for a different reason again
// (TASK-18 finding 3).
//
// Deliberately pure: no filesystem, child-channel, or network access, and no
// state writes. The caller passes the values `recordFailureBudget()` already
// computed and gets `{step, detail}` back.
//
// Branch order is load-bearing in two places:
//  - `retryable` is tested before any count, mirroring
//    `recordFailureBudget()`'s own `allowed: retryable && used < limit`, where
//    `retryable` is the left operand that short-circuits the count. A `limit:1`
//    budget whose first occurrence is non-retryable has `used === limit === 1`,
//    so a count-first check would call genuine non-retryability "exhausted".
//  - budget ABSENCE is tested before the count, for the same reason one case
//    over: `recordFailureBudget()` returns `{budget: null, used: 0, limit: 0}`
//    for any domain `budgetName()` does not map (planning/policy/orchestrator),
//    which makes `used >= limit` a satisfied `0 >= 0`. Count-first would render
//    that as "null_exhausted" / "null exhausted (0/0)" and leave this branch
//    unreachable.
function formatLocalTime(isoString) {
  try {
    const ms = Date.parse(isoString);
    if (!Number.isFinite(ms)) return String(isoString);
    const d = new globalThis.Date(ms);
    let hours = d.getHours();
    const minutes = String(d.getMinutes()).padStart(2, "0");
    const ampm = hours >= 12 ? "PM" : "AM";
    hours = hours % 12 || 12;
    return `${hours}:${minutes} ${ampm}`;
  } catch {
    return String(isoString);
  }
}

function extractProviderErrorMeta(evidence) {
  const meta = {
    role: null,
    adapter: null,
    model: null,
    status: null,
    errorCode: null,
    reason: null,
    message: null,
    detail: null,
    fallbacksExhausted: null,
    retryExhausted: null,
  };
  for (const entry of Array.isArray(evidence) ? evidence : []) {
    if (!entry || typeof entry !== "object") continue;
    if (meta.role == null && typeof entry.role === "string" && entry.role) meta.role = entry.role;
    const rawAdapter = entry.adapter ?? entry.provider;
    if (meta.adapter == null && typeof rawAdapter === "string" && rawAdapter) meta.adapter = rawAdapter;
    if (meta.model == null && typeof entry.model === "string" && entry.model) meta.model = entry.model;
    if (meta.status == null && typeof entry.status === "string" && entry.status) meta.status = entry.status;
    if (meta.errorCode == null && Number.isFinite(Number(entry.errorCode))) meta.errorCode = Number(entry.errorCode);
    if (meta.reason == null && typeof entry.reason === "string" && entry.reason) meta.reason = entry.reason;
    if (meta.message == null && typeof entry.message === "string" && entry.message) meta.message = entry.message;
    if (meta.detail == null && typeof entry.detail === "string" && entry.detail) meta.detail = entry.detail;
    if (typeof entry.fallbacksExhausted === "boolean") meta.fallbacksExhausted = entry.fallbacksExhausted;
    if (typeof entry.retryExhausted === "boolean") meta.retryExhausted = entry.retryExhausted;
  }
  return meta;
}

export function formatProviderErrorCause(failure, { roleName = null, adapter = null, model = null, retryExhausted = null, fallbacksExhausted = null } = {}) {
  const meta = extractProviderErrorMeta(failure?.evidence);
  const effAdapter = adapter || meta.adapter || null;
  const effModel = model || meta.model || null;
  const effRetryExhausted = retryExhausted !== null ? retryExhausted : meta.retryExhausted;
  const effFallbacksExhausted = fallbacksExhausted !== null ? fallbacksExhausted : meta.fallbacksExhausted;
  const cli = effAdapter === "antigravity" ? "agy" : effAdapter;
  let errSummary = null;
  if (meta.status && meta.errorCode != null) {
    errSummary = `${meta.status} (code ${meta.errorCode})`;
  } else if (meta.status) {
    errSummary = meta.status;
  } else if (meta.errorCode != null) {
    errSummary = `code ${meta.errorCode}`;
  } else if (meta.message) {
    const firstLine = meta.message.split(/\r?\n/)[0].trim();
    errSummary = firstLine.length > 160 ? `${firstLine.slice(0, 160).trimEnd()}…` : firstLine;
  } else {
    errSummary = meta.reason || "provider error";
  }
  const modelPart = effModel ? ` (${effModel})` : "";
  const fromPart = cli ? ` from ${cli}${modelPart}` : (effModel ? ` (${effModel})` : "");
  let exhaustionNote = "";
  if (effFallbacksExhausted === true) {
    exhaustionNote = effRetryExhausted === false ? "fallback exhausted" : "retry + fallback exhausted";
  } else if (effRetryExhausted === true) {
    exhaustionNote = "retry exhausted, no fallback configured";
  } else if (effFallbacksExhausted === false) {
    exhaustionNote = "no fallback configured";
  }
  return `${errSummary}${fromPart}${exhaustionNote ? `; ${exhaustionNote}` : ""}`;
}

export function decideEscalationName({failureClass, retryable, used, limit, budget, evidence} = {}) {
  // Required, because the non-retryable branch names it in the detail.
  if (typeof failureClass !== "string" || failureClass === "") {
    throw new Error("Escalation naming requires a failure class.");
  }
  if (retryable === false) {
    // RATE_LIMITED escalates immediately (non-retryable, no budget spent)
    // with its own step and a resume instruction, whether or not evidence
    // is present. Provider/model are named when the evidence carries them
    // (the watchdog-confirmed path); otherwise the fallback wording omits
    // them but keeps the same step and resume instruction.
    if (failureClass === "RATE_LIMITED") {
      let provider = null;
      let model = null;
      let balanceExhausted = false;
      let retryAt = null;
      let quotaWaitMsg = null;
      if (Array.isArray(evidence)) {
        for (const entry of evidence) {
          if (!entry || typeof entry !== "object") continue;
          if (provider == null && typeof entry.provider === "string" && entry.provider !== "") provider = entry.provider;
          if (model == null && typeof entry.model === "string" && entry.model !== "") model = entry.model;
          // Backlog #15: kept as a literal because this module is deliberately
          // import-free; the value is PROVIDER_BALANCE_REASON in
          // idle-hang-watchdog.mjs.
          if (entry.reason === "provider_balance_exhausted") balanceExhausted = true;
          if (quotaWaitMsg == null && entry.source === "quota-wait" && typeof entry.message === "string" && entry.message !== "") quotaWaitMsg = entry.message;
          if (retryAt == null && typeof entry.retryAt === "string" && entry.retryAt !== "") retryAt = entry.retryAt;
          if (retryAt == null && (entry.resetsAt != null || entry.event?.rate_limit_info?.resetsAt != null)) {
            const raw = entry.resetsAt ?? entry.event?.rate_limit_info?.resetsAt;
            const ms = typeof raw === "number" ? (raw < 1e11 ? raw * 1000 : raw) : globalThis.Date.parse(raw);
            if (Number.isFinite(ms)) retryAt = new globalThis.Date(ms).toISOString();
          }
        }
      }
      const where = [provider, model].filter(Boolean).join("/");
      // A paid balance never refills by waiting, so the resume instruction
      // must be top-up/switch-model, never "after the limit lifts".
      if (balanceExhausted) {
        const providerName = provider || "provider";
        const named = where !== "" ? ` (${where})` : "";
        return {
          step: "rate_limited_escalation",
          detail: `RATE_LIMITED is not retryable${named} — the provider's paid balance is exhausted; top up the ${providerName} balance, or switch the role to another model (\`ap config\`), then \`ap run\``,
        };
      }
      const resume = retryAt
        ? `resume with \`ap run\` after ${formatLocalTime(retryAt)}`
        : "resume with `ap run` after the limit lifts";
      const capPart = quotaWaitMsg ? `; ${quotaWaitMsg}` : "";
      const detail = where !== ""
        ? `RATE_LIMITED is not retryable (${where})${capPart}; ${resume}`
        : `RATE_LIMITED is not retryable${capPart}; ${resume}`;
      return {step: "rate_limited_escalation", detail};
    }
    if (failureClass === "NETWORK_UNAVAILABLE") {
      let maxWaitMin = 60;
      let evidenceText = "network error";
      let downHours = null;
      if (Array.isArray(evidence)) {
        for (const entry of evidence) {
          if (!entry || typeof entry !== "object") continue;
          if (typeof entry.downHours === "number" && Number.isFinite(entry.downHours)) downHours = entry.downHours;
          if (typeof entry.maxWaitMin === "number" && Number.isFinite(entry.maxWaitMin)) maxWaitMin = entry.maxWaitMin;
          if (evidenceText === "network error") {
            const candidate = entry.text ?? entry.message ?? entry.match;
            if (typeof candidate === "string" && candidate.trim()) evidenceText = candidate.trim();
          }
        }
      }
      if (downHours != null) {
        return {
          step: "network_unavailable_escalation",
          detail: `internet down for ${downHours} h (safety cap): ${evidenceText}; resume with \`ap run\` once the internet is back`,
        };
      }
      return {
        step: "network_unavailable_escalation",
        detail: `network unavailable for ${maxWaitMin} min: ${evidenceText}; resume with \`ap run\``,
      };
    }
    // The CLI's own credentials are unusable. Same-adapter retry (and any
    // same-adapter fallback) cannot fix it; the operator must log the CLI in
    // again. The adapter/binary and the CLI's own reason travel on the auth
    // observation's evidence.
    if (failureClass === "ACCOUNT_ACCESS_REFUSED") {
      let adapter = null;
      let reason = null;
      let status = null;
      let code = null;
      if (Array.isArray(evidence)) {
        for (const entry of evidence) {
          if (!entry || typeof entry !== "object") continue;
          if (adapter == null && typeof entry.adapter === "string" && entry.adapter !== "") adapter = entry.adapter;
          if (code == null && typeof entry.api_error_code === "string" && entry.api_error_code !== "") code = entry.api_error_code;
          if (reason == null && typeof entry.reason === "string" && entry.reason !== "") reason = entry.reason;
          if (status == null && entry.api_error_status != null && Number.isFinite(Number(entry.api_error_status))) status = Number(entry.api_error_status);
        }
      }
      const cli = adapter === "antigravity" ? "agy" : (adapter || "the CLI");
      const whyParts = [status != null ? `HTTP ${status}` : null, code || reason].filter(Boolean);
      const why = whyParts.length ? ` (${whyParts.join(", ")})` : "";
      return {
        step: "account_access_refused_escalation",
        detail: `${cli} subscription/organization account access refused${why} — check your subscription, billing, or organization OAuth entitlement (or configure a fallback on another adapter), then \`ap run\``,
      };
    }
    if (failureClass === "AUTH_REQUIRED") {
      let adapter = null;
      let reason = null;
      if (Array.isArray(evidence)) {
        for (const entry of evidence) {
          if (!entry || typeof entry !== "object") continue;
          if (adapter == null && typeof entry.adapter === "string" && entry.adapter !== "") adapter = entry.adapter;
          if (reason == null && typeof entry.reason === "string" && entry.reason !== "") reason = entry.reason;
          if (adapter != null && reason != null) break;
        }
      }
      const cli = adapter === "antigravity" ? "agy" : (adapter || "the CLI");
      const why = reason ? ` (${reason})` : "";
      // Backlog #12(b): a provider-key rejection in OpenCode is not a generic
      // logout — name the bad/expired key and OpenCode's own re-auth commands.
      if (adapter === "opencode") {
        return {step: "auth_required_escalation", detail: `opencode is not authenticated${why} — the provider key in the OpenCode CLI is invalid or expired; run \`opencode auth logout\` then \`opencode auth login\`, then \`ap run\``};
      }
      if (adapter === "codex") {
        return {step: "auth_required_escalation", detail: `codex is not authenticated${why} — run \`codex login\`, then \`ap run\``};
      }
      if (adapter === "antigravity" || adapter === "agy") {
        return {step: "auth_required_escalation", detail: `agy is logged out${why} — run \`agy\` and log in, then \`ap run\``};
      }
      if (reason === "provider_key_invalid") {
        return {step: "auth_required_escalation", detail: `the provider key in ${cli} is invalid or expired${why} — re-authenticate the CLI (for OpenCode: \`opencode auth logout\` then \`opencode auth login\`) and then \`ap run\``};
      }
      return {step: "auth_required_escalation", detail: `${cli} is logged out${why} — run \`${cli}\` and log in, then \`ap run\``};
    }
    // Backlog #5: the read-only launch-plan denial. The reason (and the
    // missing runtime file when present) travel on the evidence; name both so
    // the persisted step and the WATCH-REPORT stop line say WHY the mission
    // escalated, not just "non_retryable_failure". The class stem follows
    // the rate_limited_escalation/auth_required_escalation convention.
    if (failureClass === "READ_ONLY_CONTAINMENT_UNAVAILABLE") {
      let reason = null;
      let missingRuntimeFile = null;
      if (Array.isArray(evidence)) {
        for (const entry of evidence) {
          if (!entry || typeof entry !== "object") continue;
          if (reason == null && typeof entry.reason === "string" && entry.reason !== "") reason = entry.reason;
          if (missingRuntimeFile == null && typeof entry.missingRuntimeFile === "string" && entry.missingRuntimeFile !== "") missingRuntimeFile = entry.missingRuntimeFile;
        }
      }
      const why = missingRuntimeFile
        ? `${reason ?? "adapter_runtime_file_missing"}: missing runtime file ${missingRuntimeFile}`
        : (reason ?? "unknown reason");
      return { step: "read_only_containment_unavailable", detail: `READ_ONLY_CONTAINMENT_UNAVAILABLE (${why})` };
    }
    return {step: "non_retryable_failure", detail: `${failureClass} is not retryable`};
  }
  if (budget == null) {
    return {step: "non_retryable_failure", detail: "failure is outside a retry budget"};
  }
  if (failureClass === "PROVIDER_ERROR") {
    const meta = extractProviderErrorMeta(evidence);
    const exhausted = meta.fallbacksExhausted === true;
    const left = exhausted ? "no fallback left (all configured/discovered fallbacks tried)" : "no fallback model is available";
    const hasProviderContext = Boolean(meta.status || meta.errorCode != null || meta.adapter || meta.model || meta.detail || meta.role);
    if (!hasProviderContext) {
      return {step: "provider_error_escalation", detail: `PROVIDER_ERROR: the provider reported an unexpected server error (opencode UnknownError) and ${left} (${used}/${limit} retries used); retry later or configure a fallback`};
    }
    const cause = meta.detail || formatProviderErrorCause({evidence}, {
      roleName: meta.role,
      adapter: meta.adapter,
      model: meta.model,
      retryExhausted: meta.retryExhausted,
      fallbacksExhausted: meta.fallbacksExhausted,
    });
    const prefix = meta.role ? `${meta.role} provider error` : "provider error";
    return {step: "provider_error_escalation", detail: `PROVIDER_ERROR (${prefix}: ${cause}) — ${left}`};
  }
  if (used >= limit) {
    return {step: `${budget}_exhausted`, detail: `${budget} exhausted (${used}/${limit})`};
  }
  // retryable + budget remaining is not an escalation at all: every caller
  // reaches here only after `recorded.budget.allowed` was already false, so
  // this combination means a caller bypassed that check.
  throw new Error(`Escalation naming reached a non-escalation input: retryable ${failureClass} with ${used}/${limit} used on ${budget}.`);
}
