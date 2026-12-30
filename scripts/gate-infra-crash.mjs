// Backlog #7: a test runner whose worker was killed (out of memory, SIGKILL)
// is an infrastructure crash, not a code failure. Pure helpers: detect it,
// add a reduced-workers flag for the one automatic continuation, and describe
// the stop when the continuation crashes again.

import { parseVitestGateLog } from "./gate-log-parser.mjs";

export const GATE_INFRA_CRASH_CODE = "GATE_INFRA_CRASH";
export const REDUCED_WORKERS_FLAG = "--maxWorkers=2";

const CRASH_RES = [
  /Worker exited unexpectedly/i,
  /Worker forks emitted error/i,
  /Worker terminated due to reaching memory limit/i,
  /ERR_WORKER_OUT_OF_MEMORY/,
  /Jest worker encountered \d+ child process exception/i,
  /A jest worker process .*was terminated by another process/i,
];
const WORKERS_FLAG_RE = /(?:^|\s)(?:--max-?workers\b|--pool-?options\b|--workers\b|-w(?:\s|=|\d))/i;

function strip(text) {
  return String(text ?? "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

// Count failed tests/files/assertions the log reports (any > 0 = real failure).
export function countReportedFailures(logText) {
  const clean = strip(logText);
  const v = parseVitestGateLog(clean);
  let n = 0;
  if (v) {
    n += Number(v.failed) || 0;
    n += Array.isArray(v.failedFiles) ? v.failedFiles.length : 0;
    n += Number(v.summary?.tests?.failed) || 0;
    n += Number(v.summary?.files?.failed) || 0;
  }
  if (/^\s*(?:FAIL|FAILED)\s+\S/m.test(clean)) n += 1;
  if (/Failed Tests|AssertionError/.test(clean)) n += 1;
  if (/Tests:\s+[^\n]*\b\d+\s+failed/i.test(clean)) n += 1;
  return n;
}

// -> {infra:boolean, reason:string|null}. Infra = worker crash/OOM signature (or
// SIGKILL/137 exit) AND zero failed tests parsed.
export function detectTestInfraCrash({ logText = "", exitCode = null, signal = null } = {}) {
  if (exitCode === 0) return { infra: false, reason: null };
  const clean = strip(logText);
  const hit = CRASH_RES.find((re) => re.test(clean));
  const killed = signal === "SIGKILL" || exitCode === 137;
  if (!hit && !killed) return { infra: false, reason: null };
  if (countReportedFailures(clean) > 0) return { infra: false, reason: null };
  return {
    infra: true,
    reason: hit ? "test worker crashed (out of memory?)" : "test command killed (out of memory?)",
  };
}

// Add `--maxWorkers=2` to a vitest/jest command or `{files}` template unless a
// workers flag is already present. Returns {command, added}.
export function withReducedWorkers(command) {
  if (typeof command !== "string" || !command.trim()) return { command, added: false };
  if (!/\b(?:vitest|jest)\b/.test(command)) return { command, added: false };
  if (WORKERS_FLAG_RE.test(command)) return { command, added: false };
  const out = command.includes("{files}")
    ? command.replace("{files}", `${REDUCED_WORKERS_FLAG} {files}`)
    : `${command.trim()} ${REDUCED_WORKERS_FLAG}`;
  return { command: out, added: true };
}

export function infraCrashStopMessage(remaining) {
  const n = Number.isFinite(remaining) ? String(remaining) : "an unknown number of";
  return `gate infrastructure crash (out of memory?): ${n} test files not run — resume with ap run to continue only the remaining files`;
}
