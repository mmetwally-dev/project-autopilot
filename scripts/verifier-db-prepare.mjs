// Backlog #6 (skill side): project-defined DB hooks around the verifier's
// app-server. The skill never creates, resets or deletes a database itself: it
// only runs `tests.app_server.prepare_command` (before the app-server starts)
// and `cleanup_command` (after it stops) when the MISSION delta touched
// `migration_paths`. The hooks get the app-server env (env_file + env) and
// AP_MIGRATIONS_DIGEST so the PROJECT decides between "reset + bootstrap" and
// "only start". Hook output goes to a log file (redacted), never to briefs or
// WATCH-REPORT. Everything here is warning-only: nothing throws, nothing
// blocks, fails or escalates a phase or mission.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { parseEnvFile, maskSecrets } from "./app-server.mjs";
import { globToRegExp, migrationPathsFor, deltaTouchesMigrations } from "./browser-status.mjs";

export const DEFAULT_PREPARE_TIMEOUT_MS = 600000;
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", ".turbo", ".autopilot"]);
const MAX_FILES = 50000;
const OUTPUT_KEEP = 1_000_000;

// Static directory/file prefix of a glob: the leading segments without glob
// characters. "" = starts with a glob (walk from the repo root).
export function staticPrefix(pattern) {
  const segs = String(pattern).replace(/\\/g, "/").replace(/^\.\//, "").split("/");
  const out = [];
  for (const seg of segs) { if (/[*?[\]{}]/.test(seg)) break; out.push(seg); }
  return out.join("/");
}

// sha256 over the sorted matching files' repo-relative paths + contents.
// Changes only when a migration file is added, removed, renamed or edited.
// Walks only each pattern's static prefix. If the entry cap is hit the result
// is {partial: true} with a digest that is different on every call, so the
// project re-prepares instead of trusting an incomplete digest.
export function computeMigrationsDigest(repo, patterns, { maxFiles = MAX_FILES } = {}) {
  const res = (patterns || []).map(globToRegExp);
  const hash = crypto.createHash("sha256");
  const found = new Set();
  let seen = 0;
  let partial = false;
  const walk = (dir, rel) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (partial) return;
      if (++seen > maxFiles) { partial = true; return; }
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(path.join(dir, e.name), r); }
      else if (e.isFile() && res.some((re) => re.test(r))) found.add(r);
    }
  };
  const roots = new Set((patterns || []).map(staticPrefix));
  for (const root of roots) {
    const abs = path.join(repo, root);
    let st = null;
    try { st = fs.statSync(abs); } catch {}
    if (!st) continue;
    if (st.isDirectory()) walk(abs, root);
    else if (st.isFile() && res.some((re) => re.test(root))) found.add(root);
  }
  const files = [...found].sort();
  for (const r of files) {
    hash.update(`${r}\0`);
    try { hash.update(fs.readFileSync(path.join(repo, r))); } catch { hash.update("<unreadable>"); }
    hash.update("\0");
  }
  if (partial) hash.update(`partial:${crypto.randomUUID()}`);
  return { digest: hash.digest("hex"), files: files.length, partial };
}

// Redacts anything that looks like a connection string / key / JWT.
export function redactSecrets(text, secrets = {}) {
  let out = maskSecrets(String(text ?? ""), secrets);
  out = out.replace(/\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s'"<>]*/g, (m) => (/^https?:\/\/[^@\s]*$/i.test(m) ? m : "[redacted-url]"));
  out = out.replace(/eyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+){0,2}/g, "[redacted-jwt]");
  out = out.replace(/\b([A-Za-z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD))\s*[=:]\s*\S+/gi, "$1=[redacted]");
  return out;
}

function killGroup(pid, sig) {
  try { process.kill(-pid, sig); } catch { try { process.kill(pid, sig); } catch {} }
}

