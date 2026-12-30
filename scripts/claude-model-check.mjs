// Backlog P13/P14: validate configured Claude model names before launch.
// The claude CLI answers an unknown name with `[claude-code:unrecognized_model]`,
// 0 tokens, exit 0 -- so an unchecked display name ("Opus 5.5") would burn
// every role run. Accepted: aliases (opus/sonnet/haiku/fable, optional [1m]),
// every id in adapters/documented-models/claude.json, and full ids
// (claude-opus-5-5, claude-sonnet-5-5[1m]) -- the latter only after one tiny
// live probe, because the documented list only keeps aliases.
import os from "node:os";
import {spawnSync} from "node:child_process";
import {spawnAgentSync, resolveAgentBinary} from "./agent-process.mjs";
import {loadDocumentedCatalog} from "./model-discovery.mjs";

const ALIAS_RE = /^(?:opus|sonnet|haiku|fable)(?:\[1m\])?$/i;
const FULL_ID_RE = /^claude-(?:opus|sonnet|haiku|fable)-\d+(?:[-.]\d+)*(?:-\d{8})?(?:\[1m\])?$/i;
const DISPLAY_NAME_RE = /^(?:claude\s+)?(opus|sonnet|haiku|fable)\s*(\d+)?(?:[.\s-]+(\d+))?$/i;
export const CLAUDE_UNRECOGNIZED_MODEL_RE = /unrecognized_model/i;

export function isClaudeAdapter(adapterId, adapter) {
  return adapterId === "claude" || adapter?.driver === "claude";
}

function documentedIds() {
  const catalog = loadDocumentedCatalog("claude");
  return (catalog?.models || []).map(m => m.id);
}

// Map an obvious display name ("Opus 5.5") to a usable id, else null.
export function suggestClaudeModel(name) {
  const m = String(name).trim().match(DISPLAY_NAME_RE);
  if (!m) return null;
  const family = m[1].toLowerCase();
  if (m[2] == null) return family;
  return m[3] != null ? `claude-${family}-${m[2]}-${m[3]}` : `claude-${family}-${m[2]}`;
}

// -> {kind: "ok"} | {kind: "full_id_unlisted"} | {kind: "unknown", hint}
export function checkClaudeModelName(model, ids = documentedIds()) {
  const name = String(model ?? "").trim();
  if (name === "" || ids.includes(name) || ALIAS_RE.test(name)) return {kind: "ok"};
  if (FULL_ID_RE.test(name)) return {kind: "full_id_unlisted"};
  const suggestion = suggestClaudeModel(name);
  const valid = [...new Set([...ids, "opus", "sonnet", "haiku", "opus[1m]", "sonnet[1m]"])].join(", ");
  return {
    kind: "unknown",
    suggestion,
    hint: `'${name}' is not a Claude model name the CLI accepts${suggestion ? ` (did you mean '${suggestion}'?)` : ""}. Valid: ${valid}, or a full id like claude-opus-5-5 / claude-sonnet-5-5[1m]. Fix the model name in .autopilot/config.json (or run \`ap config\`).`,
  };
}

// One tiny live probe. {status: "ok"|"not_found"|"inconclusive", reason}.
export function probeClaudeModel(adapter, model, {timeoutMs = 60000} = {}) {
  const probe = spawnAgentSync(adapter?.binary || "claude", ["-p", "--model", model, "--output-format", "json"], {
    cwd: os.tmpdir(), encoding: "utf8", input: "Reply with OK\n", timeout: timeoutMs, stdio: ["pipe", "pipe", "pipe"],
  });
  if (probe.error) return {status: "inconclusive", reason: probe.error.code === "ETIMEDOUT" ? "timeout" : (probe.error.message || "spawn_error")};
  const text = `${probe.stdout || ""}\n${probe.stderr || ""}`;
  if (CLAUDE_UNRECOGNIZED_MODEL_RE.test(text)) return {status: "not_found", reason: "unrecognized_model"};
  if (probe.status === 0) return {status: "ok", reason: null};
  return {status: "inconclusive", reason: `exit ${probe.status}`};
}

// Shared by preflight and config validation. probeCache (Map) dedupes probes.
// -> {error?: string, warning?: string}
export async function evaluateClaudeModel({label, adapter, model, probe = probeClaudeModel, probeCache = null}) {
  const check = checkClaudeModelName(model);
  if (check.kind === "ok") return {};
  if (check.kind === "unknown") return {error: `${label}: ${check.hint}`};
  const key = `claude\0${model}`;
  let promise = probeCache?.get(key);
  if (!promise) {
    promise = Promise.resolve().then(() => probe(adapter, model)).catch(() => ({status: "inconclusive", reason: "error"}));
    if (probeCache) probeCache.set(key, promise);
  }
  const result = await promise;
  if (result?.status === "ok") return {warning: `${label}: model '${model}' is not in the documented Claude model list, but probing '${model}' succeeded - the documented model list looks outdated.`};
  if (result?.status === "inconclusive") return {warning: `${label}: model '${model}' is not in the documented Claude model list and probing it was inconclusive (${result.reason || "unavailable"}); continuing anyway.`};
  return {error: `${label}: model '${model}' was refused by the claude CLI (unrecognized_model). Fix the model name in .autopilot/config.json (or run \`ap config\`).`};
}

// P14 part 2: the claude binary the roles use vs the operator's own PATH.
export function claudeCliVersion(binaryPath) {
  const r = spawnAgentSync(binaryPath, ["--version"], {encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]});
  if (r.status !== 0) return null;
  return String(r.stdout || r.stderr || "").trim().split(/\r?\n/)[0] || null;
}

// The claude the operator's own login shell resolves (null when unknown).
export function operatorClaudePath(binary = "claude") {
  if (process.platform === "win32" || !/^[\w.-]+$/.test(binary)) return null;
  const r = spawnSync(process.env.SHELL || "/bin/bash", ["-lc", `command -v ${binary}`], {encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000});
  return r.status === 0 ? (String(r.stdout || "").split(/\r?\n/).map(x => x.trim()).filter(Boolean).pop() || null) : null;
}

// -> warning string or null. `roleBinary`/`operatorBinary` are injectable.
export function claudeCliDifferenceWarning({
  binary = "claude",
  roleBinary = resolveAgentBinary(binary),
  operatorBinary = operatorClaudePath(binary),
  versionOf = claudeCliVersion,
} = {}) {
  if (!operatorBinary || !roleBinary || operatorBinary === roleBinary) return null;
  const roleVersion = versionOf(roleBinary) || "unknown version";
  const operatorVersion = versionOf(operatorBinary) || "unknown version";
  if (roleVersion === operatorVersion) return null;
  return `the claude CLI the roles will run (${roleBinary}, ${roleVersion}) differs from the one on your PATH (${operatorBinary}, ${operatorVersion}); model aliases may resolve differently.`;
}
