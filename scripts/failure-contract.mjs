import {normalizeFindings, renderFinding} from "./review-feedback.mjs";
import {PROVIDER_BALANCE_REASON} from "./idle-hang-watchdog.mjs";
import {parseTaskResultContract} from "./task-result-contract.mjs";

export const FAILURE_SCHEMA = "autopilot-failure.v1";

export const FAILURE_DOMAINS = Object.freeze([
  "planning", "implementation", "verification", "adapter", "infrastructure", "policy", "orchestrator", "model"
]);

export const FAILURE_CLASSES = Object.freeze([
  "CLI_UNAVAILABLE", "PROCESS_START_FAILED", "PROCESS_EXIT_NONZERO", "TIMEOUT",
  "PERMISSION_DENIED", "PATH_OUTSIDE_WORKSPACE", "PATH_UNSUPPORTED", "INVOCATION_MISMATCH",
  "STRUCTURED_OUTPUT_MISSING", "STRUCTURED_OUTPUT_INVALID",
  "READ_ONLY_VIOLATION", "GIT_MUTATION_BLOCKED", "GIT_COMMIT_DETECTED",
  "COMMAND_FAILED", "SERVER_UNAVAILABLE", "NETWORK_UNAVAILABLE", "RATE_LIMITED", "AUTH_REQUIRED", "ACCOUNT_ACCESS_REFUSED", "PROVIDER_ERROR", "IDLE_HANG", "IMPLEMENTATION_REJECTED",
  "VERIFICATION_REJECTED", "PLANNING_REJECTED", "READ_ONLY_CONTAINMENT_UNAVAILABLE",
  "INTERNAL_CONTRACT_ERROR"
]);

const permissionPattern = /permission(?:\s+was)?\s+(?:denied|rejected)|auto-?denied|not permitted|read-only file system/i;
const pathPattern = /UNC paths are not supported|no such file or directory|cannot find the path|invalid cwd/i;
const serverPattern = /ERR_CONNECTION_REFUSED|ECONNREFUSED|server unavailable/i;
const LOCAL_ADDRESS_PATTERN = /\b127\.0\.0\.1\b|\blocalhost\b|::1|\b0\.0\.0\.0\b/i;

export const PROVIDER_NETWORK_PATTERNS = Object.freeze([
  { name: "cant_reach_api_server", pattern: /Can't reach the API server/i },
  { name: "check_internet_or_dns", pattern: /check your internet or DNS/i },
  { name: "workspace_routing_discovery_failed", pattern: /workspace routing discovery failed/i },
  { name: "stream_disconnected_before_completion", pattern: /stream disconnected before completion/i },
]);

export const ERRNO_NETWORK_PATTERNS = Object.freeze([
  { name: "EAI_AGAIN", pattern: /\bEAI_AGAIN\b/i },
  { name: "ENOTFOUND", pattern: /\bENOTFOUND\b/i },
  { name: "ECONNREFUSED", pattern: /\bECONNREFUSED\b/i },
  { name: "ECONNRESET", pattern: /\bECONNRESET\b/i },
  { name: "ETIMEDOUT_CONNECT", pattern: /\bconnect\s+ETIMEDOUT\b|\bETIMEDOUT\b[^\n]{0,40}\bconnect\b/i },
  { name: "error_sending_request", pattern: /error sending request/i },
  { name: "network_is_unreachable", pattern: /network is unreachable/i },
]);

export const NETWORK_UNAVAILABLE_PATTERNS = Object.freeze([
  ...PROVIDER_NETWORK_PATTERNS,
  ...ERRNO_NETWORK_PATTERNS,
]);

function extractMatchLine(raw, index, fallback) {
  const lineStart = raw.lastIndexOf("\n", index) + 1;
  const lineEndIdx = raw.indexOf("\n", index);
  const line = (lineEndIdx === -1 ? raw.slice(lineStart) : raw.slice(lineStart, lineEndIdx)).trim();
  const snippet = line.length > 240 ? `${line.slice(0, 240).trimEnd()}…` : (line || fallback);
  return { line, snippet };
}

function matchPatternList(texts, patterns, { ignoreLocalLines = false } = {}) {
  for (const raw of texts) {
    if (typeof raw !== "string" || !raw) continue;
    for (const entry of patterns) {
      const m = raw.match(entry.pattern);
      if (!m) continue;
      const { line, snippet } = extractMatchLine(raw, m.index ?? 0, m[0]);
      if (ignoreLocalLines && LOCAL_ADDRESS_PATTERN.test(line)) continue;
      return { name: entry.name, match: m[0], snippet };
    }
  }
  return null;
}

export function matchNetworkUnavailable(input) {
  if (Array.isArray(input)) {
    return matchPatternList(input, PROVIDER_NETWORK_PATTERNS)
      || matchPatternList(input, ERRNO_NETWORK_PATTERNS, { ignoreLocalLines: true });
  }
  const providerTexts = [input?.stderr, input?.finalMessage, input?.output, input?.stdout];
  const errnoTexts = [input?.stderr, input?.finalMessage];
  return matchPatternList(providerTexts, PROVIDER_NETWORK_PATTERNS)
    || matchPatternList(errnoTexts, ERRNO_NETWORK_PATTERNS, { ignoreLocalLines: true });
}
// Backlog #6(b): the CLI's own model-not-found diagnostic (1.x
// ProviderModelNotFoundError, 2.x ModelUnavailableError / provider.no-route).
// A provider/model-side failure, so it takes the existing PROVIDER_ERROR
// path and the existing configured-fallback switch; it must never degrade to
// a generic PROCESS_EXIT_NONZERO that burns the adapter retry budget on a
// model the provider has already said does not exist.
const modelNotFoundPattern = /ProviderModelNotFoundError|ModelUnavailableError|Model not found|Model unavailable|provider\.no-route/i;
// Backlog #12(b): a provider credential rejection in the CLI's own stderr is
// the same terminal condition as a logged-out claude CLI (AUTH_REQUIRED), not
// a generic PROCESS_EXIT_NONZERO to retry. Covers OpenCode/DeepSeek's
// "Authentication Fails, Your api key ****xxxx is invalid", "Invalid API key",
// `invalid_api_key`, and an explicit "401 Unauthorized".
const providerAuthPattern = /Authentication Fails|api[\s_-]?key[^\n]{0,120}?(?:is\s+)?invalid|invalid[\s_-]api[\s_-]?key|\b401\b[^\n]{0,60}?Unauthorized|Unauthorized[^\n]{0,60}?\b401\b/i;
const agyAuthStderrPattern = /authentication required[^\n]{0,80}?Run 'agy' to log in|authentication failed or timed out/i;

// Mission 022 phase 2 (task 2.2): the Phase 2.1 non-terminal out-of-sandbox
// auto-reject warning observation. It is informational only — never a
// PERMISSION_DENIED classification input. The observer (adapter-drivers.mjs)
// emits it INSTEAD of permission_denied, and this classifier must keep that
// separation: the warning type appears in no structured-evidence branch
// below, and its engine stderr line never trips the permission text
// fallback (see the explicit guard at the stderr fallback).
export const AUTO_REJECT_WARNING_TYPE = "out_of_sandbox_auto_reject_warning";
// Mirrors AUTO_REJECT_STDERR_TEXT in scripts/adapter-drivers.mjs: the
// permission engine's auto-reject line on process stderr
// ("permission requested: external_directory (...); auto-rejecting"). It
// only incidentally contains the word "permission" — permissionPattern
// above does not match it today — but that is not load-bearing: the guard
// below skips the permission fallback whenever this line is present, so a
// future permissionPattern widening can never reclassify a warned run.
const autoRejectStderrPattern = /permission requested:\s*external_directory[\s\S]*?auto-rejecting/i;

export function unavailableVerdict() {
  return {status: "unavailable", decision: null, findings: []};
}

// Sentinel recognition is anchored to complete response records:
// - only lines matching ^\s*AUTOPILOT_REVIEW\s*[:=] are marker candidates,
//   so an occurrence inside prose or a JSON finding string never counts;
// - a record is valid only when its balanced JSON object consumes the
//   remainder of that line except for trailing whitespace;
// - exactly one valid record must sit on the final non-empty line.
const SENTINEL_LINE = /^\s*AUTOPILOT_REVIEW\s*[:=]/;

import { normalizePreviousStatuses, extractPreviousFromFallbackJson } from "./code-review-rounds.mjs";

export function parseReviewContract(output) {
  const text = typeof output === "string" ? output : `${output ?? ""}`;
  const records = sentinelRecords(text);
  if (records.length === 0) return invalidContract("STRUCTURED_OUTPUT_MISSING", "Review sentinel was not observed.");
  const valid = records.filter(record => record.complete);
  if (valid.length === 0) return invalidContract("STRUCTURED_OUTPUT_INVALID", "Review sentinel was not a well-formed JSON object.");
  // Several valid sentinels: when every complete sentinel parses to a valid
  // review object and all share the same "decision", the last valid one wins
  // (same as identical sentinels); conflicting decisions still fail.
  if (valid.length > 1) {
    const decisions = new Set();
    for (const candidate of valid) {
      let parsed;
      try {
        parsed = JSON.parse(candidate.json);
      } catch {
        return invalidContract("STRUCTURED_OUTPUT_INVALID", "Review sentinel was not valid JSON.");
      }
      if (!["PASS", "FAIL", "INCOMPLETE"].includes(parsed?.decision) || !Array.isArray(parsed?.findings)) {
        return invalidContract("STRUCTURED_OUTPUT_INVALID", "Review sentinel did not match the required schema.");
      }
      decisions.add(parsed.decision);
    }
    if (decisions.size > 1) {
      return invalidContract("STRUCTURED_OUTPUT_INVALID", "Multiple review sentinels were observed.");
    }
  }
  const lines = text.split(/\r?\n/);
  let lastNonEmpty = -1;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].trim() !== "") { lastNonEmpty = index; break; }
  }
  const record = valid[valid.length - 1];
  // Backlog #9: prose after the one valid sentinel is kept as notes. Anything
  // that looks like another sentinel or JSON verdict still fails.
  let trailingNotes = null;
  if (record.index !== lastNonEmpty) {
    const after = lines.slice(record.index + 1).filter(line => line.trim() !== "");
    if (records.some(other => other.index > record.index)
        || after.some(line => SENTINEL_LINE.test(line) || /^\s*[{\[]/.test(line) || /"decision"\s*:/.test(line))) {
      return invalidContract("STRUCTURED_OUTPUT_INVALID", "Review sentinel must appear on the final non-empty response line.");
    }
    trailingNotes = after.join("\n").trim();
  }
  try {
    const review = JSON.parse(record.json);
    if (!["PASS", "FAIL", "INCOMPLETE"].includes(review.decision) || !Array.isArray(review.findings)) {
      return invalidContract("STRUCTURED_OUTPUT_INVALID", "Review sentinel did not match the required schema.");
    }
    // Findings may be plain strings (the long-standing shape) or structured
    // {location, problem, correction} objects, which reviewers are now asked
    // to produce so a retried role is handed what to fix instead of having
    // to go searching for it. renderFinding() folds both into one line;
    // String() alone would have turned every structured finding into
    // "[object Object]" and silently destroyed the detail.
    //
    // Unclamped on purpose: the verdict is the faithful record of what the
    // reviewer returned, and findings double as a verbatim data channel
    // (the Playwright verifier returns its whole sandbox probe as one base64
    // finding). The length budget is applied where it actually matters —
    // persisting to state.json and re-injecting into a retry prompt — by
    // saveReviewFeedback()/normalizeFindings().
    //
    // Faithful in ARITY as well as content: unrenderable entries render to
    // "" but are NOT filtered out, because the count is load-bearing.
    // execution-plane-safety's operational proof requires findings.length
    // === 0, and dropping falsy entries let a malformed non-empty array
    // ([""], [null], [0], [{}]) read as empty and satisfy a predicate whose
    // whole job is to reject malformed reviewer output. Callers that want
    // the unusable entries gone get that from normalizeFindings().
    return {
      contract: trailingNotes ? {status: "valid", error: null, trailingNotes} : {status: "valid", error: null},
      verdict: {
        status: "available",
        decision: review.decision,
        findings: review.findings.map(f => renderFinding(f, {clamped: false})),
        // The verdict exactly as the reviewer returned it, alongside the
        // rendered one-line form every prompt/persistence consumer reads.
        // renderFinding() flattens an object to one line, so per-finding
        // fields that are NOT part of that rendering — currently the task tags
        // `["T1"]` a reviewer uses to say which task a finding is about —
        // exist only here. Anything that needs those fields must read this
        // array, never `findings`.
        rawFindings: review.findings,
        // Backlog #118 + s15 #4: optional per-previous-finding fixed/not_fixed
        // record (code-review rounds 2+). When the sentinel omits "previous",
        // accept a "previous" array from the last fenced/standalone JSON object
        // in the same final message before the sentinel line.
        previous: (() => {
          const fromSentinel = normalizePreviousStatuses(review.previous);
          if (fromSentinel.length > 0) return fromSentinel;
          return extractPreviousFromFallbackJson(lines.slice(0, record.index).join("\n"));
        })(),
        // Backlog #8: optional minor notes from a plan review. They never
        // fail the review; strings only, bounded like findings.
        notes: normalizeFindings(Array.isArray(review.notes) ? review.notes.filter(note => typeof note === "string") : []),
      },
      failure: null
    };
  } catch {
    return invalidContract("STRUCTURED_OUTPUT_INVALID", "Review sentinel was not valid JSON.");
  }
}

function invalidContract(failureClass, message) {
  const retryable = failureClass === "STRUCTURED_OUTPUT_MISSING" || failureClass === "STRUCTURED_OUTPUT_INVALID";
  return {
    contract: {status: "invalid", error: message},
    verdict: unavailableVerdict(),
    failure: failure(failureClass, "adapter", retryable, [{source: "relay", message}])
  };
}

function sentinelRecords(text) {
  const lines = String(text || "").split(/\r?\n/);
  const records = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!SENTINEL_LINE.test(line)) continue;
    const objectStart = line.indexOf("{");
    if (objectStart < 0) { records.push({index, complete: false, json: null}); continue; }
    const objectEnd = balancedObjectEnd(line, objectStart);
    if (objectEnd < 0) { records.push({index, complete: false, json: null}); continue; }
    const trailing = line.slice(objectEnd + 1);
    records.push({index, complete: /^\s*$/.test(trailing), json: line.slice(objectStart, objectEnd + 1)});
  }
  return records;
}

function balancedObjectEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}" && --depth === 0) return index;
  }
  return -1;
}

export function failure(failureClass, domain, retryable, evidence = []) {
  if (!FAILURE_CLASSES.includes(failureClass)) throw new Error(`Unknown failure class '${failureClass}'.`);
  if (!FAILURE_DOMAINS.includes(domain)) throw new Error(`Unknown failure domain '${domain}'.`);
  return {schema: FAILURE_SCHEMA, class: failureClass, domain, retryable: Boolean(retryable), evidence: Array.isArray(evidence) ? evidence : [evidence]};
}

// Backlog #4/#5: a write-role run that exits 0 but made no progress must never
// be accepted as COMPLETED. Pure; the relay (makeRelayResult) calls it only when
// no other failure was already classified.
//  #4 antigravity, zero input+output tokens, empty final message, tree unchanged:
//     RATE_LIMITED (non-retryable, like every other quota result) when any
//     stdout/stderr text carries a quota/rate-limit marker, otherwise
//     PROVIDER_ERROR (retryable, fallback trigger) - an empty response.
//  #5 antigravity implementer (write role, not a continuation session), tree unchanged, no touched files, and the final
//     message claims edits: IMPLEMENTATION_REJECTED (retryable). A message that
//     says nothing was needed ("already satisfied", "no changes needed") or an
//     empty/non-claiming message is the documented no-op path and is left alone.
const NO_PROGRESS_QUOTA_MARKER = /rate[_\s-]?limit|\b429\b|quota|RESOURCE_EXHAUSTED|too many requests|credits? exhausted/i;
const NO_OP_DISCLAIMER = /\bno (?:changes?|edits?|modifications?) (?:are |is )?(?:needed|required|necessary)|\bnothing (?:left )?to (?:change|do|update|edit)|\balready (?:satisfied|implemented|in place|complete[d]?|done|present|correct)\b/i;
const EDIT_CLAIM = /\b(?:updated|added|modified|fixed|created|implemented|changed|wrote|written|refactored|renamed|removed|replaced|edited|applied|rewrote)\b/i;
export function classifyNoProgressWriteRun({roleName, adapter, readOnly = false, usage = null, output = "", stdout = "", stderr = "", treeChanged, touchedFiles = [], sessionNumber = null, carriedForwardTasks = null} = {}) {
  if (treeChanged !== false || (Array.isArray(touchedFiles) && touchedFiles.length > 0)) return null;
  const message = String(output || "").trim();
  if (adapter === "antigravity" && usage && Number(usage.input || 0) + Number(usage.output || 0) === 0 && message === "") {
    const text = `${stdout || ""}\n${stderr || ""}`;
    if (NO_PROGRESS_QUOTA_MARKER.test(text)) {
      return failure("RATE_LIMITED", "infrastructure", false, [{source: "relay", type: "agy_empty_quota_result", message: "antigravity returned no tokens and an empty message with a quota/rate-limit marker"}]);
    }
    return failure("PROVIDER_ERROR", "infrastructure", true, [{source: "relay", type: "agy_empty_no_progress", message: "antigravity returned zero tokens, an empty final message and no tree change"}]);
  }
  // Only antigravity showed fake completions; a continuation session (sessionNumber > 1
  // or carried-forward tasks) legitimately ends with no tree change.
  const isContinuation = (Number(sessionNumber) > 1) || (Array.isArray(carriedForwardTasks) && carriedForwardTasks.length > 0);
  if (adapter === "antigravity" && !isContinuation && roleName === "implementer" && !readOnly && message !== "" && EDIT_CLAIM.test(message) && !NO_OP_DISCLAIMER.test(message)) {
    return failure("IMPLEMENTATION_REJECTED", "implementation", true, [{source: "relay", type: "claimed_edits_without_tree_change", message: "implementer reported edits but the tree is unchanged and no files were touched"}]);
  }
  return null;
}

// Mission 001 runs 27-28, live: a genuinely SUCCESSFUL Implementer (exit 0)
// was misclassified PERMISSION_DENIED because its own investigation of a
// read-only sandbox naturally produced the text "read-only file system";
// separately, a genuine Anthropic rate-limit rejection was misclassified
// PATH_UNSUPPORTED because an unrelated, already-recovered tool result
// elsewhere in the same transcript said "No such file or directory". Both
// were non-retryable, so a single transient rate limit escalated the whole
// mission on its first occurrence instead of getting the retry a 2-attempt
// budget was supposed to allow.
//
// Root cause: raw model prose, file contents, successful tool output, and
// complete stdout transcripts were treated as authoritative evidence. They
// never are — only these are:
//   - an explicit policy violation (computed independently, from Git state);
//   - the child process's own start/timeout signal;
//   - a TRUSTED structured terminal event from the adapter's own protocol
//     (a rate-limit rejection, a genuinely-failed tool call's denial status);
//   - a NONZERO exit's own stderr text (launcher/runtime-level errors only:
//     bad cwd, missing paths, connection failures). Stdout is never scanned,
//     for any adapter, under any circumstance: it is the model's own output
//     channel — assistant prose, file contents, and genuinely successful
//     tool results all live there indistinguishably from failure text.
//     Tool exploration output (e.g. a recovered `cat missing`) likewise lives
//     in stdout JSON events, never in process stderr, so stderr-only scanning
//     cannot mistake exploration for a terminal error. Structured terminal
//     events above take precedence over stderr text, so a genuine
//     rate-limit/denial verdict always wins over incidental stderr text.
//     `driverless` is retained for call compatibility but no longer gates the
//     fallback: process-level stderr is equally (un)trustworthy regardless of
//     driver presence.
// Stdout is never scanned, for any adapter, under any circumstance: it is
// the model's own output channel — assistant prose, file contents, and
// genuinely successful tool results all live there indistinguishably from
// failure text.
function hasValidSentinelInText(text) {
  if (typeof text !== "string" || !text) return false;
  if (text.includes("AUTOPILOT_REVIEW") && parseReviewContract(text).contract.status === "valid") return true;
  if (text.includes("AUTOPILOT_TASK_RESULT") && parseTaskResultContract(text).ok) return true;
  return false;
}

function extractTextCandidatesFromStream(stdout) {
  if (typeof stdout !== "string" || !stdout) return [];
  if (!stdout.includes("AUTOPILOT_REVIEW") && !stdout.includes("AUTOPILOT_TASK_RESULT")) return [];
  const texts = [stdout];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const ev = JSON.parse(trimmed);
      if (!ev || typeof ev !== "object") continue;
      if (ev.type === "agent_message" && typeof ev.text === "string") texts.push(ev.text);
      if (ev.item?.type === "agent_message" && typeof ev.item.text === "string") texts.push(ev.item.text);
      if (ev.type === "text" && typeof ev.part?.text === "string") texts.push(ev.part.text);
      if (ev.type === "result" && typeof ev.result === "string") texts.push(ev.result);
      if (typeof ev.result?.response === "string") texts.push(ev.result.response);
      if (typeof ev.response === "string") texts.push(ev.response);
      if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
        for (const block of ev.message.content) {
          if (block?.type === "text" && typeof block.text === "string") texts.push(block.text);
        }
      }
    } catch {}
  }
  return texts;
}

const CLAUDE_SUBSCRIPTION_REFUSAL_TEXT = /claude code can't use your claude subscription|plan has ended|payment is past due|claude\.ai\/settings\/billing/i;

