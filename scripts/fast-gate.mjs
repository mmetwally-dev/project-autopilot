import { inspectGateArtifactCommand } from "./gate-artifact.mjs";
import { classifyGateCommandKind } from "./red-gate-classifier.mjs";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { globToRegExp } from "./related-gate.mjs";
import { isTestFilePath } from "./phase-precheck.mjs";

export const FULL_CONFIRMATION_CADENCE_DEFAULT = "per_phase";
export const FAST_GATE_EVERY_N_DEFAULT = 0;
export const FAST_GATE_FINAL_FIX_ROUNDS_DEFAULT = 3;
export const PHASE_CHECKPOINT_SCHEMA = "autopilot-phase-checkpoint.v1";

/** Deterministic SHA-256 fingerprint of gate commands and execution config. */
export function computeGateConfigDigest({ commands = [], env = null, cwd = null, extra = null } = {}) {
  const normalizedCommands = Array.isArray(commands) ? commands.map(c => String(c ?? "").trim()).filter(Boolean) : [];
  const normalizedEnv = env && typeof env === "object"
    ? Object.fromEntries(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)))
    : null;
  const payload = JSON.stringify({ commands: normalizedCommands, env: normalizedEnv, cwd: cwd ?? null, extra: extra ?? null });
  return createHash("sha256").update(payload).digest("hex");
}

function canReuseGreenFull(treeDigest, lastGreenFullTreeDigest, gateConfigDigest, lastGreenFullGateConfigDigest) {
  return Boolean(
    treeDigest && lastGreenFullTreeDigest && treeDigest === lastGreenFullTreeDigest
    && gateConfigDigest && lastGreenFullGateConfigDigest && gateConfigDigest === lastGreenFullGateConfigDigest
  );
}

/** Resolve either a v4 config, runtime config, or the gates/tests block itself. */
export function resolveFastGateConfig(configOrGates = {}) {
  const gates = configOrGates?.tests ?? configOrGates?.gates ?? configOrGates ?? {};
  return {
    cadence: gates.full_confirmation_cadence === "risk_or_final" ? "risk_or_final" : FULL_CONFIRMATION_CADENCE_DEFAULT,
    riskPaths: Array.isArray(gates.fast_gate_risk_paths) ? [...gates.fast_gate_risk_paths] : [],
    everyNPhases: Number.isInteger(gates.fast_gate_full_every_n_phases) && gates.fast_gate_full_every_n_phases >= 0 ? gates.fast_gate_full_every_n_phases : FAST_GATE_EVERY_N_DEFAULT,
    finalFixRounds: Number.isInteger(gates.fast_gate_final_fix_rounds) && gates.fast_gate_final_fix_rounds >= 1 ? gates.fast_gate_final_fix_rounds : FAST_GATE_FINAL_FIX_ROUNDS_DEFAULT,
  };
}