// Runs one hook. Resolves {ok, exitCode, signal, timedOut, error}; never rejects.
export function runHook({ command, cwd, env, timeoutMs = DEFAULT_PREPARE_TIMEOUT_MS, logFile = null, secrets = {} }) {
  return new Promise((resolve) => {
    let output = "";
    let done = false;
    let timedOut = false;
    let child;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (logFile) {
        try {
          fs.mkdirSync(path.dirname(logFile), { recursive: true });
          fs.writeFileSync(logFile, redactSecrets(output, secrets) + "\n");
        } catch {}
      }
      resolve(r);
    };
    let timer = null;
    try {
      const [bin, ...args] = process.platform === "win32"
        ? [process.env.ComSpec || "cmd.exe", "/d", "/s", "/c", command]
        : ["sh", "-c", command];
      child = spawn(bin, args, { cwd, env, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"], shell: false });
    } catch (e) {
      return finish({ ok: false, exitCode: null, signal: null, timedOut: false, error: "spawn failed" });
    }
    const onData = (d) => { output += d.toString("utf8"); if (output.length > OUTPUT_KEEP) output = output.slice(-OUTPUT_KEEP); };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", () => finish({ ok: false, exitCode: null, signal: null, timedOut, error: "spawn error" }));
    child.on("close", (code, signal) => finish({ ok: code === 0 && !timedOut, exitCode: code, signal, timedOut, error: null }));
    timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid, "SIGTERM");
      setTimeout(() => killGroup(child.pid, "SIGKILL"), 3000).unref?.();
    }, timeoutMs);
    timer.unref?.();
  });
}

// The hook env: orchestrator env + (env_file if present) + app_server.env +
// digest. Returns null when env_file is set, unreadable, and
// allowMissingEnvFile is false (never fall back to the normal env).
export function hookEnv({ appCfg, repo, baseEnv = process.env, digest, allowMissingEnvFile = false }) {
  const fileEnv = {};
  if (appCfg.env_file) {
    try { Object.assign(fileEnv, parseEnvFile(fs.readFileSync(path.resolve(repo, appCfg.env_file), "utf8"))); }
    catch { if (!allowMissingEnvFile) return null; }
  }
  const extra = {};
  for (const [k, v] of Object.entries(appCfg.env || {})) extra[k] = String(v);
  return { env: { ...baseEnv, ...fileEnv, ...extra, AP_MIGRATIONS_DIGEST: digest }, secrets: { ...fileEnv, ...extra } };
}

const str = (v) => typeof v === "string" && v.trim().length > 0;

// Move only loose legacy hook logs. Linking first makes destination creation
// exclusive, so a concurrent sweep cannot overwrite an existing log.
export function sweepLegacyVerifierDbLogs(missionsRoot, activeMissionDir = null) {
  const dirs = new Set(activeMissionDir ? [activeMissionDir] : []);
  try {
    for (const entry of fs.readdirSync(missionsRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) dirs.add(path.join(missionsRoot, entry.name));
    }
  } catch {}
  for (const dir of dirs) {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile() || !/^verifier-db-(prepare|cleanup)-.*\.log$/.test(entry.name)) continue;
        try {
          const destinationDir = path.join(dir, "logs", "verifier-db");
          fs.mkdirSync(destinationDir, { recursive: true });
          const source = path.join(dir, entry.name);
          fs.linkSync(source, path.join(destinationDir, entry.name));
          fs.unlinkSync(source);
        } catch {}
      }
    } catch {}
  }
}

// Whether this verifier start needs the project's prepare hook: the mission
// delta touched migration_paths and a prepare_command is configured.
export function verifierDbPrepareNeeded(appCfg, deltaPaths) {
  return Boolean(appCfg) && str(appCfg.prepare_command) && deltaTouchesMigrations(deltaPaths, migrationPathsFor(appCfg));
}

// Capture the resolved env/digest needed for cleanup_command at prepare time
// so a later env_file or migration edit cannot redirect teardown to a new DB.
export function captureVerifierDbCleanupSnapshot({ appCfg, repo, baseEnv = process.env, digest = null, allowMissingEnvFile = false } = {}) {
  try {
    if (!appCfg) return null;
    const resolvedDigest = digest ?? computeMigrationsDigest(repo, migrationPathsFor(appCfg)).digest;
    const he = hookEnv({ appCfg, repo, baseEnv, digest: resolvedDigest, allowMissingEnvFile });
    if (!he) return null;
    return { digest: resolvedDigest, env: he.env, secrets: he.secrets };
  } catch {
    return null;
  }
}

