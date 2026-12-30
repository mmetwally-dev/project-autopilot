import {
  canonicalModelId,
  formatWaitDuration,
  pruneExhausted,
  stampStickyFallback,
} from "./role-fallback.mjs";

export const QUOTA_WAIT_CHUNK_MS = 30_000;

export function formatLocalHHMM(ms) {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function parseRateLimitResetMs(evidence, events = []) {
  const all = [...(Array.isArray(evidence) ? evidence : []), ...(Array.isArray(events) ? events : [])];
  for (const item of all) {
    if (!item || typeof item !== "object") continue;
    const retryAt = item.retryAt ?? item.event?.retryAt;
    if (typeof retryAt === "string" && retryAt) {
      const ms = Date.parse(retryAt);
      if (Number.isFinite(ms)) return ms;
    }
    const resetsAt = item.resetsAt ?? item.event?.resetsAt ?? item.rate_limit_info?.resetsAt ?? item.event?.rate_limit_info?.resetsAt;
    if (typeof resetsAt === "number" && Number.isFinite(resetsAt)) {
      return resetsAt < 1e11 ? resetsAt * 1000 : resetsAt;
    }
    if (typeof resetsAt === "string" && resetsAt) {
      const num = Number(resetsAt);
      if (Number.isFinite(num) && String(num) === resetsAt.trim()) {
        return num < 1e11 ? num * 1000 : num;
      }
      const ms = Date.parse(resetsAt);
      if (Number.isFinite(ms)) return ms;
    }
  }
  return null;
}

export function defaultInterruptibleSleep(ms) {
  if (ms <= 0) return Promise.resolve({ interrupted: false, signal: null });
  return new Promise((resolve) => {
    let timer = null;
    const cleanup = () => {
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
    };
    const onSignal = (signal) => {
      if (timer) clearTimeout(timer);
      cleanup();
      resolve({ interrupted: true, signal });
    };
    const onSigint = () => onSignal("SIGINT");
    const onSigterm = () => onSignal("SIGTERM");
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);
    timer = setTimeout(() => {
      cleanup();
      resolve({ interrupted: false, signal: null });
    }, ms);
  });
}

export const __rateLimitWaitHooks = {
  now: () => Date.now(),
  sleep: defaultInterruptibleSleep,
};

export function shouldWaitRateLimitReset(result, events, config, nowMs = __rateLimitWaitHooks.now()) {
  if (result?.failure?.class !== "RATE_LIMITED") return null;
  if (result?.fallbackSwitch?.to) return null;
  const resetMs = parseRateLimitResetMs(result.failure?.evidence, events);
  if (resetMs == null) return null;
  const maxWaitMin = Number(config?.advanced?.rate_limit_wait_max_minutes ?? config?.policy?.rate_limit_wait_max_minutes ?? 60);
  if (maxWaitMin <= 0) return null;
  const diffMs = resetMs - nowMs;
  if (diffMs < -60000 || diffMs > maxWaitMin * 60000) return null;
  const targetMs = resetMs + 60000;
  let waitMs = Math.max(0, targetMs - nowMs);
  const testCapRaw = process.env.AUTOPILOT_TEST_RATE_LIMIT_WAIT_MS;
  if (testCapRaw !== undefined && testCapRaw !== "") {
    const testCap = Number(testCapRaw);
    if (Number.isFinite(testCap) && testCap >= 0) {
      waitMs = Math.min(waitMs, testCap);
    }
  }
  return {
    resetMs,
    targetMs,
    waitMs,
    timeStr: formatLocalHHMM(resetMs),
  };
}

export function legacyRateLimitWaitDisabled(config) {
  const legacyRaw = config?.advanced?.rate_limit_wait_max_minutes ?? config?.policy?.rate_limit_wait_max_minutes;
  const quotaRaw = config?.advanced?.max_quota_wait_minutes ?? config?.policy?.max_quota_wait_minutes;
  const quotaCap = Number(quotaRaw);
  if (quotaRaw !== undefined && quotaRaw !== null && quotaRaw !== "" && Number.isFinite(quotaCap) && quotaCap > 0) {
    return false;
  }
  return legacyRaw !== undefined && legacyRaw !== null && legacyRaw !== "" && Number(legacyRaw) === 0;
}

