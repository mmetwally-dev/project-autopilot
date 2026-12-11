// Shared phase scope key builders for orchestrator budget recording and
// watch-report budget matching.
//
// Standalone keys by 0-based phase index (`standalone:phase-2`), SpecKit keys
// by exact phase name (`speckit:Phase 3 — Report builder`). `failureBudgetScope`
// prefixes `task:`.

export function phaseTaskScope({ framework, phaseIndex, phaseName } = {}) {
  if (framework === "standalone") {
    return Number.isFinite(Number(phaseIndex)) ? `standalone:phase-${Number(phaseIndex)}` : null;
  }
  if (framework === "speckit") {
    return typeof phaseName === "string" && phaseName.length > 0 ? `speckit:${phaseName}` : null;
  }
  return null;
}

export function phaseBudgetScope(opts) {
  const taskScope = phaseTaskScope(opts);
  return taskScope ? `task:${taskScope}` : null;
}

export function isCurrentPhaseScope(scope, { phaseIndex = null, phaseName = null } = {}) {
  if (typeof scope !== "string" || scope.length === 0) return false;
  if (phaseIndex != null && Number.isFinite(Number(phaseIndex))) {
    if (new RegExp(`(^|:)phase-${Number(phaseIndex)}(:|$)`).test(scope)) return true;
  }
  const speckitScope = phaseBudgetScope({ framework: "speckit", phaseName });
  if (speckitScope && (scope === speckitScope || scope.startsWith(`${speckitScope}:`))) {
    return true;
  }
  return false;
}