// Extract structured account/subscription access refusal metadata ONLY from a
// CLI's own terminal error event (`type:"result"` with `is_error:true` or
// `terminal_reason:"api_error"`) or synthetic API error assistant message
// (`type:"assistant"` with `is_api_error_message:true`). Never matches ordinary
// assistant prose.
export function extractStructuredAccountRefusal(event) {
  if (!event || typeof event !== "object") return null;
  const isResultError = event.type === "result" && (event.is_error === true || event.terminal_reason === "api_error");
  const isSyntheticApiError = event.type === "assistant" && event.is_api_error_message === true;
  if (!isResultError && !isSyntheticApiError) return null;

  const status = event.api_error_status == null ? null : Number(event.api_error_status);
  const code = typeof event.api_error_code === "string" && event.api_error_code ? event.api_error_code : null;
  const err = typeof event.error === "string" && event.error ? event.error : null;
  const errType = typeof event.api_error_type === "string" && event.api_error_type ? event.api_error_type : null;
  const terminalReason = typeof event.terminal_reason === "string" && event.terminal_reason ? event.terminal_reason : null;
  const origin = typeof event.api_error_origin === "string" && event.api_error_origin ? event.api_error_origin : null;

  let text = "";
  if (typeof event.result === "string") text = event.result;
  else if (Array.isArray(event.message?.content)) {
    text = event.message.content
      .filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }

  const structuredOrgRefusal =
    code === "oauth_not_allowed_for_organization" ||
    err === "oauth_org_not_allowed" ||
    (status === 403 && errType === "permission_error");

  const textFallbackMatch =
    !structuredOrgRefusal &&
    ((event.type === "result" && event.is_error === true) || isSyntheticApiError) &&
    CLAUDE_SUBSCRIPTION_REFUSAL_TEXT.test(text);

  if (!structuredOrgRefusal && !textFallbackMatch) return null;

  return {
    adapter: "claude",
    reason: code || err || (status === 403 ? "api_error_status_403" : "subscription_access_refused"),
    is_error: event.is_error === true,
    terminal_reason: terminalReason,
    api_error_status: Number.isFinite(status) ? status : null,
    api_error_code: code,
    api_error_type: errType,
    api_error_origin: origin,
    error: err,
    is_api_error_message: event.is_api_error_message === true,
    textFallback: textFallbackMatch,
    message: text.slice(0, 300),
  };
}

function extractAccountRefusalsFromStdout(stdout) {
  if (typeof stdout !== "string" || !stdout) return [];
  const refusals = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const ev = JSON.parse(trimmed);
      const parsed = extractStructuredAccountRefusal(ev);
      if (parsed) refusals.push({type: "account_access_refused", source: "cli_event", ...parsed, event: ev});
    } catch {}
  }
  return refusals;
}

function observationHasValidSentinel(observation) {
  if (observation?.hasValidSentinel === true) return true;
  if (hasValidSentinelInText(observation?.output)) return true;
  for (const text of extractTextCandidatesFromStream(observation?.stdout)) {
    if (hasValidSentinelInText(text)) return true;
  }
  return false;
}

export function classifyObservedFailure(observation) {
  const evidence = observation?.evidence || [];
  const eventTypes = new Set(evidence.map(item => item?.type));
  const validSentinel = observationHasValidSentinel(observation);
  // 1. Policy violation — always first; independent of process outcome.
  if (observation?.policyViolation) return policyFailure(observation.policyViolation, evidence);
  // 2. Process start failure.
  if (observation?.startError) return failure("PROCESS_START_FAILED", "adapter", true, evidence);
  // 3. Timeout.
  if (observation?.timedOut) return failure("TIMEOUT", "infrastructure", true, evidence);
  // 4. Structured terminal rate limit — a CLI-protocol status field, not
  // text scraped from prose, so it is authoritative regardless of exit code.
  if (eventTypes.has("rate_limited")) return failure("RATE_LIMITED", "infrastructure", false, evidence);
  // 4a. Account/subscription access refusal (e.g. Claude HTTP 403
  // oauth_not_allowed_for_organization / oauth_org_not_allowed). Distinct
  // from AUTH_REQUIRED (401 login) and RATE_LIMITED (429 quota): non-retryable,
  // switches directly to another adapter or returns escalation_model to normal.
  const structuredAccountRefusal = evidence.some((item) => item?.type === "account_access_refused" && (!item.textFallback || !validSentinel));
  if (structuredAccountRefusal) return failure("ACCOUNT_ACCESS_REFUSED", "adapter", false, evidence);
  if (!eventTypes.has("account_access_refused")) {
    const stdoutRefusals = extractAccountRefusalsFromStdout(observation?.stdout).filter((item) => !item.textFallback || !validSentinel);
    if (stdoutRefusals.length > 0) {
      return failure("ACCOUNT_ACCESS_REFUSED", "adapter", false, [...evidence, ...stdoutRefusals]);
    }
  }
  // 4b. The CLI itself is logged out (claude 401 / revoked or expired OAuth).
  // Non-retryable and adapter-domain: retrying the same CLI cannot restore
  // credentials. Placed beside RATE_LIMITED, before every generic adapter
  // error, so it can never degrade to a retryable PROCESS_EXIT_NONZERO.
  if (eventTypes.has("auth_required")) return failure("AUTH_REQUIRED", "adapter", false, evidence);
  // 4b. OpenCode 2.x without --standalone cannot resolve the config-defined
  // agent ("Agent not found: ..."). That is an invocation/config failure, not
  // a provider limit and not an idle hang: name it explicitly and do not
  // retry the same invocation.
  if (eventTypes.has("agent_not_found")) return failure("INVOCATION_MISMATCH", "adapter", false, evidence);
  // Invalid model reference (OpenCode, bare id) or Antigravity model/effort
  // conflict ("invalid model selection ... conflicts with --effort=medium").
  if (eventTypes.has("invalid_model")) return failure("INVOCATION_MISMATCH", "adapter", false, evidence);
  // 4c. Backlog #106: structured provider-side error (opencode UnknownError,
  // and 2.x provider.no-route / "Model unavailable"). Retryable (one
  // same-model retry may be spent) but also a role-fallback trigger like
  // RATE_LIMITED, so a configured fallback is tried first.
  if (eventTypes.has("provider_error")) return failure("PROVIDER_ERROR", "infrastructure", true, evidence);
  // 5. Structured failed permission/path/server evidence — trusted because
  // it comes from the adapter's own canonicalized tool-call outcome
  // (permissionDenied() in adapter-drivers.mjs only fires on a genuinely
  // failed/denied item, never on a successful one), not from scanning text.
  // Backlog #5: if the stream already produced a valid review or task-result
  // sentinel anywhere, a permission_denied observation must never turn the
  // run into a PERMISSION_DENIED failure — the verdict/result stands.
  if (eventTypes.has("path_outside_workspace") && !eventTypes.has("permission_denied") && !validSentinel) return failure("PATH_OUTSIDE_WORKSPACE", "model", true, evidence);
  if (eventTypes.has("permission_denied") && !validSentinel) return failure("PERMISSION_DENIED", "adapter", false, evidence);
  if (eventTypes.has("path_unsupported")) return failure("PATH_UNSUPPORTED", "infrastructure", false, evidence);
  if (eventTypes.has("server_unavailable")) return failure("SERVER_UNAVAILABLE", "infrastructure", true, evidence);
  // Text fallback: only a NONZERO exit's own stderr — never stdout, for any
  // adapter (see docblock above for why stderr is safe and stdout is not).
  // `driverless` defaults true so existing direct unit-level calls (which
  // never model an adapter driver at all) keep their historical behavior;
  // the real relay call site always passes it explicitly, but it no longer
  // gates: a registered adapter's nonzero-exit stderr is scanned exactly
  // like a driverless one's. Without this, genuine launcher-level path /
  // server errors from registered adapters (bad cwd, refused connection)
  // degrade to generic PROCESS_EXIT_NONZERO, since no adapter currently
  // emits path_unsupported/server_unavailable structured events.
  const isFailedRun = observation?.status !== "completed" && ((observation?.exitCode !== undefined && observation?.exitCode !== 0) || observation?.status === "failed");
  if (observation?.exitCode !== 0) {
    const stderrText = String(observation?.stderr || "");
    // Phase 2.1 warning guard: an auto-rejected out-of-sandbox request is
    // non-terminal (the run continued), so its engine stderr line must never
    // classify PERMISSION_DENIED. Genuine permission_denied evidence above
    // is untouched — only this text-fallback branch is skipped.
    const isAutoRejectStderr = autoRejectStderrPattern.test(stderrText);
    const invalidModelPattern = /invalid model selection/i;
    if (invalidModelPattern.test(stderrText)) return textFallbackFailure("INVOCATION_MISMATCH", "adapter", false, evidence, "invalid_model", stderrText);
    if (!isAutoRejectStderr && !validSentinel && permissionPattern.test(stderrText)) return textFallbackFailure("PERMISSION_DENIED", "adapter", false, evidence, "permission", stderrText);
    if (pathPattern.test(stderrText)) return textFallbackFailure("PATH_UNSUPPORTED", "infrastructure", false, evidence, "path", stderrText);
    if (isFailedRun) {
      const netMatch = matchNetworkUnavailable(observation);
      if (netMatch) {
        return textFallbackFailure("NETWORK_UNAVAILABLE", "infrastructure", false, evidence, netMatch.name, netMatch.snippet, {
          type: "network_unavailable",
          reason: netMatch.name,
          match: netMatch.match,
        });
      }
    }
    if (serverPattern.test(stderrText)) return textFallbackFailure("SERVER_UNAVAILABLE", "infrastructure", true, evidence, "server", stderrText);
    // Backlog #12(b): rate-limit text keeps precedence over auth text — a
    // free-quota rejection must never be mistaken for a bad key. This is also
    // what reclassifySilentOpenCodeFailure() would have produced for opencode,
    // named here so the classifier itself keeps the more specific cause.
    // Backlog #15: balance/credit exhaustion is still RATE_LIMITED, but the
    // reason lets the escalation/operator text say "top up or switch model"
    // instead of "wait for the limit to lift". The dedicated balance check
    // runs first because 2.x wraps it in `QuotaExceeded`.
    if (OPENCODE_BALANCE_TEXT.test(stderrText)) {
      return textFallbackFailure("RATE_LIMITED", "infrastructure", false, evidence, "provider_balance", stderrText, {reason: PROVIDER_BALANCE_REASON});
    }
    if (OPENCODE_LIMIT_TEXT.test(stderrText)) return textFallbackFailure("RATE_LIMITED", "infrastructure", false, evidence, "rate_limit", stderrText);
    // Backlog #12(b): the CLI's own provider-credential rejection. Terminal
    // for that CLI (no same-adapter retry can fix a bad key), with the adapter
    // on the evidence so the escalation can name the right fix command.
    const agyAuthMatch = stderrText.match(agyAuthStderrPattern);
    if (agyAuthMatch) {
      return textFallbackFailure("AUTH_REQUIRED", "adapter", false, evidence, "auth", stderrText, {
        type: "auth_required",
        adapter: observation?.adapter || "antigravity",
        reason: agyAuthMatch[0],
      });
    }
    if (providerAuthPattern.test(stderrText)) {
      return textFallbackFailure("AUTH_REQUIRED", "adapter", false, evidence, "auth", stderrText, {
        type: "auth_required",
        adapter: observation?.adapter || null,
        reason: "provider_key_invalid",
      });
    }
    // Checked after the path/server patterns so their more specific causes
    // keep precedence; a model-not-found line is a provider error either way.
    if (modelNotFoundPattern.test(stderrText)) return textFallbackFailure("PROVIDER_ERROR", "infrastructure", true, evidence, "model_not_found", stderrText);
  }
  if (isFailedRun) {
    const netMatch = matchNetworkUnavailable(observation);
    if (netMatch) {
      return textFallbackFailure("NETWORK_UNAVAILABLE", "infrastructure", false, evidence, netMatch.name, netMatch.snippet, {
        type: "network_unavailable",
        reason: netMatch.name,
        match: netMatch.match,
      });
    }
  }
  // 6. Clean exit, nothing above matched => no observed process failure.
  // (A genuine content-level failure — a reviewer FAIL verdict, a missing
  // sentinel — is layered on separately via verdictFailure()/
  // reviewContract.failure; it never depends on this function at all.)
  if (observation?.exitCode === 0) return null;
  // 7. Otherwise: the process exited nonzero for a reason nothing above
  // could name specifically.
  return failure("PROCESS_EXIT_NONZERO", "adapter", true, evidence);
}

