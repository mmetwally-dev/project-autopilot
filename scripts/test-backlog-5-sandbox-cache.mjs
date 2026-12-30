#!/usr/bin/env node
// Backlog #5 Part 2 (Layer A — P1): Read-only sandbox cache hygiene tests.
//
// Proves, with real bubblewrap (bwrap) subprocesses on Linux/WSL2:
//   1. Sandbox starts cleanly when .vite-temp / .vite / node_modules are missing
//      (no mountpoint creation inside --ro-bind repo; no bubblewrap #413 EROFS).
//   2. Symlinked cache dirs (node_modules/.vite-temp -> repo source or /tmp,
//      symlinked node_modules, symlinked workspace pkg) and cache dirs
//      containing git-tracked files are rejected / skipped safely (no --tmpfs).
//   3. Existing real non-symlink root node_modules/.vite-temp & .vite and
//      workspace apps/web/node_modules/.vite-temp & packages/ui/node_modules/.vite
//      accept ephemeral writes inside bwrap, host contents stay untouched after
//      exit, and repo source / non-cache files still fail with EROFS.
//   4. Pure cache env defaults (GOCACHE, PYTHONPYCACHEPREFIX, RUFF_CACHE_DIR)
//      default to /tmp/autopilot-cache/{go,pycache,ruff} and are writable inside
//      bwrap; explicit values (process.env & extraEnv) are preserved;
//      GOMODCACHE, XDG_CACHE_HOME, UV_CACHE_DIR, npm_config_cache are never
//      redirected or clobbered.
//   5. node_modules/.cache is NOT blanket-overlaid with --tmpfs (writes fail EROFS).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {buildExecutionEnvelope, mapEnvironmentIntoEnvelope} from "./execution-envelope.mjs";
import {assembleAgentEnvironment} from "./agent-environment.mjs";
import {createGitMutationGuard, guardedEnv} from "./relay-guards.mjs";
import {withoutOuterGitGuard} from "./test-fixtures/workflow-order-harness.mjs";

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`PASS ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
  }
}

if (process.platform === "win32") {
  console.log("test-backlog-5-sandbox-cache: SKIP — requires Linux/WSL2 bubblewrap.");
  process.exit(0);
}

const tempDirs = new Set();
process.on("exit", () => {
  for (const dir of tempDirs) {
    try { fs.rmSync(dir, {recursive: true, force: true}); } catch {}
  }
});

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

function makeGitRepo(prefix) {
  const repo = makeTempDir(prefix);
  const git = (args) => spawnSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    stdio: "pipe",
    env: withoutOuterGitGuard(process.env),
    shell: false
  });
  assert.equal(git(["init", "-q"]).status, 0);
  assert.equal(git(["config", "user.email", "sandbox-cache-test@example.invalid"]).status, 0);
  assert.equal(git(["config", "user.name", "Sandbox Cache Test"]).status, 0);
  fs.writeFileSync(path.join(repo, "src.txt"), "original-source\n");
  assert.equal(git(["add", "-A"]).status, 0);
  assert.equal(git(["commit", "-q", "-m", "init"]).status, 0);
  return repo;
}

function hasTmpfsArg(args, sandboxPath) {
  for (let i = 0; i < args.length - 1; i += 1) {
    if (args[i] === "--tmpfs" && args[i + 1] === sandboxPath) return true;
  }
  return false;
}

function hasSetenvArg(args, name) {
  for (let i = 0; i < args.length - 2; i += 1) {
    if (args[i] === "--setenv" && args[i + 1] === name) return args[i + 2];
  }
  return null;
}

function runInEnvelope(envelope, env) {
  const r = spawnSync(envelope.binary, envelope.args, {
    cwd: envelope.cwd,
    env,
    encoding: "utf8",
    shell: false,
    timeout: 30_000
  });
  const lines = String(r.stdout || "").trim().split("\n");
  const line = lines.filter(l => l.startsWith("PROBE=")).at(-1);
  let parsed = null;
  if (line) {
    try { parsed = JSON.parse(line.slice("PROBE=".length)); } catch {}
  }
  return {status: r.status, stdout: r.stdout, stderr: r.stderr, parsed};
}

function makeProbeArgs(scriptBody) {
  return ["--input-type=module", "-e", scriptBody];
}

// ============================================================================
// 1. Missing .vite-temp / .vite / node_modules starts cleanly (no #413 EROFS)
// ============================================================================
{
  const repo = makeGitRepo("ap-cache-missing-");
  const scratch = makeTempDir("ap-cache-missing-scratch-");
  const probe = `
