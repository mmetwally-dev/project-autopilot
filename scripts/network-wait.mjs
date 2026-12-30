import dns from "node:dns/promises";
import net from "node:net";
import { defaultInterruptibleSleep } from "./rate-limit-wait.mjs";

export const NETWORK_WAIT_BACKOFF_SECONDS = Object.freeze([30, 60, 120, 300]);
export const DEFAULT_NETWORK_WAIT_MINUTES = 60;
const PROBE_INTERVAL_MS = 30_000;
const PROBE_TIMEOUT_MS = 3_000;

export const PROVIDER_HOST_BY_ADAPTER = Object.freeze({
  claude: "api.anthropic.com",
  codex: "api.openai.com",
  opencode: "opencode.ai",
  antigravity: "generativelanguage.googleapis.com",
});

export function providerHostForAdapter(adapter) {
  const key = typeof adapter === "string" ? adapter.trim().toLowerCase() : "";
  return PROVIDER_HOST_BY_ADAPTER[key] || "api.anthropic.com";
}

export async function defaultDnsProbe(host) {
  const target = typeof host === "string" && host.trim() ? host.trim() : "api.anthropic.com";
  let timer = null;
  try {
    await Promise.race([
      dns.lookup(target),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("dns probe timeout")), PROBE_TIMEOUT_MS);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export const DEFAULT_NETWORK_DOWN_MAX_HOURS = 12;

// One cheap internet check (no model call, no tokens): DNS lookup + TCP
// connect to the provider host on 443, short timeout.
export async function defaultInternetCheck(host) {
  const target = typeof host === "string" && host.trim() ? host.trim() : "api.anthropic.com";
  if (!(await defaultDnsProbe(target))) return false;
  return await new Promise((resolve) => {
    const socket = net.connect({ host: target, port: 443 });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export const __networkWaitHooks = {
  now: () => Date.now(),
  sleep: defaultInterruptibleSleep,
  probe: defaultDnsProbe,
  internetCheck: defaultInternetCheck,
};

export function extractNetworkEvidence(result) {
  const ev = Array.isArray(result?.failure?.evidence) ? result.failure.evidence : [];
  for (const item of ev) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.text === "string" && item.text.trim()) return item.text.trim();
    if (typeof item.message === "string" && item.message.trim()) return item.message.trim();
    if (typeof item.match === "string" && item.match.trim()) return item.match.trim();
  }
  return "network error";
}

export function applyNetworkWaitExhaustedEvidence(result, maxWaitMin, evidenceText, downHours = null) {
  if (!result || typeof result !== "object") return result;
  const existing = Array.isArray(result.failure?.evidence) ? result.failure.evidence : [];
  const nextEvidence = [
    ...existing,
    { type: "network_unavailable", maxWaitMin, text: evidenceText, ...(downHours != null ? { downHours } : {}) },
  ];
  return {
    ...result,
    networkWaitExhausted: { maxWaitMin, evidence: evidenceText, ...(downHours != null ? { downHours } : {}) },
    failure: result.failure
      ? { ...result.failure, evidence: nextEvidence }
      : result.failure,
  };
}

export async function waitForNetworkRecovery({
  result,
  config,
  state,
  roleName,
  adapter,
  model = null,
  waitState = null,
  persistState = true,
  saveState = () => {},
  refreshWatchReport = () => {},
  appendWatchEvent = () => {},
  missionDir = null,
} = {}) {
  const rawMax = config?.advanced?.network_wait_minutes ?? config?.policy?.network_wait_minutes ?? DEFAULT_NETWORK_WAIT_MINUTES;
  const maxWaitMin = Number.isFinite(Number(rawMax)) ? Math.max(0, Number(rawMax)) : DEFAULT_NETWORK_WAIT_MINUTES;
  const nowMs = __networkWaitHooks.now();
  const startedAtMs = waitState?.startedAtMs ?? nowMs;
  const attempt = waitState?.attempt ?? 0;
  const evidence = extractNetworkEvidence(result);
  const elapsedMs = Math.max(0, nowMs - startedAtMs);
  const maxWaitMs = maxWaitMin * 60_000;

  // Internet-down check first: when the internet itself is down nothing can
  // run, so wait (cheap checks only) instead of launching the role or
  // spending the provider wait / budget / fallback.
  if (maxWaitMin > 0 && typeof __networkWaitHooks.internetCheck === "function") {
    const host = providerHostForAdapter(adapter);
    if (!(await __networkWaitHooks.internetCheck(host))) {
      return await waitWhileInternetDown({
        config, state, roleName, adapter, model, evidence, host, persistState,
        saveState, refreshWatchReport, appendWatchEvent, missionDir, nowMs,
      });
    }
  }

  if (maxWaitMin <= 0 || elapsedMs >= maxWaitMs) {
    return {
      action: "escalate",
      maxWaitMin,
      elapsedMs,
      evidence,
      waitState: { startedAtMs, attempt },
    };
  }

  const stepSec = NETWORK_WAIT_BACKOFF_SECONDS[Math.min(attempt, NETWORK_WAIT_BACKOFF_SECONDS.length - 1)];
  const remainingMs = maxWaitMs - elapsedMs;
  let waitMs = Math.min(stepSec * 1000, remainingMs);

  const testCapRaw = process.env.AUTOPILOT_TEST_NETWORK_WAIT_MS;
  if (testCapRaw !== undefined && testCapRaw !== "") {
    const testCap = Number(testCapRaw);
    if (Number.isFinite(testCap) && testCap >= 0) {
      waitMs = Math.min(waitMs, testCap);
    }
  }

  const waitSec = Math.round(waitMs / 1000);
  const elapsedMin = Math.floor(elapsedMs / 60_000);
  console.log(`network unavailable (${evidence}) — waiting ${waitSec}s before retrying ${roleName} (${elapsedMin}/${maxWaitMin} min)`);

  if (state && typeof state === "object") {
    state.networkWait = {
      role: roleName,
      adapter: adapter || null,
      evidence,
      waitSec,
      elapsedMin,
      maxWaitMin,
      startedAt: new Date(startedAtMs).toISOString(),
    };
    if (persistState) { try { saveState(state); } catch {} }
    try { refreshWatchReport(state); } catch {}
  }

  if (missionDir) {
    try {
      appendWatchEvent(missionDir, {
        type: "operator",
        reason: "network_wait",
        role: roleName,
        adapter: adapter || null,
        model: model || null,
        waitSec,
        elapsedMin,
        maxWaitMin,
        evidence,
      });
    } catch {}
  }

  let interrupted = false;
  let early = false;
  let sleptMs = 0;
  let sawProbeFailure = false;
  const host = providerHostForAdapter(adapter);
  try {
    let left = waitMs;
    while (left > 0) {
      if (state?.phase === "stopped" || state?.phase === "cancelled") {
        interrupted = true;
        break;
      }
      const chunk = Math.min(left, PROBE_INTERVAL_MS);
      if (typeof __networkWaitHooks.sleep === "function") {
        await __networkWaitHooks.sleep(chunk, { state, roleName, adapter, waitMs, chunk });
      }
      sleptMs += chunk;
      left -= chunk;
      if (state?.phase === "stopped" || state?.phase === "cancelled") {
        interrupted = true;
        break;
      }
      if (left > 0 && typeof __networkWaitHooks.probe === "function") {
        const ok = await __networkWaitHooks.probe(host);
        if (!ok) {
          sawProbeFailure = true;
        } else if (sawProbeFailure) {
          early = true;
          break;
        }
      }
    }
  } catch {
    interrupted = true;
  } finally {
    if (state && typeof state === "object") {
      delete state.networkWait;
      if (persistState) { try { saveState(state); } catch {} }
      try { refreshWatchReport(state); } catch {}
    }
  }

  if (interrupted || state?.phase === "stopped" || state?.phase === "cancelled") {
    return {
      action: "interrupted",
      sleptMs,
      early: false,
      waitState: { startedAtMs, attempt: attempt + 1 },
    };
  }

  return {
    action: "retry",
    sleptMs,
    early,
    waitState: { startedAtMs, attempt: attempt + 1 },
  };
}

async function waitWhileInternetDown({
  config, state, roleName, adapter, model, evidence, host, persistState,
  saveState, refreshWatchReport, appendWatchEvent, missionDir, nowMs,
}) {
  const rawCap = config?.advanced?.network_down_max_hours ?? config?.policy?.network_down_max_hours ?? DEFAULT_NETWORK_DOWN_MAX_HOURS;
  const capHours = Number.isFinite(Number(rawCap)) && Number(rawCap) > 0 ? Number(rawCap) : DEFAULT_NETWORK_DOWN_MAX_HOURS;
  const downSinceMs = nowMs;
  let attempt = 0;
  let outcome = "recovered";
  console.log(`internet down (${evidence}) — not launching ${roleName}; checking ${host} until it is back`);
  try {
    for (;;) {
      if (__networkWaitHooks.now() - downSinceMs >= capHours * 3_600_000) { outcome = "cap"; break; }
      const waitSec = NETWORK_WAIT_BACKOFF_SECONDS[Math.min(attempt, NETWORK_WAIT_BACKOFF_SECONDS.length - 1)];
      if (state && typeof state === "object") {
        state.networkWait = {
          role: roleName, adapter: adapter || null, evidence, down: true, waitSec,
          downSince: new Date(downSinceMs).toISOString(),
        };
        if (persistState) { try { saveState(state); } catch {} }
        try { refreshWatchReport(state); } catch {}
      }
      let waitMs = waitSec * 1000;
      const testCapRaw = process.env.AUTOPILOT_TEST_NETWORK_WAIT_MS;
      if (testCapRaw !== undefined && testCapRaw !== "" && Number.isFinite(Number(testCapRaw)) && Number(testCapRaw) >= 0) waitMs = Math.min(waitMs, Number(testCapRaw));
      if (typeof __networkWaitHooks.sleep === "function") {
        await __networkWaitHooks.sleep(waitMs, { state, roleName, adapter, waitMs, chunk: waitMs });
      }
      attempt += 1;
      if (state?.phase === "stopped" || state?.phase === "cancelled") { outcome = "interrupted"; break; }
      if (await __networkWaitHooks.internetCheck(host)) break;
    }
  } catch {
    outcome = "interrupted";
  } finally {
    if (state && typeof state === "object") {
      delete state.networkWait;
      if (persistState) { try { saveState(state); } catch {} }
      try { refreshWatchReport(state); } catch {}
    }
  }
  const endMs = __networkWaitHooks.now();
  if (outcome === "interrupted") {
    return { action: "interrupted", sleptMs: 0, early: false, waitState: { startedAtMs: endMs, attempt: 0 } };
  }
  if (outcome === "cap") {
    return {
      action: "escalate", maxWaitMin: Math.round(capHours * 60), elapsedMs: endMs - downSinceMs, evidence,
      downHours: capHours, waitState: { startedAtMs: endMs, attempt: 0 },
    };
  }
  if (missionDir) {
    try {
      appendWatchEvent(missionDir, {
        type: "operator", reason: "network_down", role: roleName, adapter: adapter || null, model: model || null,
        from: new Date(downSinceMs).toISOString(), to: new Date(endMs).toISOString(), durationMs: endMs - downSinceMs,
      });
    } catch {}
  }
  // Fresh provider-wait window: the internet is back, so the old window must not count the outage.
  return { action: "retry", sleptMs: endMs - downSinceMs, early: false, internetWasDown: true, waitState: { startedAtMs: endMs, attempt: 0 } };
}
