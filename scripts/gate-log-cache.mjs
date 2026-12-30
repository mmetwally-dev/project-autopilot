import fs from "node:fs";
import { parseGateCountsFromLog } from "./gate-log-parser.mjs";

// Backlog #7: a finished gate log never changes, yet every WATCH-REPORT render
// re-read and re-parsed all of them (hundreds of MB over a long mission). Parse
// results are cached per log file, keyed on path + size + mtimeMs; a log whose
// size or mtime changed (a running gate) is re-read. Bounded LRU.
const MAX_ENTRIES = 2000;
const MAX_CACHED_TEXT = 256 * 1024; // larger logs keep counts only; text is re-read on demand
const cache = new Map(); // path -> { size, mtimeMs, counts, text|null }
export const gateLogCacheStats = { reads: 0, hits: 0 };

export function clearGateLogCache() {
  cache.clear();
  gateLogCacheStats.reads = 0;
  gateLogCacheStats.hits = 0;
}

// First error-looking lines / first lines of a log, exactly as the gate report's
// failure summary selects them (same ANSI strip, trim and filter).
const ERROR_LINE_RE = /\berror\b|\bTS\d+\b|^FAIL\b|\bfailed\b|exception/i;
function failureLinesOf(text) {
  const lines = String(text).replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const errors = [];
  for (const l of lines) { if (ERROR_LINE_RE.test(l)) { errors.push(l); if (errors.length >= 3) break; } }
  return { errors, head: lines.slice(0, 3) };
}

function statKey(file) {
  try {
    const st = fs.statSync(file);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch { return null; }
}

function entryFor(file) {
  if (typeof file !== "string" || !file) return null;
  const key = statKey(file);
  if (!key) { cache.delete(file); return null; }
  const hit = cache.get(file);
  if (hit && hit.size === key.size && hit.mtimeMs === key.mtimeMs) {
    cache.delete(file); cache.set(file, hit); // refresh LRU position
    gateLogCacheStats.hits++;
    return hit;
  }
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { return null; }
  gateLogCacheStats.reads++;
  const entry = {
    ...key,
    counts: parseGateCountsFromLog(text),
    fail: failureLinesOf(text),
    text: text.length <= MAX_CACHED_TEXT ? text : null,
    empty: text === "",
  };
  cache.delete(file);
  cache.set(file, entry);
  while (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
  return entry;
}

// Same value as `parseGateCountsFromLog(readFileSync(file, "utf8"))`, or
// undefined when the file is missing/unreadable/empty (callers fall back).
export function gateLogCounts(file) {
  const e = entryFor(file);
  if (!e || e.empty) return undefined;
  return e.counts;
}

// Log text (re-read for logs too large to keep), "" when unavailable.
export function gateLogText(file) {
  const e = entryFor(file);
  if (!e) return "";
  if (e.text != null) return e.text;
  try { gateLogCacheStats.reads++; return fs.readFileSync(file, "utf8"); } catch { return ""; }
}

// { errors, head } (<= 3 lines each) for a gate log, or null when unavailable.
export function gateLogFailureLines(file) {
  const e = entryFor(file);
  return e && !e.empty ? e.fail : null;
}
