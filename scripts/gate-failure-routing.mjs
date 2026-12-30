import { readFileSync } from "node:fs";
import path from "node:path";

function failureErrorStrings(failure) {
  if (!failure || typeof failure !== "object") return [];
  const titleErrors = failure.titleErrors && typeof failure.titleErrors === "object"
    ? (Array.isArray(failure.titleErrors) ? failure.titleErrors : Object.values(failure.titleErrors))
    : [];
  return [
    failure.error,
    failure.firstCheck,
    ...titleErrors,
    ...(Array.isArray(failure.tests) ? failure.tests.flatMap(test => Array.isArray(test?.errors) ? test.errors : []) : []),
  ].filter(value => typeof value === "string" && value);
}

// Only match paths recorded in the phase history. Stack traces and imports are
// evidence of impact, not proof that a particular change caused the failure.
export function gateFailureImpactPaths({failure, repoRoot, changedFiles = []} = {}) {
  if (!repoRoot) return [];
  const root = path.resolve(repoRoot);
  const normalize = value => {
    if (typeof value !== "string" || !value || value.includes("\0")) return "";
    const absolute = path.resolve(root, value);
    const relative = path.relative(root, absolute).replaceAll("\\", "/");
    return relative && relative !== ".." && !relative.startsWith("../") ? relative : "";
  };
  const candidates = [...new Set(changedFiles.map(normalize).filter(Boolean))];
  const file = normalize(failure?.file);
  const result = new Set();
  if (file && candidates.includes(file)) result.add(file);
  const errors = failureErrorStrings(failure).join("\n").replaceAll("\\", "/");
  for (const candidate of candidates) {
    // Require a path boundary (including quotes/parens/slashes) so `foo.ts` cannot match `not-foo.ts`.
    const escaped = candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?:^|[\\s(/"'\`])(?:file://)?${escaped}(?=[:\\s)\\]"'\`,;]|$)`, "m").test(errors)) result.add(candidate);
  }
  if (!file) return [...result];
  let source;
  try { source = readFileSync(path.join(root, file), "utf8"); } catch { return [...result]; }
  const imports = /(?:\bfrom\s*|\bimport\s*\(|\bimport\s*|\brequire\s*\()\s*["']([^"']+)["']/g;
  for (const match of source.matchAll(imports)) {
    if (!match[1].startsWith(".")) continue;
    const target = normalize(path.resolve(root, path.dirname(file), match[1]));
    if (!target) continue;
    const tsMapped = new Set();
    if (/\.js$/i.test(target)) {
      const stem = target.slice(0, -3);
      for (const ext of [".ts", ".tsx", ".mts", ".cts"]) tsMapped.add(`${stem}${ext}`);
    } else if (/\.mjs$/i.test(target)) {
      const stem = target.slice(0, -4);
      for (const ext of [".mts", ".ts"]) tsMapped.add(`${stem}${ext}`);
    } else if (/\.cjs$/i.test(target)) {
      const stem = target.slice(0, -4);
      for (const ext of [".cts", ".ts"]) tsMapped.add(`${stem}${ext}`);
    } else if (/\.jsx$/i.test(target)) {
      tsMapped.add(`${target.slice(0, -4)}.tsx`);
    }
    for (const candidate of candidates) {
      if (
        candidate === target ||
        tsMapped.has(candidate) ||
        (/\.(?:[cm]?[jt]sx?)$/.test(candidate) && candidate.replace(/\.(?:[cm]?[jt]sx?)$/, "") === target) ||
        candidate.startsWith(`${target}/index.`)
      ) result.add(candidate);
    }
  }
  return [...result];
}

export function candidateGatePhases({failures = [], manifests = [], repoRoot} = {}) {
  const changedFiles = manifests.flatMap(manifest => (manifest.changedFiles || []).map(file => typeof file === "string" ? file : file?.path).filter(Boolean));
  const paths = [...new Set(failures.flatMap(failure => gateFailureImpactPaths({failure, repoRoot, changedFiles})))];
  return {affectedPaths: paths, candidates: manifests.map(manifest => {
    const files = (manifest.changedFiles || []).map(file => typeof file === "string" ? file : file?.path).filter(file => paths.includes(file));
    return {phaseNumber: manifest.phaseNumber, phaseKey: manifest.phaseKey, title: manifest.title, matchedFiles: [...new Set(files)]};
  }).filter(candidate => candidate.matchedFiles.length)};
}

// This ledger is separate from finding batches: batches reset their cursor,
// while completed repairs and the fallback budget must survive that reset.
export function loadGateRepairLedger(state, key) {
  const slot = state?.gateRepairLedger?.[key];
  return slot && typeof slot === "object" && !Array.isArray(slot) ? slot : null;
}

export function ensureGateRepairLedger(state, key) {
  if (!state || typeof state !== "object" || !key) return null;
  if (!state.gateRepairLedger || typeof state.gateRepairLedger !== "object" || Array.isArray(state.gateRepairLedger)) state.gateRepairLedger = {};
  let slot = loadGateRepairLedger(state, key);
  if (!slot) slot = state.gateRepairLedger[key] = {taskRepairs: {}, broadFallbackSignatures: []};
  if (!slot.taskRepairs || typeof slot.taskRepairs !== "object" || Array.isArray(slot.taskRepairs)) slot.taskRepairs = {};
  if (!Array.isArray(slot.broadFallbackSignatures)) slot.broadFallbackSignatures = [];
  return slot;
}

// Clear per-round task/scoped repair records while preserving signature-level
// diagnosis and fallback budgets (used on quick-recheck pass and new full-gate
// failure rounds so signature budgets survive until the required full gate passes).
export function resetGateRepairProgress(state, key) {
  const ledger = loadGateRepairLedger(state, key);
  if (!ledger) return;
  ledger.taskRepairs = {};
  delete ledger.scopedRepairs;
}

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, stableValue(value[key])]));
  return value;
}
function failureKey(failure) { return JSON.stringify(stableValue(failure)); }
function normalizedFile(file) { return typeof file === "string" ? file.trim().replaceAll("\\", "/").replace(/^\.\/+/, "").replace(/:\d+(?::\d+)?$/, "") : ""; }

