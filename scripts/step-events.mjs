// Backlog #27: timestamped `step` watch events for orchestrator work between
// role runs and gates, so #26 (time between steps) can be measured with
// scripts/step-times.mjs. Pure diagnostics: a failed write is swallowed and
// no helper changes what the wrapped step returns or throws.
import { appendWatchEvent as defaultAppend } from "./watch-events.mjs";

// Event: {type:"step", step, phase, at, durationMs?, ...small extras}. No file lists.
export function emitStep(missionDir, step, phase, extra = {}, append = defaultAppend) {
  try {
    if (!missionDir) return false;
    const { durationMs, ...rest } = extra || {};
    append(missionDir, {
      type: "step",
      step,
      phase: phase ?? null,
      ...(Number.isFinite(durationMs) ? { durationMs: Math.round(durationMs) } : {}),
      ...rest,
    });
    return true;
  } catch { return false; }
}

// One event at the END of the step carrying durationMs (`at` = end time).
export function stepTimer(missionDir, step, phase, append = defaultAppend) {
  const t0 = Date.now();
  let done = false;
  return (extra = {}) => {
    if (done) return;
    done = true;
    emitStep(missionDir, step, phase, { ...extra, durationMs: Date.now() - t0 }, append);
  };
}

export function timedStepSync(missionDir, step, phase, fn, append = defaultAppend) {
  const end = stepTimer(missionDir, step, phase, append);
  try { return fn(); } finally { end(); }
}

export async function timedStepAsync(missionDir, step, phase, fn, append = defaultAppend) {
  const end = stepTimer(missionDir, step, phase, append);
  try { return await fn(); } finally { end(); }
}