// Runs prepare_command (orchestrator side). Returns {state, ...} where state is
// "prepared" | "failed" | "timeout" | "env-missing". Only call when
// verifierDbPrepareNeeded(...) is true. Never throws.
export async function prepareVerifierDatabase({ appCfg, repo, baseEnv = process.env, logDir, now = Date.now(), log = () => {} }) {
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const logFile = logDir ? path.join(logDir, "logs", "verifier-db", `verifier-db-prepare-${stamp}.log`) : null;
  try {
    const { digest } = computeMigrationsDigest(repo, migrationPathsFor(appCfg));
    const hasPrepare = str(appCfg?.prepare_command);
    const he = hookEnv({ appCfg, repo, baseEnv, digest, allowMissingEnvFile: hasPrepare });
    if (!he) { log("[verifier-db] env_file cannot be read; skipping DB preparation"); return { state: "env-missing", digest, logFile: null, cleanupSnapshot: null }; }
    let cleanupSnapshot = { digest, env: he.env, secrets: he.secrets };
    const timeoutMs = Number.isFinite(appCfg.prepare_timeout_ms) ? appCfg.prepare_timeout_ms : DEFAULT_PREPARE_TIMEOUT_MS;
    log("[verifier-db] running prepare_command");
    const r = await runHook({ command: appCfg.prepare_command, cwd: repo, env: he.env, timeoutMs, logFile, secrets: he.secrets });
    log(`[verifier-db] prepare ${r.ok ? "ok" : r.timedOut ? "timed out" : "failed"}${logFile ? ` (log: ${logFile})` : ""}`);
    if (r.ok && appCfg.env_file) {
      const postHe = hookEnv({ appCfg, repo, baseEnv, digest, allowMissingEnvFile: false });
      if (!postHe) {
        log("[verifier-db] env_file cannot be read after prepare_command; skipping app server");
        return { state: "env-missing", digest, logFile, exitCode: r.exitCode, cleanupSnapshot };
      }
      cleanupSnapshot = { digest, env: postHe.env, secrets: postHe.secrets };
      if (logFile) {
        try { fs.writeFileSync(logFile, maskSecrets(fs.readFileSync(logFile, "utf8"), postHe.secrets)); } catch {}
      }
    }
    return { state: r.ok ? "prepared" : r.timedOut ? "timeout" : "failed", digest, logFile, exitCode: r.exitCode, cleanupSnapshot };
  } catch {
    return { state: "failed", digest: null, logFile, cleanupSnapshot: null };
  }
}

