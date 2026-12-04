import fs from "node:fs";
import { parseGateCountsFromLog } from "./gate-log-parser.mjs";

// Pair results by position: configured commands may legitimately be repeated.
// Backlog #4: stated by the gate log, the gate_result event and the WATCH-REPORT gate line.
export const DOCS_ONLY_SKIP_NOTE = "full suite skipped: docs-only change since last green run";
export function gateCommandLines(commands, results) {
  const done = Array.isArray(results) ? results : [];
  const ordered = Array.isArray(commands) && commands.length ? commands : done.map(r => r.command);
  return ordered.map((command, index) => {
    const r = done[index];
    if (!r) return `NOT RUN ${command}`;
    let line = `${r.ok ? "PASS" : `FAIL (exit ${r.exitCode ?? "?"})`} ${command}`;
    let text = "";
    try { if (r.logFile) text = fs.readFileSync(r.logFile, "utf8"); } catch {}
    text ||= String(r.tail || "");
    const counts = parseGateCountsFromLog(text);
    if (counts?.tests) line += ` · ${counts.tests.passed}/${counts.tests.total} tests passed, ${counts.tests.failed} failed (${counts.files.passed}/${counts.files.total} files)`;
    else if (counts?.files) line += ` · ${counts.files.passed}/${counts.files.total} runs, ${counts.files.failed} failed`;
    if (!r.ok) {
      const tail = String(r.tail || text).replace(/\x1b\[[0-9;]*m/g, "");
      const lines = tail.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const errors = lines.filter(s => /\berror\b|\bTS\d+\b|^FAIL\b|\bfailed\b|exception/i.test(s));
      const selected = (errors.length ? errors : lines).slice(0, 3);
      if (selected.length) line += ` · ${selected.join(" | ")}`;
    }
    return line;
  });
}