// Backlog #42: opencode sometimes ends with a nonzero exit and no terminal
// event at all — its own log carries the provider's 429/quota rejection, or
// the session dies before printing an answer. A real crash still writes an
// error line (which stays PROCESS_EXIT_NONZERO); only silence or explicit
// limit text is reclassified, so the normal fallback path runs instead of
// burning the adapter retry budget and stopping.
const OPENCODE_BALANCE_TEXT = /insufficient[\s_-]?balance|insufficient[_\s-]?account funds|insufficient[_\s-]?credits?|credit balance is too low|payment required|(?:status(?:_?code)?|http(?:\/[0-9.]+)?)[=:"'\s-]*402\b/i;
const OPENCODE_LIMIT_TEXT = /(?:\b429\b|rate[_\s-]?limit|too many requests|insufficient[_\s-]?(?:quota|funds)|quota[_\s-]?(?:exceeded|exhausted)|free usage limit reached|usage limit reached|subscribe to [^\n]{0,80}to keep going)/i;
export function reclassifySilentOpenCodeFailure(observed, { adapter, output, stderr } = {}) {
  if (!observed || observed.class !== "PROCESS_EXIT_NONZERO" || adapter !== "opencode") return observed;
  const answer = String(output || "").trim();
  const err = String(stderr || "");
  // Only the child's stderr (its own diagnostic channel), never the
  // assistant's answer: prose in the answer is not a provider verdict.
  const limitText = OPENCODE_LIMIT_TEXT.test(err);
  if (answer && !limitText) return observed;
  const message = limitText
    ? "opencode exited nonzero after reporting a provider rate/quota limit"
    : "opencode exited nonzero with no answer or output";
  return failure("RATE_LIMITED", "infrastructure", false, [
    ...(Array.isArray(observed.evidence) ? observed.evidence : []),
    { source: "opencode_silent_provider_limit", adapter, noOutput: answer.length === 0, limitText, message },
  ]);
}

function policyFailure(policyViolation, evidence) {
  const classes = {
    git_commit_detected: "GIT_COMMIT_DETECTED",
    git_mutation_blocked: "GIT_MUTATION_BLOCKED",
    read_only_violation: "READ_ONLY_VIOLATION"
  };
  return failure(classes[policyViolation] || "INTERNAL_CONTRACT_ERROR", "policy", false, evidence);
}

// Explicit source tag on the evidence entry a stderr-text-fallback failure
// carries — selectAttemptFailure() below uses it to distrust exactly this
// kind of evidence (and only this kind) when it is attached to an otherwise
// genuinely completed result.
const TEXT_FALLBACK_SOURCE = "stderr_text_fallback";
const TEXT_FALLBACK_MAX_CHARS = 500;
function textFallbackFailure(failureClass, domain, retryable, evidence, pattern, text, extra = null) {
  // Bounded: the raw stderr snippet is diagnostic context, not evidence to
  // persist verbatim — a full transcript must never accumulate in state.json
  // across retries.
  const raw = String(text ?? "");
  const snippet = raw.length > TEXT_FALLBACK_MAX_CHARS ? `${raw.slice(0, TEXT_FALLBACK_MAX_CHARS).trimEnd()}…` : raw;
  return failure(failureClass, domain, retryable, [
    ...evidence,
    {source: TEXT_FALLBACK_SOURCE, pattern, text: snippet, ...(extra && typeof extra === "object" ? extra : {})},
  ]);
}

export function verdictFailure(roleName, verdict) {
  if (verdict?.status !== "available" || verdict.decision !== "FAIL") return null;
  if (roleName === "verifier") return failure("VERIFICATION_REJECTED", "verification", true, verdict.findings);
  if (roleName === "plan_reviewer") return failure("PLANNING_REJECTED", "planning", true, verdict.findings);
  return failure("IMPLEMENTATION_REJECTED", "implementation", true, verdict.findings);
}

// Evidence types that constitute a trusted structured failure signal from
// an adapter's own protocol. Informational observations (file_read_*,
// command_attempted, write_attempted, …) are never failure evidence: a
// failure carrying ONLY those on a completed, policy-clean result is stale
// noise (the persisted Run-27 shape) and must not outrank a genuine
// sibling failure. The Phase 2.1 out_of_sandbox_auto_reject_warning
// (AUTO_REJECT_WARNING_TYPE) is informational in the same sense —
// deliberately absent here — so a warning-only observation set on a clean
// exit classifies to null below and the relay mapping falls through to the
// missing-sentinel STRUCTURED_OUTPUT_MISSING path.
const TRUSTED_FAILURE_EVENT_TYPES = new Set(["rate_limited", "account_access_refused", "auth_required", "agent_not_found", "invalid_model", "provider_error", "permission_denied", "path_unsupported", "server_unavailable"]);
// Reviewer FAIL verdicts live in the failure class (their findings are plain
// strings, not typed events), so they are exempt from the evidence check.
const VERDICT_FAILURE_CLASSES = new Set(["IMPLEMENTATION_REJECTED", "VERIFICATION_REJECTED", "PLANNING_REJECTED"]);

export function selectAttemptFailure({results = [], gate = null}) {
  const candidates = results
    .map(result => {
      const f = result?.failure;
      if (!f) return null;
      // Defense in depth for Run 27's exact shape: a result whose CLI
      // process genuinely completed with no policy violation cannot
      // legitimately carry a failure sourced from the stderr text
      // fallback — that fallback only ever fires on a NONZERO exit (see
      // classifyObservedFailure), so a "completed" result reaching here
      // with one attached means something else stapled stale evidence onto
      // an otherwise successful outcome. Only that specific, tagged source
      // is distrusted: a genuinely TRUSTED structured failure (a real
      // permission_denied/rate_limited event) is preserved even at exit 0,
      // and policy violations and reviewer FAIL verdicts never carry this
      // tag at all, so they are never touched by this check.
      const isStaleTextFallback = Array.isArray(f.evidence) && f.evidence.some(e => e?.source === "stderr_text_fallback");
      if (isStaleTextFallback && result?.status === "completed" && !result?.policy?.violation) return null;
      // Legacy Run-27 shape: failures persisted before structured-failure
      // gating (e.g. PERMISSION_DENIED evidenced only by file_read_*
      // observations) carry no trusted failure evidence at all, yet sit on
      // genuinely completed, policy-clean results. On a replay alongside a
      // reclassified sibling (e.g. Run 28 as retryable RATE_LIMITED), the
      // stale adapter-domain failure would otherwise still win by domain
      // priority and escalate the mission. Drop any failure on a completed,
      // policy-clean result unless it carries trusted structured failure
      // evidence or is a reviewer FAIL verdict (which lives in the failure
      // class, since verdict findings are plain strings, not typed events).
      if (result?.status === "completed" && !(result?.policy?.violation || result?.policyViolation)) {
        if (!VERDICT_FAILURE_CLASSES.has(f?.class)) {
          const ev = Array.isArray(f.evidence) ? f.evidence : [];
          const hasTrustedFailureEvidence = ev.some(e => e && typeof e === "object" && TRUSTED_FAILURE_EVENT_TYPES.has(e?.type));
          if (!hasTrustedFailureEvidence) return null;
        }
      }
      return f;
    })
    .filter(Boolean);
  if (gate && !gate.ok) candidates.push(failure("COMMAND_FAILED", "verification", true, [{source: "trusted_gate", command: gate.command || null}]));
  const priority = ["policy", "adapter", "infrastructure", "orchestrator", "verification", "implementation", "planning"];
  return priority.map(domain => candidates.find(candidate => candidate.domain === domain)).find(Boolean) || null;
}

// Mission 025 task 1.2 (backlog #28): normalized PASS-refusal predicate for
// linked verify/tool results. A PASS verdict must be refused when any linked
// result did not exit cleanly: status is not 0 (including null — a killed or
// never-started process has no exit code) or a signal/timedOut is present.
// Reason classification: exit 124 (the `timeout(1)` kill code), a timedOut
// flag, or any signal classifies as the "timed-out" reason; any other
// non-zero exit classifies as the "failed" reason. Both status and exitCode
// are read (guarded-command records use status; the mission-023 fixture
// carries both) with no field winning over another: the record is clean only
// when every exit field present is 0.
//
// shouldRefusePassForLinkedResults() returns null when every record is clean
// (PASS may stand) or the first refusal {refuse: true, reason, index,
// command, status, exitCode, signal, timedOut} when PASS must be refused.
export const LINKED_RESULT_TIMEOUT_EXIT = 124;
export const LINKED_REFUSAL_TIMED_OUT = "timed-out";
export const LINKED_REFUSAL_FAILED = "failed";

export function classifyLinkedResult(record) {
  const hasStatus = record?.status !== undefined;
  const hasExitCode = record?.exitCode !== undefined;
  const status = hasStatus ? record.status : null;
  const exitCode = hasExitCode ? record.exitCode : null;
  const signal = record?.signal ?? null;
  const timedOut = record?.timedOut === true;
  // Clean only when every exit field present is 0, with no kill signal and
  // no timeout. Any present non-zero (including 124), any present null
  // (killed/never-started), a missing exit pair, a signal, or timedOut —
  // refuses PASS. No field wins over another: conflicting records such as
  // {status: 0, exitCode: 124} refuse because not every present field is 0.
  const present = [];
  if (hasStatus) present.push(status);
  if (hasExitCode) present.push(exitCode);
  const allZero = present.length > 0 && present.every(code => code === 0);
  if (allZero && signal == null && !timedOut) return null;
  const isTimeout = timedOut || signal != null || present.includes(LINKED_RESULT_TIMEOUT_EXIT);
  return {
    reason: isTimeout ? LINKED_REFUSAL_TIMED_OUT : LINKED_REFUSAL_FAILED,
    status: status ?? null,
    exitCode: exitCode ?? null,
    signal,
    timedOut,
  };
}

export function shouldRefusePassForLinkedResults(linkedResults) {
  if (!Array.isArray(linkedResults) || linkedResults.length === 0) return null;
  for (let index = 0; index < linkedResults.length; index += 1) {
    const refusal = classifyLinkedResult(linkedResults[index]);
    if (refusal) {
      return {
        refuse: true,
        index,
        command: linkedResults[index]?.command ?? null,
        ...refusal,
      };
    }
  }
  return null;
}

// Normalize one gate- or tool-shaped record to the canonical linked-result
// shape {command,status,exitCode,signal,timedOut,durationMs} that
// classifyLinkedResult reads. Gate channels record the exit as `exitCode`
// without `status` (autopilot.mjs gate results); tool observers record it
// as `metadata.exit` or a bare `exit`/`code`. Only finite-integer exit
// values are used:
// OpenCode tool parts carry a string state.status ('completed'/'error') with
// the real exit code only in metadata.exit, so a non-numeric status must
// never shadow a numeric exit. The status field contributes only when it is
// itself numeric; otherwise the resolved numeric exit is assigned to both
// status and exitCode (fail-closed: no numeric exit at all normalizes to
// null/null, which classifyLinkedResult refuses).
// Mission 025 phase 4 task 4.1: durationMs (guarded-command measured wall
// time per linked verify command) is carried through as well — a finite
// non-negative number, else null — so the brief builder has a per-test
// duration source. Never affects refusal classification.
function toLinkedExitNumber(value) {
  if (typeof value === "number") return Number.isInteger(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    return Number.isInteger(parsed) ? parsed : null;
  }
  return null;
}

function toLinkedDurationMs(value) {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
}

function firstNonEmptyString(...values) {
  for (const v of values) {
    if (typeof v === "string" && v !== "") return v;
  }
  return "";
}

function normalizeCwdPath(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/\\/g, "/");
  if (!trimmed) return null;
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

export function normalizeLinkedResult(record) {
  const metadata = record?.metadata ?? null;
  const statusNumber = toLinkedExitNumber(record?.status);
  const exitNumber = toLinkedExitNumber(record?.exitCode)
    ?? toLinkedExitNumber(record?.exit)
    ?? toLinkedExitNumber(record?.code)
    ?? toLinkedExitNumber(metadata?.exit)
    ?? toLinkedExitNumber(metadata?.status)
    ?? toLinkedExitNumber(metadata?.code)
    ?? null;
  // Preserve genuine conflicts (e.g. {status: 0, exitCode: 124} refuses):
  // when both a numeric status and a distinct numeric exit exist, keep both.
  // When the status is a non-numeric tool string, fall back to the exit.
  const status = statusNumber ?? exitNumber ?? null;
  const exitCode = exitNumber ?? statusNumber ?? null;
  const signal = record?.signal ?? metadata?.signal ?? null;
  const timedOut = record?.timedOut === true || metadata?.timedOut === true;
  const durationMs = toLinkedDurationMs(record?.durationMs)
    ?? toLinkedDurationMs(metadata?.durationMs)
    ?? null;
  const cwd = normalizeCwdPath(record?.cwd ?? record?.workdir ?? metadata?.cwd ?? metadata?.workdir ?? null);
  const stdout = firstNonEmptyString(record?.stdout, metadata?.stdout);
  const stderr = firstNonEmptyString(record?.stderr, record?.error, metadata?.stderr, metadata?.error);
  const aggregatedOutput = firstNonEmptyString(record?.aggregated_output, record?.output, metadata?.aggregated_output, metadata?.output);
  const output = aggregatedOutput || [stderr, stdout].filter(Boolean).join("\n");
  return {
    command: record?.command ?? null,
    status: status ?? null,
    exitCode: exitCode ?? null,
    signal,
    timedOut,
    durationMs,
    ...(cwd ? {cwd} : {}),
    ...(aggregatedOutput ? {aggregated_output: aggregatedOutput} : {}),
    ...(stderr ? {stderr} : {}),
    ...(stdout ? {stdout} : {}),
    ...(output ? {output} : {}),
  };
}

// Token-aware POSIX-like shell tokenizer: keeps quoted content (e.g.
// `--grep "a|b"`) inside word tokens instead of treating quoted `|`/`&`/`;`/
// newlines as unquoted shell control operators.
export function tokenizeShellCommand(raw) {
  const text = typeof raw === "string" ? raw : "";
  const tokens = [];
  let i = 0;
  let cur = "";
  let curRaw = "";
  let inToken = false;
  let curQuoted = false;
  let inSingle = false;
  let inDouble = false;
  let hasUnsafeExpansion = false;

  const flush = () => {
    if (inToken) {
      tokens.push({type: "word", value: cur, raw: curRaw, quoted: curQuoted});
      cur = "";
      curRaw = "";
      inToken = false;
      curQuoted = false;
    }
  };

  while (i < text.length) {
    const ch = text[i];
    if (inSingle) {
      curRaw += ch;
      if (ch === "'") {
        inSingle = false;
      } else {
        cur += ch;
      }
      i += 1;
      continue;
    }
    if (inDouble) {
      curRaw += ch;
      if (ch === "\\") {
        const next = text[i + 1];
        if (next === "\n") {
          curRaw += next;
          i += 2;
          continue;
        }
        if (next === "\r" && text[i + 2] === "\n") {
          curRaw += "\r\n";
          i += 3;
          continue;
        }
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          cur += next;
          curRaw += next;
          i += 2;
          continue;
        }
        cur += ch;
        i += 1;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        i += 1;
        continue;
      }
      if (ch === "`" || (ch === "$" && text[i + 1] === "(")) {
        hasUnsafeExpansion = true;
      }
      cur += ch;
      i += 1;
      continue;
    }

    // Outside quotes
    if (ch === "\\") {
      const next = text[i + 1];
      if (next === "\n") { i += 2; continue; }
      if (next === "\r" && text[i + 2] === "\n") { i += 3; continue; }
      if (next !== undefined) {
        inToken = true;
        cur += next;
        curRaw += ch + next;
        i += 2;
        continue;
      }
    }
    if (ch === "'") {
      inSingle = true;
      inToken = true;
      curQuoted = true;
      curRaw += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      inToken = true;
      curQuoted = true;
      curRaw += ch;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t") {
      flush();
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      flush();
      if (ch === "\r" && text[i + 1] === "\n") i += 2;
      else i += 1;
      tokens.push({type: "op", value: "\n", raw: "\n", quoted: false});
      continue;
    }
    const two = text.slice(i, i + 2);
    if (two === "&&" || two === "||" || two === ";;" || two === ">>" || two === "<<") {
      flush();
      tokens.push({type: "op", value: two, raw: two, quoted: false});
      i += 2;
      continue;
    }
    if (ch === "|" || ch === "&" || ch === ";" || ch === "(" || ch === ")" || ch === "<" || ch === ">") {
      flush();
      tokens.push({type: "op", value: ch, raw: ch, quoted: false});
      i += 1;
      continue;
    }
    if (ch === "`" || (ch === "$" && text[i + 1] === "(")) {
      hasUnsafeExpansion = true;
    }
    inToken = true;
    cur += ch;
    curRaw += ch;
    i += 1;
  }

  if (inSingle || inDouble) {
    return {ok: false, tokens: [], hasUnsafeExpansion: true};
  }
  flush();
  return {ok: true, tokens, hasUnsafeExpansion};
}