import fs from "node:fs";
const out = {nmExists: fs.existsSync("/workspace/repository/node_modules")};
try { fs.writeFileSync("/workspace/repository/src.txt", "mut"); out.srcWrite = "OK"; } catch (e) { out.srcWrite = e.code; }
console.log("PROBE=" + JSON.stringify(out));
`;
  const envelope = buildExecutionEnvelope({
    repo,
    scratchDir: scratch,
    readOnly: true,
    config: {},
    binary: process.execPath,
    args: makeProbeArgs(probe)
  });
  check("1. missing cache dirs: envelope available", envelope.available === true, envelope.reason);
  if (envelope.available) {
    check("1. missing cache dirs: no Vite --tmpfs mounts emitted",
      !hasTmpfsArg(envelope.args, "/workspace/repository/node_modules/.vite-temp") &&
      !hasTmpfsArg(envelope.args, "/workspace/repository/node_modules/.vite"),
      envelope.sandbox?.viteCacheOverlays);
    const childEnv = mapEnvironmentIntoEnvelope(process.env, envelope, repo, scratch);
    const res = runInEnvelope(envelope, childEnv);
    check("1. missing cache dirs: bwrap exits 0", res.status === 0, res.stderr);
    check("1. missing cache dirs: node_modules not created", res.parsed?.nmExists === false, res.parsed);
    check("1. missing cache dirs: repo source write fails with EROFS", res.parsed?.srcWrite === "EROFS", res.parsed);
  }
}

// ============================================================================
// 2. Symlinks & git-tracked cache dirs are rejected / skipped safely
// ============================================================================
{
  const repo = makeGitRepo("ap-cache-symlink-");
  const scratch = makeTempDir("ap-cache-symlink-scratch-");
  const outsideTarget = makeTempDir("ap-cache-outside-");
  fs.writeFileSync(path.join(outsideTarget, "secret.txt"), "outside\n");

  // 2a: node_modules/.vite-temp -> /tmp/outsideTarget
  fs.mkdirSync(path.join(repo, "node_modules"), {recursive: true});
  fs.symlinkSync(outsideTarget, path.join(repo, "node_modules", ".vite-temp"));
  // 2b: node_modules/.vite -> relative symlink to repo source dir
  fs.mkdirSync(path.join(repo, "src-dir"), {recursive: true});
  fs.writeFileSync(path.join(repo, "src-dir", "keep.txt"), "keep\n");
  fs.symlinkSync("../src-dir", path.join(repo, "node_modules", ".vite"));
  // 2c: apps/sym-pkg -> outsideTarget (symlinked workspace package)
  fs.mkdirSync(path.join(outsideTarget, "node_modules", ".vite-temp"), {recursive: true});
  fs.mkdirSync(path.join(repo, "apps"), {recursive: true});
  fs.symlinkSync(outsideTarget, path.join(repo, "apps", "sym-pkg"));
  // 2d: packages/tracked/node_modules/.vite-temp contains a git-tracked file
  const trackedViteTemp = path.join(repo, "packages", "tracked", "node_modules", ".vite-temp");
  fs.mkdirSync(trackedViteTemp, {recursive: true});
  fs.writeFileSync(path.join(trackedViteTemp, "tracked-cache.txt"), "tracked\n");
  const gitAdd = spawnSync("git", ["add", "-f", "packages/tracked/node_modules/.vite-temp/tracked-cache.txt"], {
    cwd: repo, encoding: "utf8", env: withoutOuterGitGuard(process.env), shell: false
  });
  assert.equal(gitAdd.status, 0);
  const gitCommit = spawnSync("git", ["commit", "-q", "-m", "track cache file"], {
    cwd: repo, encoding: "utf8", env: withoutOuterGitGuard(process.env), shell: false
  });
  assert.equal(gitCommit.status, 0);

  const probe = `
