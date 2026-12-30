// Backlog #3 (j): early-FULL promotion for near-full related retry gates.
//
// A related retry gate hands vitest a list of changed/unresolved/reader files;
// vitest then selects every test file whose import graph reaches them, which
// can be most of the suite. When tests.retry_full_selected_ratio is set, one
// bounded listing child (selected-ratio-lister.mjs, the target checkout's own
// vitest, NO test executed) counts selected vs. eligible specs; at or above
// the threshold the attempt runs the FULL gate instead, so its result can be
// the final one (a non-related PASS needs no full confirmation).
//
// Everything here is fail-safe: any problem keeps the already-derived RELATED
// gate (outcome "fallback", with a reason). Shared by the standalone and the
// SpecKit loops through gatesSkippingDocsOnly().
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createGateShell } from "./gate-shell.mjs";
import { runGuardedCommand } from "./guarded-command.mjs";
import { withAutopilotExclude } from "./gate-autopilot-exclude.mjs";
import { tokenizeSimpleCommand, unquoteToken, normalizeRepoPath, matchesFullGatePath } from "./related-gate.mjs";
import { SELECTED_RATIO_MARKER } from "./selected-ratio-lister.mjs";

export const SELECTED_RATIO_MIN_INPUTS = 20;
export const SELECTED_RATIO_TIMEOUT_MS = 90_000;
export const SELECTED_RATIO_MIN_AVAILABLE_BYTES = 2 * 1024 * 1024 * 1024;

const LISTER_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "selected-ratio-lister.mjs");

// Probe only when it can pay off: a large input set, or a data file that has
// readers (a single i18n/JSON file can pull in most of the suite).
// Backlog #3 (k): also probe when any input matches tests.retry_selected_ratio_paths.
export function shouldProbeSelectedRatio(sel, ratio, paths = []) {
  if (ratio === null || ratio === undefined) return false;
  if (!sel || sel.mode !== "related" || !Array.isArray(sel.files)) return false;
  const hasDataReaders = Array.isArray(sel.dataFiles) && sel.dataFiles.length > 0
    && Array.isArray(sel.pathReaders) && sel.pathReaders.length > 0;
  const inWidePath = Array.isArray(paths) && paths.length > 0 && sel.files.some((f) => matchesFullGatePath(f, paths));
  return sel.files.length >= SELECTED_RATIO_MIN_INPUTS || hasDataReaders || inWidePath;
}