function cmdBasename(token) {
  const s = String(token || "").replace(/\\/g, "/");
  const idx = s.lastIndexOf("/");
  return idx >= 0 ? s.slice(idx + 1) : s;
}

const SHELL_BINARIES = new Set(["bash", "sh", "dash", "ash", "zsh"]);

// Unwrap `/bin/bash -lc '...'`, `bash -lc "..."`, `sh -c '...'`, etc. before
// matching or parsing runners. Only unwraps a clean single-command wrapper
// with no unquoted operators around it.
export function unwrapShellCommand(raw) {
  let current = typeof raw === "string" ? raw.trim() : "";
  for (let depth = 0; depth < 3; depth += 1) {
    const tok = tokenizeShellCommand(current);
    if (!tok.ok || tok.hasUnsafeExpansion || tok.tokens.some((t) => t.type === "op")) break;
    const words = tok.tokens.map((t) => t.value);
    if (words.length < 3) break;
    let idx = 0;
    if (cmdBasename(words[idx]) === "env") {
      idx += 1;
      while (idx < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[idx])) idx += 1;
    }
    if (idx + 2 >= words.length) break;
    if (!SHELL_BINARIES.has(cmdBasename(words[idx]))) break;
    let flagIdx = idx + 1;
    let sawC = false;
    let validFlags = true;
    while (flagIdx < words.length - 1) {
      const f = words[flagIdx];
      if (!/^-[a-zA-Z]+$/.test(f)) { validFlags = false; break; }
      if (f.includes("c")) sawC = true;
      flagIdx += 1;
      if (sawC) break;
    }
    if (!validFlags || !sawC || flagIdx !== words.length - 1) break;
    current = words[flagIdx].trim();
  }
  const finalTok = tokenizeShellCommand(current);
  const words = finalTok.ok ? finalTok.tokens.filter((t) => t.type === "word").map((t) => t.value) : [];
  const hasCd = words.length > 0 && (words[0] === "cd" || words[0] === "pushd" || words[0] === "popd");
  const hasShellControl = !finalTok.ok
    || finalTok.hasUnsafeExpansion
    || finalTok.tokens.some((t) => t.type === "op")
    || hasCd;
  return {
    raw: typeof raw === "string" ? raw : "",
    unwrapped: current,
    tokens: finalTok.tokens,
    words,
    hasShellControl,
  };
}

const VALUE_TAKING_FLAGS = new Set([
  "--configLoader", "--config", "-c", "--project", "--workspace", "--root", "--dir",
  "--reporter", "--reporters", "--outputFile", "--output", "--pool",
  "--maxWorkers", "--max-workers", "--minWorkers", "--min-workers",
  "--testNamePattern", "-t", "--grep", "-g", "--grep-invert", "--filter",
  "--exclude", "--testPathIgnorePatterns", "--ignore", "--include",
  "--environment", "--env", "--mode", "--bail", "--shard", "--sequence",
  "--retry", "--testTimeout", "--hookTimeout", "--teardownTimeout",
  "--slowTestThreshold", "--coverageProvider", "--coverage.provider",
  "--cache-dir", "--cacheDirectory", "--setupFiles", "--setupFilesAfterEnv",
  "--loader", "--import", "--require", "-r",
  "-k", "-m", "-o", "--rootdir", "--basetemp", "-p", "-n", "--maxfail", "--tb",
  "--deselect", "--confcutdir", "--junitxml", "--cov", "--cov-report",
  "-run", "-skip", "-bench", "-count", "-timeout", "-parallel", "-cpu",
  "-tags", "-ldflags", "-coverprofile", "-coverpkg", "-outputdir", "-exec",
  "--package", "--bin", "--test", "--bench", "--example", "--features",
  "--manifest-path", "--target", "--jobs", "-j", "--test-threads",
]);

function normalizeTargetPath(target) {
  let s = String(target || "").trim().replace(/\\/g, "/");
  while (s.startsWith("./")) s = s.slice(2);
  return s;
}

function stripToolExt(name) {
  return String(name || "").replace(/\.(?:mjs|cjs|js|ts|cmd|exe)$/i, "");
}

