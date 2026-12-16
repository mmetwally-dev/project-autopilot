import fs from "node:fs";
import { parseGateCountsFromLog } from "./gate-log-parser.mjs";

// Pair results by position: configured commands may legitimately be repeated.
// Backlog #4: stated by the gate log, the gate_result event and the WATCH-REPORT gate line.
export const DOCS_ONLY_SKIP_NOTE = "full suite skipped: docs-only change since last green run";
const SERVER_OUTPUT_MARKER = "--- last server output ---";
const HTTP_REQUEST_LINE_RE = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/\S*/;
const CRASH_ERROR_LINE_RE = /\b(?:error|EADDRINUSE|EACCES|ENOENT|ECONNREFUSED|exception|panic|fatal|unhandled|segmentation fault|killed|cannot find module)\b|^(?:Error|TypeError|SyntaxError|ReferenceError|RangeError):/i;

function summarizeAppServerFailure(lines) {
  const markerIdx = lines.indexOf(SERVER_OUTPUT_MARKER);
  const headerLines = markerIdx >= 0 ? lines.slice(0, markerIdx) : lines;
  const serverLines = markerIdx >= 0 ? lines.slice(markerIdx + 1) : [];
  const verdict = headerLines.find((s) => /^app_server:/i.test(s)) || headerLines[0] || "";
  if (!verdict) return null;

  if (/^app_server:\s*not ready after\b/i.test(verdict)) {
    const requests = serverLines.filter((s) => HTTP_REQUEST_LINE_RE.test(s));
    return requests.length ? [verdict, ...requests.slice(-2)] : [verdict];
  }

  if (/^app_server:\s*the start command (?:exited|could not start)\b/i.test(verdict)) {
    const crashErrors = serverLines.filter((s) => CRASH_ERROR_LINE_RE.test(s));
    const detail = (crashErrors.length ? crashErrors : serverLines).slice(-2);
    return [verdict, ...detail];
  }

  if (/^app_server:/i.test(verdict)) return [verdict];
  return null;
}

export function gateCommandLines(commands, results) {
  const done = Array.isArray(results) ? results : [];
  const ordered = Array.isArray(commands) && commands.length ? commands : done.map(r => r.command);
  return ordered.map((command, index) => {
    const r = done[index];
    if (!r) return `NOT RUN ${command}`;
    const isOomKilled = !r.ok && !r.timedOut && !r.shellBlocked && (r.signal === "SIGKILL" || r.exitCode === 137 || r.reason === "out-of-memory");
    let line = `${r.ok ? "PASS" : (isOomKilled ? "FAIL (out of memory (killed))" : `FAIL (exit ${r.exitCode ?? "?"})`)} ${command}`;
    let text = "";
    try { if (r.logFile) text = fs.readFileSync(r.logFile, "utf8"); } catch {}
    text ||= String(r.tail || "");
    const counts = parseGateCountsFromLog(text);
    if (counts?.tests) line += ` · ${counts.tests.passed}/${counts.tests.total} tests passed, ${counts.tests.failed} failed (${counts.files.passed}/${counts.files.total} files)`;
    else if (counts?.files) line += ` · ${counts.files.passed}/${counts.files.total} runs, ${counts.files.failed} failed`;
    if (!r.ok) {
      const tail = String(r.tail || text).replace(/\x1b\[[0-9;]*m/g, "");
      const lines = tail.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const isAppServer = command === "app_server.start_command" || r.command === "app_server.start_command";
      const appSelected = isAppServer ? summarizeAppServerFailure(lines) : null;
      const errors = appSelected ? [] : lines.filter(s => /\berror\b|\bTS\d+\b|^FAIL\b|\bfailed\b|exception/i.test(s));
      const selected = appSelected || (errors.length ? errors : lines).slice(0, 3);
      if (selected.length) line += ` · ${selected.join(" | ")}`;
    }
    return line;
  });
}
