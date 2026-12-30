import fs from "node:fs";
import path from "node:path";

import { updateSummary } from "./watch-summary.mjs";

export function localIso(d = new Date()) {
  const offset = -d.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function appendWatchEvent(missionDir, event) {
  const eventsDir = path.join(missionDir, "watch-events.jsonl");
  fs.mkdirSync(path.dirname(eventsDir), { recursive: true });
  const enriched = {
    ...event,
    at: event.at ?? localIso(),
  };
  let line = JSON.stringify(enriched) + "\n";
  // If an existing non-empty feed ends with a partial line (no trailing '\n'),
  // prepend '\n' so the new JSON event starts on its own line rather than fusing
  // into the fragment and being skipped as malformed.
  try {
    const fd = fs.openSync(eventsDir, "r");
    try {
      const st = fs.fstatSync(fd);
      if (st.size > 0) {
        const lastByte = Buffer.allocUnsafe(1);
        if (fs.readSync(fd, lastByte, 0, 1, st.size - 1) === 1 && lastByte[0] !== 0x0a) {
          line = "\n" + line;
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch { /* missing/unreadable file: proceed with normal append */ }
  fs.appendFileSync(eventsDir, line);
  // Mission 094 Phase 3 task 3.2: events feed changed, refresh the summary
  // cache so a later render stays cached. Best-effort; never breaks callers.
  // Backlog #6c: `step` events are never rendered in WATCH-REPORT.md (they remain
  // verbatim in watch-events.jsonl); skip the synchronous summary rewrite here
  // and let the next summary refresh/peek catch up via byte offset.
  if (enriched.type !== "step") {
    try {
      const missionDirNorm = path.resolve(missionDir);
      const missionsDir = path.dirname(missionDirNorm);
      const autopilotDir = path.dirname(missionsDir);
      if (path.basename(missionsDir) === "missions" && path.basename(autopilotDir) === ".autopilot") {
        const repo = path.dirname(autopilotDir);
        const mission = path.basename(missionDirNorm);
        updateSummary(repo, mission);
      }
    } catch { /* ignore */ }
  }
}