/** Match actual repository paths using the same glob semantics as related gates. */
export function matchFastGateRiskPaths(changedPaths = [], riskGlobs = []) {
  const matchedPaths = new Set();
  const matchedGlobs = [];
  for (const glob of riskGlobs) {
    if (typeof glob !== "string" || !glob.trim()) continue;
    const re = globToRegExp(glob);
    const matches = changedPaths.filter(p => typeof p === "string" && re.test(p.replace(/\\/g, "/").replace(/^\.\//, "")));
    if (matches.length) { matchedGlobs.push(glob); matches.forEach(p => matchedPaths.add(p)); }
  }
  return { matched: matchedGlobs.length > 0, matchedGlobs: [...new Set(matchedGlobs)], matchedPaths: [...matchedPaths] };
}

function plannedContains(planned, index) {
  if (planned instanceof Set || planned instanceof Map) return planned.has(index);
  return Array.isArray(planned) && planned.includes(index);
}

/**
 * Decide whether this phase needs FULL; the caller maintains the green counter.
 * Contract with Phase 2: in `risk_or_final`, the final phase's FULL IS the
 * mission-final full-suite check. The post-phases final gate calls
 * `decideMissionFinalFullGate` with the exact treeDigest so the full suite is
 * never executed twice on an identical tree, while any post-final edit changes
 * `treeDigest` and forces a fresh FULL.
 */
export function decidePhaseFullConfirmation({ cadence, isFinalPhase, phaseIndex, totalPhases, phasesSinceLastFull = 0, changedPaths = [], riskGlobs = [], everyNPhases = 0, plannedRiskByPhase = null, treeDigest = null, lastGreenFullTreeDigest = null, gateConfigDigest = null, lastGreenFullGateConfigDigest = null }) {
  const result = (required, reason) => ({ required, reason, matchedGlobs: [], matchedPaths: [], deferred: false });
  if (cadence !== "risk_or_final") return result(true, "per_phase");
  if (canReuseGreenFull(treeDigest, lastGreenFullTreeDigest, gateConfigDigest, lastGreenFullGateConfigDigest)) return result(false, "unchanged_tree_reuse");
  if (isFinalPhase === true) return result(true, "final_phase");
  const risk = matchFastGateRiskPaths(changedPaths, riskGlobs);
  if (risk.matched) return { required: true, reason: "risk_path", matchedGlobs: risk.matchedGlobs, matchedPaths: risk.matchedPaths, deferred: false };
  if (everyNPhases > 0) {
    const nextCount = Number(phasesSinceLastFull || 0) + 1;
    if (nextCount >= everyNPhases) {
      const remaining = Number.isInteger(totalPhases) ? totalPhases - 1 - phaseIndex : Infinity;
      const upcoming = plannedContains(plannedRiskByPhase, phaseIndex + 1) || plannedContains(plannedRiskByPhase, phaseIndex + 2);
      const deferred = remaining <= 2 || (upcoming && nextCount < everyNPhases + 2);
      return { required: !deferred, reason: deferred ? "periodic_deferred" : "periodic_cadence", nextCount, everyNPhases, deferred };
    }
  }
  return result(false, "focused_phase_pass");
}

/**
 * Decide whether the post-phases mission-final gate must run the full suite,
 * or can reuse an already-green FULL from the final (or last risk) phase on
 * the exact same treeDigest AND gateConfigDigest. Any code or gate-config
 * change invalidates reuse.
 */
export function decideMissionFinalFullGate({ treeDigest = null, lastGreenFullTreeDigest = null, gateConfigDigest = null, lastGreenFullGateConfigDigest = null, hasUnconfirmedPhases = false } = {}) {
  if (canReuseGreenFull(treeDigest, lastGreenFullTreeDigest, gateConfigDigest, lastGreenFullGateConfigDigest)) {
    return { required: false, reason: "unchanged_tree_reuse" };
  }
  if (treeDigest && lastGreenFullTreeDigest && treeDigest === lastGreenFullTreeDigest) {
    return { required: true, reason: "gate_config_changed" };
  }
  return { required: true, reason: hasUnconfirmedPhases ? "unconfirmed_phases" : "tree_changed_since_full" };
}

/**
 * Extract {phaseIndex, phaseNumber, title, paths} from Markdown phase sections.
 * Path extraction is heuristic: runtime decisions must use actual changed paths.
 */
export function extractPhaseDescriptorsFromTasks(tasksText = "") {
  const phases = [];
  let phase = null;
  for (const line of String(tasksText).split(/\r?\n/)) {
    const heading = line.match(/^##\s+Phase\s+(\d+)\b\s*[:\-–—.]?\s*(.*?)\s*#*\s*$/i);
    if (heading) { phase = { phaseIndex: phases.length, phaseNumber: Number(heading[1]), title: heading[2], paths: [] }; phases.push(phase); }
    else if (/^#{1,2}\s/.test(line)) { phase = null; continue; }
    if (!phase) continue;
    // Recognize slash paths and root-level files; ignore URLs and traversal.
    for (const token of line.matchAll(/(?:^|[\s`'"(\[])((?:\.\/)?(?:\.?[\w@*+-]+\/)*[\w@*+-]+(?:\.[\w*+-]+)?(?:\/[\w@.*?+-]+)*\/?)(?=$|[\s`'"),;:.\]])/g)) {
      const p = token[1].replace(/^\.\//, "");
      if ((p.includes("/") || /\.[a-z\d*]+$/i.test(p)) && !p.split("/").includes("..") && !phase.paths.includes(p)) phase.paths.push(p);
    }
  }
  return phases;
}

/**
 * Simulate FULL decisions assuming each required FULL succeeds.
 * Returns {schedule, plannedRiskIndices}; indices are zero-based and schedule
 * entries have {phaseIndex, phaseNumber, reasons, matchedGlobs}.
 */
export function computePlannedFullSchedule({ phases = [], riskGlobs = [], everyNPhases = 0 }) {
  const plannedRiskIndices = new Set();
  phases.forEach((phase, i) => { if (matchFastGateRiskPaths(phase.paths ?? phase.changedPaths ?? [], riskGlobs).matched) plannedRiskIndices.add(i); });
  const schedule = [];
  let since = 0;
  phases.forEach((phase, i) => {
    const risk = matchFastGateRiskPaths(phase.paths ?? phase.changedPaths ?? [], riskGlobs);
    const decision = decidePhaseFullConfirmation({ cadence: "risk_or_final", isFinalPhase: i === phases.length - 1, phaseIndex: i, totalPhases: phases.length, phasesSinceLastFull: since, changedPaths: phase.paths ?? phase.changedPaths ?? [], riskGlobs, everyNPhases, plannedRiskByPhase: plannedRiskIndices });
    if (decision.required) {
      const reasons = [];
      if (risk.matched) reasons.push("risk_path");
      if (decision.reason !== "risk_path") reasons.push(decision.reason);
      schedule.push({ phaseIndex: i, phaseNumber: phase.phaseNumber ?? i + 1, reasons, matchedGlobs: risk.matchedGlobs });
      since = 0;
    } else since++;
  });
  return { schedule, plannedRiskIndices };
}

/** Render a compact schedule for status displays. */
export function formatPlannedFullScheduleLine(schedule, { cadence = FULL_CONFIRMATION_CADENCE_DEFAULT, everyNPhases = 0 } = {}) {
  const entries = Array.isArray(schedule) ? schedule : schedule.schedule;
  const label = glob => glob.split("/").filter(part => part && !/[*?]/.test(part)).at(-1) || glob;
  const rendered = entries.map(entry => {
    const labels = [...new Set(entry.matchedGlobs.map(label))];
    if (entry.reasons.includes("final_phase")) labels.push("final");
    if (entry.reasons.includes("periodic_cadence")) labels.push("periodic");
    return `P${entry.phaseNumber}${labels.length ? ` (${labels.join(", ")})` : ""}`;
  });
  return `${cadence}${everyNPhases > 0 ? ` (every ${everyNPhases} phases)` : ""} · Planned FULL: ${rendered.join(", ") || "none"}`;
}

function safeRelative(file) {
  return typeof file === "string" && file.length > 0 && !file.includes("\\") && !path.posix.isAbsolute(file) && !/^[A-Za-z]:/.test(file) && !file.split("/").includes("..");
}

/**
 * Write and return a manifest; changedFiles become {path, sha256} records,
 * with null hashes for deleted files. Preserves reviewFindings (or explicit
 * finding references) alongside reviewFindingsCount. File names must be
 * repository-relative.
 */
export function writePhaseCheckpointManifest({ missionDir, repo, phaseIndex, phaseNumber, phaseKey, title, treeDigest, fullConfirmed, fullReason, matchedRiskGlobs = [], changedFiles = [], selectedTests = [], gateSummary = null, reviewFindings = [], reviewFindingsCount = null, reviewRunId = null, reviewResultPath = null, priorCheckpointId = null }) {
  if (!Number.isInteger(phaseNumber) || phaseNumber < 1) throw new Error("phaseNumber must be a positive integer");
  const files = changedFiles.map(file => {
    const name = typeof file === "string" ? file : file.path;
    if (!safeRelative(name)) throw new Error(`Invalid changed file: ${name}`);
    let sha256 = null;
    try { sha256 = createHash("sha256").update(readFileSync(path.join(repo, name))).digest("hex"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    return { path: name, sha256 };
  });
  const findings = Array.isArray(reviewFindings) ? [...reviewFindings] : [];
  const findingsCount = reviewFindingsCount != null ? reviewFindingsCount : findings.length;
  if (findingsCount > 0 && findings.length === 0 && !reviewRunId && !reviewResultPath) {
    throw new Error("reviewFindingsCount > 0 requires reviewFindings or a review reference (reviewRunId/reviewResultPath)");
  }
  const manifest = { schema: PHASE_CHECKPOINT_SCHEMA, phaseIndex, phaseNumber, phaseKey, title, treeDigest, fullConfirmed, fullReason, matchedRiskGlobs, changedFiles: files, selectedTests, gateSummary, reviewFindings: findings, reviewFindingsCount: findingsCount, reviewRunId, reviewResultPath, priorCheckpointId };
  const dir = path.join(missionDir, "checkpoints");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `phase-${phaseNumber}.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/**
 * Read checkpoints in phase order and surface any corrupt/invalid phase
 * manifest files explicitly in `corrupt` instead of silently hiding gaps.
 */
export function readPhaseCheckpointManifests(missionDir) {
  const dir = path.join(missionDir, "checkpoints");
  let names;
  try { names = readdirSync(dir); } catch (error) { if (error.code === "ENOENT") return { manifests: [], corrupt: [] }; throw error; }
  const manifests = [];
  const corrupt = [];
  for (const name of names.filter(n => /^phase-\d+\.json$/.test(n)).sort()) {
    const fullPath = path.join(dir, name);
    let m;
    try { m = JSON.parse(readFileSync(fullPath, "utf8")); }
    catch (error) { corrupt.push({ file: name, reason: `invalid_json: ${error.message}` }); continue; }
    const valid = m && typeof m === "object" && m.schema === PHASE_CHECKPOINT_SCHEMA && Number.isInteger(m.phaseNumber) && m.phaseNumber > 0 && name === `phase-${m.phaseNumber}.json` && Array.isArray(m.changedFiles) && Array.isArray(m.selectedTests) && Array.isArray(m.reviewFindings);
    if (!valid) { corrupt.push({ file: name, reason: "invalid_manifest" }); continue; }
    manifests.push(m);
  }
  manifests.sort((a, b) => a.phaseNumber - b.phaseNumber);
  return { manifests, corrupt };
}

/**
 * Rank by the count of exact failed/affected paths touched or selected. Ties
 * favor the more recent phase; no match produces an empty result.
 */
export function attributeFailedTestsToPhases({ manifests, failedFiles = [], affectedPaths = [] }) {
  const targets = new Set([...failedFiles, ...affectedPaths]);
  return manifests.map(m => {
    const files = [...m.changedFiles, ...m.selectedTests].map(f => typeof f === "string" ? f : f?.path).filter(f => targets.has(f));
    return { phaseNumber: m.phaseNumber, phaseKey: m.phaseKey, title: m.title, matchedFiles: [...new Set(files)] };
  }).filter(m => m.matchedFiles.length).sort((a, b) => b.matchedFiles.length - a.matchedFiles.length || b.phaseNumber - a.phaseNumber);
}

/** Any touched non-test file requires code review and verification. */
export function lateFixRequiresReviewAndVerifier(touchedFiles = []) {
  return touchedFiles.some(file => !isTestFilePath(file));
}

export function preflightGateArtifacts(config) {
  if (resolveFastGateConfig(config).cadence !== "risk_or_final") return {ok:true};
  const commands = config?.gates?.commands ?? config?.tests?.commands ?? [];
  for (const command of commands) {
    if (classifyGateCommandKind(command) !== "test") continue;
    const result = inspectGateArtifactCommand(command);
    if (!result.supported) return {ok:false, reason:`risk_or_final artifact preflight failed for ${command}: ${result.reason}`};
  }
  return {ok:true};
}