function extractRunnerAndArgs(words) {
  if (!words.length) return {runner: null, subcommand: null, args: []};
  let i = 0;
  const head = stripToolExt(cmdBasename(words[i]));

  // Package manager / launcher wrappers
  if (head === "npx") {
    i += 1;
    while (i < words.length) {
      const w = words[i];
      if (w === "-p" || w === "--package") { i += 2; continue; }
      if (w.startsWith("-")) { i += 1; continue; }
      break;
    }
  } else if (head === "bunx") {
    i += 1;
  } else if (head === "pnpm" || head === "yarn" || head === "npm") {
    const next = words[i + 1];
    if (next === "exec" || next === "dlx") {
      i += 2;
      if (words[i] === "--") i += 1;
    } else if (next === "test") {
      const rest = words.slice(i + 2).filter((w, idx) => !(idx === 0 && w === "--"));
      return {runner: head, subcommand: "test", args: rest};
    } else if (next === "run" && words[i + 2]) {
      const script = words[i + 2];
      const rest = words.slice(i + 3).filter((w, idx) => !(idx === 0 && w === "--"));
      return {runner: `${head}:run`, subcommand: script, args: rest};
    } else if ((head === "pnpm" || head === "yarn") && next && !next.startsWith("-")) {
      i += 1;
    } else {
      return {runner: null, subcommand: null, args: words};
    }
  } else if (head === "uv" || head === "poetry" || head === "pipenv") {
    if (words[i + 1] === "run") {
      i += 2;
      while (i < words.length && words[i].startsWith("-")) i += 1;
    } else {
      return {runner: null, subcommand: null, args: words};
    }
  }

  if (i >= words.length) return {runner: null, subcommand: null, args: words};
  const tool = stripToolExt(cmdBasename(words[i]));
  const rest = words.slice(i + 1);

  if (tool === "python" || tool === "python3" || /^python3\.\d+$/.test(tool)) {
    if (rest[0] === "-m" && (rest[1] === "pytest" || rest[1] === "unittest")) {
      return {runner: rest[1], subcommand: "run", args: rest.slice(2)};
    }
    return {runner: null, subcommand: null, args: words};
  }
  if (tool === "vitest") {
    const first = rest[0];
    if (first === "run" || first === "list" || first === "watch" || first === "bench" || first === "typecheck" || first === "related") {
      return {runner: "vitest", subcommand: first, args: rest.slice(1)};
    }
    if (rest.includes("--run")) {
      return {runner: "vitest", subcommand: "run", args: rest.filter((w) => w !== "--run")};
    }
    return {runner: "vitest", subcommand: "default", args: rest};
  }
  if (tool === "jest") return {runner: "jest", subcommand: "run", args: rest};
  if (tool === "pytest" || tool === "py.test") return {runner: "pytest", subcommand: "run", args: rest};
  if (tool === "mocha" || tool === "ava" || tool === "tap" || tool === "rspec" || tool === "phpunit") {
    return {runner: tool, subcommand: "run", args: rest};
  }
  if (tool === "go" && rest[0] === "test") return {runner: "go", subcommand: "test", args: rest.slice(1)};
  if (tool === "cargo" && rest[0] === "test") return {runner: "cargo", subcommand: "test", args: rest.slice(1)};
  if (tool === "bun" && rest[0] === "test") return {runner: "bun", subcommand: "test", args: rest.slice(1)};
  if (tool === "playwright" && rest[0] === "test") return {runner: "playwright", subcommand: "test", args: rest.slice(1)};
  if (tool === "node" && rest.includes("--test")) {
    return {runner: "node", subcommand: "test", args: rest.filter((w) => w !== "--test")};
  }
  return {runner: null, subcommand: null, args: words};
}

export function parseCommandSpec(raw) {
  const unwrapped = unwrapShellCommand(raw);
  const {runner, subcommand, args} = extractRunnerAndArgs(unwrapped.words);
  const flags = [];
  const targets = [];
  let hasHelpOrVersion = false;
  if (runner !== null) {
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i];
      if (!afterDoubleDash && token === "--") {
        afterDoubleDash = true;
        continue;
      }
      if (!afterDoubleDash && token.startsWith("-")) {
        if (token === "--help" || token === "-h" || token === "--version" || token === "-v" || token === "-V") {
          hasHelpOrVersion = true;
        }
        const eqIdx = token.indexOf("=");
        if (eqIdx > 0) {
          flags.push({name: token.slice(0, eqIdx), value: token.slice(eqIdx + 1)});
        } else if (VALUE_TAKING_FLAGS.has(token) && i + 1 < args.length) {
          flags.push({name: token, value: args[i + 1]});
          i += 1;
        } else {
          flags.push({name: token, value: null});
        }
      } else {
        targets.push(normalizeTargetPath(token));
      }
    }
  }
  return {
    ...unwrapped,
    runner,
    subcommand,
    flags,
    targets,
    hasHelpOrVersion,
  };
}

function sameWords(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isLinkedCommandMatch(cmdSpec, linkedSpec) {
  if (!cmdSpec.words.length || !linkedSpec.words.length) return false;
  if (sameWords(cmdSpec.words, linkedSpec.words)) return true;
  if (cmdSpec.runner !== null && cmdSpec.runner === linkedSpec.runner && cmdSpec.subcommand === linkedSpec.subcommand && !cmdSpec.hasHelpOrVersion) {
    if (linkedSpec.targets.length === 0) return true;
    const linkedSet = new Set(linkedSpec.targets);
    return cmdSpec.targets.some((t) => linkedSet.has(t));
  }
  return false;
}

function isAllowlistedCompatFlag(flag) {
  if (!flag || typeof flag.name !== "string") return false;
  switch (flag.name) {
    case "--configLoader":
      return flag.value === "runner" || flag.value === "native";
    case "--no-cache":
    case "--no-file-parallelism":
    case "--runInBand":
    case "--no-watch":
      return flag.value === null || flag.value === "true";
    case "--cache":
    case "--watch":
      return flag.value === "false";
    case "--maxWorkers":
    case "--max-workers":
      return typeof flag.value === "string" && /^\d+%?$/.test(flag.value);
    case "-p":
      return flag.value === "no:cacheprovider";
    case "-count":
    case "--count":
      return flag.value === "1";
    default:
      return false;
  }
}

function flagKey(flag) {
  return `${flag.name}\0${flag.value ?? ""}`;
}

export function isEquivalentRerun(failedRecord, passingRecord) {
  const failedCwd = normalizeCwdPath(failedRecord?.cwd ?? null);
  const passingCwd = normalizeCwdPath(passingRecord?.cwd ?? null);
  if (failedCwd && passingCwd && failedCwd !== passingCwd) return false;

  const failedSpec = parseCommandSpec(failedRecord?.command ?? "");
  const passingSpec = parseCommandSpec(passingRecord?.command ?? "");
  if (passingSpec.hasShellControl) return false;

  if (failedSpec.runner === null) {
    if (failedSpec.hasShellControl) return false;
    return failedSpec.words.length > 0 && sameWords(failedSpec.words, passingSpec.words);
  }
  if (failedSpec.hasShellControl) return false;
  if (passingSpec.runner !== failedSpec.runner || passingSpec.subcommand !== failedSpec.subcommand) return false;
  if (passingSpec.hasHelpOrVersion) return false;

  if (failedSpec.targets.length === 0) {
    if (passingSpec.targets.length !== 0) return false;
  } else {
    const passingTargets = new Set(passingSpec.targets);
    for (const t of failedSpec.targets) {
      if (!passingTargets.has(t)) return false;
    }
  }

  // Every original flag must still be present with the exact same value.
  const remainingPassing = [...passingSpec.flags];
  for (const origFlag of failedSpec.flags) {
    const key = flagKey(origFlag);
    const matchIdx = remainingPassing.findIndex((f) => flagKey(f) === key);
    if (matchIdx < 0) return false;
    remainingPassing.splice(matchIdx, 1);
  }

  // Any newly added flag must be in the strict compatibility/cache allowlist.
  for (const added of remainingPassing) {
    if (!isAllowlistedCompatFlag(added)) return false;
  }
  return true;
}

const KNOWN_CACHE_PATH_RE = /(?:^|\/)(?:node_modules\/(?:\.vite-temp|\.vite|\.cache|\.vitest)|\.vite-temp|\.pytest_cache|__pycache__|\.ruff_cache|\.mypy_cache|\.cache|\.eslintcache|\.parcel-cache)(?:\/|$)/;
const EROFS_SYSCALL_LINE_RE = /(?:EROFS:\s*read-only file system,\s*(?:open|mkdir|rmdir|unlink|rename|write|stat|lstat|chmod|chown|symlink|link|copyfile|scandir|mkdtemp|access|truncate|utime)\s+['"]?([^'"\r\n]+)['"]?|\[Errno 30\]\s*Read-only file system:\s*['"]?([^'"\r\n]+)['"]?)/i;
const TEST_EXECUTION_FAILURE_RE = /AssertionError\b|Test Files\s+\d+\s+failed|Tests\s+\d+\s+failed|^\s*FAIL\s+|---\s+FAIL:|FAILED\s*\(|^\s*Expected:|^\s*Received:/m;
const ASSERTION_PROSE_LINE_RE = /^\s*(?:expected|received|assert|expect\(|console\.|\/\/|#)/i;

// Conservative EROFS classification: only returns true when the tool output
// shows an OS/Node/Python read-only filesystem error on a known cache path
// during tool startup/cache write (never on repo source paths or arbitrary
// stdout text or alongside test-execution failure markers).
export function classifySandboxCacheErofs(record) {
  const candidates = [
    record?.stderr,
    record?.aggregated_output,
    record?.output,
  ].filter((v) => typeof v === "string" && v !== "");
  const combined = candidates.join("\n");
  if (!combined) return {isCacheErofs: false, path: null};
  if (TEST_EXECUTION_FAILURE_RE.test(combined)) return {isCacheErofs: false, path: null};

  for (const line of combined.split(/\r?\n/)) {
    if (ASSERTION_PROSE_LINE_RE.test(line)) continue;
    const m = line.match(EROFS_SYSCALL_LINE_RE);
    if (!m) continue;
    const rawTarget = (m[1] || m[2] || "").trim();
    if (!rawTarget) continue;
    const destMatch = rawTarget.match(/->\s*['"]?([^'"\r\n]+)['"]?$/);
    const extracted = (destMatch ? destMatch[1] : rawTarget).replace(/\\/g, "/").trim();
    if (KNOWN_CACHE_PATH_RE.test(extracted)) {
      return {isCacheErofs: true, path: extracted};
    }
  }
  return {isCacheErofs: false, path: null};
}

const NARROWING_FILTER_FLAGS = new Set([
  "-t", "--testNamePattern", "--grep", "-g", "--grep-invert", "--filter",
  "-k", "-run", "--passWithNoTests", "--bail", "-x",
]);

function globMatchesTarget(pattern, target) {
  const p = normalizeTargetPath(pattern);
  const t = normalizeTargetPath(target);
  if (!p) return false;
  const escaped = p
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\0GLOBSTAR\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\0GLOBSTAR\0/g, ".*");
  return new RegExp(`^${escaped}$`).test(t);
}

// Gate clearance at verifier stage: a passing gate clears an unresolved
// sandbox cache EROFS ONLY when it actually ran all linked verify targets of
// that blocked tool command (either equivalently, or via a full-suite gate
// command of the same runner/subcommand that does not exclude any target).
export function doesGateCoverBlockedTool(gateRecord, blockedToolRecord) {
  if (classifyLinkedResult(gateRecord) !== null) return false;
  if (isEquivalentRerun(blockedToolRecord, gateRecord)) return true;

  const gateSpec = parseCommandSpec(gateRecord?.command ?? "");
  const blockedSpec = parseCommandSpec(blockedToolRecord?.command ?? "");
  if (gateSpec.hasShellControl || blockedSpec.hasShellControl) return false;
  if (gateSpec.runner === null || gateSpec.runner !== blockedSpec.runner || gateSpec.subcommand !== blockedSpec.subcommand) {
    return false;
  }
  if (gateSpec.hasHelpOrVersion) return false;
  if (gateSpec.flags.some((f) => NARROWING_FILTER_FLAGS.has(f.name))) return false;

  if (gateSpec.targets.length === 0) {
    const excludePatterns = gateSpec.flags
      .filter((f) => f.name === "--exclude" || f.name === "--ignore" || f.name === "--testPathIgnorePatterns")
      .map((f) => f.value)
      .filter(Boolean);
    for (const target of blockedSpec.targets) {
      if (excludePatterns.some((pat) => globMatchesTarget(pat, target))) {
        return false;
      }
    }
    return true;
  }

  if (blockedSpec.targets.length === 0) return false;
  const gateTargets = new Set(gateSpec.targets);
  return blockedSpec.targets.every((t) => gateTargets.has(t));
}

export function normalizeRefusalFingerprint({
  role = null,
  outcome = null,
  reason = null,
  command = null,
  exitCode = null,
  status = null,
  signal = null,
  erofsPath = null,
  output = null,
} = {}) {
  const unwrapped = unwrapShellCommand(command || "");
  const normCmd = (unwrapped.words.length ? unwrapped.words.join(" ") : String(command || "").trim())
    .replace(/\s+/g, " ");
  const cleanText = (val) => String(val || "")
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/timestamp-\d+-[a-f0-9]+/gi, "timestamp-<ts>-<hash>")
    .replace(/\.timestamp-\d+/gi, ".timestamp-<ts>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<iso-ts>")
    .replace(/\bpid[:=\s]+\d+\b/gi, "pid=<pid>")
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s)\b/gi, "<dur>")
    .replace(/-[0-9a-f]{8,}(?=\b|\.)/gi, "-<hash>")
    .replace(/\.[0-9a-f]{8,}\./gi, ".<hash>.")
    .replace(/\s+/g, " ")
    .trim();

  const normErofs = erofsPath ? cleanText(erofsPath) : "";
  const firstErrLine = (() => {
    const raw = String(output || "");
    if (!raw) return "";
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const chosen = lines.find((l) => /error|erofs|fail|timeout|denied/i.test(l)) || lines[0] || "";
    return cleanText(chosen).slice(0, 200);
  })();
  const exitStr = signal ? `sig:${signal}` : `exit:${exitCode ?? status ?? "unknown"}`;
  return [
    role || "reviewer",
    outcome || "fail",
    reason || "failed",
    normCmd,
    exitStr,
    normErofs || firstErrLine,
  ].join("|");
}