function parseGateFindingFileAndTitle(finding) {
  if (finding && typeof finding === "object" && !Array.isArray(finding)) {
    if (finding.gateFailure && typeof finding.gateFailure === "object") {
      return {
        file: normalizedFile(finding.gateFailure.file),
        title: typeof finding.gateFailure.title === "string" ? finding.gateFailure.title.trim() : "",
        directFailure: finding.gateFailure,
      };
    }
    const loc = finding.location ?? finding.file ?? finding.path;
    if (typeof loc === "string" && loc.trim()) return {file: normalizedFile(loc), title: "", directFailure: null};
  }
  const text = typeof finding === "string"
    ? finding.trim()
    : String(finding?.problem ?? finding?.text ?? finding?.message ?? "").trim();
  if (!text) return {file: "", title: "", directFailure: null};
  const m = /^(?:T\d+(?:\.\d+)*(?:[a-z]\d*)?:\s*)?Phase gate FAIL(?:\s*\([^)]*\))?:\s*(.+)$/i.exec(text);
  if (m) {
    const rest = m[1].trim();
    if (/^\d+\s+failing files total\b/i.test(rest)) return {file: "", title: "", directFailure: null};
    const [beforeCheck] = rest.split(/\s+—\s+/);
    const [rawFile, ...titleParts] = beforeCheck.split(/\s+>\s+/);
    const candidate = normalizedFile(rawFile.trim());
    if (candidate && !/\s/.test(candidate)) {
      return {file: candidate, title: titleParts.join(" > ").trim(), directFailure: null};
    }
  }
  return {file: "", title: "", directFailure: null};
}

function failureMatchesTitle(failure, title) {
  if (!title || !failure || typeof failure !== "object") return false;
  if (typeof failure.title === "string" && failure.title.trim() === title) return true;
  if (Array.isArray(failure.testTitles) && failure.testTitles.length === 1 && String(failure.testTitles[0] || "").trim() === title) return true;
  return false;
}

// Match a rendered/structured gate finding to its corresponding failure object(s)
// by normalized file path (and optional test title), never by raw array index.
export function matchGateFailuresForFinding(finding, failures = []) {
  const list = Array.isArray(failures) ? failures : [];
  const parsed = parseGateFindingFileAndTitle(finding);
  if (parsed.directFailure) return [parsed.directFailure];
  if (parsed.file) {
    const byFile = list.filter(f => normalizedFile(f?.file) === parsed.file);
    if (byFile.length) {
      if (parsed.title) {
        const byTitle = byFile.filter(f => failureMatchesTitle(f, parsed.title));
        if (byTitle.length) return byTitle;
      }
      return byFile;
    }
  }
  return [];
}

