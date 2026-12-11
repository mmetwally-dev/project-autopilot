import { classifyGateCommandKind, gateFailureSignature } from "./red-gate-classifier.mjs";

export const MISSION_KNOWN_FAILURES_KEY = "missionKnownFailures";
const PHASE_BASELINE_PREEXISTING_KEY = "phaseBaselinePreExisting";
const FLAKY_RERUN_MAX_FILES = 5;
export const FLAKY_RERUN_TIMEOUT_MS = 10 * 60 * 1000;
export const KNOWN_FAILURES_BRIEF_MAX_ENTRIES = 40;
export const KNOWN_FAILURES_REVIEW_RULE_LINE =
  "A failing test on this list is not a finding; report a failure only if it is not on the list or its error changed.";

const FILE_REF_SUFFIX_RE = /(?:\s*\((?:around\s+)?(?:lines?\s+\d+|L\d+)(?:\s*[-–—]\s*L?\d+)?\)|#L?\d+(?:[-–—]L?\d+)?|:L?\d+(?::\d+|[-–—]L?\d+)?|[:;,]+)\s*$/i;

export function normalizeKnownFailurePath(file) {
  let s = String(file || "").replace(/\\/g, "/").trim();
  s = s.replace(/^[`"'(\[]+/, "").replace(/[`"')\].,;:]+$/, "").trim();
  let prev = "";
  while (s && s !== prev) {
    prev = s;
    s = s.replace(FILE_REF_SUFFIX_RE, "").trim();
  }
  return s.replace(/^\.\/+/, "").trim();
}

function normalizeKnownFailureEntry(entry) {
  if (!entry || typeof entry !== "object") return null;
  const file = normalizeKnownFailurePath(entry.file);
  if (!file) return null;
  const title = typeof entry.title === "string" ? entry.title.trim() : "";
  const firstCheck = typeof entry.firstCheck === "string" && entry.firstCheck.trim()
    ? entry.firstCheck.trim()
    : (title || "test failed");
  const perTitleError = entry.errorSource === "title" && typeof entry.error === "string" && entry.error.trim()
    ? entry.error.trim()
    : "";
  return {
    file,
    title,
    firstCheck,
    ...(perTitleError ? { error: perTitleError, errorSource: "title" } : {}),
  };
}

function dedupeKnownFailureEntries(entries) {
  if (!Array.isArray(entries) || !entries.length) return [];
  const byKey = new Map();
  for (const raw of entries) {
    const norm = normalizeKnownFailureEntry(raw);
    if (!norm) continue;
    const k = `${norm.file}\0${norm.title}`;
    if (!byKey.has(k)) byKey.set(k, norm);
  }
  return [...byKey.values()];
}

export function loadMissionKnownFailures(state, mission = null) {
  if (!state || typeof state !== "object") return null;
  const record = state[MISSION_KNOWN_FAILURES_KEY];
  if (!record || typeof record !== "object" || !Array.isArray(record.entries)) return null;
  if (mission && typeof record.mission === "string" && record.mission && record.mission !== mission) {
    return null;
  }
  return record;
}

export function recordMissionKnownFailures(state, { mission = null, phaseIndex = 0, entries = [], recordedAt = null } = {}) {
  if (!state || typeof state !== "object") return null;
  const resolvedMission = mission || state.mission || "current";
  const existing = loadMissionKnownFailures(state, resolvedMission);
  if (existing) return existing;
  const normalized = dedupeKnownFailureEntries(entries);
  const record = {
    mission: resolvedMission,
    recordedAt: recordedAt || new Date().toISOString(),
    phaseIndex: Number.isInteger(phaseIndex) && phaseIndex >= 0 ? phaseIndex : 0,
    entries: normalized,
  };
  state[MISSION_KNOWN_FAILURES_KEY] = record;
  return record;
}

function parsePhaseKeyIndex(key) {
  const m = /-phase-(\d+)$/.exec(String(key || ""));
  return m ? Number(m[1]) : null;
}

export function seedMissionKnownFailuresFromPhaseBaseline(state, { mission = null, missionDeltaFiles = null, recordedAt = null } = {}) {
  if (!state || typeof state !== "object") return { seeded: false, record: null, sourceKey: null };
  const resolvedMission = mission || state.mission || "current";
  const existing = loadMissionKnownFailures(state, resolvedMission);
  if (existing) return { seeded: false, record: existing, sourceKey: null };

  const phaseMap = state[PHASE_BASELINE_PREEXISTING_KEY];
  if (!phaseMap || typeof phaseMap !== "object" || Array.isArray(phaseMap)) {
    return { seeded: false, record: null, sourceKey: null };
  }

  const candidates = [];
  for (const [key, list] of Object.entries(phaseMap)) {
    if (!Array.isArray(list) || !list.length) continue;
    const idx = parsePhaseKeyIndex(key);
    candidates.push({ key, idx, list });
  }
  if (!candidates.length) return { seeded: false, record: null, sourceKey: null };

  const withPhaseIdx = candidates.filter((c) => c.idx !== null);
  const pool = withPhaseIdx.length ? withPhaseIdx : candidates;
  pool.sort((a, b) => {
    if (a.idx !== null && b.idx !== null && a.idx !== b.idx) return a.idx - b.idx;
    return a.key.localeCompare(b.key);
  });

  const chosen = pool[0];
  let entries = dedupeKnownFailureEntries(chosen.list);
  if (missionDeltaFiles) {
    const deltaSet = new Set(
      (Array.isArray(missionDeltaFiles) ? missionDeltaFiles : [...missionDeltaFiles])
        .map((f) => normalizeKnownFailurePath(f))
        .filter(Boolean),
    );
    if (deltaSet.size) {
      entries = entries.filter((e) => !deltaSet.has(e.file));
    }
  }
  if (!entries.length) return { seeded: false, record: null, sourceKey: null };

  const record = recordMissionKnownFailures(state, {
    mission: resolvedMission,
    phaseIndex: chosen.idx !== null ? chosen.idx : 0,
    entries,
    recordedAt,
  });
  return { seeded: true, record, sourceKey: chosen.key };
}

export function ensureMissionKnownFailures(state, opts = {}) {
  const existing = loadMissionKnownFailures(state, opts?.mission ?? null);
  if (existing) return { seeded: false, record: existing, sourceKey: null };
  return seedMissionKnownFailuresFromPhaseBaseline(state, opts);
}

function extractFailureTitles(entry) {
  if (!entry || typeof entry !== "object") return [];
  if (Array.isArray(entry.testTitles) && entry.testTitles.length) {
    return [...new Set(entry.testTitles.map((t) => (typeof t === "string" ? t.trim() : "")).filter(Boolean))];
  }
  if (Array.isArray(entry.titles) && entry.titles.length) {
    return [...new Set(entry.titles.map((t) => (typeof t === "string" ? t.trim() : "")).filter(Boolean))];
  }
  if (typeof entry.title === "string" && entry.title.trim()) {
    return [entry.title.trim()];
  }
  return [];
}

export function normalizeErrorMessage(message) {
  if (typeof message !== "string" || !message) return "";
  const stripped = message
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  const firstLine = stripped.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "";
  if (!firstLine) return "";

  let s = firstLine.toLowerCase();
  // 1. ISO timestamps and dates
  s = s.replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?\b/g, "<iso>");
  s = s.replace(/\b\d{4}-\d{2}-\d{2}\b/g, "<date>");
  // 2. UUIDs
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<uuid>");
  // 3. Absolute paths (file://, Windows drive paths, Unix root/fs paths)
  s = s.replace(/file:\/\/[^\s"'`,;)}\]]+/g, "<path>");
  s = s.replace(/\b[a-z]:\\[^\s"'`,;)}\]]+/g, "<path>");
  s = s.replace(
    /(?<![a-z0-9_.:/-])\/(?:home|users|tmp|var|opt|usr|etc|private|workspace|root|srv|mnt|runner|github|builds|projects)(?:\/[^\s"'`,;)}\]:]+)+(?::\d+(?::\d+)?)?/g,
    "<path>",
  );
  s = s.replace(
    /(?<![a-z0-9_.:/-])\/(?:[a-z0-9._-]+\/)+[a-z0-9._-]+\.[a-z0-9]{1,8}(?::\d+(?::\d+)?)?/g,
    "<path>",
  );
  // 4. Ports in URLs / host:port
  s = s.replace(/(https?:\/\/[^/\s:]+|localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}\b/g, "$1:<port>");
  // 5. Durations (e.g. "in 30000ms", "30012ms", "1.5s")
  s = s.replace(/\bin\s+\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds|min|mins|minutes)\b/g, "in <dur>");
  s = s.replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|secs|seconds)\b/g, "<dur>");
  // 6. Hex IDs (0x... or 8+ hex chars with digit+letter, or 12+ pure hex chars)
  s = s.replace(/\b0x[0-9a-f]{4,}\b/g, "<hex>");
  s = s.replace(/\b(?:(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{8,}|[0-9a-f]{12,})\b/g, "<hex>");
  // 7. Decimals
  s = s.replace(/\b\d+\.\d+\b/g, "<num>");
  // 8. Numbers with 5+ digits (keep 1-4 digit integers like HTTP status codes 404/500/200)
  s = s.replace(/\b\d{5,}\b/g, "<num>");
  // 9. Collapse whitespace
  return s.replace(/\s+/g, " ").trim();
}

export function isKnownFailureErrorChanged(storedFirstCheck, currentError, storedTitle = "") {
  const cur = typeof currentError === "string" ? currentError.trim() : "";
  const stored = typeof storedFirstCheck === "string" ? storedFirstCheck.trim() : "";
  if (!cur || !stored) return false;
  if (stored === "test failed" || (storedTitle && stored === String(storedTitle).trim())) return false;
  const normStored = normalizeErrorMessage(stored);
  const normCur = normalizeErrorMessage(cur);
  if (!normStored || !normCur) return false;
  return normStored !== normCur;
}

function findMatchingKnownEntry(file, title, knownEntries) {
  if (!Array.isArray(knownEntries) || !knownEntries.length) return null;
  const normFile = normalizeKnownFailurePath(file);
  if (!normFile) return null;
  const matching = knownEntries.filter((p) => normalizeKnownFailurePath(p?.file) === normFile);
  if (!matching.length) return null;

  const normTitle = typeof title === "string" ? title.trim() : "";
  if (!normTitle) {
    // A failure without a parseable title is NEW unless its file is in the list
    // AND the list entry has no title.
    return matching.find((p) => !(typeof p?.title === "string" && p.title.trim())) || null;
  }
  const exact = matching.find((p) => (typeof p?.title === "string" ? p.title.trim() : "") === normTitle);
  if (exact) return exact;
  return matching.find((p) => !(typeof p?.title === "string" && p.title.trim())) || null;
}

function extractPerTitleError(entry, title) {
  if (!entry || typeof entry !== "object") return "";
  if (entry.titleErrors && typeof entry.titleErrors === "object" && typeof entry.titleErrors[title] === "string") {
    return entry.titleErrors[title].trim();
  }
  // Single-title failure object (no testTitles array) carries its own per-test firstCheck.
  if (
    !Array.isArray(entry.testTitles) &&
    !Array.isArray(entry.titles) &&
    typeof entry.title === "string" &&
    entry.title.trim() === title &&
    typeof entry.firstCheck === "string" &&
    entry.firstCheck.trim() &&
    entry.firstCheck.trim() !== title
  ) {
    return entry.firstCheck.trim();
  }
  return "";
}

function storedPerTitleError(entry) {
  if (!entry || typeof entry !== "object") return "";
  if (entry.errorSource !== "title") return "";
  return typeof entry.error === "string" ? entry.error.trim() : "";
}

export function isKnownFailure(file, title, knownEntries, { currentError = "" } = {}) {
  const matched = findMatchingKnownEntry(file, title, knownEntries);
  if (!matched) return false;
  const storedErr = storedPerTitleError(matched);
  if (storedErr && currentError && isKnownFailureErrorChanged(storedErr, currentError, matched.title)) {
    return false;
  }
  return true;
}

export function isKnownFailureEntry(entry, knownEntries) {
  if (!entry || typeof entry !== "object" || !Array.isArray(knownEntries) || !knownEntries.length) {
    return false;
  }
  const file = normalizeKnownFailurePath(entry.file);
  if (!file) return false;
  const titles = extractFailureTitles(entry);
  if (!titles.length) {
    return isKnownFailure(file, "", knownEntries);
  }
  return titles.every((t) => isKnownFailure(file, t, knownEntries, { currentError: extractPerTitleError(entry, t) }));
}

export function classifyFailuresByMissionKnownList({ failures = [], knownEntries = [] } = {}) {
  const list = Array.isArray(failures) ? failures : [];
  const known = Array.isArray(knownEntries) ? knownEntries : [];
  const preExisting = [];
  const newFailures = [];
  const changedErrors = [];
  let filledErrors = 0;

  for (const f of list) {
    const file = normalizeKnownFailurePath(f?.file);
    if (!file) continue;
    const titles = extractFailureTitles(f);
    if (!titles.length) {
      const item = {
        file,
        firstCheck: f.firstCheck || "test failed",
        checks: Number(f.checks) > 0 ? Number(f.checks) : 1,
      };
      if (isKnownFailure(file, "", known)) {
        preExisting.push(item);
      } else {
        newFailures.push(item);
      }
      continue;
    }
    for (const title of titles) {
      const currentError = extractPerTitleError(f, title);
      const item = {
        file,
        title,
        firstCheck: currentError || f.firstCheck || title,
        checks: 1,
      };
      const matched = findMatchingKnownEntry(file, title, known);
      if (matched) {
        const storedErr = storedPerTitleError(matched);
        if (storedErr && currentError) {
          if (isKnownFailureErrorChanged(storedErr, currentError, matched.title)) {
            newFailures.push({ ...item, changedFromKnown: true });
            changedErrors.push({
              file,
              title,
              previousError: storedErr,
              currentError,
            });
          } else {
            preExisting.push(item);
          }
        } else {
          // Fill-in once: store per-title error on entries that lack one yet,
          // never overwriting an existing per-title error.
          if (!storedErr && currentError) {
            matched.error = currentError;
            matched.errorSource = "title";
            filledErrors += 1;
          }
          preExisting.push(item);
        }
      } else {
        newFailures.push(item);
      }
    }
  }

  return {
    outcome: "ok",
    preExisting,
    newFailures,
    changedErrors,
    filledErrors,
    attempts: [],
    fromMissionKnownList: true,
  };
}

export function parseGateFindingText(finding) {
  const text = typeof finding === "string"
    ? finding
    : String(finding?.text ?? finding?.problem ?? finding?.raw ?? "");
  const trimmed = text.trim().replace(/^(?:(?:[-*•]\s+|\d+\.\s+|F\d+:\s*)+)/i, "").trim();
  const m = /^(?:T\d+(?:\.\d+)*(?:[a-z]\d*)?:\s*)?Phase gate FAIL(?:\s*\(([^)]*)\))?:\s*([^\s>—:(#]+(?:\.[A-Za-z0-9]+)+)(.*)$/i.exec(trimmed);
  if (!m) return { isGateFail: false, rawText: trimmed };
  const command = m[1] ? m[1].trim() : "";
  const file = normalizeKnownFailurePath(m[2]);
  const tail = (m[3] || "")
    .replace(/^(?::L?\d+(?::\d+|[-–—]L?\d+)?|#L?\d+(?:[-–—]L?\d+)?|\s*\((?:around\s+)?(?:lines?\s+\d+|L\d+)(?:\s*[-–—]\s*L?\d+)?\)|[:;,])+/i, "")
    .trim();

  let title = "";
  let firstCheck = "";
  let restAfterTitleSep = "";
  if (tail.startsWith(">")) {
    restAfterTitleSep = tail.slice(1).trim();
    const lastDash = restAfterTitleSep.lastIndexOf(" — ");
    if (lastDash >= 0) {
      title = restAfterTitleSep.slice(0, lastDash).trim();
      firstCheck = restAfterTitleSep.slice(lastDash + 3).trim();
    } else {
      title = restAfterTitleSep;
    }
  } else if (tail.startsWith("—")) {
    firstCheck = tail.slice(1).trim();
  }
  return {
    isGateFail: true,
    command,
    file,
    title,
    firstCheck,
    restAfterTitleSep,
    rawText: trimmed,
  };
}

function isKnownGateFinding(parsed, knownEntries, { failedGateFailures = null } = {}) {
  if (!parsed.file) return false;

  if (parsed.title) {
    const directMatch = findMatchingKnownEntry(parsed.file, parsed.title, knownEntries);
    if (directMatch) {
      const storedErr = storedPerTitleError(directMatch);
      if (storedErr && parsed.firstCheck && isKnownFailureErrorChanged(storedErr, parsed.firstCheck, directMatch.title)) {
        return false;
      }
      return true;
    }
    // Handle titles containing " — " when no separate firstCheck suffix was appended.
    if (parsed.restAfterTitleSep) {
      const fullMatch = findMatchingKnownEntry(parsed.file, parsed.restAfterTitleSep, knownEntries);
      if (fullMatch) return true;
      const matching = knownEntries.filter((e) => normalizeKnownFailurePath(e?.file) === parsed.file);
      for (const e of matching) {
        const t = typeof e?.title === "string" ? e.title.trim() : "";
        if (!t) continue;
        if (parsed.restAfterTitleSep === t) return true;
        if (parsed.restAfterTitleSep.startsWith(`${t} — `)) {
          const checkPart = parsed.restAfterTitleSep.slice(t.length + 3).trim();
          const storedErr = storedPerTitleError(e);
          if (storedErr && checkPart && isKnownFailureErrorChanged(storedErr, checkPart, t)) {
            return false;
          }
          return true;
        }
      }
    }
    return false;
  }

  // No title in the rendered finding string (e.g. multi-test file formatted as `file — firstCheck`).
  if (isKnownFailure(parsed.file, "", knownEntries)) return true;

  if (Array.isArray(failedGateFailures) && failedGateFailures.length) {
    const matchedFailures = failedGateFailures.filter(
      (f) => normalizeKnownFailurePath(f?.file) === parsed.file,
    );
    if (matchedFailures.length > 0 && matchedFailures.every((f) => isKnownFailureEntry(f, knownEntries))) {
      return true;
    }
  }

  if (parsed.firstCheck) {
    const matchingKnown = knownEntries.filter((e) => normalizeKnownFailurePath(e?.file) === parsed.file);
    const normParsed = normalizeErrorMessage(parsed.firstCheck);
    if (
      matchingKnown.length > 0 &&
      matchingKnown.some((e) => {
        const stored = String(e?.firstCheck || "").trim();
        if (!stored) return false;
        if (stored === parsed.firstCheck) return true;
        if (stored === "test failed" || (e.title && stored === String(e.title).trim())) return false;
        const normStored = normalizeErrorMessage(stored);
        return Boolean(normStored && normParsed && normStored === normParsed);
      })
    ) {
      return true;
    }
  }

  return false;
}

export function filterFailedGateByKnownList(failedGate, knownEntries) {
  if (!failedGate || typeof failedGate !== "object") {
    return { failedGate: null, droppedFailures: 0, droppedFindings: 0 };
  }
  if (!Array.isArray(knownEntries) || !knownEntries.length) {
    return { failedGate, droppedFailures: 0, droppedFindings: 0 };
  }

  const origFailures = Array.isArray(failedGate.failures) ? failedGate.failures : [];
  const nextFailures = [];
  let droppedFailures = 0;

  for (const f of origFailures) {
    const file = normalizeKnownFailurePath(f?.file);
    if (!file) {
      nextFailures.push(f);
      continue;
    }
    const titles = extractFailureTitles(f);
    if (!titles.length) {
      if (isKnownFailure(file, "", knownEntries)) {
        droppedFailures += 1;
      } else {
        nextFailures.push(f);
      }
      continue;
    }
    const keptTitles = titles.filter((t) => !isKnownFailure(file, t, knownEntries, { currentError: extractPerTitleError(f, t) }));
    if (keptTitles.length === 0) {
      droppedFailures += 1;
      continue;
    }
    if (keptTitles.length === titles.length) {
      nextFailures.push(f);
      continue;
    }
    droppedFailures += 1;
    const updated = { ...f, checks: keptTitles.length };
    if (Array.isArray(f.testTitles)) updated.testTitles = keptTitles;
    if (Array.isArray(f.titles)) updated.titles = keptTitles;
    if (typeof f.title === "string" && keptTitles.length === 1) updated.title = keptTitles[0];
    nextFailures.push(updated);
  }

  const origFindings = Array.isArray(failedGate.gateFindings) ? failedGate.gateFindings : [];
  const nextFindings = origFindings.filter(
    (gf) => !isKnownFailureFinding(gf, knownEntries, { failedGateFailures: origFailures }),
  );
  const droppedFindings = origFindings.length - nextFindings.length;

  if (droppedFailures === 0 && droppedFindings === 0) {
    return { failedGate, droppedFailures: 0, droppedFindings: 0 };
  }

  const failedCommands = Array.isArray(failedGate.failedCommands) ? failedGate.failedCommands : [];
  const hasNonTestFailed = failedCommands.some((cmd) => classifyGateCommandKind(cmd) !== "test");
  if (nextFailures.length === 0 && !hasNonTestFailed) {
    return { failedGate: null, droppedFailures, droppedFindings };
  }

  const nextFailedCommands = nextFailures.length > 0
    ? failedCommands
    : failedCommands.filter((cmd) => classifyGateCommandKind(cmd) !== "test");
  const nextRedGate = { failedCommands: nextFailedCommands, failures: nextFailures };
  const nextSignature = gateFailureSignature({ redGate: nextRedGate });

  return {
    failedGate: {
      ...failedGate,
      failures: nextFailures,
      failedCommands: nextFailedCommands,
      gateFindings: nextFindings,
      signature: nextSignature,
    },
    droppedFailures,
    droppedFindings,
  };
}

const FAILING_TEST_TEXT_RE = /\b(?:still\s+fail(?:s|ing|ed)?|fails|failing|failed\s+test(?:s)?|test(?:s)?\s+fail(?:s|ing|ed)?)\b/i;
const ERROR_CHANGED_TEXT_RE = /\b(?:error\s+changed|changed\s+(?:its\s+)?error|different\s+error|new\s+error)\b/i;
const SLASH_FILE_PATH_RE = /(?:^|[\s(`"'\[,;:])((?:\.\/)?(?:[A-Za-z0-9_@.+~\[\]()-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8})(?=$|[\s)`"'\].,;:!?#\u2014-])/g;
const BARE_FILE_NAME_RE = /(?:^|[\s(`"'\[,;:])([A-Za-z0-9_.-]+\.(?:test|spec)\.[A-Za-z0-9]{1,6}|[A-Za-z0-9_-]+\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|cs|php|swift|sql|json|ya?ml|md|sh))(?=$|[\s)`"'\].,;:!?#\u2014-])/g;
const NON_CODE_DOC_EXT_RE = /\.(?:md|mdx|txt|rst)$/i;
const SINGLE_FILE_REF_PART =
  "(?:\\./)?(?:[A-Za-z0-9_@.+~\\[\\]()-]+/)*[A-Za-z0-9_.-]+\\.[A-Za-z0-9]{1,8}(?:(?::L?\\d+(?::\\d+|[-–—]L?\\d+)?|#L?\\d+(?:[-–—]L?\\d+)?|\\s*\\((?:around\\s+)?(?:lines?\\s+\\d+|L\\d+)(?:\\s*[-–—]\\s*L?\\d+)?\\)))*";
const LEADING_LOCATION_RE = new RegExp(
  `^(${SINGLE_FILE_REF_PART}(?:(?:\\s*[;,]\\s*|\\s+and\\s+)${SINGLE_FILE_REF_PART})*)\\s*(?::\\s+|\\s+—\\s+)([\\s\\S]+)$`,
  "i",
);

function splitFindingLocationAndBody(finding) {
  if (finding && typeof finding === "object" && !Array.isArray(finding)) {
    const locParts = [finding.location, finding.file, finding.path]
      .filter((v) => typeof v === "string" && v.trim())
      .map((v) => v.trim());
    const bodyParts = [
      finding.problem,
      finding.issue,
      finding.message,
      finding.text,
      finding.finding,
      finding.correction,
      finding.fix,
      finding.required,
    ]
      .filter((v) => typeof v === "string" && v.trim())
      .map((v) => v.trim());
    const locationText = locParts.join("; ");
    const bodyText = bodyParts.join(" ");
    return {
      locationText,
      bodyText,
      fullText: [...locParts, ...bodyParts].join(" "),
    };
  }
  const raw = typeof finding === "string" ? finding.trim() : "";
  const stripped = raw
    .replace(/^(?:(?:[-*•]\s+|\d+\.\s+|F\d+:\s*)+)/i, "")
    .trim();
  const m = LEADING_LOCATION_RE.exec(stripped);
  if (m) {
    return { locationText: m[1].trim(), bodyText: m[2].trim(), fullText: raw };
  }
  return { locationText: "", bodyText: stripped, fullText: raw };
}

function extractFileListFromLocation(locationText) {
  if (typeof locationText !== "string" || !locationText.trim()) return [];
  const parts = locationText.split(/\s*[;,]\s*|\s+and\s+/i);
  const out = [];
  const seen = new Set();
  for (const part of parts) {
    const extracted = extractFilePathsFromFindingText(part);
    if (extracted.length) {
      for (const f of extracted) {
        if (f && !seen.has(f)) {
          seen.add(f);
          out.push(f);
        }
      }
      continue;
    }
    const norm = normalizeKnownFailurePath(part);
    if (norm && /\.[A-Za-z0-9]{1,8}$/.test(norm) && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function extractFilePathsFromFindingText(text) {
  if (typeof text !== "string" || !text.trim()) return [];
  // Remove URLs so hostnames/paths inside URLs are not mistaken for repo files.
  const withoutUrls = text.replace(/(?:https?|file):\/\/[^\s"'`,;)}\]]+/gi, " ");
  const found = [];
  const seen = new Set();

  let masked = withoutUrls;
  const slashMatches = [...withoutUrls.matchAll(SLASH_FILE_PATH_RE)];
  for (const m of slashMatches) {
    const raw = m[1];
    const norm = normalizeKnownFailurePath(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      found.push(norm);
    }
    if (raw) {
      masked = masked.replace(raw, " ".repeat(raw.length));
    }
  }

  for (const m of masked.matchAll(BARE_FILE_NAME_RE)) {
    const raw = m[1];
    const norm = normalizeKnownFailurePath(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      found.push(norm);
    }
  }
  return found;
}

export function isKnownFailureFinding(finding, knownEntries, opts = {}) {
  if (!Array.isArray(knownEntries) || !knownEntries.length) return false;
  const parsed = parseGateFindingText(finding);
  if (parsed.isGateFail) {
    return isKnownGateFinding(parsed, knownEntries, opts);
  }
  const { locationText, bodyText, fullText } = splitFindingLocationAndBody(finding);
  if (!fullText || !FAILING_TEST_TEXT_RE.test(fullText)) return false;
  if (ERROR_CHANGED_TEXT_RE.test(fullText)) return false;

  const knownFileSet = new Set();
  const knownBasenameSet = new Set();
  for (const entry of knownEntries) {
    const norm = normalizeKnownFailurePath(entry?.file);
    if (!norm) continue;
    knownFileSet.add(norm);
    const slashIdx = norm.lastIndexOf("/");
    knownBasenameSet.add(slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm);
  }
  if (!knownFileSet.size) return false;

  const isListed = (file) =>
    file.includes("/") ? knownFileSet.has(file) : (knownFileSet.has(file) || knownBasenameSet.has(file));

  const locationFiles = extractFileListFromLocation(locationText);
  const bodyFiles = extractFilePathsFromFindingText(bodyText);

  if (locationFiles.length > 0) {
    if (!locationFiles.every(isListed)) return false;
    // Conservative check on body: any non-listed code/test file mentioned in the body keeps the finding.
    // Non-code documentation paths (.md/.txt/.rst) cited inside a listed test's assertion description
    // (e.g. "account-access.docs.test.ts:1157: Still failing: it asserts that docs/adr/README.md ...")
    // do not block dropping the known test failure.
    const bodyNonListed = bodyFiles.filter((file) => !isListed(file) && !NON_CODE_DOC_EXT_RE.test(file));
    return bodyNonListed.length === 0;
  }

  if (!bodyFiles.length) return false;
  return bodyFiles.every(isListed);
}

export function filterKnownFailureFindings(findings, knownEntries) {
  if (!Array.isArray(findings) || !findings.length || !Array.isArray(knownEntries) || !knownEntries.length) {
    return { kept: Array.isArray(findings) ? [...findings] : [], dropped: [] };
  }
  const kept = [];
  const dropped = [];
  for (const finding of findings) {
    if (isKnownFailureFinding(finding, knownEntries)) {
      dropped.push(finding);
    } else {
      kept.push(finding);
    }
  }
  return { kept, dropped };
}

export function formatDroppedKnownFailureFindingsLog(count) {
  const n = Number(count);
  if (!Number.isFinite(n) || n <= 0) return "";
  return `[review] dropped ${n} finding(s) about known old failing tests`;
}

export function dropKnownFailureFindingsFromReviewResult(result, knownEntries, { flipFailToPass = true } = {}) {
  if (!result || typeof result !== "object" || !Array.isArray(knownEntries) || !knownEntries.length) {
    return { droppedCount: 0, dropped: [], kept: Array.isArray(result?.review?.findings) ? [...result.review.findings] : [] };
  }
  const reviewFindings = Array.isArray(result.review?.findings) ? result.review.findings : [];
  const { kept, dropped } = filterKnownFailureFindings(reviewFindings, knownEntries);
  if (dropped.length > 0 && result.review) {
    result.review.findings = kept;
    if (flipFailToPass && result.review.decision === "FAIL" && kept.length === 0) {
      result.review.decision = "PASS";
    }
  }
  if (Array.isArray(result.verdict?.findings)) {
    const vRes = filterKnownFailureFindings(result.verdict.findings, knownEntries);
    if (vRes.dropped.length > 0) {
      result.verdict.findings = vRes.kept;
      if (flipFailToPass && result.verdict.decision === "FAIL" && vRes.kept.length === 0) {
        result.verdict.decision = "PASS";
      }
    }
  }
  let rawDroppedCount = 0;
  if (Array.isArray(result.verdict?.rawFindings)) {
    const rawRes = filterKnownFailureFindings(result.verdict.rawFindings, knownEntries);
    if (rawRes.dropped.length > 0) {
      result.verdict.rawFindings = rawRes.kept;
      rawDroppedCount = rawRes.dropped.length;
    }
  }
  return {
    droppedCount: dropped.length || rawDroppedCount,
    dropped,
    kept,
  };
}

export function formatKnownFailuresForReviewBrief(stateOrEntries, { mission = null, maxEntries = KNOWN_FAILURES_BRIEF_MAX_ENTRIES } = {}) {
  let entries;
  if (Array.isArray(stateOrEntries)) {
    entries = stateOrEntries;
  } else if (stateOrEntries && typeof stateOrEntries === "object" && Array.isArray(stateOrEntries.entries)) {
    entries = stateOrEntries.entries;
  } else {
    const record = loadMissionKnownFailures(stateOrEntries, mission);
    entries = Array.isArray(record?.entries) ? record.entries : [];
  }
  const normalized = dedupeKnownFailureEntries(entries);
  if (!normalized.length) return "";
  const cap = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : KNOWN_FAILURES_BRIEF_MAX_ENTRIES;
  const shown = normalized.slice(0, cap);
  const extra = normalized.length - shown.length;
  const lines = [
    "Known old failing tests (recorded before this mission; not findings, never ask to fix them):",
    ...shown.map((e) => (e.title ? `- ${e.file} > ${e.title}` : `- ${e.file}`)),
  ];
  if (extra > 0) {
    lines.push(`(+${extra} more)`);
  }
  lines.push(KNOWN_FAILURES_REVIEW_RULE_LINE);
  return lines.join("\n");
}

const OPEN_FINDINGS_WRAPPER_LINE_RE = /^(?:Still-open findings from earlier review rounds\b|\(\.\.\.and \d+ more earlier open finding\(s\)\)$)/i;

export function pruneFeedbackTextByKnownFailures(text, knownEntries, opts = {}) {
  if (typeof text !== "string") return "";
  if (!text.trim() || !Array.isArray(knownEntries) || !knownEntries.length) return text;
  const lines = text.split(/\r?\n/);
  const kept = [];
  let droppedAny = false;
  for (const line of lines) {
    if (line.trim() && isKnownFailureFinding(line, knownEntries, opts)) {
      droppedAny = true;
      continue;
    }
    kept.push(line);
  }
  if (!droppedAny) return text;
  const nonEmpty = kept.filter((l) => l.trim());
  if (!nonEmpty.length || nonEmpty.every((l) => OPEN_FINDINGS_WRAPPER_LINE_RE.test(l.trim()))) {
    return "";
  }
  return kept.join("\n").trim();
}

export function filterReviewRoundsByKnownFailures(rounds, knownEntries, opts = {}) {
  if (!Array.isArray(rounds) || !rounds.length || !Array.isArray(knownEntries) || !knownEntries.length) {
    return { rounds: Array.isArray(rounds) ? rounds : [], changed: false, droppedCount: 0 };
  }
  let changed = false;
  let droppedCount = 0;
  const nextRounds = [];
  for (const round of rounds) {
    if (!round || typeof round !== "object") continue;
    const origFindings = Array.isArray(round.findings) ? round.findings : [];
    const nextFindings = origFindings.filter((f) => !isKnownFailureFinding(f, knownEntries, opts));
    const droppedHere = origFindings.length - nextFindings.length;
    if (droppedHere > 0) {
      changed = true;
      droppedCount += droppedHere;
    }
    const origPrev = Array.isArray(round.previous) ? round.previous : null;
    const nextPrev = origPrev
      ? origPrev.filter((p) => !isKnownFailureFinding(p?.finding, knownEntries, opts))
      : null;
    if (origPrev && nextPrev.length !== origPrev.length) {
      changed = true;
    }
    const origIdentities = Array.isArray(round.identities) ? round.identities : null;
    const nextIdentities = origIdentities
      ? origIdentities.filter((id) => !isKnownFailureFinding(id?.text, knownEntries, opts))
      : null;
    if (origIdentities && nextIdentities.length !== origIdentities.length) {
      changed = true;
    }
    if (nextFindings.length === 0) {
      if (origFindings.length > 0) changed = true;
      continue;
    }
    nextRounds.push({
      ...round,
      findings: nextFindings,
      ...(nextPrev ? { previous: nextPrev } : {}),
      ...(nextIdentities ? { identities: nextIdentities } : {}),
    });
  }
  return { rounds: nextRounds, changed, droppedCount };
}

function isVerificationGateTestOnlyLine(line) {
  const m = /^Verification gate failed:\s*(.+)$/i.exec(String(line || "").trim());
  if (!m) return false;
  return classifyGateCommandKind(m[1].trim()) === "test";
}

export function pruneKnownFailuresFromSavedState(state, key, { mission = null, missionDeltaFiles = null, failedGateKey = key, scopeKeys = null, seed = true } = {}) {
  if (!state || typeof state !== "object" || !key) {
    return { changed: false, seeded: false, droppedFailures: 0, droppedFindings: 0 };
  }
  const { seeded, record } = seed
    ? ensureMissionKnownFailures(state, { mission, missionDeltaFiles })
    : { seeded: false, record: loadMissionKnownFailures(state, mission) };
  const knownEntries = Array.isArray(record?.entries) ? record.entries : [];
  if (!knownEntries.length) {
    return { changed: seeded, seeded, droppedFailures: 0, droppedFindings: 0 };
  }

  let changed = seeded;
  const origFailedGate = failedGateKey ? state?.failedGate?.[failedGateKey] : null;
  const origFailedGateFailures = Array.isArray(origFailedGate?.failures) ? origFailedGate.failures : null;
  const matchOpts = { failedGateFailures: origFailedGateFailures };

  // 1. Prune failedGate[failedGateKey]
  let droppedFailures = 0;
  if (origFailedGate && typeof origFailedGate === "object") {
    const res = filterFailedGateByKnownList(origFailedGate, knownEntries);
    droppedFailures = res.droppedFailures;
    if (res.droppedFailures > 0 || res.droppedFindings > 0) {
      changed = true;
      if (res.failedGate === null) {
        delete state.failedGate[failedGateKey];
        if (!Object.keys(state.failedGate).length) delete state.failedGate;
      } else {
        state.failedGate[failedGateKey] = res.failedGate;
      }
    }
  }

  // 2. Prune reviewFeedback[key], reviewFindingTasks[key], and fixFindingBatches[key] in lockstep
  let droppedFindings = 0;
  const fbSlot = state?.reviewFeedback?.[key];
  if (fbSlot && Array.isArray(fbSlot.findings) && fbSlot.findings.length > 0) {
    const origFindings = fbSlot.findings;
    const keptIndexes = [];
    const keptFindings = [];
    for (let i = 0; i < origFindings.length; i += 1) {
      if (isKnownFailureFinding(origFindings[i], knownEntries, matchOpts)) {
        droppedFindings += 1;
      } else {
        keptIndexes.push(i);
        keptFindings.push(origFindings[i]);
      }
    }

    if (droppedFindings > 0) {
      changed = true;
      if (keptFindings.length === 0) {
        delete state.reviewFeedback[key];
        if (state.reviewFeedback[`${key}:gate`]) delete state.reviewFeedback[`${key}:gate`];
        if (!Object.keys(state.reviewFeedback).length) delete state.reviewFeedback;
        if (state.reviewFindingTasks?.[key]) {
          delete state.reviewFindingTasks[key];
          if (!Object.keys(state.reviewFindingTasks).length) delete state.reviewFindingTasks;
        }
        if (state.fixFindingBatches?.[key]) {
          delete state.fixFindingBatches[key];
          if (!Object.keys(state.fixFindingBatches).length) delete state.fixFindingBatches;
        }
      } else {
        fbSlot.findings = keptFindings;

        // Keep reviewFindingTasks[key] aligned with reviewFeedback[key]
        const taskSlot = state?.reviewFindingTasks?.[key];
        if (taskSlot && Array.isArray(taskSlot.entries) && taskSlot.entries.length === origFindings.length) {
          const nextEntries = keptIndexes.map((idx) => taskSlot.entries[idx]);
          taskSlot.entries = nextEntries;
          const remainingAffected = [...new Set(nextEntries.flatMap((e) => (Array.isArray(e?.taskIds) ? e.taskIds : [])))];
          taskSlot.affected = remainingAffected;
          if (Array.isArray(taskSlot.crossPhase)) {
            const activeCrossTaskIds = new Set(
              nextEntries
                .filter((e) => e?.source === "cross-phase")
                .flatMap((e) => (Array.isArray(e?.taskIds) ? e.taskIds : [])),
            );
            taskSlot.crossPhase = taskSlot.crossPhase.filter((r) => activeCrossTaskIds.has(r?.taskId));
          }
        }

        // Remap fixFindingBatches[key] remainingIndexes to the new indices
        const batchSlot = state?.fixFindingBatches?.[key];
        if (batchSlot && Array.isArray(batchSlot.remainingIndexes)) {
          const oldToNew = new Map(keptIndexes.map((oldIdx, newIdx) => [oldIdx, newIdx]));
          const nextRemaining = batchSlot.remainingIndexes
            .map((oldIdx) => oldToNew.get(oldIdx))
            .filter((idx) => idx !== undefined);
          if (nextRemaining.length === 0) {
            delete state.fixFindingBatches[key];
            if (!Object.keys(state.fixFindingBatches).length) delete state.fixFindingBatches;
          } else {
            batchSlot.total = keptFindings.length;
            batchSlot.remainingIndexes = nextRemaining;
          }
        }
      }
    }
  }

  // 2b. Prune any phase sub-keys in reviewFeedback (including `${key}:gate`)
  if (state.reviewFeedback && typeof state.reviewFeedback === "object") {
    const remainingMainFindings = Array.isArray(state.reviewFeedback[key]?.findings)
      ? state.reviewFeedback[key].findings
      : [];
    const hasRemainingGateFailure = Boolean(failedGateKey && state.failedGate?.[failedGateKey])
      || remainingMainFindings.some((f) => parseGateFindingText(f).isGateFail);
    const subKeyPrefix = `${key}:`;
    for (const fbKey of Object.keys(state.reviewFeedback)) {
      if (!fbKey.startsWith(subKeyPrefix)) continue;
      const subSlot = state.reviewFeedback[fbKey];
      if (!subSlot || !Array.isArray(subSlot.findings)) continue;
      const origSub = subSlot.findings;
      let nextSub = origSub.filter((f) => !isKnownFailureFinding(f, knownEntries, matchOpts));
      if (fbKey === `${key}:gate` && !hasRemainingGateFailure && nextSub.length > 0 && nextSub.every(isVerificationGateTestOnlyLine)) {
        nextSub = [];
      }
      if (nextSub.length !== origSub.length) {
        changed = true;
        droppedFindings += (origSub.length - nextSub.length);
        if (nextSub.length === 0) {
          delete state.reviewFeedback[fbKey];
        } else {
          subSlot.findings = nextSub;
        }
      }
    }
    if (state.reviewFeedback && !Object.keys(state.reviewFeedback).length) {
      delete state.reviewFeedback;
    }
  }

  // 3. Prune state.feedback (prompt-ready string)
  if (typeof state.feedback === "string" && state.feedback.trim()) {
    const prunedFeedback = pruneFeedbackTextByKnownFailures(state.feedback, knownEntries, matchOpts);
    if (prunedFeedback !== state.feedback) {
      changed = true;
      if (prunedFeedback.trim()) state.feedback = prunedFeedback;
      else delete state.feedback;
    }
  }

  // 4. Prune state.lastFailure (evidence entries / known-failure message)
  if (state.lastFailure && typeof state.lastFailure === "object") {
    let evDropped = false;
    if (Array.isArray(state.lastFailure.evidence) && state.lastFailure.evidence.length > 0) {
      const origEv = state.lastFailure.evidence;
      const keptEv = origEv.filter((entry) => {
        if (typeof entry === "string") return !isKnownFailureFinding(entry, knownEntries, matchOpts);
        if (entry && typeof entry === "object") {
          if (isKnownFailureFinding(entry, knownEntries, matchOpts)) return false;
          const text = entry.finding ?? entry.message ?? entry.text ?? "";
          if (text && isKnownFailureFinding(text, knownEntries, matchOpts)) return false;
        }
        return true;
      });
      if (keptEv.length !== origEv.length) {
        changed = true;
        evDropped = true;
        state.lastFailure.evidence = keptEv;
      }
    }
    if (typeof state.lastFailure.message === "string" && state.lastFailure.message.trim()) {
      const prunedMsg = pruneFeedbackTextByKnownFailures(state.lastFailure.message, knownEntries, matchOpts);
      if (prunedMsg !== state.lastFailure.message) {
        changed = true;
        if (prunedMsg.trim()) {
          state.lastFailure.message = prunedMsg;
        } else {
          delete state.lastFailure.message;
        }
      }
    }
    const remainingEv = Array.isArray(state.lastFailure.evidence) ? state.lastFailure.evidence : [];
    const remainingMsg = typeof state.lastFailure.message === "string" ? state.lastFailure.message.trim() : "";
    if (
      (evDropped && remainingEv.length === 0 && !remainingMsg) ||
      (evDropped && remainingEv.length === 0 && (state.lastFailure.class === "IMPLEMENTATION_REJECTED" || state.lastFailure.class === "VERIFICATION_REJECTED"))
    ) {
      delete state.lastFailure;
    }
  }

  // 5. Prune state.reviewOpenFindings[key]
  const openSlot = state?.reviewOpenFindings?.[key];
  if (Array.isArray(openSlot) && openSlot.length > 0) {
    const keptOpen = openSlot.filter(
      (entry) => !isKnownFailureFinding(entry?.raw || entry?.text, knownEntries, matchOpts)
        && !isKnownFailureFinding(entry?.text, knownEntries, matchOpts),
    );
    if (keptOpen.length !== openSlot.length) {
      changed = true;
      droppedFindings += (openSlot.length - keptOpen.length);
      if (keptOpen.length === 0) {
        delete state.reviewOpenFindings[key];
        if (!Object.keys(state.reviewOpenFindings).length) delete state.reviewOpenFindings;
      } else {
        state.reviewOpenFindings[key] = keptOpen;
      }
    }
  }

  // 6. Prune state.codeReviewHistory and state.verifierHistory for phase scope key(s)
  const resolvedScopeKeys = Array.isArray(scopeKeys) && scopeKeys.length ? scopeKeys : [key];
  for (const histKey of ["codeReviewHistory", "verifierHistory"]) {
    const slots = state?.[histKey];
    if (!slots || typeof slots !== "object" || Array.isArray(slots)) continue;
    for (const scopeKey of resolvedScopeKeys) {
      const rounds = slots[scopeKey];
      if (!Array.isArray(rounds) || !rounds.length) continue;
      const res = filterReviewRoundsByKnownFailures(rounds, knownEntries, matchOpts);
      if (res.changed) {
        changed = true;
        droppedFindings += res.droppedCount;
        if (res.rounds.length === 0) {
          delete slots[scopeKey];
        } else {
          slots[scopeKey] = res.rounds;
        }
      }
    }
    if (state[histKey] && !Object.keys(state[histKey]).length) {
      delete state[histKey];
    }
  }

  return { changed, seeded, droppedFailures, droppedFindings };
}

export function formatMissionKnownFailuresNotice(record) {
  const phaseNum = (Number.isInteger(record?.phaseIndex) ? record.phaseIndex : 0) + 1;
  const entries = Array.isArray(record?.entries) ? record.entries : [];
  const fileCount = new Set(entries.map((e) => normalizeKnownFailurePath(e?.file)).filter(Boolean)).size;
  return `Known old gate failures (recorded at phase ${phaseNum}): ${fileCount} file(s), ${entries.length} test(s) — never blocking; any other failure is new.`;
}

export function formatGateKnownFailuresLine(matchedCount, newCount) {
  return `[gate] known old failures: ${matchedCount} matched, ${newCount} new`;
}

export function formatGateFlakyLine(flakyFiles) {
  const list = Array.isArray(flakyFiles) ? flakyFiles.filter(Boolean) : [];
  if (!list.length) return "";
  return `[gate] flaky (passed alone): ${list.join(", ")}`;
}

export function formatGateKnownErrorChangedLine(file, title) {
  const f = normalizeKnownFailurePath(file);
  const t = typeof title === "string" ? title.trim() : "";
  return `[gate] known old failure changed its error → new: ${f}${t ? ` > ${t}` : ""}`;
}

export function collectGateTimeoutRerunFiles(gate) {
  const set = new Set();
  if (!gate || typeof gate !== "object") return set;
  const addAll = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const f of arr) {
      const norm = normalizeKnownFailurePath(f);
      if (norm) set.add(norm);
    }
  };
  addAll(gate.timeoutRerunFiles);
  addAll(gate.slowFiles);
  if (Array.isArray(gate.results)) {
    for (const r of gate.results) {
      if (!r || typeof r !== "object") continue;
      addAll(r.timeoutRerunFiles);
      addAll(r.slowFiles);
    }
  }
  return set;
}

function resolveFlakyRerunTemplate(gateCommand, configuredTimeoutRerun = null, templateResolver = null) {
  let template = typeof templateResolver === "function"
    ? templateResolver(gateCommand, configuredTimeoutRerun)
    : null;
  if (!template && typeof configuredTimeoutRerun === "string" && configuredTimeoutRerun.includes("{files}")) {
    template = configuredTimeoutRerun;
  }
  return template && template.includes("{files}") ? template : null;
}

export async function rerunUnknownFailuresForFlakyGuard({
  baselineSplit,
  gateCommand = null,
  timeoutRerunCommand = null,
  alreadyRerunFiles = null,
  maxFiles = FLAKY_RERUN_MAX_FILES,
  timeoutMs = FLAKY_RERUN_TIMEOUT_MS,
  runFile = null,
} = {}) {
  if (!baselineSplit || baselineSplit.outcome !== "ok" || !Array.isArray(baselineSplit.newFailures) || !baselineSplit.newFailures.length) {
    return { baselineSplit, flakyFiles: [], rerunFiles: [], skippedAlreadyRerun: [] };
  }
  if (typeof runFile !== "function") {
    return { baselineSplit, flakyFiles: [], rerunFiles: [], skippedAlreadyRerun: [] };
  }
  const { timeoutRerunTemplate, SAFE_FILE_PATH_RE } = await import("./gate-timeout-rerun.mjs");
  const template = resolveFlakyRerunTemplate(gateCommand, timeoutRerunCommand, timeoutRerunTemplate);
  if (!template) {
    return { baselineSplit, flakyFiles: [], rerunFiles: [], skippedAlreadyRerun: [] };
  }

  const alreadySet = new Set(
    (alreadyRerunFiles ? [...alreadyRerunFiles] : [])
      .map((f) => normalizeKnownFailurePath(f))
      .filter(Boolean),
  );
  const uniqueFiles = [];
  const seen = new Set();
  for (const f of baselineSplit.newFailures) {
    const norm = normalizeKnownFailurePath(f?.file);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      uniqueFiles.push(norm);
    }
  }

  const skippedAlreadyRerun = [];
  const candidates = [];
  for (const file of uniqueFiles) {
    if (alreadySet.has(file)) {
      skippedAlreadyRerun.push(file);
    } else if (SAFE_FILE_PATH_RE.test(file)) {
      candidates.push(file);
    }
  }

  const cap = Number.isInteger(maxFiles) && maxFiles > 0 ? maxFiles : FLAKY_RERUN_MAX_FILES;
  const toRerun = candidates.slice(0, cap);
  const flakyFiles = [];
  for (const file of toRerun) {
    const safePath = file.startsWith("-") ? `./${file}` : file;
    const command = template.replaceAll("{files}", `"${safePath}"`);
    let passed = false;
    try {
      const res = await runFile({ file, command, timeoutMs });
      passed = Boolean(res?.ok === true || res?.status === 0);
    } catch {
      passed = false;
    }
    if (passed) flakyFiles.push(file);
  }

  if (!flakyFiles.length) {
    return { baselineSplit, flakyFiles: [], rerunFiles: toRerun, skippedAlreadyRerun };
  }

  const flakySet = new Set(flakyFiles);
  const remainingNew = baselineSplit.newFailures.filter(
    (f) => !flakySet.has(normalizeKnownFailurePath(f?.file)),
  );
  const nextSplit = {
    ...baselineSplit,
    newFailures: remainingNew,
    flakyFiles: [...flakyFiles],
  };
  return { baselineSplit: nextSplit, flakyFiles, rerunFiles: toRerun, skippedAlreadyRerun };
}