// Mission 025 task 2.1 (isolated for unit testing, task 2.3): linked
// verify commands for a standalone phase — task `; verify: ...` segments
// (same regex as standaloneTaskVerifyEntries) plus configured gate
// commands. "none"/empty never counts as a linked command.
export function linkedVerifyCommandsForPhase(phaseTasks = [], gatesCommands = []) {
  const out = [];
  for (const t of Array.isArray(phaseTasks) ? phaseTasks : []) {
    const text = typeof t?.text === "string" ? t.text : "";
    const vm = text.match(/;\s*verify:\s*(.+?)(?:\s*<!--|$)/);
    if (!vm) continue;
    const v = vm[1].trim();
    if (!v || /^(none|n\/a|-)$/i.test(v)) continue;
    out.push(v);
  }
  for (const cmd of Array.isArray(gatesCommands) ? gatesCommands : []) {
    if (typeof cmd !== "string") continue;
    const v = cmd.trim();
    if (!v || /^(none|n\/a|-)$/i.test(v)) continue;
    out.push(v);
  }
  return out;
}

// Mission 025 task 2.1 (isolated for unit testing, task 2.3): tool
// results observed on a standalone reviewer result, normalized to the
// linked-result shape shouldRefusePassForEvidence() reads. Only
// command-execution events are collected — file reads and other
// non-command observations carry no exit code and must never refuse PASS.
// Deduplicated by raw event identity: one bash call fans out to several
// observations sharing the same event object. Events with no numeric exit,
// signal, or timeout flag are not failure evidence and are skipped (never
// fail-closed on missing telemetry: a completed OpenCode bash part may
// carry a null metadata.exit). Only commands matching a linked verify or
// gate command count — routine inspection (grep/test/git diff/repro) must
// never refuse PASS. Empty linked set returns [].
export function reviewerLinkedToolResults(result, linkedCommands = []) {
  const linked = Array.isArray(linkedCommands)
    ? linkedCommands.filter((c) => typeof c === "string" && c.trim()).map((c) => parseCommandSpec(c))
    : [];
  if (!linked.length) return [];
  const observations = Array.isArray(result?.observations) ? result.observations : [];
  const seen = new Set();
  const toolResults = [];
  for (const obs of observations) {
    const event = obs?.event;
    if (!event || typeof event !== "object" || seen.has(event)) continue;
    const part = event?.part;
    let command = null;
    let exit = null;
    let signal = null;
    let timedOut = false;
    let durationMs = null;
    let cwd = null;
    let stdout = "";
    let stderr = "";
    let aggregatedOutput = "";
    let isCommand = false;
    if (part && typeof part === "object" && part.tool === "bash") {
      isCommand = true;
      const state = part.state ?? {};
      const input = state.input ?? {};
      const meta = state.metadata ?? {};
      if (typeof input.command === "string" && input.command) command = input.command;
      const raw = meta?.exit ?? obs?.exit ?? state?.exit;
      const n = Number(raw);
      if (raw != null && raw !== "" && Number.isInteger(n)) exit = n;
      signal = meta?.signal ?? state?.signal ?? null;
      timedOut = meta?.timedOut === true || state?.timedOut === true;
      durationMs = toLinkedDurationMs(meta?.durationMs)
        ?? toLinkedDurationMs(state?.durationMs)
        ?? toLinkedDurationMs(obs?.durationMs);
      cwd = normalizeCwdPath(input?.workdir ?? input?.cwd ?? meta?.cwd ?? state?.cwd ?? obs?.cwd ?? null);
      stdout = firstNonEmptyString(meta?.stdout, state?.stdout, obs?.stdout);
      stderr = firstNonEmptyString(meta?.stderr, state?.stderr, state?.error, obs?.stderr);
      aggregatedOutput = firstNonEmptyString(meta?.aggregated_output, state?.aggregated_output, meta?.output, state?.output, obs?.aggregated_output, obs?.output);
    } else {
      const item = event?.item || event;
      const itemType = String(item?.type ?? event?.type ?? "");
      if (/command_execution/i.test(itemType)) {
        isCommand = true;
        const values = [item?.command, item?.input, item?.arguments, item?.args].filter((value) => value != null);
        const text = values.map((value) => typeof value === "string" ? value : JSON.stringify(value)).join("\n");
        if (text) command = text;
        const code = item?.exit_code;
        const n = Number(code);
        if (code != null && code !== "" && Number.isInteger(n)) exit = n;
        signal = item?.signal ?? null;
        timedOut = item?.timedOut === true;
        durationMs = toLinkedDurationMs(item?.durationMs)
          ?? toLinkedDurationMs(item?.duration_ms)
          ?? toLinkedDurationMs(event?.durationMs);
        cwd = normalizeCwdPath(item?.cwd ?? item?.workdir ?? event?.cwd ?? obs?.cwd ?? null);
        stdout = firstNonEmptyString(item?.stdout, obs?.stdout);
        stderr = firstNonEmptyString(item?.stderr, item?.error, obs?.stderr);
        aggregatedOutput = firstNonEmptyString(item?.aggregated_output, item?.output, obs?.aggregated_output, obs?.output);
      }
    }
    if (!isCommand) continue;
    {
      const cmdSpec = typeof command === "string" && command.trim() ? parseCommandSpec(command) : null;
      const matches = Boolean(cmdSpec && linked.some((linkedSpec) => isLinkedCommandMatch(cmdSpec, linkedSpec)));
      if (!matches) { seen.add(event); continue; }
    }
    seen.add(event);
    if (exit == null && signal == null && !timedOut) continue;
    const output = aggregatedOutput || [stderr, stdout].filter(Boolean).join("\n");
    toolResults.push({
      command,
      status: exit ?? null,
      exitCode: exit ?? null,
      signal,
      timedOut,
      durationMs,
      ...(cwd ? {cwd} : {}),
      ...(aggregatedOutput ? {aggregated_output: aggregatedOutput} : {}),
      ...(stderr ? {stderr} : {}),
      ...(stdout ? {stdout} : {}),
      ...(output ? {output} : {}),
    });
  }
  return toolResults;
}