import fs from "node:fs";
const out = {};
for (const [k, p] of [
  ["symOutside", "/workspace/repository/node_modules/.vite-temp/write.txt"],
  ["symRepo", "/workspace/repository/node_modules/.vite/write.txt"],
  ["symPkg", "/workspace/repository/apps/sym-pkg/node_modules/.vite-temp/write.txt"],
  ["trackedPkg", "/workspace/repository/packages/tracked/node_modules/.vite-temp/write.txt"]
]) {
  try { fs.writeFileSync(p, "bad"); out[k] = "OK"; } catch (e) { out[k] = e.code; }
}
out.trackedVisible = fs.readFileSync("/workspace/repository/packages/tracked/node_modules/.vite-temp/tracked-cache.txt", "utf8");
console.log("PROBE=" + JSON.stringify(out));
`;
  const envelope = buildExecutionEnvelope({
    repo,
    scratchDir: scratch,
    readOnly: true,
    config: {},
    binary: process.execPath,
    args: makeProbeArgs(probe)
  });
  check("2. symlink/tracked: envelope available", envelope.available === true, envelope.reason);
  if (envelope.available) {
    check("2a. symlinked .vite-temp -> /tmp not mounted --tmpfs",
      !hasTmpfsArg(envelope.args, "/workspace/repository/node_modules/.vite-temp"), envelope.sandbox?.viteCacheOverlays);
    check("2b. symlinked .vite -> repo src not mounted --tmpfs",
      !hasTmpfsArg(envelope.args, "/workspace/repository/node_modules/.vite"), envelope.sandbox?.viteCacheOverlays);
    check("2c. symlinked workspace package not mounted --tmpfs",
      !hasTmpfsArg(envelope.args, "/workspace/repository/apps/sym-pkg/node_modules/.vite-temp"), envelope.sandbox?.viteCacheOverlays);
    check("2d. git-tracked .vite-temp not mounted --tmpfs",
      !hasTmpfsArg(envelope.args, "/workspace/repository/packages/tracked/node_modules/.vite-temp"), envelope.sandbox?.viteCacheOverlays);

    const childEnv = mapEnvironmentIntoEnvelope(process.env, envelope, repo, scratch);
    const res = runInEnvelope(envelope, childEnv);
    check("2. symlink/tracked: bwrap exits 0", res.status === 0, res.stderr);
    check("2a. symlinked .vite-temp write does not succeed", res.parsed?.symOutside !== "OK", res.parsed);
    check("2b. symlinked .vite write fails EROFS", res.parsed?.symRepo === "EROFS", res.parsed);
    check("2c. symlinked workspace pkg write does not succeed", res.parsed?.symPkg !== "OK", res.parsed);
    check("2d. git-tracked .vite-temp write fails EROFS", res.parsed?.trackedPkg === "EROFS", res.parsed);
    check("2d. git-tracked file remains visible", res.parsed?.trackedVisible === "tracked\n", res.parsed);
    check("2. outside symlink target untouched on host",
      !fs.existsSync(path.join(outsideTarget, "write.txt")) &&
      !fs.existsSync(path.join(outsideTarget, "node_modules", ".vite-temp", "write.txt")));
  }
}

// ============================================================================
// 3. Real root + workspace Vite/Vitest caches writable; repo + .cache EROFS
// ============================================================================
{
  const repo = makeGitRepo("ap-cache-real-");
  const scratch = makeTempDir("ap-cache-real-scratch-");

  const rootViteTemp = path.join(repo, "node_modules", ".vite-temp");
  const rootVite = path.join(repo, "node_modules", ".vite");
  const rootDotCache = path.join(repo, "node_modules", ".cache");
  const wsViteTemp = path.join(repo, "apps", "web", "node_modules", ".vite-temp");
  const pkgVite = path.join(repo, "packages", "ui", "node_modules", ".vite");
  for (const dir of [rootViteTemp, rootVite, rootDotCache, wsViteTemp, pkgVite]) {
    fs.mkdirSync(dir, {recursive: true});
  }
  fs.writeFileSync(path.join(rootViteTemp, "host-sentinel.txt"), "host-vite-temp\n");
  fs.writeFileSync(path.join(rootVite, "host-sentinel.txt"), "host-vite\n");
  fs.writeFileSync(path.join(wsViteTemp, "host-sentinel.txt"), "host-ws-vite-temp\n");
  fs.writeFileSync(path.join(rootDotCache, "biome-or-tool.bin"), "tool-binary\n");

  const probe = `
