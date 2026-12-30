import fs from "node:fs";
import { parseGateCountsFromLog } from "./gate-log-parser.mjs";
import { gateLogCounts, gateLogText, gateLogFailureLines } from "./gate-log-cache.mjs";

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

const VALUE_FLAGS = new Set([
  "--exclude", "--config", "-c", "--root", "-r", "--dir",
  "--reporter", "--outputFile", "--environment", "--pool",
  "--maxWorkers", "--minWorkers", "--maxConcurrency", "--testTimeout",
  "--hookTimeout", "--teardownTimeout", "--shard", "--project",
  "--mode", "--bail", "--retry", "--sequence",
  "--testPathPattern", "--testNamePattern", "-t",
]);

const RUNNER_SUBCOMMANDS = new Set([
  "npx", "pnpm", "yarn", "bun", "bunx", "npm", "exec",
  "vitest", "jest", "mocha", "ava", "pytest",
  "related", "run", "test", "ci",
]);

function tokenizeCommand(cmd) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && quote === '"' && i + 1 < cmd.length) {
        cur += cmd[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ""; }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function unquoteToken(tok) {
  if (tok.length >= 2 && ((tok.startsWith('"') && tok.endsWith('"')) || (tok.startsWith("'") && tok.endsWith("'")))) {
    return tok.slice(1, -1);
  }
  return tok;
}

/** Shorten long multi-file/related test commands for brief/report display while keeping the full command in gate logs. */
export function shortenGateCommand(command, { maxChars = 240, maxPreviewFiles = 5 } = {}) {
  if (typeof command !== "string") return "";
  const trimmed = command.trim();
  if (!trimmed || trimmed.length <= maxChars) return trimmed;

  const tokens = tokenizeCommand(trimmed);
  const cmdPrefix = [];
  const fileArgs = [];
  let pastOptions = false;
  let inFiles = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (pastOptions) {
      fileArgs.push(tok);
      continue;
    }
    if (tok === "--") {
      pastOptions = true;
      inFiles = true;
      continue;
    }
    if (tok.startsWith("-")) {
      if (tok === "--run" || tok === "--findRelatedTests" || tok === "--runTestsByPath") {
        cmdPrefix.push(tok);
      }
      if (!tok.includes("=") && VALUE_FLAGS.has(tok) && i + 1 < tokens.length) {
        i += 1;
      }
      continue;
    }
    if (!inFiles) {
      const bare = unquoteToken(tok);
      if (tok === bare && !bare.includes("/") && !bare.includes("\\") && !bare.includes(".") && RUNNER_SUBCOMMANDS.has(bare)) {
        cmdPrefix.push(tok);
        continue;
      }
      inFiles = true;
    }
    fileArgs.push(tok);
  }

  if (fileArgs.length > maxPreviewFiles || (fileArgs.length >= 2 && trimmed.length > maxChars)) {
    const prefix = cmdPrefix.length ? cmdPrefix.join(" ") : tokens[0];
    let preview = fileArgs.slice(0, maxPreviewFiles).map(unquoteToken).join(", ");
    if (preview.length > 400) preview = preview.slice(0, 397).trimEnd();
    return `${prefix} … (${fileArgs.length} files: ${preview}…)`;
  }
  return `${trimmed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export function extractGateFailureLines(tail, { isAppServer = false } = {}) {
  const clean = String(tail || "").replace(/\x1b\[[0-9;]*m/g, "");
  const lines = clean.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const appSelected = isAppServer ? summarizeAppServerFailure(lines) : null;
  const errors = appSelected ? [] : lines.filter(s => /\berror\b|\bTS\d+\b|^FAIL\b|\bfailed\b|exception/i.test(s));
  return appSelected || (errors.length ? errors : lines).slice(0, 3);
}

export function gateCommandLines(commands, results) {
  const done = Array.isArray(results) ? results : [];
  const ordered = Array.isArray(commands) && commands.length ? commands : done.map(r => r.command);
  return ordered.map((command, index) => {
    const r = done[index];
    const displayCmd = shortenGateCommand(command);
    if (!r) return `NOT RUN ${displayCmd}`;
    const isOomKilled = !r.ok && !r.timedOut && !r.shellBlocked && (r.signal === "SIGKILL" || r.exitCode === 137 || r.reason === "out-of-memory");
    let line = `${r.ok ? "PASS" : (isOomKilled ? "FAIL (out of memory (killed))" : `FAIL (exit ${r.exitCode ?? "?"})`)} ${displayCmd}`;
    // Backlog #7: finished gate logs are parsed once (cache keyed on path+size+mtime).
    let counts = r.logFile ? gateLogCounts(r.logFile) : undefined;
    let text = null; // loaded lazily, only the failing-line summary below needs it
    if (counts === undefined) {
      if (r._summaryCounts !== undefined) {
        counts = r._summaryCounts;
      } else {
        text = String(r.tail || "");
        counts = parseGateCountsFromLog(text);
      }
    }
    if (counts?.tests) line += ` · ${counts.tests.passed}/${counts.tests.total} tests passed, ${counts.tests.failed} failed (${counts.files.passed}/${counts.files.total} files)`;
    else if (counts?.files) line += ` · ${counts.files.passed}/${counts.files.total} runs, ${counts.files.failed} failed`;
    if (!r.ok) {
      const isAppServer = command === "app_server.start_command" || r.command === "app_server.start_command";
      let selected;
      if (isAppServer && Array.isArray(r._summaryAppServerFailureLines)) {
        selected = r._summaryAppServerFailureLines;
      } else if (Array.isArray(r._summaryFailureLines)) {
        selected = r._summaryFailureLines;
      } else {
        const cachedFail = (!r.tail && !isAppServer && text === null && r.logFile) ? gateLogFailureLines(r.logFile) : null;
        if (cachedFail) {
          // Backlog #7: same selection as below, from the cached per-log summary.
          selected = cachedFail.errors.length ? cachedFail.errors : cachedFail.head;
        } else {
          if (text === null) text = r.logFile ? gateLogText(r.logFile) : "";
          selected = extractGateFailureLines(r.tail || text, { isAppServer });
        }
      }
      if (selected.length) line += ` · ${selected.join(" | ")}`;
    }
    return line;
  });
}