// 3-state evidence resolver across gateResults and toolResults:
//   - "pass":    every linked run passed, or every earlier failure was
//                superseded by a later valid equivalent exit-0 rerun (with no
//                later substantive failure), or a cache EROFS failure at
//                verifier stage was cleared by a passing gate that actually
//                ran all linked verify targets.
//   - "blocked": unresolved failure(s) are strictly sandbox cache EROFS
//                writes (never repo-source EROFS or arbitrary stdout text).
//   - "fail":    any unresolved substantive failure (real failure, timeout,
//                repo-source EROFS, or later failure invalidating an earlier
//                PASS).
export function resolveReviewerEvidence(gateResultsOrBag, toolResults = []) {
  let gateResults = gateResultsOrBag;
  if (!Array.isArray(gateResultsOrBag) && gateResultsOrBag != null && typeof gateResultsOrBag === "object") {
    gateResults = gateResultsOrBag.gateResults ?? [];
    toolResults = gateResultsOrBag.toolResults ?? [];
  }
  const gate = Array.isArray(gateResults) ? gateResults : [];
  const tools = Array.isArray(toolResults) ? toolResults : [];
  const sources = [...gate, ...tools];
  const gateCount = gate.length;
  const normalized = sources.map(normalizeLinkedResult);

  let unresolved = [];
  const superseded = [];
  const history = [];

  for (let index = 0; index < normalized.length; index += 1) {
    const record = normalized[index];
    const origin = sources[index];
    const isGate = index < gateCount;
    const failure = classifyLinkedResult(record);
    if (failure) {
      const erofs = !isGate && failure.reason === LINKED_REFUSAL_FAILED
        ? classifySandboxCacheErofs(record)
        : {isCacheErofs: false, path: null};
      const entry = {
        index,
        isGate,
        record,
        command: origin?.command ?? record.command ?? null,
        failure,
        isCacheErofs: erofs.isCacheErofs,
        erofsPath: erofs.path,
      };
      history.push({type: "failure", index, isGate, command: entry.command, reason: failure.reason, isCacheErofs: erofs.isCacheErofs, erofsPath: erofs.path});
      unresolved.push(entry);
    } else {
      history.push({type: "pass", index, isGate, command: origin?.command ?? record.command ?? null});
      const stillUnresolved = [];
      for (const f of unresolved) {
        if (f.isGate && !isGate) {
          stillUnresolved.push(f);
          continue;
        }
        if (!f.isGate && !isGate && isEquivalentRerun(f.record, record)) {
          superseded.push({failed: f, supersededBy: {index, command: origin?.command ?? record.command ?? null}});
        } else {
          stillUnresolved.push(f);
        }
      }
      unresolved = stillUnresolved;
    }
  }

  // At verifier stage, a passing gate that actually ran all linked verify
  // targets may clear an unresolved sandbox cache EROFS block (never a
  // substantive failure).
  const passingGates = normalized.slice(0, gateCount).filter((g) => classifyLinkedResult(g) === null);
  if (passingGates.length > 0 && unresolved.length > 0) {
    const remaining = [];
    for (const f of unresolved) {
      if (!f.isGate && f.isCacheErofs && passingGates.some((g) => doesGateCoverBlockedTool(g, f.record))) {
        superseded.push({failed: f, clearedByGate: true});
      } else {
        remaining.push(f);
      }
    }
    unresolved = remaining;
  }

  if (unresolved.length === 0) {
    return {
      outcome: "pass",
      refuse: false,
      reason: null,
      index: null,
      command: null,
      status: null,
      exitCode: null,
      signal: null,
      timedOut: false,
      erofsPath: null,
      output: null,
      fingerprint: null,
      superseded,
      history,
      unresolved: [],
    };
  }

  const substantive = unresolved.filter((f) => !f.isCacheErofs);
  if (substantive.length > 0) {
    const chosen = substantive[0];
    return {
      outcome: "fail",
      refuse: true,
      reason: chosen.failure.reason,
      index: chosen.index,
      command: chosen.command,
      status: chosen.failure.status,
      exitCode: chosen.failure.exitCode,
      signal: chosen.failure.signal,
      timedOut: chosen.failure.timedOut,
      erofsPath: null,
      output: chosen.record.output || null,
      fingerprint: normalizeRefusalFingerprint({
        outcome: "fail",
        reason: chosen.failure.reason,
        command: chosen.command,
        exitCode: chosen.failure.exitCode,
        status: chosen.failure.status,
        signal: chosen.failure.signal,
        output: chosen.record.output,
      }),
      superseded,
      history,
      unresolved,
    };
  }

  const chosen = unresolved[0];
  return {
    outcome: "blocked",
    refuse: true,
    reason: "sandbox_erofs",
    index: chosen.index,
    command: chosen.command,
    status: chosen.failure.status,
    exitCode: chosen.failure.exitCode,
    signal: chosen.failure.signal,
    timedOut: chosen.failure.timedOut,
    erofsPath: chosen.erofsPath,
    output: chosen.record.output || null,
    fingerprint: normalizeRefusalFingerprint({
      outcome: "blocked",
      reason: "sandbox_erofs",
      command: chosen.command,
      exitCode: chosen.failure.exitCode,
      status: chosen.failure.status,
      signal: chosen.failure.signal,
      erofsPath: chosen.erofsPath,
      output: chosen.record.output,
    }),
    superseded,
    history,
    unresolved,
  };
}

// Single refusal entry point for both evidence channels: returns null on
// "pass", or the structured refusal ({outcome: "fail"|"blocked", refuse:
// true, ...}) on "fail" or "blocked".
export function shouldRefusePassForEvidence(gateResultsOrBag, toolResults = []) {
  const resolved = resolveReviewerEvidence(gateResultsOrBag, toolResults);
  if (resolved.outcome === "pass") return null;
  return resolved;
}

// Reviewer-blocked-by-sandbox-EROFS retry tracker: retry once, escalate on 2nd.
export function recordEvidenceBlockedRetry(state, scope) {
  if (!state || typeof state !== "object" || !scope) return {retry: false, count: 1};
  state.evidenceBlockedRetries = state.evidenceBlockedRetries && typeof state.evidenceBlockedRetries === "object"
    ? state.evidenceBlockedRetries
    : {};
  const next = (Number(state.evidenceBlockedRetries[scope]) || 0) + 1;
  state.evidenceBlockedRetries[scope] = next;
  return {retry: next <= 1, count: next};
}

export function clearEvidenceBlockedRetry(state, scopeOrPrefix) {
  if (!state?.evidenceBlockedRetries || typeof state.evidenceBlockedRetries !== "object" || !scopeOrPrefix) return;
  if (scopeOrPrefix.endsWith(":")) {
    for (const k of Object.keys(state.evidenceBlockedRetries)) {
      if (k.startsWith(scopeOrPrefix)) delete state.evidenceBlockedRetries[k];
    }
  } else {
    delete state.evidenceBlockedRetries[scopeOrPrefix];
  }
}

// PASS refusal loop breaker: stop and escalate if the same normalized refusal
// fingerprint recurs after a 0-file implementer run (treeChanged === false), OR
// 3 times in total regardless of changes.
export function noteImplementerTreeChangeForRefusalLoop(state, scopePrefix, {treeChanged} = {}) {
  if (!state?.passRefusalLoop || typeof state.passRefusalLoop !== "object" || typeof treeChanged !== "boolean") return;
  for (const [k, bucket] of Object.entries(state.passRefusalLoop)) {
    if (scopePrefix && !k.startsWith(scopePrefix)) continue;
    if (bucket && typeof bucket === "object") {
      bucket.implTreeChangedSinceRefusal = treeChanged;
    }
  }
}

export function recordPassRefusalAndCheckLoopBreaker(state, {scope, role, refusal, treeChanged = null} = {}) {
  const fingerprint = refusal?.fingerprint || normalizeRefusalFingerprint({
    role,
    outcome: refusal?.outcome || "fail",
    reason: refusal?.reason || "failed",
    command: refusal?.command,
    exitCode: refusal?.exitCode,
    status: refusal?.status,
    signal: refusal?.signal,
    erofsPath: refusal?.erofsPath,
    output: refusal?.output,
  });
  if (!state || typeof state !== "object" || !scope) {
    return {stop: false, reason: null, count: 1, fingerprint};
  }
  state.passRefusalLoop = state.passRefusalLoop && typeof state.passRefusalLoop === "object"
    ? state.passRefusalLoop
    : {};
  const bucket = state.passRefusalLoop[scope] && typeof state.passRefusalLoop[scope] === "object"
    ? state.passRefusalLoop[scope]
    : {entries: {}, implTreeChangedSinceRefusal: null};
  bucket.entries = bucket.entries && typeof bucket.entries === "object" ? bucket.entries : {};
  state.passRefusalLoop[scope] = bucket;

  const prev = bucket.entries[fingerprint];
  const prevCount = Number(prev?.count) || 0;
  const nextCount = prevCount + 1;
  const effectiveTreeChanged = typeof bucket.implTreeChangedSinceRefusal === "boolean"
    ? bucket.implTreeChangedSinceRefusal
    : (typeof treeChanged === "boolean" ? treeChanged : null);

  bucket.entries[fingerprint] = {
    count: nextCount,
    lastAt: new Date().toISOString(),
  };
  bucket.implTreeChangedSinceRefusal = null;

  if (prevCount >= 1 && effectiveTreeChanged === false) {
    return {stop: true, reason: "no_change_recurrence", count: nextCount, fingerprint};
  }
  if (nextCount >= 3) {
    return {stop: true, reason: "max_recurrences", count: nextCount, fingerprint};
  }
  return {stop: false, reason: null, count: nextCount, fingerprint};
}

export function clearPassRefusalLoop(state, scopeOrPrefix) {
  if (!state?.passRefusalLoop || typeof state.passRefusalLoop !== "object" || !scopeOrPrefix) return;
  if (scopeOrPrefix.endsWith(":")) {
    for (const k of Object.keys(state.passRefusalLoop)) {
      if (k.startsWith(scopeOrPrefix)) delete state.passRefusalLoop[k];
    }
  } else {
    delete state.passRefusalLoop[scopeOrPrefix];
  }
}

export function budgetName(domain) {
  return {
    implementation: "implementationFailureBudget",
    verification: "verificationFailureBudget",
    adapter: "adapterRetryBudget",
    infrastructure: "infrastructureRetryBudget"
  }[domain] || null;
}

export function recordFailureBudget(state, policy, observedFailure, scope, budgetOverride = null) {
  const name = budgetOverride || budgetName(observedFailure?.domain);
  if (!name) return {allowed: false, budget: null, used: 0, limit: 0, scope};
  const limit = positiveInteger(policy?.failure_budgets?.[name], defaultBudget(name));
  // RATE_LIMITED escalates immediately without consuming the budget: the
  // counter is never incremented, so the key stays unset and every such
  // failure reports allowed:false. AUTH_REQUIRED is the same shape — logging
  // in again is an operator action, not a retry — so it must not burn the
  // adapter budget either. INVOCATION_MISMATCH (invalid model/effort pair or
  // unknown agent) is non-retryable and must not consume the retry budget.
  if (observedFailure?.class === "RATE_LIMITED" || observedFailure?.class === "NETWORK_UNAVAILABLE" || observedFailure?.class === "AUTH_REQUIRED" || observedFailure?.class === "ACCOUNT_ACCESS_REFUSED" || observedFailure?.class === "INVOCATION_MISMATCH") return {allowed: false, budget: name, used: 0, limit, scope};
  const key = `${name}:${scope}`;
  state.failureBudgets = state.failureBudgets || {};
  state.failureBudgets[key] = (state.failureBudgets[key] || 0) + 1;
  return {allowed: observedFailure.retryable && state.failureBudgets[key] < limit, budget: name, used: state.failureBudgets[key], limit, scope};
}

export function clearStaleStandaloneBudgets(state) {
  if (!state?.failureBudgets || typeof state.failureBudgets !== "object") return;
  for (const k of Object.keys(state.failureBudgets)) {
    if (k.includes(":task:standalone:")) delete state.failureBudgets[k];
  }
}

// Backlog #8: a successful run of the same adapter+role resets that adapter's
// budget counter, so the budget counts consecutive failures, not mission-wide ones.
export function resetAdapterRetryBudget(state, adapterOrResult, maybeRole) {
  if (!state?.failureBudgets || typeof state.failureBudgets !== "object") return;
  let adapter = adapterOrResult;
  let role = maybeRole;
  if (adapterOrResult && typeof adapterOrResult === "object") {
    adapter = adapterOrResult.adapter;
    role = adapterOrResult.role;
  }
  if (!adapter && !role) return;
  const key = `adapterRetryBudget:adapter:${adapter || "unknown"}:${role || "unknown"}`;
  if (key in state.failureBudgets) {
    delete state.failureBudgets[key];
  }
}

function positiveInteger(value, fallback) {
  if (value === undefined || value === null || typeof value === "boolean") return fallback;
  if (typeof value === "string" && value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function defaultBudget(name) {
  return name === "implementationFailureBudget" || name === "verificationFailureBudget" ? 5 : 3;
}