import fs from "node:fs";
const out = {};
for (const [k, p] of [
  ["rootViteTemp", "/workspace/repository/node_modules/.vite-temp/vitest.config.ts.timestamp-1.mjs"],
  ["rootVite", "/workspace/repository/node_modules/.vite/deps.json"],
  ["wsViteTemp", "/workspace/repository/apps/web/node_modules/.vite-temp/vitest.config.ts.timestamp-2.mjs"],
  ["pkgVite", "/workspace/repository/packages/ui/node_modules/.vite/deps.json"]
]) {
  try { fs.writeFileSync(p, "ephemeral"); out[k] = fs.readFileSync(p, "utf8"); } catch (e) { out[k] = "ERR:" + e.code; }
}
try { fs.writeFileSync("/workspace/repository/src.txt", "mutated"); out.srcWrite = "OK"; } catch (e) { out.srcWrite = e.code; }
try { fs.writeFileSync("/workspace/repository/node_modules/escape.txt", "mutated"); out.nmWrite = "OK"; } catch (e) { out.nmWrite = e.code; }
try { fs.writeFileSync("/workspace/repository/node_modules/.cache/evil.bin", "mutated"); out.dotCacheWrite = "OK"; } catch (e) { out.dotCacheWrite = e.code; }
out.dotCacheVisible = fs.readFileSync("/workspace/repository/node_modules/.cache/biome-or-tool.bin", "utf8");
console.log("PROBE=" + JSON.stringify(out));
`;
  const envelope = buildExecutionEnvelope({
    repo,
    scratchDir: scratch,
    readOnly: true,
    config: {},
    binary: process.execPath,
    args: makeProbeArgs(probe)
  });
  check("3. real caches: envelope available", envelope.available === true, envelope.reason);
  if (envelope.available) {
    check("3. repository remains strictly --ro-bind",
      envelope.args.some((a, i) => a === "--ro-bind" && envelope.args[i + 2] === "/workspace/repository"),
      envelope.args);
    check("3. root .vite-temp mounted --tmpfs", hasTmpfsArg(envelope.args, "/workspace/repository/node_modules/.vite-temp"));
    check("3. root .vite mounted --tmpfs", hasTmpfsArg(envelope.args, "/workspace/repository/node_modules/.vite"));
    check("3. apps/web .vite-temp mounted --tmpfs", hasTmpfsArg(envelope.args, "/workspace/repository/apps/web/node_modules/.vite-temp"));
    check("3. packages/ui .vite mounted --tmpfs", hasTmpfsArg(envelope.args, "/workspace/repository/packages/ui/node_modules/.vite"));
    check("3. node_modules/.cache NOT blanket-overlaid with --tmpfs",
      !hasTmpfsArg(envelope.args, "/workspace/repository/node_modules/.cache"));

    const childEnv = mapEnvironmentIntoEnvelope(process.env, envelope, repo, scratch);
    const res = runInEnvelope(envelope, childEnv);
    check("3. real caches: bwrap exits 0", res.status === 0, res.stderr);
    check("3. root node_modules/.vite-temp accepts ephemeral write", res.parsed?.rootViteTemp === "ephemeral", res.parsed);
    check("3. root node_modules/.vite accepts ephemeral write", res.parsed?.rootVite === "ephemeral", res.parsed);
    check("3. apps/web node_modules/.vite-temp accepts ephemeral write", res.parsed?.wsViteTemp === "ephemeral", res.parsed);
    check("3. packages/ui node_modules/.vite accepts ephemeral write", res.parsed?.pkgVite === "ephemeral", res.parsed);
    check("3. repo source write still fails EROFS", res.parsed?.srcWrite === "EROFS", res.parsed);
    check("3. node_modules non-cache write still fails EROFS", res.parsed?.nmWrite === "EROFS", res.parsed);
    check("3. node_modules/.cache write fails EROFS (not overlaid)", res.parsed?.dotCacheWrite === "EROFS", res.parsed);
    check("3. node_modules/.cache host file still readable", res.parsed?.dotCacheVisible === "tool-binary\n", res.parsed);

    check("3. host .vite-temp contents completely untouched",
      fs.readdirSync(rootViteTemp).join(",") === "host-sentinel.txt" &&
      fs.readFileSync(path.join(rootViteTemp, "host-sentinel.txt"), "utf8") === "host-vite-temp\n");
    check("3. host .vite contents completely untouched",
      fs.readdirSync(rootVite).join(",") === "host-sentinel.txt" &&
      fs.readFileSync(path.join(rootVite, "host-sentinel.txt"), "utf8") === "host-vite\n");
    check("3. host apps/web .vite-temp contents completely untouched",
      fs.readdirSync(wsViteTemp).join(",") === "host-sentinel.txt" &&
      fs.readFileSync(path.join(wsViteTemp, "host-sentinel.txt"), "utf8") === "host-ws-vite-temp\n");
    check("3. host repo source untouched", fs.readFileSync(path.join(repo, "src.txt"), "utf8") === "original-source\n");
  }
}

// ============================================================================
// 4. Pure cache env defaults, explicit preservation, & non-clobbered caches
// ============================================================================
{
  const repo = makeGitRepo("ap-cache-env-");
  const scratch = makeTempDir("ap-cache-env-scratch-");
  const ENV_KEYS = [
    "GOCACHE", "PYTHONPYCACHEPREFIX", "RUFF_CACHE_DIR",
    "GOMODCACHE", "XDG_CACHE_HOME", "UV_CACHE_DIR", "npm_config_cache"
  ];
  const saved = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  const restore = () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };

  try {
    // 4a. Unset defaults -> /tmp/autopilot-cache/... and writable in bwrap
    for (const k of ENV_KEYS) delete process.env[k];
    process.env.GOMODCACHE = "/opt/preloaded/gomod";
    process.env.UV_CACHE_DIR = "/opt/preloaded/uv";
    process.env.npm_config_cache = "/opt/preloaded/npm";
    process.env.XDG_CACHE_HOME = "/opt/preloaded/xdg";

    const probe4a = `
