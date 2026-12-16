import fs from 'node:fs';
import path from 'node:path';
import {__testables} from './idle-hang-watchdog.mjs';

// A session may override either threshold in milliseconds; zero disables it.
export function searchTimeout(value, fallback = 10 * 60_000) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function writeSearchIgnore(repo, mission) {
  if (!mission || !/^[\w.-]+$/.test(mission) || mission === '.' || mission === '..') return;
  const file = path.join(repo, '.autopilot', '.ignore');
  const text = `/*\n!/missions/\n/missions/*\n!/missions/${mission}/\n/missions/${mission}/*\n!/missions/${mission}/*.md\n`;
  fs.writeFileSync(file, text);
}

function scanSearchChildren(pid, watch, now) {
  const found = __testables.linuxDescendants(pid);
  if (found.unknown) return found;
  const entries = [];
  for (const entry of found.entries) {
    try {
      const stat = fs.readFileSync(`/proc/${entry.pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const start = Number(fields[19]);
      const name = path.basename(entry.cmdline.split(' ')[0]);
      if (!Number.isSafeInteger(start) || !name) return {unknown:true};
      const key = `${entry.pid}:${start}`;
      if (!watch.searchSeen.has(key)) watch.searchSeen.set(key, now);
      entries.push({pid:entry.pid, name, start, ageMs:now - watch.searchSeen.get(key)});
    } catch { return {unknown:true}; }
  }
  const liveKeys = new Set(entries.map(entry => `${entry.pid}:${entry.start}`));
  for (const key of watch.searchSeen.keys()) if (!liveKeys.has(key)) watch.searchSeen.delete(key);
  entries.sort((a,b) => b.start - a.start || b.pid - a.pid);
  return {entries};
}

function newestSearch(entries, agentPid) {
  return entries.filter(entry => entry.pid !== agentPid && ['rg', 'grep', 'find'].includes(entry.name))
    .sort((a,b) => b.start - a.start || b.pid - a.pid)[0];
}

export function killStuckSearch(watch, {now = Date.now(), silenceMs = 600000, childMs = 600000, platform = process.platform, scan, killFn = process.kill.bind(process)} = {}) {
  if (!watch || platform !== 'linux' || !(silenceMs > 0) || !(childMs > 0) || !Number.isInteger(watch.pid) || watch.pid <= 0) return [];
  watch.searchSeen ||= new Map();
  let found;
  try { found = scan ? scan(watch.pid) : scanSearchChildren(watch.pid, watch, now); } catch { return []; }
  if (found.unknown || now - (watch.lastSilenceResetAt ?? watch.lastActivityAt) < silenceMs) return [];
  const child = newestSearch(found.entries, watch.pid);
  if (!child || child.ageMs < childMs) return [];
  let current;
  try { current = scan ? scan(watch.pid) : scanSearchChildren(watch.pid, watch, now); } catch { return []; }
  const newest = current.entries && newestSearch(current.entries, watch.pid);
  if (current.unknown || !newest || newest.pid !== child.pid || newest.start !== child.start || newest.name !== child.name) return [];
  try { killFn(child.pid, 'SIGKILL'); } catch { return []; }
  return [{pid:child.pid, name:child.name}];
}
