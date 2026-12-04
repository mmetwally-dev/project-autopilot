#!/usr/bin/env node
// Backlog c16 (#4): pre-check vs gate parity when tests.app_server (`next dev`)
// writes generated dev types into `.next/dev/types/**`.
// Verifies:
// 1. Stopping an app server removes framework generated dirs it created (`.next`)
//    so subsequent phase pre-checks never see stale `.next/dev/types/**`.
// 2. When `.next` already existed before the app server started, stopping the
//    server removes `.next/dev` (including `.next/dev/types`) while preserving
//    pre-existing `.next/cache` and `.next/types`.
// 3. `runPhasePrecheck` cleans stale `.next/dev/types` (e.g. left behind by a
//    prior crashed `next dev`) via the same shared helper as `gates()`, so a
//    type-check command that fails on stale `.next/dev/types/**` passes.
// 4. Safety: git-tracked files and symlinks are never deleted.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  startAppServer,
  cleanStaleAppServerArtifacts,
} from "./app-server.mjs";
import { runPhasePrecheck } from "./autopilot.mjs";
import { runGuardedCommand } from "./guarded-command.mjs";
import { createGitMutationGuard, guardedCommandEnv } from "./relay-guards.mjs";
import { createShellGuard } from "./shell-guard.mjs";

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    console.error(`FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

const tmpDirs = [];
function makeTempRepo(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  const init = spawnSync("git", ["init", "-q", dir], { encoding: "utf8", shell: false });
  assert.equal(init.status, 0, `git init failed: ${init.stderr}`);
  return dir;
}

// Tiny fake `next dev` server script that creates `.next/dev/types/.../route.ts`
// on startup/ready and serves 200 on `/ready`.
function writeFakeNextDevServer(scriptPath) {
  fs.writeFileSync(
    scriptPath,
    `
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

const port = Number(process.env.PORT);
const typesDir = path.join(process.cwd(), ".next", "dev", "types", "app", "api", "v1", "admin", "stores", "[id]");
fs.mkdirSync(typesDir, { recursive: true });
fs.writeFileSync(path.join(typesDir, "route.ts"), "export type StaleRouteContext = never; // TS2344\\n");

const server = http.createServer((req, res) => {
  if (req.url === "/ready") {
    res.writeHead(200);
    res.end("ok");
    return;
  }
  res.writeHead(404);
  res.end("not found");
});
server.listen(port, "127.0.0.1");
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`,
    "utf8"
  );
}

// Simulates `npm run type-check`: fails with TS2344 if any stale file exists
// under `apps/web/.next/dev/types`.
function writeFakeTypecheckScript(scriptPath) {
  fs.writeFileSync(
    scriptPath,
    `
import fs from "node:fs";
import path from "node:path";

const target = path.join(process.cwd(), "apps", "web", ".next", "dev", "types");
if (fs.existsSync(target)) {
  console.error("apps/web/.next/dev/types/app/api/v1/admin/stores/[id]/route.ts: error TS2344: RouteContext");
  process.exit(2);
}
console.log("type-check ok");
process.exit(0);
`,
    "utf8"
  );
}

function makeGuardedExec(repoDir) {
  const guard = createGitMutationGuard(repoDir, repoDir);
  const shellGuard = createShellGuard(repoDir);
  shellGuard.networkIsolationEnabled = false;
  const env = guardedCommandEnv(guard, {}, []);
  return { env, shellGuard };
}

try {
  await check("app-server stop removes newly created .next dir so precheck passes", async () => {
    const repo = makeTempRepo("ap-c16-fresh-");
    const webDir = path.join(repo, "apps", "web");
    fs.mkdirSync(webDir, { recursive: true });

    const serverScript = path.join(repo, "fake-next-dev.mjs");
    const typecheckScript = path.join(repo, "fake-typecheck.mjs");
    writeFakeNextDevServer(serverScript);
    writeFakeTypecheckScript(typecheckScript);

    const started = await startAppServer({
      cfg: {
        start_command: `${JSON.stringify(process.execPath)} ${JSON.stringify(serverScript)}`,
        cwd: "apps/web",
        port: "auto",
        ready_url: "/ready",
        ready_timeout_ms: 15000,
      },
      repo,
    });
    assert.equal(started.ok, true, `startAppServer failed: ${started.message || started.tail}`);

    const generatedFile = path.join(
      webDir,
      ".next",
      "dev",
      "types",
      "app",
      "api",
      "v1",
      "admin",
      "stores",
      "[id]",
      "route.ts"
    );
    assert.equal(fs.existsSync(generatedFile), true, "expected fake next dev to create .next/dev/types/.../route.ts");

    await started.server.stop();
    assert.equal(
      fs.existsSync(path.join(webDir, ".next")),
      false,
      "expected server.stop() to remove server-created apps/web/.next"
    );

    const { env, shellGuard } = makeGuardedExec(repo);
    const precheckRes = runPhasePrecheck(
      {
        gates: {
          precheck_commands: [`${JSON.stringify(process.execPath)} ${JSON.stringify(typecheckScript)}`],
          network_isolation: false,
          env_allowlist: [],
        },
      },
      { mission: "001-c16", phaseIndex: 1 },
      { cwd: repo, env, shellGuard, runCommand: runGuardedCommand, emitWatch: false }
    );
    assert.equal(precheckRes.ok, true, `expected precheck to pass after server stop, got: ${precheckRes.output}`);
  });

  await check("app-server stop removes .next/dev while preserving pre-existing .next/cache and .next/types", async () => {
    const repo = makeTempRepo("ap-c16-preexisting-");
    const webDir = path.join(repo, "apps", "web");
    const cacheFile = path.join(webDir, ".next", "cache", "build.bin");
    const buildTypeFile = path.join(webDir, ".next", "types", "build.d.ts");
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.mkdirSync(path.dirname(buildTypeFile), { recursive: true });
    fs.writeFileSync(cacheFile, "cached-build");
    fs.writeFileSync(buildTypeFile, "export {};\n");

    const serverScript = path.join(repo, "fake-next-dev.mjs");
    writeFakeNextDevServer(serverScript);

    const started = await startAppServer({
      cfg: {
        start_command: `${JSON.stringify(process.execPath)} ${JSON.stringify(serverScript)}`,
        cwd: "apps/web",
        port: "auto",
        ready_url: "/ready",
        ready_timeout_ms: 15000,
      },
      repo,
    });
    assert.equal(started.ok, true, `startAppServer failed: ${started.message || started.tail}`);
    assert.equal(fs.existsSync(path.join(webDir, ".next", "dev", "types")), true);

    await started.server.stop();
    assert.equal(fs.existsSync(path.join(webDir, ".next", "dev")), false, "expected .next/dev to be removed");
    assert.equal(fs.existsSync(cacheFile), true, "expected pre-existing .next/cache/build.bin to be preserved");
    assert.equal(fs.existsSync(buildTypeFile), true, "expected pre-existing .next/types/build.d.ts to be preserved");
  });

  await check("runPhasePrecheck cleans stale apps/web/.next/dev/types left by a prior crashed server", async () => {
    const repo = makeTempRepo("ap-c16-stale-");
    const staleRoute = path.join(
      repo,
      "apps",
      "web",
      ".next",
      "dev",
      "types",
      "app",
      "api",
      "v1",
      "admin",
      "stores",
      "[id]",
      "audit",
      "route.ts"
    );
    fs.mkdirSync(path.dirname(staleRoute), { recursive: true });
    fs.writeFileSync(staleRoute, "export type Broken = never;\n");

    const typecheckScript = path.join(repo, "fake-typecheck.mjs");
    writeFakeTypecheckScript(typecheckScript);

    const { env, shellGuard } = makeGuardedExec(repo);
    const res = runPhasePrecheck(
      {
        gates: {
          precheck_commands: [`${JSON.stringify(process.execPath)} ${JSON.stringify(typecheckScript)}`],
          network_isolation: false,
          env_allowlist: [],
        },
      },
      { mission: "001-c16", phaseIndex: 2 },
      { cwd: repo, env, shellGuard, runCommand: runGuardedCommand, emitWatch: false }
    );
    assert.equal(res instanceof Promise, false, "runPhasePrecheck must stay synchronous");
    assert.equal(res.ok, true, `expected precheck to clean stale .next/dev/types and pass, got: ${res.output}`);
    assert.equal(fs.existsSync(path.join(repo, "apps", "web", ".next", "dev", "types")), false);
  });

  await check("cleanStaleAppServerArtifacts never deletes git-tracked files or follows symlinks", async () => {
    const repo = makeTempRepo("ap-c16-safety-");
    const trackedFile = path.join(repo, "apps", "web", ".next", "dev", "types", "tracked.ts");
    fs.mkdirSync(path.dirname(trackedFile), { recursive: true });
    fs.writeFileSync(trackedFile, "export const keep = true;\n");
    const add = spawnSync("git", ["add", "-f", "apps/web/.next/dev/types/tracked.ts"], {
      cwd: repo,
      encoding: "utf8",
      shell: false,
    });
    assert.equal(add.status, 0, `git add failed: ${add.stderr}`);

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-c16-outside-"));
    tmpDirs.push(outsideDir);
    const outsideMarker = path.join(outsideDir, "keep.txt");
    fs.writeFileSync(outsideMarker, "do-not-delete");
    const symParent = path.join(repo, "packages", "ui", ".next", "dev");
    fs.mkdirSync(symParent, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(symParent, "types"), "dir");

    const cleaned = cleanStaleAppServerArtifacts(repo);
    assert.deepEqual(cleaned.removed, []);
    assert.equal(fs.existsSync(trackedFile), true, "tracked file under .next/dev/types must not be removed");
    assert.equal(fs.existsSync(outsideMarker), true, "symlink target must not be deleted");
  });
} finally {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
}

console.log(`\n${passed} passed`);
