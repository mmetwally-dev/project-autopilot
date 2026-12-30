// Backlog #6 (skill side): prepare_command / cleanup_command hooks around the
// verifier app-server. Fakes only: temp repos, shell hook scripts, the fake
// app server fixture. No real database, Docker, browser or dev server.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { computeMigrationsDigest, staticPrefix, redactSecrets, verifierDbPrepareNeeded } from "./verifier-db-prepare.mjs";
import { buildBrowserStatus, DB_BLOCKED_LINE, DB_PREPARE_FAILED_LINE } from "./browser-status.mjs";
import { validateAppServerConfig } from "./config-validation.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const autopilotUrl = pathToFileURL(path.join(here, "autopilot.mjs")).href;
const FAKE_SERVER = path.join(here, "test-fixtures", "fake-app-server.mjs");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap-bk6-"));
let n = 0;
const fresh = (name) => { const d = path.join(tmp, `${name}-${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
let pass = 0;
const test = async (name, fn) => { await fn(); pass++; console.log(`PASS ${name}`); };

const DB_URL = "postgres://svc:hunter2@127.0.0.1:54322/postgres";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoic2VydmljZSJ9.c2lnbmF0dXJl";
const ENV_SECRET = "s3cr3t-value-from-env-file";

function makeRepo({ prepare = 'echo "prepare digest=$AP_MIGRATIONS_DIGEST secret=$VERIFIER_DB_PASS" >> "$EVENTS"', cleanup = 'echo "cleanup" >> "$EVENTS"', envFile = true, extraCfg = {} } = {}) {
  const repo = fresh("repo");
  spawnSync("git", ["init", "-q"], { cwd: repo });
  fs.mkdirSync(path.join(repo, "supabase", "migrations"), { recursive: true });
  fs.writeFileSync(path.join(repo, "supabase", "migrations", "001_init.sql"), "create table a(id int);\n");
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  if (envFile) fs.writeFileSync(path.join(repo, ".env.verifier"), `VERIFIER_DB_PASS=${ENV_SECRET}\n`);
  // Commit the existing migration so only a NEW migration counts as mission delta.
  spawnSync("git", ["add", "-A"], { cwd: repo });
  spawnSync("git", ["-c", "user.email=t@e.x", "-c", "user.name=T", "commit", "-q", "-m", "init"], { cwd: repo });
  const events = path.join(repo, "events.log");
  fs.writeFileSync(path.join(repo, "prepare.sh"), prepare + "\n");
  fs.writeFileSync(path.join(repo, "cleanup.sh"), cleanup + "\n");
  const cfg = {
    gates: {
      network_isolation: false,
      app_server: {
        start_command: `sh -c 'echo "start" >> "$EVENTS"; exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_SERVER)}'`,
        port: "auto", ready_url: "/", ready_timeout_ms: 15000,
        env: { EVENTS: events },
        env_file: envFile ? ".env.verifier" : "",
        prepare_command: "sh prepare.sh", cleanup_command: cleanup ? "sh cleanup.sh" : "",
        migration_paths: ["supabase/migrations/**"],
        ...extraCfg,
      },
    },
  };
  return { repo, cfg, events };
}

// Runs relayVerifierWithApp N times in one process (module state persists).
function runVerifiers(repo, cfg, runs, { events }) {
  const missionDir = path.join(repo, ".autopilot", "missions", "001-x");
  fs.mkdirSync(missionDir, { recursive: true });
  const driver = path.join(repo, ".autopilot", "driver.mjs");
  fs.writeFileSync(driver, `
import { relayVerifierWithAppForTests, phaseAppForTests, lastDbPrepareForTests } from ${JSON.stringify(autopilotUrl)};
const cfg = ${JSON.stringify(cfg)};
const state = { phaseIndex: 0, missionDir: ${JSON.stringify(missionDir)} };
const out = [];
for (const run of ${JSON.stringify(runs)}) {
  let sawUrl = false, task = "", threw = null, ret = null;
  try {
    ret = await relayVerifierWithAppForTests("verify", cfg, state, { deltaPaths: run.deltaPaths }, async (_r, t) => {
      task = t; sawUrl = /APP_BASE_URL=http/.test(t);
      if (run.fail) throw new Error("verifier crashed");
      return { ok: true, review: { decision: "PASS", findings: [] } };
    });
  } catch (e) { threw = String(e.message); }
  out.push({ sawUrl, task, threw, ok: ret?.ok ?? null, prepare: lastDbPrepareForTests(), kept: Boolean(phaseAppForTests()) });
}
console.log("DRIVER:" + JSON.stringify(out));
`);
  const res = spawnSync(process.execPath, [driver], { cwd: repo, env: { ...process.env, EVENTS: events }, encoding: "utf8", timeout: 90000 });
  const line = (res.stdout || "").split("\n").find((l) => l.startsWith("DRIVER:"));
  assert.ok(line, `driver produced no result: ${res.stderr}\n${res.stdout}`);
  const lines = fs.existsSync(events) ? fs.readFileSync(events, "utf8").trim().split("\n").filter(Boolean) : [];
  return { out: JSON.parse(line.slice(7)), events: lines, missionDir, stdout: res.stdout + res.stderr };
}
const MIG = ["supabase/migrations/002_more.sql"];
const kinds = (ev) => ev.map((l) => l.split(" ")[0]);

await test("digest changes only when a migration file changes", () => {
  const { repo } = makeRepo();
  const pats = ["supabase/migrations/**"];
  const a = computeMigrationsDigest(repo, pats).digest;
  fs.writeFileSync(path.join(repo, "README.md"), "changed\n");
  assert.equal(computeMigrationsDigest(repo, pats).digest, a, "unrelated file must not change digest");
  fs.writeFileSync(path.join(repo, "supabase", "migrations", "001_init.sql"), "create table b(id int);\n");
  const b = computeMigrationsDigest(repo, pats).digest;
  assert.notEqual(b, a);
  fs.writeFileSync(path.join(repo, "supabase", "migrations", "002_new.sql"), "select 1;\n");
  assert.notEqual(computeMigrationsDigest(repo, pats).digest, b, "new file changes digest");
});

await test("digest walks only the static prefix: >cap files elsewhere do not hide the migration; file patterns work", () => {
  const { repo } = makeRepo();
  const junk = path.join(repo, "src", "junk");
  fs.mkdirSync(junk, { recursive: true });
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(junk, `f${i}.txt`), "x");
  fs.mkdirSync(path.join(repo, "prisma"), { recursive: true });
  fs.writeFileSync(path.join(repo, "prisma", "schema.prisma"), "model A {}\n");
  const r = computeMigrationsDigest(repo, ["supabase/migrations/**", "prisma/schema.prisma"], { maxFiles: 50 });
  assert.equal(r.partial, false);
  assert.equal(r.files, 2);
  assert.equal(staticPrefix("packages/db/migrations/**"), "packages/db/migrations");
  assert.equal(staticPrefix("**/migrations/**"), "");
  assert.equal(staticPrefix("prisma/schema.prisma"), "prisma/schema.prisma");
  const a = computeMigrationsDigest(repo, ["prisma/schema.prisma"]).digest;
  fs.writeFileSync(path.join(repo, "prisma", "schema.prisma"), "model B {}\n");
  assert.notEqual(computeMigrationsDigest(repo, ["prisma/schema.prisma"]).digest, a);
});

await test("cap hit (glob-leading pattern from root) -> partial, digest differs every call so prepare re-runs", () => {
  const { repo } = makeRepo();
  const junk = path.join(repo, "aaa");
  fs.mkdirSync(junk, { recursive: true });
  for (let i = 0; i < 60; i++) fs.writeFileSync(path.join(junk, `f${i}.txt`), "x");
  const a = computeMigrationsDigest(repo, ["**/migrations/**"], { maxFiles: 20 });
  const b = computeMigrationsDigest(repo, ["**/migrations/**"], { maxFiles: 20 });
  assert.equal(a.partial, true);
  assert.notEqual(a.digest, b.digest);
  assert.equal(computeMigrationsDigest(repo, ["**/migrations/**"]).partial, false);
});

await test("prepare runs before the app-server starts; cleanup after; app env + digest reach the hook; verifier sees the app", async () => {
  const { repo, cfg, events } = makeRepo();
  const r = runVerifiers(repo, cfg, [{ deltaPaths: MIG }], { events });
  assert.deepEqual(kinds(r.events), ["prepare", "start", "cleanup"], r.stdout);
  assert.match(r.events[0], /digest=[0-9a-f]{64}/);
  assert.ok(r.events[0].includes(`secret=${ENV_SECRET}`), "env_file values reach the hook");
  assert.equal(r.out[0].sawUrl, true);
  assert.equal(r.out[0].prepare.state, "prepared");
  assert.equal(r.out[0].kept, false);
  const st = buildBrowserStatus({ runtime: { pair: { kind: "skill", playwrightVersion: "1.61.1", revision: "1228" } }, appCfg: cfg.gates.app_server, deltaPaths: MIG, dbPrepare: r.out[0].prepare });
  assert.equal(st.state, "ok");
  assert.equal(st.line, "✓ skill Playwright 1.61.1 · chromium 1228 ready · verifier database prepared");
});

await test("prepare runs again on the next verifier start, with the same digest when migrations are unchanged", async () => {
  const { repo, cfg, events } = makeRepo();
  const r = runVerifiers(repo, cfg, [{ deltaPaths: MIG }, { deltaPaths: MIG }], { events });
  assert.deepEqual(kinds(r.events), ["prepare", "start", "cleanup", "prepare", "start", "cleanup"], r.stdout);
  assert.equal(r.events[0].match(/digest=(\w+)/)[1], r.events[3].match(/digest=(\w+)/)[1]);
});

await test("cleanup runs when the verifier fails", async () => {
  const { repo, cfg, events } = makeRepo();
  const r = runVerifiers(repo, cfg, [{ deltaPaths: MIG, fail: true }], { events });
  assert.equal(r.out[0].threw, "verifier crashed");
  assert.deepEqual(kinds(r.events), ["prepare", "start", "cleanup"]);
});

await test("prepare failure: warning status, no app-server, verifier continues as manual check, cleanup still best-effort", async () => {
  const { repo, cfg, events } = makeRepo({ prepare: `echo "prepare" >> "$EVENTS"; echo "${DB_URL}"; exit 7` });
  const r = runVerifiers(repo, cfg, [{ deltaPaths: MIG }], { events });
  assert.deepEqual(kinds(r.events), ["prepare", "cleanup"], "no app-server start");
  assert.equal(r.out[0].threw, null);
  assert.equal(r.out[0].ok, true, "phase not failed");
  assert.equal(r.out[0].sawUrl, false);
  assert.match(r.out[0].task, /Browser check unavailable/);
  assert.match(r.out[0].task, /Do NOT claim a browser check/);
  const st = buildBrowserStatus({ runtime: null, appCfg: cfg.gates.app_server, deltaPaths: MIG, dbPrepare: r.out[0].prepare });
  assert.equal(st.state, "db-prepare-failed");
  assert.equal(st.line, "⚠ database-backed browser check unavailable — verifier DB preparation failed");
  assert.equal(st.line, DB_PREPARE_FAILED_LINE);
  assert.equal(st.fix, "run sh prepare.sh");
  // output only in the log file, redacted; never in the task/brief
  assert.ok(!r.out[0].task.includes("hunter2"));
  const logDir = path.join(r.missionDir, "logs", "verifier-db");
  const logs = fs.readdirSync(logDir).filter((f) => f.startsWith("verifier-db-prepare-"));
  assert.equal(logs.length, 1);
  const log = fs.readFileSync(path.join(logDir, logs[0]), "utf8");
  assert.ok(!log.includes("hunter2") && !log.includes(DB_URL));
});

await test("prepare timeout is treated as failure (warning only)", async () => {
  const { repo, cfg, events } = makeRepo({ prepare: `echo "prepare" >> "$EVENTS"; sleep 30`, extraCfg: { prepare_timeout_ms: 1000 } });
  const t0 = Date.now();
  const r = runVerifiers(repo, cfg, [{ deltaPaths: MIG }], { events });
  assert.ok(Date.now() - t0 < 25000, "hook was killed");
  assert.equal(r.out[0].prepare.state, "timeout");
  assert.equal(r.out[0].ok, true);
  assert.equal(r.out[0].sawUrl, false);
  assert.equal(buildBrowserStatus({ runtime: null, appCfg: cfg.gates.app_server, deltaPaths: MIG, dbPrepare: r.out[0].prepare }).line, DB_PREPARE_FAILED_LINE);
});

await test("env_file missing initially + prepare creates it: prepare runs, app server gets its values", async () => {
  const { repo, cfg, events } = makeRepo({
    envFile: false,
    prepare: `echo "prepare digest=$AP_MIGRATIONS_DIGEST" >> "$EVENTS"\nprintf 'APP_SECRET=${ENV_SECRET}\\n' > .env.generated`,
    extraCfg: { env_file: ".env.generated" },
  });
  const stateFile = path.join(repo, "server-state.json");
  cfg.gates.app_server.env.FIXTURE_STATE_FILE = stateFile;
  const r = runVerifiers(repo, cfg, [{ deltaPaths: MIG }], { events });
  assert.deepEqual(kinds(r.events), ["prepare", "start", "cleanup"], r.stdout);
  assert.match(r.events[0], /digest=[0-9a-f]{64}/);
  assert.equal(r.out[0].prepare.state, "prepared");
  assert.equal(r.out[0].sawUrl, true);
  assert.equal(r.out[0].ok, true);
  const srv = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(srv.secretSha, crypto.createHash("sha256").update(ENV_SECRET).digest("hex"), "app server received generated env_file values");
});

await test("env_file missing both before and after prepare: prepare runs, warns, no app server starts, never falls back to normal env", async () => {
  const { repo, cfg, events } = makeRepo({ envFile: false, extraCfg: { env_file: ".env.nope" } });
  const r = runVerifiers(repo, cfg, [{ deltaPaths: MIG }], { events });
  assert.equal(r.out[0].prepare.state, "env-missing");
  assert.deepEqual(kinds(r.events), ["prepare", "cleanup"], "prepare ran, app server did not start");
  assert.equal(r.out[0].sawUrl, false);
  assert.equal(r.out[0].ok, true);
  const st = buildBrowserStatus({ runtime: null, appCfg: cfg.gates.app_server, deltaPaths: MIG, dbPrepare: r.out[0].prepare });
  assert.equal(st.state, "db-prepare-failed");
  assert.equal(st.line, DB_PREPARE_FAILED_LINE);
});

await test("not configured + migrations changed: db-blocked warning from #5, no hook, app still starts", async () => {
  const { repo, cfg, events } = makeRepo({ extraCfg: { prepare_command: "" } });
  const r = runVerifiers(repo, cfg, [{ deltaPaths: MIG }], { events });
  assert.deepEqual(kinds(r.events), ["start"]);
  assert.equal(r.out[0].prepare, null);
  const st = buildBrowserStatus({ runtime: null, appCfg: cfg.gates.app_server, deltaPaths: MIG, dbPrepare: r.out[0].prepare });
  assert.equal(st.state, "db-blocked");
  assert.equal(st.line, DB_BLOCKED_LINE);
});

await test("prepare_command empty + missing env_file: unchanged behavior (no prepare, app-server fails cleanly)", async () => {
  const { repo, cfg, events } = makeRepo({ envFile: false, extraCfg: { prepare_command: "", env_file: ".env.nope" } });
  const r = runVerifiers(repo, cfg, [{ deltaPaths: MIG }], { events });
  assert.deepEqual(r.events, []);
  assert.equal(r.out[0].prepare, null);
  assert.equal(r.out[0].sawUrl, false);
  assert.equal(r.out[0].ok, true);
});

await test("no migration change: no prepare, no cleanup", async () => {
  const { repo, cfg, events } = makeRepo();
  const r = runVerifiers(repo, cfg, [{ deltaPaths: ["src/app.ts"] }], { events });
  assert.deepEqual(kinds(r.events), ["start"]);
  assert.equal(r.out[0].prepare, null);
  assert.equal(verifierDbPrepareNeeded(cfg.gates.app_server, ["src/app.ts"]), false);
  assert.equal(verifierDbPrepareNeeded(cfg.gates.app_server, MIG), true);
});

await test("secrets are redacted in hook logs and message text", async () => {
  const { repo, cfg, events } = makeRepo({ prepare: `echo "prepare" >> "$EVENTS"; echo "url ${DB_URL} jwt ${JWT} SERVICE_KEY=abc123 DB_SECRET: zzz pw $VERIFIER_DB_PASS"; exit 1` });
  const r = runVerifiers(repo, cfg, [{ deltaPaths: MIG }], { events });
  const logDir = path.join(r.missionDir, "logs", "verifier-db");
  const logFile = fs.readdirSync(logDir).find((f) => f.startsWith("verifier-db-prepare-"));
  const log = fs.readFileSync(path.join(logDir, logFile), "utf8");
  for (const bad of ["hunter2", "postgres://", "eyJhbGci", "abc123", "zzz", ENV_SECRET]) assert.ok(!log.includes(bad), `log leaks ${bad}`);
  assert.ok(!r.stdout.includes(ENV_SECRET) && !r.stdout.includes("hunter2"), "console never echoes hook output");
  const red = redactSecrets(`${DB_URL} ${JWT} API_KEY=1 MY_SECRET=2`);
  assert.ok(!/hunter2|eyJ|=1\b|=2\b/.test(red));
});

await test("config validation accepts the new app_server keys and rejects bad values", () => {
  const ok = []; validateAppServerConfig({ start_command: "x", prepare_command: "a", cleanup_command: "b", migration_paths: ["a/**"], prepare_timeout_ms: 5000 }, "tests.app_server", ok);
  assert.deepEqual(ok, []);
  const bad = []; validateAppServerConfig({ prepare_command: 1, migration_paths: ["../x"], prepare_timeout_ms: 5 }, "tests.app_server", bad);
  assert.equal(bad.length, 3, bad.join("|"));
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed`);