import fs from "node:fs";
const out = {
  GOCACHE: process.env.GOCACHE ?? null,
  PYTHONPYCACHEPREFIX: process.env.PYTHONPYCACHEPREFIX ?? null,
  RUFF_CACHE_DIR: process.env.RUFF_CACHE_DIR ?? null,
  GOMODCACHE: process.env.GOMODCACHE ?? null,
  UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? null,
  npm_config_cache: process.env.npm_config_cache ?? null,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME ?? null
};
try {
  fs.writeFileSync("/tmp/autopilot-cache/go/probe.txt", "go");
  fs.writeFileSync("/tmp/autopilot-cache/pycache/probe.txt", "py");
  fs.writeFileSync("/tmp/autopilot-cache/ruff/probe.txt", "ruff");
  out.cacheWritable = true;
} catch (e) {
  out.cacheWritable = "ERR:" + e.code;
}
try { fs.writeFileSync("/tmp/outside-cache.txt", "bad"); out.tmpWrite = "OK"; } catch (e) { out.tmpWrite = e.code; }
console.log("PROBE=" + JSON.stringify(out));
`;
    const envDefault = buildExecutionEnvelope({
      repo,
      scratchDir: scratch,
      readOnly: true,
      config: {},
      binary: process.execPath,
      args: makeProbeArgs(probe4a)
    });
    check("4a. default env: envelope available", envDefault.available === true, envDefault.reason);
    if (envDefault.available) {
      check("4a. GOCACHE defaulted via --setenv", hasSetenvArg(envDefault.args, "GOCACHE") === "/tmp/autopilot-cache/go");
      check("4a. PYTHONPYCACHEPREFIX defaulted via --setenv", hasSetenvArg(envDefault.args, "PYTHONPYCACHEPREFIX") === "/tmp/autopilot-cache/pycache");
      check("4a. RUFF_CACHE_DIR defaulted via --setenv", hasSetenvArg(envDefault.args, "RUFF_CACHE_DIR") === "/tmp/autopilot-cache/ruff");
      check("4a. GOMODCACHE/XDG_CACHE_HOME/UV_CACHE_DIR/npm_config_cache NOT in --setenv",
        hasSetenvArg(envDefault.args, "GOMODCACHE") === null &&
        hasSetenvArg(envDefault.args, "XDG_CACHE_HOME") === null &&
        hasSetenvArg(envDefault.args, "UV_CACHE_DIR") === null &&
        hasSetenvArg(envDefault.args, "npm_config_cache") === null);

      const childEnv = mapEnvironmentIntoEnvelope(process.env, envDefault, repo, scratch);
      const res = runInEnvelope(envDefault, childEnv);
      check("4a. bwrap probe exits 0", res.status === 0, res.stderr);
      check("4a. sandbox receives defaulted GOCACHE/PYTHONPYCACHEPREFIX/RUFF_CACHE_DIR",
        res.parsed?.GOCACHE === "/tmp/autopilot-cache/go" &&
        res.parsed?.PYTHONPYCACHEPREFIX === "/tmp/autopilot-cache/pycache" &&
        res.parsed?.RUFF_CACHE_DIR === "/tmp/autopilot-cache/ruff",
        res.parsed);
      check("4a. GOMODCACHE, UV_CACHE_DIR, npm_config_cache preserved verbatim",
        res.parsed?.GOMODCACHE === "/opt/preloaded/gomod" &&
        res.parsed?.UV_CACHE_DIR === "/opt/preloaded/uv" &&
        res.parsed?.npm_config_cache === "/opt/preloaded/npm",
        res.parsed);
      check("4a. XDG_CACHE_HOME not redirected to /tmp/autopilot-cache",
        res.parsed?.XDG_CACHE_HOME === null || !String(res.parsed?.XDG_CACHE_HOME).includes("/tmp/autopilot-cache"),
        res.parsed);
      check("4a. /tmp/autopilot-cache/{go,pycache,ruff} writable inside bwrap",
        res.parsed?.cacheWritable === true, res.parsed);
      check("4a. /tmp outside /tmp/autopilot-cache stays EROFS",
        res.parsed?.tmpWrite === "EROFS", res.parsed);

      // Direct spawn without mapEnvironmentIntoEnvelope preserves XDG_CACHE_HOME
      const directRes = runInEnvelope(envDefault, process.env);
      check("4a. direct bwrap spawn does not clobber XDG_CACHE_HOME",
        directRes.status === 0 && directRes.parsed?.XDG_CACHE_HOME === "/opt/preloaded/xdg",
        directRes.parsed);
    }

    // 4b. Explicit values in process.env are preserved (even via guardedEnv + assembleAgentEnvironment)
    process.env.GOCACHE = "/custom/host/gocache";
    process.env.PYTHONPYCACHEPREFIX = "/custom/host/pycache";
    process.env.RUFF_CACHE_DIR = "/custom/host/ruff";
    const probe4b = `
