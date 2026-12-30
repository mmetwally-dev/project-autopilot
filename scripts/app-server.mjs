// Backlog #3: the app/dev server the gate starts before the gate commands.
//
// startAppServer() picks a port, starts `tests.app_server.start_command` as
// its own process group (detached = setsid), polls ready_url until the HTTP
// status is below 500, requests every warmup_url once and returns a handle:
//   {port, baseUrl, pid, env:{APP_BASE_URL, PORT}, stop()}
// The handle is a small plain object; backlog #4 (app-net.mjs) starts the
// server INSIDE a network namespace by passing spawnPrefix (the nsenter join
// prefix) and a probe that reaches the server from inside that namespace, and
// keeps the handle alive for the verifier run.
//
// Secrets: values from env_file / env reach the server process ONLY. They are
// never written anywhere by this module; server output is kept in memory and
// every value is masked by its variable NAME (<NAME>) before any text leaves
// (failure tail, log file).
import fs from "node:fs";
import net from "node:net";
import http from "node:http";
import path from "node:path";
import {spawn, spawnSync} from "node:child_process";
import {raiseChildOomScore} from "./oom-score.mjs";

export const APP_SERVER_DEFAULT_TIMEOUT_MS = 180000;
const OUTPUT_KEEP_CHARS = 200000;
const TAIL_LINES = 40;
const MIN_MASK_LEN = 4;

