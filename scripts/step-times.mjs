#!/usr/bin/env node
// Backlog #27 / #26: read-only. Sums `step` watch events by step name and lists
// gaps between work intervals (role runs, gates, prechecks, steps) that no
// event covers. Usage: node scripts/step-times.mjs <missionDir> [--min-gap-s N] [--max-gap-min N] [--top N]
import fs from "node:fs";
import path from "node:path";

const ms = (v) => { const t = Date.parse(v); return Number.isFinite(t) ? t : null; };

export function readJsonl(file) {
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
  const out = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip a torn line */ }
  }
  return out;
}

function readRunIntervals(missionDir) {
  const out = [];
  const runsDir = path.join(missionDir, "runs");
  let names = [];
  try { names = fs.readdirSync(runsDir); } catch { return out; }
  for (const n of names) {
    try {
      const st = JSON.parse(fs.readFileSync(path.join(runsDir, n, "status.json"), "utf8"));
      const a = ms(st.started_at), b = ms(st.updated_at);
      if (a != null && b != null && b >= a) out.push({ start: a, end: b, label: `run:${st.role || n}` });
    } catch { /* ignore */ }
  }
  return out;
}

export function analyze(missionDir, { minGapMs = 5000, maxGapMs = 600000 } = {}) {
  const events = readJsonl(path.join(missionDir, "watch-events.jsonl"));
  const intervals = readRunIntervals(missionDir);
  const steps = new Map();
  const open = { gate: [], precheck: [] };
  for (const e of events) {
    const at = ms(e.at);
    if (at == null) continue;
    if (e.type === "step") {
      const d = Number.isFinite(e.durationMs) ? e.durationMs : 0;
      const s = steps.get(e.step) || { count: 0, totalMs: 0, timed: 0 };
      s.count++; s.totalMs += d; if (Number.isFinite(e.durationMs)) s.timed++;
      steps.set(e.step, s);
      if (d > 0) intervals.push({ start: at - d, end: at, label: `step:${e.step}` });
    } else if (e.type === "gate_start") open.gate.push(at);
    else if (e.type === "gate_result") {
      const st = open.gate.pop();
      const start = Number.isFinite(e.durationMs) ? at - e.durationMs : st;
      if (start != null) intervals.push({ start, end: at, label: "gate" });
    } else if (e.type === "precheck_start") open.precheck.push(at);
    else if (e.type === "precheck") {
      const st = open.precheck.pop();
      const start = Number.isFinite(e.durationMs) ? at - e.durationMs : st;
      if (start != null) intervals.push({ start, end: at, label: "precheck" });
    } else if (e.type === "selected_ratio_probe" && Number.isFinite(e.elapsedMs)) {
      intervals.push({ start: at - e.elapsedMs, end: at, label: "step:selected_ratio_probe" });
    }
  }
  intervals.sort((x, y) => x.start - y.start || x.end - y.end);
  const gaps = [];
  let cover = null; // {end,label}
  for (const iv of intervals) {
    if (cover && iv.start - cover.end >= minGapMs && iv.start - cover.end <= maxGapMs) {
      gaps.push({ ms: iv.start - cover.end, from: cover.label, to: iv.label, at: new Date(cover.end).toISOString() });
    }
    if (!cover || iv.end > cover.end) cover = { end: iv.end, label: iv.label };
  }
  return { steps, gaps, intervalCount: intervals.length };
}

const fmt = (v) => {
  const s = Math.round(v / 1000);
  return s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m` : s >= 60 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s` : `${s}s`;
};

export function render({ steps, gaps, intervalCount }, top = 15) {
  const lines = ["Step events (type: count, total, avg)"];
  const rows = [...steps.entries()].sort((a, b) => b[1].totalMs - a[1].totalMs);
  if (!rows.length) lines.push("  (none)");
  for (const [name, v] of rows) lines.push(`  ${name.padEnd(22)} ${String(v.count).padStart(5)}  ${fmt(v.totalMs).padStart(7)}  avg ${fmt(v.timed ? v.totalMs / v.timed : 0)}`);
  const total = gaps.reduce((a, g) => a + g.ms, 0);
  lines.push("", `Uncovered gaps: ${gaps.length}, total ${fmt(total)} (over ${intervalCount} intervals)`);
  const byPair = new Map();
  for (const g of gaps) { const k = `${g.from} -> ${g.to}`; const p = byPair.get(k) || { n: 0, ms: 0 }; p.n++; p.ms += g.ms; byPair.set(k, p); }
  for (const [k, p] of [...byPair.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, top)) lines.push(`  ${k}: ${p.n} x avg ${fmt(p.ms / p.n)} = ${fmt(p.ms)}`);
  lines.push("", "Largest single gaps");
  for (const g of [...gaps].sort((a, b) => b.ms - a.ms).slice(0, top)) lines.push(`  ${fmt(g.ms).padStart(7)}  ${g.at}  ${g.from} -> ${g.to}`);
  return lines.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  const args = process.argv.slice(2);
  const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? Number(args[i + 1]) : d; };
  const dir = args.find((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
  if (!dir) { console.error("usage: step-times.mjs <missionDir> [--min-gap-s N] [--max-gap-min N] [--top N]"); process.exit(2); }
  const r = analyze(dir, { minGapMs: opt("--min-gap-s", 5) * 1000, maxGapMs: opt("--max-gap-min", 10) * 60000 });
  console.log(render(r, opt("--top", 15)));
}