// Build structured gate findings matched by normalized file path (never raw index),
// keeping rendered text identical to `gateFindings` so saveReviewFeedback and
// recordFindingTasks always see identical lengths and text under all caps.
export function buildStructuredGateFindings({gateFindings = [], failures = []} = {}) {
  const list = Array.isArray(failures) ? failures : [];
  const byFile = new Map();
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    const key = normalizedFile(f?.file);
    if (!key) continue;
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key).push({failure: f, index: i});
  }
  const used = new Set();
  const claimFailure = (file, title) => {
    const candidates = byFile.get(file);
    if (!candidates || !candidates.length) return null;
    if (title) {
      const exact = candidates.find(c => !used.has(c.index) && failureMatchesTitle(c.failure, title));
      if (exact) { used.add(exact.index); return exact.failure; }
    }
    const unused = candidates.find(c => !used.has(c.index));
    if (unused) { used.add(unused.index); return unused.failure; }
    if (title) {
      const exactAny = candidates.find(c => failureMatchesTitle(c.failure, title));
      if (exactAny) return exactAny.failure;
    }
    return candidates[0].failure;
  };
  return (Array.isArray(gateFindings) ? gateFindings : []).map(item => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      if (item.gateFailure) return item;
      const parsed = parseGateFindingFileAndTitle(item);
      const failure = parsed.file ? claimFailure(parsed.file, parsed.title) : null;
      return failure ? {...item, gateFailure: failure} : item;
    }
    const text = String(item ?? "");
    const m = /^(T\d+(?:\.\d+)*(?:[a-z]\d*)?):\s*/.exec(text.trim());
    const parsed = parseGateFindingFileAndTitle(text);
    const failure = parsed.file ? claimFailure(parsed.file, parsed.title) : null;
    if (m || failure) {
      return {
        ...(m ? {tasks: [m[1]]} : {}),
        problem: text,
        ...(failure ? {gateFailure: failure} : {}),
      };
    }
    return text;
  });
}

export function recordGateTaskRepair(state, key, {taskId, signature, failures = [], editedFiles = []} = {}) {
  if (typeof taskId !== "string" || !taskId || typeof signature !== "string" || !signature) return null;
  const ledger = ensureGateRepairLedger(state, key);
  if (!ledger) return null;
  const existing = ledger.taskRepairs[taskId];
  const sameSignature = Boolean(existing && existing.signature === signature);
  const mergedFailures = [];
  const seenKeys = new Set();
  for (const failure of [
    ...(sameSignature && Array.isArray(existing.failures) ? existing.failures : []),
    ...(Array.isArray(failures) ? failures : []),
  ]) {
    const k = failureKey(failure);
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);
    mergedFailures.push(structuredClone(failure));
  }
  const mergedEditedFiles = [...new Set([
    ...(sameSignature && Array.isArray(existing.editedFiles) ? existing.editedFiles : []),
    ...(Array.isArray(editedFiles) ? editedFiles : []),
  ])];
  const entry = {
    ...(sameSignature ? existing : {}),
    signature,
    failures: mergedFailures,
    editedFiles: mergedEditedFiles,
  };
  ledger.taskRepairs[taskId] = entry;
  return entry;
}

export function shouldSkipRepairedTask(ledger, {taskId, signature, targetFailures = [], ownedFiles = [], laterEditedFiles = [], recheckFailedFiles = []} = {}) {
  const repair = ledger?.taskRepairs?.[taskId];
  if (!repair || !signature || repair.signature !== signature || !Array.isArray(repair.failures) || !Array.isArray(targetFailures)) return false;
  const repaired = new Set(repair.failures.map(failureKey));
  if (targetFailures.some(failure => !repaired.has(failureKey(failure)))) return false;
  const owned = new Set(ownedFiles.map(normalizedFile).filter(Boolean));
  if (laterEditedFiles.some(file => owned.has(normalizedFile(file)))) return false;
  const failureFiles = new Set(repair.failures.map(failure => normalizedFile(failure?.file)).filter(Boolean));
  if (recheckFailedFiles.some(file => failureFiles.has(normalizedFile(file)))) return false;
  return true;
}