// Sanitize probe diagnostics (stderr / error messages) so tokens, passwords,
// JWTs, URLs, or query strings can never leak into logs or failure messages.
export function sanitizeProbeDetail(text, maxLen = 200) {
  let out = String(text ?? "");
  out = out.replace(/\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s'"<>]*/g, "[redacted-url]");
  out = out.replace(/\/\/[^\s'"<>]+/g, "[redacted-url]");
  out = out.replace(/\/[^\s'"<>?]*\?[^\s'"<>]*/g, "[redacted-path]");
  out = out.replace(/(^|[\s'"(<=\[{,:])\/[^\s'"<>)\]},]+/g, "$1[redacted-path]");
  out = out.replace(/\?[^\s'"<>]+/g, "[redacted-query]");
  out = out.replace(/eyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+){0,2}/g, "[redacted-jwt]");
  out = out.replace(/\b(Bearer)\s+[^\s'"]+/gi, "$1 [redacted]");
  out = out.replace(/\b([A-Za-z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD))\s*[=:]\s*\S+/gi, "$1=[redacted]");
  out = out.replace(/\s+/g, " ").trim();
  if (out.length > maxLen) out = out.slice(0, maxLen) + "...";
  return out;
}

const LIVENESS_CODE_MAP = Object.freeze({
  app_process_exited: "app server process is not alive",
  namespace_holder_dead: "namespace holder is not alive",
  host_bridge_dead: "host bridge is not alive",
  host_proxy_dead: "host proxy is not alive",
  liveness_check_failed: "app server is not alive",
});

const ALLOWLISTED_LIVENESS_PATTERNS = [
  /^app session missing$/,
  /^app session is stopped$/,
  /^app server is not alive$/,
  /^app server process is not alive$/,
  /^start command exited$/,
  /^namespace holder \d+ is not alive$/,
  /^bridge process \d+ is not alive$/,
  /^host-side bridge \(pid \d+\) is not alive$/,
  /^namespace bridge \(pid \d+\) is not alive$/,
  /^host allowlist proxy \(pid \d+\) is not alive$/,
  /^namespace proxy bridge \(pid \d+\) is not alive$/,
  /^host-bridge app socket is missing$/,
  /^host-bridge proxy socket is missing$/,
];

// Strictly map liveness reasons/codes to allowlisted strings only.
// Arbitrary free-form text, URLs, paths, or query strings are never forwarded.
export function normalizeLivenessReason(input, fallback = "app server is not alive") {
  const raw = String(input ?? "").trim();
  if (!raw) return fallback;
  if (Object.hasOwn(LIVENESS_CODE_MAP, raw)) return LIVENESS_CODE_MAP[raw];
  if (ALLOWLISTED_LIVENESS_PATTERNS.some((re) => re.test(raw))) return raw;
  return fallback;
}

function normalizeProbePath(urlPath) {
  const raw = String(urlPath || "/").trim() || "/";
  if (raw.startsWith("/")) return raw;
  try {
    const u = new URL(raw);
    return `${u.pathname || "/"}${u.search || ""}`;
  } catch {
    return `/${raw}`;
  }
}

const SAFE_PROBE_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ERR_ABORTED",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EADDRINUSE",
  "EADDRNOTAVAIL",
  "EACCES",
  "EPERM",
  "ENOENT",
  "ESRCH",
  "EINVAL",
  "EMFILE",
  "ENFILE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_ABORTED",
]);

export function safeErrorCode(code) {
  if (typeof code !== "string") return null;
  const norm = code.trim().toUpperCase();
  return SAFE_PROBE_ERROR_CODES.has(norm) ? norm : null;
}

export function safeSignalName(signal) {
  if (typeof signal !== "string") return null;
  const norm = signal.trim().toUpperCase();
  return /^SIG[A-Z0-9]+$/.test(norm) ? norm : null;
}

// Build an allowlisted readiness diagnostic string from structured fields only.
// Never includes request URL/path/query strings, raw error messages, or stderr.
export function formatAllowlistedProbeReason({
  mode = null,
  phase = null,
  status = null,
  errorCode = null,
  timedOut = false,
  timeoutMs = null,
  exitCode = null,
  signal = null,
  spawnError = false,
  proxyProtocol = false,
} = {}) {
  const safeCode = safeErrorCode(errorCode);
  const safeSig = safeSignalName(signal);
  const tags = [];
  if (typeof mode === "string" && mode) tags.push(`mode=${mode}`);
  if (typeof phase === "string" && phase) tags.push(`phase=${phase}`);
  const suffix = tags.length ? ` (${tags.join(", ")})` : "";
  if (spawnError) {
    return `spawn error${safeCode ? ` ${safeCode}` : ""}${suffix}`;
  }
  if (timedOut) {
    const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? ` after ${Math.floor(timeoutMs)}ms` : "";
    return `timeout${ms}${safeCode ? ` ${safeCode}` : ""}${suffix}`;
  }
  if (proxyProtocol) {
    if (Number.isFinite(status)) return `unexpected proxy HTTP ${status}${suffix}`;
    if (safeCode) return `proxy ${safeCode}${suffix}`;
    if (safeSig) return `proxy probe exited signal ${safeSig}${suffix}`;
    if (Number.isFinite(exitCode)) return `proxy probe exited code ${exitCode}${suffix}`;
    return `invalid proxy response${suffix}`;
  }
  if (Number.isFinite(status) && status >= 500) {
    return `HTTP ${status}${suffix}`;
  }
  if (safeCode) {
    return `${safeCode}${suffix}`;
  }
  if (safeSig) {
    return `probe exited signal ${safeSig}${suffix}`;
  }
  if (Number.isFinite(exitCode)) {
    return `probe exited code ${exitCode}${suffix}`;
  }
  return `no response${suffix}`;
}

export function normalizeProbeResult(result, _urlPath = "/", timeoutMs = null) {
  if (result && typeof result === "object") {
    const status = Number.isFinite(result.status) ? result.status : null;
    const errorCode = safeErrorCode(result.errorCode);
    const timedOut = Boolean(result.timedOut);
    const exitCode = Number.isFinite(result.exitCode) ? result.exitCode : null;
    const signal = safeSignalName(result.signal);
    const spawnError = Boolean(result.spawnError);
    const effectiveTimeout = Number.isFinite(result.timeoutMs) ? result.timeoutMs : (Number.isFinite(timeoutMs) ? timeoutMs : null);
    const ok = typeof result.ok === "boolean" ? result.ok : (status !== null && status < 500);
    const reason = ok
      ? null
      : formatAllowlistedProbeReason({
          status,
          errorCode,
          timedOut,
          timeoutMs: effectiveTimeout,
          exitCode,
          signal,
          spawnError,
        });
    return {
      ok,
      status,
      reason,
      errorCode,
      timedOut,
      timeoutMs: effectiveTimeout,
      exitCode,
      signal,
      spawnError,
      stderr: null,
    };
  }
  const status = typeof result === "number" && Number.isFinite(result) ? result : null;
  if (status !== null) {
    return {
      ok: status < 500,
      status,
      reason: status < 500 ? null : formatAllowlistedProbeReason({status}),
      errorCode: null,
      timedOut: false,
      timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : null,
      exitCode: null,
      signal: null,
      spawnError: false,
      stderr: null,
    };
  }
  return {
    ok: false,
    status: null,
    reason: formatAllowlistedProbeReason({}),
    errorCode: null,
    timedOut: false,
    timeoutMs: Number.isFinite(timeoutMs) ? timeoutMs : null,
    exitCode: null,
    signal: null,
    spawnError: false,
    stderr: null,
  };
}

// Framework dev-server generated directories that tests.app_server may create
// or populate while running (e.g. `next dev` writes `.next/dev/types/**`).
export const APP_SERVER_GENERATED_DIRS = Object.freeze([
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".astro",
]);

// Strictly ephemeral dev-server type/cache subdirs that are never produced by
// production builds and can poison `tsc --noEmit` if left behind (even from a
// prior crashed run or when the parent `.next` dir pre-existed).
export const STALE_DEV_ARTIFACT_SUBDIRS = Object.freeze([
  path.join(".next", "dev", "types"),
]);

const WORKSPACE_CONTAINER_DIRS = new Set([
  "apps",
  "packages",
  "services",
  "workspaces",
  "sites",
]);

const SKIP_SCAN_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  "target",
  "vendor",
  "__pycache__",
]);

function isWithinRoot(root, candidate) {
  const rel = path.relative(root, candidate);
  return Boolean(rel) && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isRealDir(dirPath) {
  try {
    const st = fs.lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function hasTrackedGitFiles(repoRoot, targetPath) {
  if (!fs.existsSync(path.join(repoRoot, ".git"))) return false;
  const rel = path.relative(repoRoot, targetPath).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..")) return true;
  try {
    const r = spawnSync("git", ["ls-files", "--", rel], {
      cwd: repoRoot,
      encoding: "utf8",
      shell: false,
    });
    return r.status === 0 && Boolean(String(r.stdout || "").trim());
  } catch {
    return false;
  }
}

function isSafeRemovableDir(repoRoot, targetPath) {
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedTarget = path.resolve(targetPath);
  if (!isWithinRoot(resolvedRoot, resolvedTarget)) return false;
  if (!isRealDir(resolvedTarget)) return false;
  if (hasTrackedGitFiles(resolvedRoot, resolvedTarget)) return false;
  return true;
}

export function discoverAppArtifactRoots(repo, cfg = null) {
  if (!repo || typeof repo !== "string") return [];
  const repoRoot = path.resolve(repo);
  if (!isRealDir(repoRoot)) return [];
  const roots = new Set([repoRoot]);
  if (cfg?.cwd) {
    const serverCwd = path.resolve(repoRoot, cfg.cwd);
    if ((serverCwd === repoRoot || isWithinRoot(repoRoot, serverCwd)) && isRealDir(serverCwd)) {
      roots.add(serverCwd);
    }
  }
  let topEntries = [];
  try { topEntries = fs.readdirSync(repoRoot, { withFileTypes: true }); } catch { topEntries = []; }
  for (const entry of topEntries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    if (entry.name.startsWith(".") || SKIP_SCAN_DIRS.has(entry.name)) continue;
    const child = path.join(repoRoot, entry.name);
    roots.add(child);
    if (WORKSPACE_CONTAINER_DIRS.has(entry.name)) {
      let subEntries = [];
      try { subEntries = fs.readdirSync(child, { withFileTypes: true }); } catch { subEntries = []; }
      for (const sub of subEntries) {
        if (!sub.isDirectory() || sub.isSymbolicLink()) continue;
        if (sub.name.startsWith(".") || SKIP_SCAN_DIRS.has(sub.name)) continue;
        roots.add(path.join(child, sub.name));
      }
    }
  }
  return Array.from(roots);
}

// Record which framework generated dirs existed BEFORE tests.app_server starts,
// so stopping the server removes only what it created (plus ephemeral dev types).
export function snapshotAppServerArtifacts(repo, cfg = null) {
  const repoRoot = repo ? path.resolve(repo) : null;
  const roots = discoverAppArtifactRoots(repo, cfg);
  const preExisting = new Map();
  const trackedRelPaths = [
    ...APP_SERVER_GENERATED_DIRS,
    path.join(".next", "dev"),
    ...STALE_DEV_ARTIFACT_SUBDIRS,
  ];
  for (const dir of roots) {
    const present = new Set();
    for (const rel of trackedRelPaths) {
      if (isRealDir(path.join(dir, rel))) present.add(rel);
    }
    preExisting.set(dir, present);
  }
  return { repoRoot, cfg, roots, preExisting, restored: false };
}

export function restoreAppServerArtifacts(snapshot, log = null) {
  if (!snapshot || snapshot.restored || !snapshot.repoRoot) return { removed: [] };
  snapshot.restored = true;
  const { repoRoot, cfg, preExisting } = snapshot;
  const allRoots = new Set([
    ...(Array.isArray(snapshot.roots) ? snapshot.roots : []),
    ...discoverAppArtifactRoots(repoRoot, cfg),
  ]);
  const removed = [];
  for (const dir of allRoots) {
    const pre = preExisting.get(dir) || new Set();
    for (const genDir of APP_SERVER_GENERATED_DIRS) {
      const full = path.join(dir, genDir);
      if (!pre.has(genDir)) {
        if (isSafeRemovableDir(repoRoot, full)) {
          try {
            fs.rmSync(full, { recursive: true, force: true });
            removed.push(path.relative(repoRoot, full).replace(/\\/g, "/"));
          } catch {}
        }
        continue;
      }
      if (genDir === ".next" && isRealDir(full)) {
        const nextDevRel = path.join(".next", "dev");
        const nextDevFull = path.join(dir, nextDevRel);
        if (!pre.has(nextDevRel) && isSafeRemovableDir(repoRoot, nextDevFull)) {
          try {
            fs.rmSync(nextDevFull, { recursive: true, force: true });
            removed.push(path.relative(repoRoot, nextDevFull).replace(/\\/g, "/"));
          } catch {}
        } else {
          for (const sub of STALE_DEV_ARTIFACT_SUBDIRS) {
            const subFull = path.join(dir, sub);
            if (isSafeRemovableDir(repoRoot, subFull)) {
              try {
                fs.rmSync(subFull, { recursive: true, force: true });
                removed.push(path.relative(repoRoot, subFull).replace(/\\/g, "/"));
              } catch {}
            }
          }
        }
      }
    }
  }
  if (removed.length && typeof log === "function") {
    log(`[app-server] cleaned generated artifact dir(s): ${removed.join(", ")}`);
  }
  return { removed };
}

// Shared cleanup for stale dev-server generated type dirs (e.g. `.next/dev/types`)
// left behind by a previous crashed server or external `next dev`. Used by both
// the phase pre-check and the gate path so neither can be poisoned by stale types.
export function cleanStaleAppServerArtifacts(repo, cfg = null, log = null) {
  if (!repo || typeof repo !== "string") return { removed: [] };
  const repoRoot = path.resolve(repo);
  const roots = discoverAppArtifactRoots(repoRoot, cfg);
  const removed = [];
  for (const dir of roots) {
    for (const sub of STALE_DEV_ARTIFACT_SUBDIRS) {
      const full = path.join(dir, sub);
      if (isSafeRemovableDir(repoRoot, full)) {
        try {
          fs.rmSync(full, { recursive: true, force: true });
          removed.push(path.relative(repoRoot, full).replace(/\\/g, "/"));
        } catch {}
      }
    }
  }
  if (removed.length && typeof log === "function") {
    log(`[app-server] cleaned stale generated artifact dir(s): ${removed.join(", ")}`);
  }
  return { removed };
}

// Servers started by this process; reaped on SIGTERM/exit so no path leaves
// an orphan.
const liveServers = new Set();

export const APP_SERVER_START_FOR_VALUES = ["gate", "verifier", "both"];

export function appServerConfig(c) {
  const block = c?.gates?.app_server;
  if (!block || typeof block !== "object") return null;
  if (typeof block.start_command !== "string" || !block.start_command.trim()) return null;
  return block;
}

export function appServerStartFor(cfg) {
  const v = cfg?.start_for;
  if (v === "gate" || v === "verifier" || v === "both") return v;
  return "both";
}

export function appServerRunsForGate(cfg) {
  if (!cfg) return false;
  const mode = appServerStartFor(cfg);
  return mode === "gate" || mode === "both";
}

export function appServerRunsForVerifier(cfg) {
  if (!cfg) return false;
  const mode = appServerStartFor(cfg);
  return mode === "verifier" || mode === "both";
}

// KEY=value lines; `export ` prefix, quotes and # comments handled.
export function parseEnvFile(text) {
  const out = {};
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2];
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) {
      value = value.slice(1, -1);
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    out[m[1]] = value;
  }
  return out;
}

// Replace every secret value in `text` with <NAME>. Longest values first so a
// value containing another is masked whole.
export function maskSecrets(text, secrets) {
  let out = String(text ?? "");
  const entries = Object.entries(secrets || {})
    .filter(([, v]) => typeof v === "string" && v.length >= MIN_MASK_LEN)
    .sort((a, b) => b[1].length - a[1].length);
  for (const [name, value] of entries) out = out.split(value).join(`<${name}>`);
  return out;
}

export function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const {port} = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

export function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}

export function httpProbe(port, urlPath, timeoutMs) {
  const safePath = normalizeProbePath(urlPath);
  const effectiveTimeout = Math.max(1, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : 5000);
  return new Promise((resolve) => {
    let settled = false;
    let hardTimer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (hardTimer) clearTimeout(hardTimer);
      resolve(result);
    };
    const req = http.get({host: "127.0.0.1", port, path: safePath, timeout: effectiveTimeout}, (res) => {
      const status = res.statusCode ?? null;
      res.resume();
      res.on("end", () => {
        if (status !== null && Number.isFinite(status)) {
          finish({
            ok: status < 500,
            status,
            reason: status < 500 ? null : formatAllowlistedProbeReason({status}),
            errorCode: null,
            timedOut: false,
            timeoutMs: effectiveTimeout,
            exitCode: null,
            signal: null,
            spawnError: false,
            stderr: null,
          });
        } else {
          finish({
            ok: false,
            status: null,
            reason: formatAllowlistedProbeReason({}),
            errorCode: null,
            timedOut: false,
            timeoutMs: effectiveTimeout,
            exitCode: null,
            signal: null,
            spawnError: false,
            stderr: null,
          });
        }
      });
      res.on("error", (err) => {
        const code = safeErrorCode(err?.code);
        const timedOut = code === "ETIMEDOUT";
        finish({
          ok: false,
          status: null,
          reason: formatAllowlistedProbeReason({errorCode: code, timedOut, timeoutMs: effectiveTimeout}),
          errorCode: code,
          timedOut,
          timeoutMs: effectiveTimeout,
          exitCode: null,
          signal: null,
          spawnError: false,
          stderr: null,
        });
      });
      res.on("close", () => {
        if (!settled && !res.complete) {
          finish({
            ok: false,
            status: null,
            reason: formatAllowlistedProbeReason({errorCode: "ECONNRESET"}),
            errorCode: "ECONNRESET",
            timedOut: false,
            timeoutMs: effectiveTimeout,
            exitCode: null,
            signal: null,
            spawnError: false,
            stderr: null,
          });
        }
      });
    });
    req.on("timeout", () => {
      req.destroy();
      finish({
        ok: false,
        status: null,
        reason: formatAllowlistedProbeReason({errorCode: "ETIMEDOUT", timedOut: true, timeoutMs: effectiveTimeout}),
        errorCode: "ETIMEDOUT",
        timedOut: true,
        timeoutMs: effectiveTimeout,
        exitCode: null,
        signal: null,
        spawnError: false,
        stderr: null,
      });
    });
    req.on("error", (err) => {
      const code = safeErrorCode(err?.code);
      const timedOut = code === "ETIMEDOUT";
      finish({
        ok: false,
        status: null,
        reason: formatAllowlistedProbeReason({errorCode: code, timedOut, timeoutMs: effectiveTimeout}),
        errorCode: code,
        timedOut,
        timeoutMs: effectiveTimeout,
        exitCode: null,
        signal: null,
        spawnError: false,
        stderr: null,
      });
    });
    hardTimer = setTimeout(() => {
      try { req.destroy(); } catch {}
      finish({
        ok: false,
        status: null,
        reason: formatAllowlistedProbeReason({errorCode: "ETIMEDOUT", timedOut: true, timeoutMs: effectiveTimeout}),
        errorCode: "ETIMEDOUT",
        timedOut: true,
        timeoutMs: effectiveTimeout,
        exitCode: null,
        signal: null,
        spawnError: false,
        stderr: null,
      });
    }, effectiveTimeout);
    hardTimer.unref?.();
  });
}

export async function httpStatus(port, urlPath, timeoutMs) {
  const res = await httpProbe(port, urlPath, timeoutMs);
  return res.status;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Single shared mode-aware readiness check used by both startup (host,
// namespace, host-bridge) and verifier-stack reuse. Enforces one wall-clock
// deadline across HTTP probes and optional proxy protocol verification, confirms
// liveness AFTER the probe requests, and emits ONLY allowlisted diagnostics
// (never raw URL/query strings, raw exception messages, or raw child stderr).
export async function runReadinessCheck({
  mode = "host",
  port,
  urlPath = "/",
  probe = httpProbe,
  checkAlive = () => ({alive: true, reason: null}),
  checkProxy = null,
  timeoutMs = 5000,
  maxWaitMs = 10000,
  retryDelayMs = 250,
  maxRefusedRetries = 2,
} = {}) {
  const safeMode = mode === "host-bridge" || mode === "namespace" || mode === "host" ? mode : "host";
  const initialAlive = checkAlive();
  if (!initialAlive?.alive) {
    return {
      ok: false,
      status: null,
      errorCode: null,
      timedOut: false,
      timeoutMs: null,
      exitCode: null,
      signal: null,
      stderr: null,
      mode: safeMode,
      attempts: 0,
      phase: "liveness",
      reason: normalizeLivenessReason(initialAlive?.code || initialAlive?.reason, `app server is not alive (mode=${safeMode}, phase=liveness)`),
    };
  }
  if (!Number.isInteger(port) || port <= 0) {
    return {
      ok: false,
      status: null,
      errorCode: null,
      timedOut: false,
      timeoutMs: null,
      exitCode: null,
      signal: null,
      stderr: null,
      mode: safeMode,
      attempts: 0,
      phase: "config",
      reason: `app session port is missing or invalid (mode=${safeMode}, phase=config)`,
    };
  }

  const totalBudgetMs = Math.max(1, Number.isFinite(maxWaitMs) ? Math.floor(maxWaitMs) : 10000);
  const perAttemptCapMs = Math.max(1, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : 5000);
  const safeRetryDelayMs = Math.max(0, Number.isFinite(retryDelayMs) ? Math.floor(retryDelayMs) : 250);
  const deadline = Date.now() + totalBudgetMs;

  let last = null;
  let lastFailure = null;
  let lastTimeoutMs = Math.min(perAttemptCapMs, totalBudgetMs);
  let attempts = 0;
  let refusedCount = 0;
  const hasConcreteFailure = (entry) => Boolean(
    entry && ((entry.status !== null && entry.status >= 500) || entry.exitCode !== null || entry.signal !== null || (entry.errorCode && entry.errorCode !== "ETIMEDOUT")),
  );
  const formatFailure = (entry, phase = "http") => {
    const timedOut = entry ? Boolean(entry.timedOut) : true;
    const errorCode = entry ? entry.errorCode : "ETIMEDOUT";
    const status = entry?.status ?? null;
    const exitCode = entry?.exitCode ?? null;
    const signal = entry?.signal ?? null;
    const spawnError = Boolean(entry?.spawnError);
    const effectiveTimeout = entry?.timeoutMs ?? lastTimeoutMs;
    return {
      ok: false,
      status,
      errorCode,
      timedOut,
      timeoutMs: effectiveTimeout,
      exitCode,
      signal,
      stderr: null,
      mode: safeMode,
      attempts,
      phase,
      reason: formatAllowlistedProbeReason({
        mode: safeMode,
        phase,
        status,
        errorCode,
        timedOut,
        timeoutMs: effectiveTimeout,
        exitCode,
        signal,
        spawnError,
      }),
    };
  };

  while (Date.now() < deadline) {
    const midAlive = checkAlive();
    if (!midAlive?.alive) {
      return {
        ok: false,
        status: null,
        errorCode: null,
        timedOut: false,
        timeoutMs: null,
        exitCode: null,
        signal: null,
        stderr: null,
        mode: safeMode,
        attempts,
        phase: "liveness",
        reason: normalizeLivenessReason(midAlive?.code || midAlive?.reason, `app server died during readiness probe (mode=${safeMode}, phase=liveness)`),
      };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const perAttemptMs = Math.min(perAttemptCapMs, remaining);
    const attemptWasTruncated = perAttemptMs < perAttemptCapMs;
    lastTimeoutMs = perAttemptMs;
    attempts++;
    const raw = await probe(port, urlPath, perAttemptMs);
    const candidate = normalizeProbeResult(raw, urlPath, perAttemptMs);
    if (candidate.ok && Date.now() > deadline) {
      if (lastFailure) return formatFailure(lastFailure, "http");
      return {
        ok: false,
        status: null,
        errorCode: "ETIMEDOUT",
        timedOut: true,
        timeoutMs: totalBudgetMs,
        exitCode: null,
        signal: null,
        stderr: null,
        mode: safeMode,
        attempts,
        phase: "http",
        reason: formatAllowlistedProbeReason({
          mode: safeMode,
          phase: "http",
          errorCode: "ETIMEDOUT",
          timedOut: true,
          timeoutMs: totalBudgetMs,
        }),
      };
    }
    if (candidate.ok) { last = candidate; break; }
    // Do not let a deadline-truncated final retry mask an earlier concrete probe failure.
    const hasPriorDetail = hasConcreteFailure(last);
    if (hasConcreteFailure(candidate)) lastFailure = candidate;
    if (!(attemptWasTruncated && candidate.timedOut && hasPriorDetail)) {
      last = candidate;
    }
    // Fail fast on permanent spawn errors (e.g. missing nsenter/node binary).
    if (candidate.spawnError) break;
    if (candidate.errorCode === "ECONNREFUSED") {
      refusedCount++;
      if (maxRefusedRetries >= 0 && refusedCount > maxRefusedRetries) break;
    }
    const left = deadline - Date.now();
    if (left <= 0) break;
    if (safeRetryDelayMs > 0) await sleep(Math.min(safeRetryDelayMs, left));
  }

  if (!last || !last.ok) {
    return formatFailure(last, "http");
  }

  if (typeof checkProxy === "function") {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return {
        ok: false,
        status: last.status,
        errorCode: "ETIMEDOUT",
        timedOut: true,
        timeoutMs: totalBudgetMs,
        exitCode: null,
        signal: null,
        stderr: null,
        mode: safeMode,
        attempts,
        phase: "proxy",
        reason: formatAllowlistedProbeReason({
          mode: safeMode,
          phase: "proxy",
          errorCode: "ETIMEDOUT",
          timedOut: true,
          timeoutMs: totalBudgetMs,
          proxyProtocol: true,
        }),
      };
    }
    const proxyTimeoutMs = Math.min(perAttemptCapMs, remaining);
    const proxyRes = await checkProxy(proxyTimeoutMs);
    if (proxyRes?.ok && Date.now() > deadline) {
      if (lastFailure) return formatFailure(lastFailure, "http");
      return {
        ok: false,
        status: last.status,
        errorCode: "ETIMEDOUT",
        timedOut: true,
        timeoutMs: totalBudgetMs,
        exitCode: null,
        signal: null,
        stderr: null,
        mode: safeMode,
        attempts,
        phase: "proxy",
        reason: formatAllowlistedProbeReason({
          mode: safeMode,
          phase: "proxy",
          errorCode: "ETIMEDOUT",
          timedOut: true,
          timeoutMs: totalBudgetMs,
          proxyProtocol: true,
        }),
      };
    }
    if (!proxyRes?.ok) {
      const pStatus = Number.isFinite(proxyRes?.status) ? proxyRes.status : null;
      const pCode = safeErrorCode(proxyRes?.errorCode);
      const pTimedOut = Boolean(proxyRes?.timedOut);
      const pExit = Number.isFinite(proxyRes?.exitCode) ? proxyRes.exitCode : null;
      const pSig = safeSignalName(proxyRes?.signal);
      return {
        ok: false,
        status: pStatus ?? last.status,
        errorCode: pCode,
        timedOut: pTimedOut,
        timeoutMs: proxyTimeoutMs,
        exitCode: pExit,
        signal: pSig,
        stderr: null,
        mode: safeMode,
        attempts,
        phase: "proxy",
        reason: formatAllowlistedProbeReason({
          mode: safeMode,
          phase: "proxy",
          status: pStatus,
          errorCode: pCode,
          timedOut: pTimedOut,
          timeoutMs: proxyTimeoutMs,
          exitCode: pExit,
          signal: pSig,
          proxyProtocol: true,
        }),
      };
    }
  }

  // Confirm app + bridge liveness AFTER all probe requests finish.
  const postAlive = checkAlive();
  if (!postAlive?.alive) {
    return {
      ok: false,
      status: last.status,
      errorCode: null,
      timedOut: false,
      timeoutMs: null,
      exitCode: null,
      signal: null,
      stderr: null,
      mode: safeMode,
      attempts,
      phase: "liveness",
      reason: normalizeLivenessReason(postAlive?.code || postAlive?.reason, `app server died during readiness probe (mode=${safeMode}, phase=liveness)`),
    };
  }

  if (Date.now() > deadline) {
    return {
      ok: false,
      status: null,
      errorCode: "ETIMEDOUT",
      timedOut: true,
      timeoutMs: totalBudgetMs,
      exitCode: null,
      signal: null,
      stderr: null,
      mode: safeMode,
      attempts,
      phase: "http",
      reason: formatAllowlistedProbeReason({
        mode: safeMode,
        phase: "http",
        errorCode: "ETIMEDOUT",
        timedOut: true,
        timeoutMs: totalBudgetMs,
      }),
    };
  }

  return {
    ok: true,
    status: last.status,
    errorCode: null,
    timedOut: false,
    timeoutMs: null,
    exitCode: last.exitCode ?? null,
    signal: last.signal ?? null,
    stderr: null,
    mode: safeMode,
    attempts,
    phase: "ok",
    reason: null,
  };
}

function groupAlive(pid) {
  try { process.kill(-pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

function pidAliveNoZombieLocal(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); } catch (e) { if (e?.code !== "EPERM") return false; }
  if (process.platform === "linux") {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
      if (state === "Z" || state === "X") return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function groupAliveNoZombie(pgid) {
  if (!pgid || !groupAlive(pgid)) return false;
  if (process.platform !== "linux") return true;
  if (pidAliveNoZombieLocal(pgid)) return true;
  try {
    for (const entry of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      const p = Number(entry);
      if (p === pgid) continue;
      try {
        const stat = fs.readFileSync(`/proc/${entry}/stat`, "utf8");
        const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const state = rest[0];
        const pgrp = Number(rest[2]);
        if (pgrp === pgid && state !== "Z" && state !== "X") return true;
      } catch {}
    }
    return false;
  } catch {
    return true;
  }
}

export function waitGroupsExitSync(pids, waitMs = 3000) {
  const list = (Array.isArray(pids) ? pids : [pids]).filter((p) => Number.isInteger(p) && p > 0);
  if (!list.length || process.platform === "win32") return;
  const deadline = Date.now() + waitMs;
  const buf = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline && list.some((p) => groupAliveNoZombie(p))) {
    try {
      Atomics.wait(buf, 0, 0, 25);
    } catch {
      break;
    }
  }
}

function signalGroup(pid, signal) {
  if (process.platform === "win32") {
    try { spawnSync("taskkill", ["/PID", String(pid), "/T", ...(signal === "SIGKILL" ? ["/F"] : [])], {stdio: "ignore", timeout: 5000}); } catch {}
    return;
  }
  try { process.kill(-pid, signal); } catch { try { process.kill(pid, signal); } catch {} }
}

// Safety net: a signal that reaches the process while a server is up reaps it
// first. When nothing else listens (the orchestrator installs its own flush
// handler, which also calls stopAllAppServersSync) the signal is re-raised so
// the default exit still happens.
let signalNetInstalled = false;
function installSignalNet() {
  if (signalNetInstalled) return;
  signalNetInstalled = true;
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    const onSignal = () => {
      stopAllAppServersSync();
      if (process.listenerCount(sig) <= 1) {
        process.removeListener(sig, onSignal);
        try { process.kill(process.pid, sig); } catch { process.exit(1); }
      }
    };
    process.on(sig, onSignal);
  }
}

// Synchronous reap for signal handlers / process exit.
export function stopAllAppServersSync() {
  for (const handle of [...liveServers]) handle._stopSync();
  for (const fn of [...extraCleanups]) { try { fn(); } catch {} }
}

// Extra synchronous cleanups (network-namespace holders, socket bridges from
// app-net.mjs) that the same signal / die() / ap stop paths must run.
const extraCleanups = new Set();
export function registerAppCleanup(fn) {
  extraCleanups.add(fn);
  return () => extraCleanups.delete(fn);
}

function tailOf(text, lines = TAIL_LINES) {
  return String(text).split(/\r?\n/).filter((l, i, a) => l !== "" || i < a.length - 1).slice(-lines).join("\n");
}

function failure(message, output, secrets) {
  const tail = tailOf(maskSecrets(output, secrets));
  return {ok: false, message, tail: tail ? `${message}\n--- last server output ---\n${tail}` : message};
}

// cfg = tests.app_server block (runtime gates.app_server), repo = repo root,
// baseEnv = the orchestrator's process env. Returns {ok:true, server} or
// {ok:false, message, tail}. Never throws.
// Backlog #4 options: spawnPrefix = argv prefix the start command runs under
// (nsenter into the phase's network namespace); probe(port, path, timeoutMs)
// -> HTTP status|null replaces the host-side request (the server is not on
// the host loopback); portFreeCheck(port) -> bool replaces the host bind test
// used before the start and after the stop.
export async function startAppServer({cfg, repo, baseEnv = process.env, log = () => {}, spawnPrefix = [], probe = null, portFreeCheck = isPortFree}) {
  const request = probe || ((port, urlPath, timeoutMs) => httpProbe(port, urlPath, timeoutMs));
  const secrets = {};
  let child = null;
  let output = "";
  let artifactSnapshot = null;
  try {
    const fileEnv = {};
    if (cfg.env_file) {
      const envPath = path.resolve(repo, cfg.env_file);
      let text;
      try { text = fs.readFileSync(envPath, "utf8"); }
      catch { return failure(`app_server: env_file ${cfg.env_file} cannot be read.`, "", secrets); }
      Object.assign(fileEnv, parseEnvFile(text));
    }
    const extraEnv = {};
    for (const [k, v] of Object.entries(cfg.env || {})) extraEnv[k] = String(v);
    Object.assign(secrets, fileEnv, extraEnv);

    const port = cfg.port === undefined || cfg.port === "auto" ? await pickFreePort() : Number(cfg.port);
    if (!(await portFreeCheck(port))) return failure(`app_server: port ${port} is already in use.`, "", secrets);
    const cwd = path.resolve(repo, cfg.cwd || ".");
    if (!fs.existsSync(cwd)) return failure(`app_server: cwd ${cfg.cwd} does not exist.`, "", secrets);
    artifactSnapshot = snapshotAppServerArtifacts(repo, cfg);
    const env = {...baseEnv, ...fileEnv, ...extraEnv, PORT: String(port)};
    const command = String(cfg.start_command).split("{port}").join(String(port));
    const timeoutMs = Number.isFinite(cfg.ready_timeout_ms) ? cfg.ready_timeout_ms : APP_SERVER_DEFAULT_TIMEOUT_MS;
    const readyUrl = cfg.ready_url || "/";

    const [bin, ...binArgs] = process.platform === "win32"
      ? [process.env.ComSpec || "cmd.exe", "/d", "/s", "/c", command]
      : [...spawnPrefix, "sh", "-c", command];
    child = spawn(bin, binArgs,
      {cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"], shell: false});
    raiseChildOomScore(child.pid);
    let exited = null;
    const onData = (d) => {
      output += d.toString("utf8");
      if (output.length > OUTPUT_KEEP_CHARS) output = output.slice(-OUTPUT_KEEP_CHARS);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("error", (e) => { exited = {error: true, errorCode: safeErrorCode(e?.code)}; });
    child.on("close", (code, signal) => { exited = {code, signal}; });
    const pid = child.pid;

    let stopped = false;
    let stopping = false;
    let artifactsRestored = false;
    const restoreOnce = () => {
      if (artifactsRestored) return;
      artifactsRestored = true;
      restoreAppServerArtifacts(artifactSnapshot, log);
    };
    const handle = {
      port,
      baseUrl: `http://127.0.0.1:${port}`,
      pid,
      env: {APP_BASE_URL: `http://127.0.0.1:${port}`, PORT: String(port)},
      // Masked server output (last lines), safe to show.
      outputTail: () => tailOf(maskSecrets(output, secrets)),
      alive: () => !stopped && !stopping && !exited && child.exitCode === null && !child.killed,
      _stopSync() {
        try {
          if (pid) {
            signalGroup(pid, "SIGKILL");
            waitGroupsExitSync([pid], 3000);
          }
        } finally {
          stopped = true;
          liveServers.delete(handle);
          restoreOnce();
        }
      },
      async stop({graceMs = 5000} = {}) {
        if (stopped) return {portFree: await portFreeCheck(port)};
        if (stopping) {
          const waitUntil = Date.now() + graceMs + 3000;
          while (stopping && Date.now() < waitUntil) await sleep(50);
          return {portFree: await portFreeCheck(port)};
        }
        stopping = true;
        try {
          if (pid) {
            signalGroup(pid, "SIGTERM");
            const until = Date.now() + graceMs;
            while (Date.now() < until && groupAlive(pid) && !stopped) await sleep(100);
            if (groupAlive(pid)) signalGroup(pid, "SIGKILL");
            const killUntil = Date.now() + 3000;
            while (Date.now() < killUntil && groupAlive(pid)) await sleep(50);
          }
          let portFree = false;
          const freeUntil = Date.now() + 5000;
          do { portFree = await portFreeCheck(port); if (!portFree) await sleep(100); } while (!portFree && Date.now() < freeUntil);
          if (!portFree) log(`[app-server] port ${port} still busy after stopping the server`);
          restoreOnce();
          return {portFree};
        } finally {
          stopped = true;
          stopping = false;
          liveServers.delete(handle);
        }
      },
    };
    liveServers.add(handle);
    installSignalNet();

    const mode = spawnPrefix.length > 0 ? "namespace" : "host";
    log(`[app-server] starting on ${handle.baseUrl} (cwd ${cfg.cwd || "."})`);
    const readyRes = await runReadinessCheck({
      mode,
      port,
      urlPath: readyUrl,
      probe: request,
      checkAlive: () => {
        if (exited) return {alive: false, reason: "start command exited"};
        if (stopped || child.exitCode !== null || child.killed) return {alive: false, reason: "app server process is not alive"};
        return {alive: true, reason: null};
      },
      timeoutMs: Math.min(5000, Math.max(1, timeoutMs)),
      maxWaitMs: timeoutMs,
      retryDelayMs: 300,
      maxRefusedRetries: -1,
    });
    if (exited) {
      await handle.stop({graceMs: 500});
      const safeCode = safeErrorCode(exited.errorCode);
      const safeSig = safeSignalName(exited.signal);
      const why = exited.error
        ? `could not start (${safeCode || "spawn error"})`
        : `exited before it was ready (${safeSig ? `signal ${safeSig}` : `code ${exited.code}`})`;
      return failure(`app_server: the start command ${why}.`, output, secrets);
    }
    if (!readyRes.ok) {
      const last = tailOf(maskSecrets(output, secrets));
      await handle.stop({graceMs: 2000});
      const reasonSuffix = readyRes.reason ? `; last probe: ${readyRes.reason}` : "";
      return failure(`app_server: not ready after ${Math.round(timeoutMs / 1000)}s (ready_url never answered with a status below 500${reasonSuffix}).`, last, {});
    }
    log(`[app-server] ready (mode=${mode}, status=${readyRes.status ?? "ok"})`);
    const warmupList = [
      ...(Array.isArray(cfg.warmup_urls) ? cfg.warmup_urls : []),
      ...(Array.isArray(cfg.verifier_warmup_urls) ? cfg.verifier_warmup_urls : []),
    ];
    for (let i = 0; i < warmupList.length; i++) {
      const warm = warmupList[i];
      const t0 = Date.now();
      const warmTimeout = Math.max(5000, Math.min(180000, timeoutMs));
      const rawWarm = await request(port, warm, warmTimeout);
      const warmRes = normalizeProbeResult(rawWarm, warm, warmTimeout);
      log(`[app-server] warm-up #${i + 1} -> ${warmRes.status ?? (warmRes.reason || "no answer")} (${Date.now() - t0} ms)`);
    }
    return {ok: true, server: handle};
  } catch (error) {
    if (child?.pid) { signalGroup(child.pid, "SIGTERM"); signalGroup(child.pid, "SIGKILL"); }
    restoreAppServerArtifacts(artifactSnapshot, log);
    const safeCode = safeErrorCode(error?.code);
    return failure(`app_server: startup failed${safeCode ? ` (${safeCode})` : ""}`, output, secrets);
  }
}