console.log("PROBE=" + JSON.stringify({
  GOCACHE: process.env.GOCACHE ?? null,
  PYTHONPYCACHEPREFIX: process.env.PYTHONPYCACHEPREFIX ?? null,
  RUFF_CACHE_DIR: process.env.RUFF_CACHE_DIR ?? null
}));
`;
    const envProcess = buildExecutionEnvelope({
      repo,
      scratchDir: scratch,
      readOnly: true,
      config: {},
      binary: process.execPath,
      args: makeProbeArgs(probe4b)
    });
    check("4b. explicit process.env: no --setenv override emitted",
      hasSetenvArg(envProcess.args, "GOCACHE") === null &&
      hasSetenvArg(envProcess.args, "PYTHONPYCACHEPREFIX") === null &&
      hasSetenvArg(envProcess.args, "RUFF_CACHE_DIR") === null);

    const mappedProc = mapEnvironmentIntoEnvelope(process.env, envProcess, repo, scratch);
    const res4b = runInEnvelope(envProcess, mappedProc);
    check("4b. explicit process.env preserved in bwrap via mapEnvironmentIntoEnvelope",
      res4b.status === 0 &&
      res4b.parsed?.GOCACHE === "/custom/host/gocache" &&
      res4b.parsed?.PYTHONPYCACHEPREFIX === "/custom/host/pycache" &&
      res4b.parsed?.RUFF_CACHE_DIR === "/custom/host/ruff",
      res4b.parsed);

    const guardDir = makeTempDir("ap-cache-guard-");
    const guard = createGitMutationGuard(guardDir, repo);
    const assembled = assembleAgentEnvironment({
      guardedEnv: guardedEnv(guard),
      envelope: envProcess,
      repo,
      scratchDir: scratch,
      adapterRoleScratchExists: false,
      gatewayActive: false
    });
    const res4bAssembled = runInEnvelope(envProcess, assembled.spawnEnv);
    check("4b. explicit process.env preserved through guardedEnv + assembleAgentEnvironment",
      res4bAssembled.status === 0 &&
      res4bAssembled.parsed?.GOCACHE === "/custom/host/gocache" &&
      res4bAssembled.parsed?.PYTHONPYCACHEPREFIX === "/custom/host/pycache" &&
      res4bAssembled.parsed?.RUFF_CACHE_DIR === "/custom/host/ruff",
      res4bAssembled.parsed);

    // 4c. Explicit values in extraEnv take precedence even when process.env is unset
    for (const k of ["GOCACHE", "PYTHONPYCACHEPREFIX", "RUFF_CACHE_DIR"]) delete process.env[k];
    const envExtra = buildExecutionEnvelope({
      repo,
      scratchDir: scratch,
      readOnly: true,
      config: {},
      binary: process.execPath,
      args: makeProbeArgs(probe4b),
      extraEnv: {
        GOCACHE: "/workspace/scratch/go-cache",
        PYTHONPYCACHEPREFIX: "/workspace/scratch/py-cache",
        RUFF_CACHE_DIR: "/workspace/scratch/ruff-cache"
      }
    });
    check("4c. explicit extraEnv: no --setenv override emitted",
      hasSetenvArg(envExtra.args, "GOCACHE") === null &&
      hasSetenvArg(envExtra.args, "PYTHONPYCACHEPREFIX") === null &&
      hasSetenvArg(envExtra.args, "RUFF_CACHE_DIR") === null);
    const mappedExtra = mapEnvironmentIntoEnvelope(process.env, envExtra, repo, scratch);
    const res4c = runInEnvelope(envExtra, mappedExtra);
    check("4c. explicit extraEnv preserved in bwrap",
      res4c.status === 0 &&
      res4c.parsed?.GOCACHE === "/workspace/scratch/go-cache" &&
      res4c.parsed?.PYTHONPYCACHEPREFIX === "/workspace/scratch/py-cache" &&
      res4c.parsed?.RUFF_CACHE_DIR === "/workspace/scratch/ruff-cache",
      res4c.parsed);
  } finally {
    restore();
  }
}

if (failures > 0) {
  console.error(`\ntest-backlog-5-sandbox-cache: ${failures} FAIL(s)`);
  process.exit(1);
}
console.log("test-backlog-5-sandbox-cache: ALL CHECKS PASSED");