// Verifies retained verifier DB readiness/identity before reusing a stack across
// verifier continuation sessions. Non-DB projects (no health_command) skip cleanly.
// Never throws and never exposes raw output or secrets.
export async function checkVerifierDatabaseHealth({
  appCfg,
  repo,
  baseEnv = process.env,
  logDir = null,
  expectedDigest = null,
  lastPrepare = null,
  dbRequired = null,
  timeoutMs = null,
  snapshot = null,
  now = Date.now(),
  log = () => {},
} = {}) {
  try {
    if (!appCfg) return { ok: true, skipped: true, reason: null };
    const mustBePrepared = dbRequired === null ? str(appCfg.prepare_command) : Boolean(dbRequired);
    if (mustBePrepared) {
      if (lastPrepare?.state !== "prepared") {
        return { ok: false, skipped: false, reason: `verifier DB preparation missing (${lastPrepare?.state || "none"})` };
      }
      if (expectedDigest && lastPrepare?.digest && lastPrepare.digest !== expectedDigest) {
        return { ok: false, skipped: false, reason: "verifier DB migrations digest mismatch" };
      }
      if (expectedDigest && snapshot?.digest && snapshot.digest !== expectedDigest) {
        return { ok: false, skipped: false, reason: "verifier DB migrations digest mismatch" };
      }
    }
    if (!str(appCfg.health_command)) return { ok: true, skipped: true, reason: null };
    const digest = expectedDigest || snapshot?.digest || computeMigrationsDigest(repo, migrationPathsFor(appCfg)).digest;
    if (snapshot !== null && (!snapshot || typeof snapshot !== "object" || !snapshot.env || typeof snapshot.env !== "object")) {
      return { ok: false, skipped: false, reason: "verifier DB health check skipped: snapshotted env missing" };
    }
    const he = (snapshot && snapshot.env && typeof snapshot.env === "object")
      ? { env: snapshot.env, secrets: snapshot.secrets || {} }
      : hookEnv({ appCfg, repo, baseEnv, digest, allowMissingEnvFile: false });
    if (!he) {
      return { ok: false, skipped: false, reason: "verifier DB health check skipped: env_file missing or unreadable" };
    }
    const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
    const logFile = logDir ? path.join(logDir, "logs", "verifier-db", `verifier-db-health-${stamp}.log`) : null;
    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : Math.min(Number.isFinite(appCfg.prepare_timeout_ms) ? appCfg.prepare_timeout_ms : 30000, 30000);
    const r = await runHook({
      command: appCfg.health_command,
      cwd: repo,
      env: { ...he.env, AP_EXPECTED_MIGRATIONS_DIGEST: digest },
      timeoutMs: effectiveTimeout,
      logFile,
      secrets: he.secrets,
    });
    if (r.ok) {
      log(`[verifier-db] health ok${logFile ? ` (log: ${logFile})` : ""}`);
      return { ok: true, skipped: false, reason: null, exitCode: r.exitCode, timedOut: false, logFile };
    }
    const reason = r.timedOut
      ? `verifier DB health check timed out after ${effectiveTimeout}ms`
      : r.error
        ? `verifier DB health check failed (${r.error})`
        : `verifier DB health check failed (${r.signal ? `signal ${r.signal}` : `exit code ${r.exitCode ?? "unknown"}`})`;
    log(`[verifier-db] ${reason}${logFile ? ` (log: ${logFile})` : ""}`);
    return { ok: false, skipped: false, reason, exitCode: r.exitCode, timedOut: r.timedOut, logFile };
  } catch {
    return { ok: false, skipped: false, reason: "verifier DB health check failed (unexpected error)" };
  }
}

// Runs cleanup_command if configured. When a cleanup snapshot is provided,
// uses the snapshotted env/digest directly instead of rereading the live
// env_file or recomputing migrationsDigest. Best-effort: never throws.
export async function cleanupVerifierDatabase({ appCfg, repo, baseEnv = process.env, logDir, now = Date.now(), log = () => {}, snapshot = null }) {
  try {
    if (!appCfg || !str(appCfg.cleanup_command)) return { ran: false };
    const he = (snapshot && snapshot.env && typeof snapshot.env === "object")
      ? { env: snapshot.env, secrets: snapshot.secrets || {} }
      : hookEnv({ appCfg, repo, baseEnv, digest: computeMigrationsDigest(repo, migrationPathsFor(appCfg)).digest, allowMissingEnvFile: str(appCfg.prepare_command) });
    if (!he) return { ran: false, state: "env-missing" };
    const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
    const logFile = logDir ? path.join(logDir, "logs", "verifier-db", `verifier-db-cleanup-${stamp}.log`) : null;
    const timeoutMs = Number.isFinite(appCfg.prepare_timeout_ms) ? appCfg.prepare_timeout_ms : DEFAULT_PREPARE_TIMEOUT_MS;
    const r = await runHook({ command: appCfg.cleanup_command, cwd: repo, env: he.env, timeoutMs, logFile, secrets: he.secrets });
    log(`[verifier-db] cleanup ${r.ok ? "ok" : "failed"}${logFile ? ` (log: ${logFile})` : ""}`);
    return { ran: true, ok: r.ok, logFile };
  } catch { return { ran: false }; }
}
