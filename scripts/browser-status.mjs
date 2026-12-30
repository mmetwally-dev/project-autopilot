// Pure helpers for the WATCH-REPORT "Browser:" header line (backlog #5).
// No I/O, never blocks a mission: they only describe whether the verifier's
// browser check can run, so the report can warn and the verifier can continue
// as a manual check.
import { describeBrowserStatus } from "./playwright-runtime.mjs";

export const DEFAULT_MIGRATION_PATHS = ["**/migrations/**"];

export const DB_BLOCKED_LINE = "⚠ browser check blocked: mission contains database changes but no disposable DB preparation is configured";

export function globToRegExp(glob) {
  let re = "";
  const g = String(glob).replace(/\\/g, "/").replace(/^\.\//, "");
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === "*") {
      if (g[i + 1] === "*") {
        i++;
        if (g[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

export function migrationPathsFor(appCfg) {
  const raw = appCfg?.migration_paths;
  const list = Array.isArray(raw) ? raw.filter((p) => typeof p === "string" && p.trim()) : [];
  return list.length ? list : DEFAULT_MIGRATION_PATHS;
}

export function deltaTouchesMigrations(deltaPaths, patterns) {
  const res = (patterns || []).map(globToRegExp);
  return (deltaPaths || []).some((p) => {
    const norm = String(p || "").replace(/\\/g, "/").replace(/^\.\//, "");
    return norm && res.some((r) => r.test(norm));
  });
}

export function dbPreparationConfigured(appCfg) {
  return typeof appCfg?.prepare_command === "string" && appCfg.prepare_command.trim().length > 0;
}

// Returns {state, line, fix, reason}. `state` is one of ok | browser-missing |
// module-missing | db-blocked. The early DB warning only applies when an app
// server is configured (otherwise there is no browser check to block).
export const DB_PREPARE_FAILED_LINE = "⚠ database-backed browser check unavailable — verifier DB preparation failed";

// `dbPrepare` (backlog #6) is the orchestrator's prepare_command outcome for
// this verifier run: {state: "prepared"|"failed"|"timeout"|"env-missing"}.
export function buildBrowserStatus({ runtime, skillRoot = null, appCfg = null, deltaPaths = [], dbPrepare = null } = {}) {
  if (dbPrepare?.state === "skipped") {
    return { state: "skipped", line: "Browser check not required for this phase", fix: null, reason: dbPrepare.reason || "verifier stack intentionally skipped" };
  }
  if (appCfg && dbPrepare && ["failed", "timeout", "env-missing"].includes(dbPrepare.state)) {
    const cmd = String(appCfg.prepare_command || "").trim();
    return { state: "db-prepare-failed", line: DB_PREPARE_FAILED_LINE, fix: cmd ? `run ${cmd}` : null, reason: "verifier DB preparation failed" };
  }
  if (appCfg && dbPrepare?.state === "prepared") {
    const base = describeBrowserStatus(runtime, { skillRoot });
    if (base.state === "ok") return { ...base, line: `${base.line} · verifier database prepared` };
    return base;
  }
  if (appCfg && !dbPreparationConfigured(appCfg) && deltaTouchesMigrations(typeof deltaPaths === "function" ? deltaPaths() : deltaPaths, migrationPathsFor(appCfg))) {
    return { state: "db-blocked", line: DB_BLOCKED_LINE, fix: null, reason: "database changes, no DB preparation" };
  }
  return describeBrowserStatus(runtime, { skillRoot });
}