export function recordBroadFallbackSignature(state, key, signature) {
  if (typeof signature !== "string" || !signature) return false;
  const ledger = ensureGateRepairLedger(state, key);
  if (!ledger || ledger.broadFallbackSignatures.includes(signature)) return false;
  ledger.broadFallbackSignatures.push(signature);
  return true;
}

export function hasBroadFallbackForSignature(ledger, signature) {
  return typeof signature === "string" && !!signature && Array.isArray(ledger?.broadFallbackSignatures) && ledger.broadFallbackSignatures.includes(signature);
}

export function clearGateRepairLedger(state, key) {
  if (!state?.gateRepairLedger || typeof state.gateRepairLedger !== "object") return;
  delete state.gateRepairLedger[key];
  if (!Object.keys(state.gateRepairLedger).length) delete state.gateRepairLedger;
}

const UNSUPPORTED_ARTIFACT_REASON_RE = /^(?:unsupported test runner|shell composition is unsupported|project outputFile is configured|conflicting reporter:|missing value for --)/i;

// True when the gate failure inventory itself is incomplete (truncated/unparseable
// output, or a supported runner whose artifact was missing/corrupt/mismatched).
export function hasIncompleteGateInventory(redGate) {
  if (redGate?.truncated === true || redGate?.reason === "truncated-output" || redGate?.blocking === "truncated-output") return true;
  if (redGate?.reason === "unparseable-output" || redGate?.blocking === "unparseable-output") return true;
  if (redGate?.inventoryComplete !== false) return false;
  const unsupportedOnly = redGate?.artifactUnsupported === true
    || (typeof redGate?.inventoryReason === "string" && UNSUPPORTED_ARTIFACT_REASON_RE.test(redGate.inventoryReason.trim()));
  return !unsupportedOnly;
}

// Keep the diagnosis and fallback budgets outside individual finding batches.
export function decideGateRepairStrategy({redGate, findingRecord, ledger, signature} = {}) {
  if (redGate?.infraFailure || redGate?.infrastructure) return {mode: "infra"};
  const needsScopedDiagnosis = hasIncompleteGateInventory(redGate)
    || (redGate?.inventoryComplete === false && findingRecord?.allMapped !== true);
  if (needsScopedDiagnosis) {
    const ran = ledger?.scopedDiagnosisSignatures?.includes(signature) || findingRecord?.scopedDiagnosisSignature === signature || (redGate?.unlinkedFixAttempted && redGate?.beforeFixSignature === signature);
    if (!ran) return {mode: "scoped_diagnosis"};
    if (!hasBroadFallbackForSignature(ledger, signature)) return {mode: "broad_fallback"};
    return {mode: "exhausted"};
  }
  return {mode: "targeted"};
}

export function recordScopedGateDiagnosis(state, key, signature) {
  if (!signature) return;
  const ledger = ensureGateRepairLedger(state, key);
  if (!ledger) return;
  if (!Array.isArray(ledger.scopedDiagnosisSignatures)) ledger.scopedDiagnosisSignatures = [];
  if (!ledger.scopedDiagnosisSignatures.includes(signature)) ledger.scopedDiagnosisSignatures.push(signature);
}

export function groupScopedGateRepairs(entries, findings) {
  const groups = new Map();
  for (let index = 0; index < entries.length; index++) {
    if (!["cross-phase", "none"].includes(entries[index]?.source)) continue;
    const finding = findings[index];
    const failure = finding?.gateFailure || {};
    const errors = failureErrorStrings(failure).join("\n");
    const stack = errors.match(/(?:at\s+[^\n]*?\(?|['"])([^\s()'"]+\.[cm]?[jt]sx?)(?::\d+)?/);
    const module = errors.match(/(?:Cannot find module|Failed to resolve|Cannot resolve)\s+['"]([^'"]+)/i);
    const cause = module?.[1] || stack?.[1] || failure.source || failure.module || failure.file || finding?.location || `finding:${index}`;
    if (!groups.has(cause)) groups.set(cause, {cause, indexes: []});
    groups.get(cause).indexes.push(index);
  }
  return [...groups.values()];
}
