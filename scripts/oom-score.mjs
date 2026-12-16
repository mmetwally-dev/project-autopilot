import fs from "node:fs";

// Best-effort Linux OOM score adjustment for a spawned child process so the
// kernel OOM killer picks heavy children (app-server, test suites, agent CLIs)
// before the orchestrator. Never throws; no-op outside Linux.
export function raiseChildOomScore(pid, delta = 300) {
  if (process.platform !== "linux") return false;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    const selfRaw = fs.readFileSync("/proc/self/oom_score_adj", "utf8").trim();
    const selfScore = Number.parseInt(selfRaw, 10);
    const base = Number.isFinite(selfScore) ? selfScore : 0;
    const target = Math.min(1000, Math.max(base + delta, 500));
    if (target <= base) return false;
    fs.writeFileSync(`/proc/${pid}/oom_score_adj`, String(target));
    return true;
  } catch {
    return false;
  }
}