function testQuotaWaitOverrideMs() {
  const raw = (process.env.AUTOPILOT_TEST_QUOTA_WAIT_MS !== undefined && process.env.AUTOPILOT_TEST_QUOTA_WAIT_MS !== "")
    ? process.env.AUTOPILOT_TEST_QUOTA_WAIT_MS
    : process.env.AUTOPILOT_TEST_RATE_LIMIT_WAIT_MS;
  if (raw === undefined || raw === "") return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

export function quotaWaitModelLabel(candidate) {
  if (!candidate || typeof candidate !== "object") return "unknown";
  if (candidate.model) return canonicalModelId(candidate) || "unknown";
  if (candidate.adapter) return `${candidate.adapter}/default`;
  return "unknown";
}

export async function waitForQuotaReset({
  decision,
  roleName,
  roleConfig,
  currentEffective = null,
  state,
  policy = null,
  persistState = true,
  saveState = () => {},
  refreshWatchReport = () => {},
  appendWatchEvent = () => {},
  missionDir = null,
  clearRoleSession = () => {},
  isShuttingDown = () => false,
  nowIso = () => new Date(__rateLimitWaitHooks.now()).toISOString(),
  chunkMs = QUOTA_WAIT_CHUNK_MS,
} = {}) {
  const nominalWaitMs = Math.max(0, Number(decision?.waitMs) || 0);
  const overrideMs = testQuotaWaitOverrideMs();
  let waitMs = nominalWaitMs;
  let testCapped = false;
  if (overrideMs !== null && overrideMs < waitMs) {
    waitMs = overrideMs;
    testCapped = true;
  }

  const candidate = decision?.candidate || null;
  const candidateKey = decision?.key || canonicalModelId(candidate);
  const adapter = candidate?.adapter || null;
  const model = candidate?.model || null;
  const nextLabel = quotaWaitModelLabel(candidate);
  const startNowMs = __rateLimitWaitHooks.now();
  const resumeAtMs = Number.isFinite(decision?.resumeAtMs) ? decision.resumeAtMs : (startNowMs + nominalWaitMs);
  const resumeAtIso = decision?.resumeAtIso || new Date(resumeAtMs).toISOString();
  const timeStr = formatLocalHHMM(resumeAtMs);
  const durationStr = formatWaitDuration(nominalWaitMs);
  const statusLine = `WAITING FOR QUOTA RESET · next: ${nextLabel} at ${timeStr} (in ${durationStr})`;

  console.log(`${statusLine} (waiting for rate limit reset at ${timeStr})`);

  if (state && typeof state === "object") {
    state.rateLimitWait = {
      resetAt: resumeAtIso,
      resumeAt: resumeAtIso,
      time: timeStr,
      role: roleName || null,
      adapter,
      model,
      next: nextLabel,
      waitMs: nominalWaitMs,
      duration: durationStr,
      reason: decision?.reason || "earliest_quota_reset",
      missingUntil: Boolean(decision?.missingUntil),
    };
    if (persistState) { try { saveState(state); } catch {} }
    try { refreshWatchReport(state); } catch {}
  }

  if (missionDir) {
    try {
      appendWatchEvent(missionDir, {
        type: "quota_wait",
        role: roleName || null,
        adapter,
        model,
        resumeAt: resumeAtIso,
        waitMs: nominalWaitMs,
        reason: decision?.reason || "earliest_quota_reset",
        missingUntil: Boolean(decision?.missingUntil),
        message: statusLine,
      });
    } catch {}
  }

  let interrupted = false;
  const targetWakeMs = startNowMs + waitMs;
  let remainingMs = waitMs;
  const maxChunk = Math.max(50, Number(chunkMs) || QUOTA_WAIT_CHUNK_MS);
  try {
    while (remainingMs > 0) {
      if (isShuttingDown() || state?.phase === "stopped" || state?.phase === "cancelled") {
        interrupted = true;
        break;
      }
      const step = Math.min(remainingMs, maxChunk);
      const beforeSleep = __rateLimitWaitHooks.now();
      const sleepResult = typeof __rateLimitWaitHooks.sleep === "function"
        ? await __rateLimitWaitHooks.sleep(step, {
            state,
            roleName,
            adapter,
            model,
            resetMs: resumeAtMs,
            timeStr,
            waitMs,
            chunk: step,
          })
        : null;
      const afterSleep = __rateLimitWaitHooks.now();
      if (sleepResult?.interrupted || isShuttingDown() || state?.phase === "stopped" || state?.phase === "cancelled") {
        interrupted = true;
        break;
      }
      if (afterSleep > beforeSleep) {
        remainingMs = Math.max(0, targetWakeMs - afterSleep);
      } else {
        remainingMs = Math.max(0, remainingMs - step);
      }
      if (remainingMs > 0 && state && typeof state === "object") {
        if (!testCapped && state.rateLimitWait) {
          const leftMs = Math.max(0, resumeAtMs - __rateLimitWaitHooks.now());
          state.rateLimitWait.duration = formatWaitDuration(leftMs);
        }
        try { refreshWatchReport(state); } catch {}
      }
    }
  } catch {
    interrupted = true;
  } finally {
    if (state && typeof state === "object") {
      delete state.rateLimitWait;
      if (persistState) { try { saveState(state); } catch {} }
      try { refreshWatchReport(state); } catch {}
    }
  }

  if (interrupted || isShuttingDown() || state?.phase === "stopped" || state?.phase === "cancelled") {
    return { action: "interrupted", interrupted: true };
  }

  const endNowMs = __rateLimitWaitHooks.now();
  const pruneAtMs = (decision?.missingUntil || testCapped) ? endNowMs : Math.max(endNowMs, resumeAtMs);
  if (state && typeof state === "object") {
    if (state.exhaustedModels) {
      const pruned = pruneExhausted(state.exhaustedModels, policy, pruneAtMs);
      if (candidateKey) delete pruned[candidateKey];
      state.exhaustedModels = pruned;
    }
    if (roleName) {
      if (decision?.missingUntil) {
        const prevCount = Number(state.quotaWaitBackoffCount?.[roleName] || 0);
        state.quotaWaitBackoffCount = { ...(state.quotaWaitBackoffCount || {}), [roleName]: prevCount + 1 };
      } else if (state.quotaWaitBackoffCount && roleName in state.quotaWaitBackoffCount) {
        delete state.quotaWaitBackoffCount[roleName];
      }
    }

    const primaryKey = canonicalModelId(roleConfig);
    const isPrimary = Boolean(decision?.isPrimary || (primaryKey && candidateKey === primaryKey));
    const prevEffectiveKey = canonicalModelId(currentEffective);
    const switchedModel = Boolean(candidateKey && prevEffectiveKey !== candidateKey);

    if (isPrimary) {
      if (state.activeRoleModels && roleName) delete state.activeRoleModels[roleName];
      if (state.triedFreeModels && roleName) delete state.triedFreeModels[roleName];
    } else if (candidate && roleName) {
      const primaryUntil = primaryKey ? state.exhaustedModels?.[primaryKey]?.until : null;
      state.activeRoleModels = {
        ...(state.activeRoleModels || {}),
        [roleName]: stampStickyFallback(candidate, roleConfig, nowIso(), primaryUntil ? { until: primaryUntil } : undefined),
      };
    }
    if (switchedModel && roleName) {
      try { clearRoleSession(roleName); } catch {}
    }
    if (persistState) { try { saveState(state); } catch {} }
    return {
      action: "resume",
      candidate,
      key: candidateKey,
      isPrimary,
      switchedModel,
    };
  }

  return {
    action: "resume",
    candidate,
    key: candidateKey,
    isPrimary: Boolean(decision?.isPrimary),
    switchedModel: false,
  };
}