// Accept exactly one directly supported vitest related command (what
// deriveVitestRelatedTemplate produces, plus the injected autopilot exclude)
// whose positional files are exactly the selector's inputs. Returns
// {ok:true, exclude, config} or {ok:false, reason}.
export function parseListerCommand(testCommands, files) {
  const unsupported = (why) => ({ ok: false, reason: `unsupported_command: ${why}` });
  if (!Array.isArray(testCommands) || testCommands.length !== 1) return unsupported("expected exactly one test command");
  const tokens = tokenizeSimpleCommand(withAutopilotExclude(String(testCommands[0]).trim()));
  if (!tokens || !tokens.length) return unsupported("unparseable");
  let i = 0;
  if (["npx", "yarn", "bunx"].includes(tokens[i])) i += 1;
  else if (tokens[i] === "pnpm" && tokens[i + 1] === "exec") i += 2;
  if (!/^(?:\.\/node_modules\/\.bin\/)?vitest$/.test(unquoteToken(tokens[i] || ""))) return unsupported("not a direct vitest command");
  i += 1;
  if (tokens[i] !== "related") return unsupported("not `vitest related`");
  i += 1;
  const exclude = [];
  let config = null;
  const positional = [];
  for (; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--run") continue;
    if (!tok.startsWith("-") || /^["']/.test(tok)) { positional.push(normalizeRepoPath(unquoteToken(tok))); continue; }
    const eq = tok.indexOf("=");
    const name = eq > 0 ? tok.slice(0, eq) : tok;
    if (name !== "--exclude" && name !== "--config" && name !== "-c") return unsupported(`flag ${name}`);
    let value = eq > 0 ? tok.slice(eq + 1) : tokens[++i];
    if (value === undefined) return unsupported(`flag ${name} without a value`);
    value = unquoteToken(value);
    if (name === "--exclude") exclude.push(value);
    else config = value;
  }
  const want = [...(files || [])].map(normalizeRepoPath).sort();
  const got = [...positional].sort();
  if (want.length === 0 || want.length !== got.length || want.some((f, k) => f !== got[k])) return unsupported("command files differ from the selector inputs");
  return { ok: true, exclude, config };
}

function readNumberFile(file) {
  try {
    const raw = fs.readFileSync(file, "utf8").trim();
    if (!/^\d+$/.test(raw)) return null;
    return Number(raw);
  } catch { return null; }
}

// Available memory = the tighter of the host (MemAvailable) and the cgroup
// headroom (limit - usage), when either is readable; os.freemem() otherwise.
export function readAvailableMemoryBytes() {
  const candidates = [];
  try {
    const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(fs.readFileSync("/proc/meminfo", "utf8"));
    if (m) candidates.push(Number(m[1]) * 1024);
  } catch { /* not linux */ }
  const HUGE = 2 ** 60;
  const v2max = fs.existsSync("/sys/fs/cgroup/memory.max") ? fs.readFileSync("/sys/fs/cgroup/memory.max", "utf8").trim() : null;
  if (v2max && /^\d+$/.test(v2max) && Number(v2max) < HUGE) {
    const cur = readNumberFile("/sys/fs/cgroup/memory.current");
    if (cur !== null) candidates.push(Number(v2max) - cur);
  }
  const v1max = readNumberFile("/sys/fs/cgroup/memory/memory.limit_in_bytes");
  if (v1max !== null && v1max < HUGE) {
    const cur = readNumberFile("/sys/fs/cgroup/memory/memory.usage_in_bytes");
    if (cur !== null) candidates.push(v1max - cur);
  }
  if (!candidates.length) candidates.push(os.freemem());
  return Math.max(0, Math.min(...candidates));
}

export function parseListerOutput(text) {
  if (typeof text !== "string") return null;
  const lines = text.split(/\r?\n/).filter((l) => l.startsWith(SELECTED_RATIO_MARKER));
  if (!lines.length) return null;
  try {
    const parsed = JSON.parse(lines[lines.length - 1].slice(SELECTED_RATIO_MARKER.length));
    if (!parsed || !Number.isInteger(parsed.selected) || !Number.isInteger(parsed.total)) return null;
    if (parsed.selected < 0 || parsed.total < 0 || parsed.selected > parsed.total) return null;
    return { selected: parsed.selected, total: parsed.total };
  } catch { return null; }
}

function shQuote(s) { return `'${String(s).replace(/'/g, `'\\''`)}'`; }

// Default runner: the gate's guarded environment + network policy, output
// collected silently, whole process tree killed on timeout.
function defaultRun(repo, config) {
  return async (command, { timeoutMs }) => {
    const { env, shellGuard } = createGateShell(repo, repo, config?.gates?.network_isolation !== false, config?.gates?.env_allowlist || []);
    return runGuardedCommand(repo, command, env, shellGuard, {
      label: "gates.selected_ratio_probe", capture: true, collectOutput: true, silent: true, killTree: true, timeoutMs,
    });
  };
}

// Returns {promote, outcome: "promoted"|"kept_related"|"fallback", reason?,
// selected?, total?, threshold, inputs, elapsedMs}. Never throws.
export async function probeSelectedRatio({ repo, config, sel, ratio, env = process.env, readMemory = readAvailableMemoryBytes, run = null, now = Date.now } = {}) {
  const t0 = now();
  const finish = (r) => ({ promote: false, threshold: ratio, inputs: sel?.files?.length ?? 0, elapsedMs: now() - t0, ...r });
  const fallback = (reason, extra = {}) => finish({ outcome: "fallback", reason, ...extra });
  let specDir = null;
  try {
    const parsed = parseListerCommand(sel.testCommands, sel.files);
    if (!parsed.ok) return fallback(parsed.reason);
    const { exclude, config: cfg } = parsed;
    const seamMem = env.AUTOPILOT_TEST_SELECTED_RATIO_AVAILABLE_BYTES;
    const available = seamMem !== undefined && seamMem !== "" ? Number(seamMem) : readMemory();
    if (!Number.isFinite(available) || available < SELECTED_RATIO_MIN_AVAILABLE_BYTES) {
      return fallback("low_memory", { availableBytes: Number.isFinite(available) ? available : null });
    }
    const seamTimeout = Number(env.AUTOPILOT_TEST_SELECTED_RATIO_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(seamTimeout) && seamTimeout > 0 ? seamTimeout : SELECTED_RATIO_TIMEOUT_MS;
    specDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-selected-ratio-"));
    const specFile = path.join(specDir, "spec.json");
    fs.writeFileSync(specFile, JSON.stringify({ repo, files: sel.files, exclude, config: cfg }));
    const command = `${shQuote(process.execPath)} ${shQuote(env.AUTOPILOT_TEST_SELECTED_RATIO_LISTER || LISTER_PATH)} ${shQuote(specFile)}`;
    let res;
    try {
      res = await (run || defaultRun(repo, config))(command, { timeoutMs });
    } catch (err) {
      return fallback(`spawn_failed: ${err?.message || err}`);
    }
    if (res?.timedOut) return fallback("timeout");
    if (res?.shellBlocked) return fallback("guard_blocked");
    if (res?.signal === "SIGKILL" || res?.status === 137) return fallback("killed_or_oom");
    if (res?.status !== 0) return fallback(`child_failed: exit ${res?.status}`);
    const counts = parseListerOutput(res.output ?? res.stdout ?? "");
    if (!counts) return fallback("invalid_output");
    if (counts.total === 0) return fallback("zero_eligible");
    const promote = counts.selected >= ratio * counts.total - 1e-9;
    return finish({ promote, outcome: promote ? "promoted" : "kept_related", selected: counts.selected, total: counts.total });
  } catch (err) {
    return fallback(`probe_error: ${err?.message || err}`);
  } finally {
    if (specDir) { try { fs.rmSync(specDir, { recursive: true, force: true }); } catch { /* best effort */ } }
  }
}
