// Backlog #5: Playwright runtime PAIR selection (module + exact browser revision),
// the WATCH-REPORT "Browser:" header, the verifier row tag, and the early
// DB-readiness warning. Pure fixtures in temp dirs; nothing is launched.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverPlaywrightRuntime } from "./playwright-runtime.mjs";
import { buildBrowserStatus, DB_BLOCKED_LINE, deltaTouchesMigrations, migrationPathsFor } from "./browser-status.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildReportModel, renderPipelineState, implementationNote } from "./watch-report.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ap-bk5-"));
let n = 0;
const fresh = (name) => { const d = path.join(root, `${name}-${n++}`); fs.mkdirSync(d, { recursive: true }); return d; };
let pass = 0;
const test = (name, fn) => { fn(); pass++; console.log(`PASS ${name}`); };

function writeRuntime(base, version, rev) {
  const nm = path.join(base, "node_modules");
  const pkg = path.join(nm, "playwright");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "playwright", version }));
  fs.writeFileSync(path.join(pkg, "index.js"), "module.exports={};\n");
  const core = path.join(nm, "playwright-core");
  fs.mkdirSync(core, { recursive: true });
  fs.writeFileSync(path.join(core, "browsers.json"), JSON.stringify({ browsers: [
    { name: "chromium", revision: String(rev) }, { name: "chromium-headless-shell", revision: String(rev) }] }));
  return base;
}
function writeBrowser(cache, rev, platform = "linux", kind = "chromium_headless_shell") {
  const dir = path.join(cache, `${kind}-${rev}`, platform === "win32" ? "chrome-headless-shell-win64" : "chrome-linux");
  fs.mkdirSync(dir, { recursive: true });
  const exe = path.join(dir, platform === "win32" ? "chrome-headless-shell.exe" : "headless_shell");
  fs.writeFileSync(exe, "x");
  fs.chmodSync(exe, 0o755);
  return exe;
}
const home = (cache) => { const h = fresh("home"); fs.mkdirSync(path.join(h, ".cache"), { recursive: true }); fs.symlinkSync(cache, path.join(h, ".cache", "ms-playwright")); return h; };
const quiet = { LOCALAPPDATA: undefined };

test("skill pair chosen when its exact revision exists", () => {
  const skill = writeRuntime(fresh("skill"), "1.61.1", 1228);
  const repo = writeRuntime(fresh("repo"), "1.60.0", 1223);
  const cache = fresh("cache"); writeBrowser(cache, 1228); writeBrowser(cache, 1223);
  const r = discoverPlaywrightRuntime({ repository: repo, skillRoot: skill, env: { PLAYWRIGHT_BROWSERS_PATH: cache }, homeDir: fresh("h") });
  assert.equal(r.readyForLaunchProbe, true);
  assert.equal(r.pair.kind, "skill");
  assert.equal(r.pair.revision, "1228");
  assert.equal(r.module.source, "skill");
  assert.match(r.module.nodeModulesDir, /skill-\d+\/node_modules$/);
  assert.equal(buildBrowserStatus({ runtime: r, skillRoot: skill }).line, "✓ skill Playwright 1.61.1 · chromium 1228 ready");
});

test("mismatched revision only (1223 for a runtime needing 1228) is not that pair", () => {
  const skill = writeRuntime(fresh("skill"), "1.61.1", 1228);
  const cache = fresh("cache"); writeBrowser(cache, 1223);
  const r = discoverPlaywrightRuntime({ skillRoot: skill, env: { PLAYWRIGHT_BROWSERS_PATH: cache }, homeDir: fresh("h") });
  assert.equal(r.readyForLaunchProbe, false);
  assert.equal(r.pair, null);
  assert.notEqual(r.browser.status, "discovered");
  assert.match(r.failureReason, /1228/);
});

test("falls back to the project pair when the skill revision is missing", () => {
  const skill = writeRuntime(fresh("skill"), "1.61.1", 1228);
  const repo = writeRuntime(fresh("repo"), "1.60.0", 1223);
  const cache = fresh("cache"); writeBrowser(cache, 1223);
  const r = discoverPlaywrightRuntime({ repository: repo, skillRoot: skill, env: { PLAYWRIGHT_BROWSERS_PATH: cache }, homeDir: fresh("h") });
  assert.equal(r.readyForLaunchProbe, true);
  assert.equal(r.pair.kind, "project");
  assert.equal(r.module.source, "repository");
  assert.equal(buildBrowserStatus({ runtime: r, skillRoot: skill }).line, "✓ project Playwright 1.60.0 · chromium 1223 ready");
});

test("nothing available -> warning text + fix command with the real skill root", () => {
  const skill = writeRuntime(fresh("skill"), "1.61.1", 1228);
  const cache = fresh("cache");
  const r = discoverPlaywrightRuntime({ skillRoot: skill, env: { PLAYWRIGHT_BROWSERS_PATH: cache }, homeDir: fresh("h") });
  const st = buildBrowserStatus({ runtime: r, skillRoot: skill });
  assert.equal(st.state, "browser-missing");
  assert.equal(st.line, "⚠ verifier browser unavailable — skill Playwright 1.61.1 needs chromium 1228");
  assert.equal(st.fix, `cd ${skill} && PLAYWRIGHT_BROWSERS_PATH=~/.cache/ms-playwright npm run playwright:install`);
});

test("skill Playwright module missing -> its own message", () => {
  const skill = fresh("emptyskill");
  const cache = fresh("cache"); writeBrowser(cache, 1228);
  const r = discoverPlaywrightRuntime({ skillRoot: skill, env: { PLAYWRIGHT_BROWSERS_PATH: cache }, homeDir: fresh("h") });
  const st = buildBrowserStatus({ runtime: r, skillRoot: skill });
  assert.equal(st.state, "module-missing");
  assert.equal(st.line, "⚠ verifier browser unavailable — Playwright not installed in the skill");
  assert.equal(st.fix, `cd ${skill} && npm install && npm run playwright:install`);
});

test("default cache (~/.cache/ms-playwright) is used when PLAYWRIGHT_BROWSERS_PATH is unset (Linux)", () => {
  const skill = writeRuntime(fresh("skill"), "1.61.1", 1228);
  const cache = fresh("cache"); writeBrowser(cache, 1228);
  const r = discoverPlaywrightRuntime({ skillRoot: skill, env: {}, homeDir: home(cache), platform: "linux" });
  assert.equal(r.pair?.kind, "skill");
  assert.equal(r.browser.source, "platform-cache");
});

test("Windows executable naming and LOCALAPPDATA cache", () => {
  const skill = writeRuntime(fresh("skill"), "1.61.1", 1228);
  const lad = fresh("lad"); const cache = path.join(lad, "ms-playwright"); fs.mkdirSync(cache);
  const exe = writeBrowser(cache, 1228, "win32");
  const r = discoverPlaywrightRuntime({ skillRoot: skill, env: {}, homeDir: fresh("h"), platform: "win32", localAppData: lad });
  assert.equal(r.pair?.revision, "1228");
  assert.equal(fs.realpathSync(r.browser.path), fs.realpathSync(exe));
  assert.match(r.browser.path, /chrome-headless-shell\.exe$/);
});

test("explicit PLAYWRIGHT_BROWSERS_PATH is authoritative and fails closed (no fall-through to the default cache)", () => {
  const skill = writeRuntime(fresh("skill"), "1.61.1", 1228);
  const defaultCache = fresh("cache"); writeBrowser(defaultCache, 1228);
  const explicit = fresh("explicit"); writeBrowser(explicit, 1223);
  const r = discoverPlaywrightRuntime({ skillRoot: skill, env: { PLAYWRIGHT_BROWSERS_PATH: explicit }, homeDir: home(defaultCache) });
  assert.equal(r.readyForLaunchProbe, false);
  assert.equal(r.browser.status, "invalid-explicit-override");
  assert.match(r.browser.reason, /1228/);
});

test("a full chromium directory alone does not pair (headless launch; see dedicated test below)", () => {
  const skill = writeRuntime(fresh("skill"), "1.61.1", 1228);
  const cache = fresh("cache");
  const dir = path.join(cache, "chromium-1228", "chrome-linux"); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "chrome"), "x"); fs.chmodSync(path.join(dir, "chrome"), 0o755);
  const r = discoverPlaywrightRuntime({ skillRoot: skill, env: { PLAYWRIGHT_BROWSERS_PATH: cache }, homeDir: fresh("h") });
  assert.equal(r.pair, null);
});

test("migration delta without DB preparation -> blocked warning; with prepare_command -> normal status", () => {
  const skill = writeRuntime(fresh("skill"), "1.61.1", 1228);
  const cache = fresh("cache"); writeBrowser(cache, 1228);
  const r = discoverPlaywrightRuntime({ skillRoot: skill, env: { PLAYWRIGHT_BROWSERS_PATH: cache }, homeDir: fresh("h") });
  const cfg = { start_command: "npm run dev", migration_paths: ["packages/db/migrations/**"] };
  const blocked = buildBrowserStatus({ runtime: r, skillRoot: skill, appCfg: cfg, deltaPaths: ["packages/db/migrations/manual/20261217_x.sql"] });
  assert.equal(blocked.state, "db-blocked");
  assert.equal(blocked.line, DB_BLOCKED_LINE);
  assert.equal(buildBrowserStatus({ runtime: r, skillRoot: skill, appCfg: cfg, deltaPaths: ["apps/web/page.tsx"] }).state, "ok");
  assert.equal(buildBrowserStatus({ runtime: r, skillRoot: skill, appCfg: { ...cfg, prepare_command: "npm run e2e:db" }, deltaPaths: ["packages/db/migrations/a.sql"] }).state, "ok");
  assert.equal(buildBrowserStatus({ runtime: r, skillRoot: skill, appCfg: null, deltaPaths: ["packages/db/migrations/a.sql"] }).state, "ok");
  assert.deepEqual(migrationPathsFor({}), ["**/migrations/**"]);
  assert.equal(deltaTouchesMigrations(["db/migrations/1.sql"], migrationPathsFor({})), true);
});

test("WATCH-REPORT renders the Browser line + fix line under Stage and tags verifier rows; warnings never change status", () => {
  const events = [
    { type: "browser_status", at: "2026-12-23T10:00:00.000Z", state: "browser-missing", line: "⚠ verifier browser unavailable — skill Playwright 1.61.1 needs chromium 1228", fix: "cd /s && PLAYWRIGHT_BROWSERS_PATH=~/.cache/ms-playwright npm run playwright:install", reason: "chromium 1228 missing" }
  ];
  const model = buildReportModel({ state: { mission: "m", phase: "implementation", status: "running" }, events });
  const out = renderPipelineState(model);
  const lines = out.split("\n");
  const si = lines.findIndex((l) => l.startsWith("Stage:"));
  assert.ok(lines[si + 1].startsWith("Browser: ⚠ verifier browser unavailable — skill Playwright 1.61.1 needs chromium 1228"), lines[si + 1]);
  assert.equal(lines[si + 2], "         fix: cd /s && PLAYWRIGHT_BROWSERS_PATH=~/.cache/ms-playwright npm run playwright:install");
  const note = implementationNote({ role: "verifier", status: "completed", started_at: "2026-12-23T10:05:00.000Z" }, model, null);
  assert.match(note, /⚠ no browser check \(chromium 1228 missing\)/);
  const okModel = buildReportModel({ state: { mission: "m", phase: "implementation", status: "running" }, events: [{ type: "browser_status", at: "2026-12-23T10:00:00.000Z", state: "ok", line: "✓ skill Playwright 1.61.1 · chromium 1228 ready", fix: null }] });
  assert.match(renderPipelineState(okModel), /^Browser: ✓ skill Playwright 1\.61\.1 · chromium 1228 ready$/m);
  assert.doesNotMatch(renderPipelineState(okModel), /fix:/);
  assert.doesNotMatch(implementationNote({ role: "verifier", status: "completed", started_at: "2026-12-23T10:05:00.000Z" }, okModel, null), /no browser check/);
  assert.equal(model.status, buildReportModel({ state: { mission: "m", phase: "implementation", status: "running" }, events: [] }).status);
  assert.equal(renderPipelineState(buildReportModel({ state: { mission: "m", status: "running" }, events: [] })).includes("Browser:"), false);
});

test("skill module missing but a PROJECT pair is ready -> project ok line, no skill warning", () => {
  const skill = fresh("emptyskill");
  const repo = writeRuntime(fresh("repo"), "1.60.0", 1223);
  const cache = fresh("cache"); writeBrowser(cache, 1223);
  const r = discoverPlaywrightRuntime({ repository: repo, skillRoot: skill, env: { PLAYWRIGHT_BROWSERS_PATH: cache }, homeDir: fresh("h") });
  const st = buildBrowserStatus({ runtime: r, skillRoot: skill });
  assert.equal(st.state, "ok");
  assert.equal(st.line, "\u2713 project Playwright 1.60.0 \u00b7 chromium 1223 ready");
  assert.equal(st.fix, null);
});

test("headless launch needs the headless-shell executable: full chromium alone is NOT a ready pair", () => {
  const skill = writeRuntime(fresh("skill"), "1.61.1", 1228);
  const cache = fresh("cache");
  const dir = path.join(cache, "chromium-1228", "chrome-linux"); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "chrome"), "x"); fs.chmodSync(path.join(dir, "chrome"), 0o755);
  const r = discoverPlaywrightRuntime({ skillRoot: skill, env: { PLAYWRIGHT_BROWSERS_PATH: cache }, homeDir: fresh("h") });
  assert.equal(r.readyForLaunchProbe, false);
  const st = buildBrowserStatus({ runtime: r, skillRoot: skill });
  assert.equal(st.state, "browser-missing");
  assert.match(st.fix, /npm run playwright:install$/);
});

test("migration changed in an EARLIER phase, later phase verifies -> cumulative mission delta triggers the warning", () => {
  const repo = fresh("gitrepo");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const child = `
    import { execFileSync } from "node:child_process";
    import fs from "node:fs";
    import { ensureBaseline } from ${JSON.stringify(pathToFileURL(path.join(here, "implementation-baseline.mjs")).href)};
    import { missionDeltaPathsBestEffort } from ${JSON.stringify(pathToFileURL(path.join(here, "autopilot.mjs")).href)};
    const g = (...a) => execFileSync("git", a, { stdio: "ignore" });
    g("init"); g("config", "user.email", "t@t"); g("config", "user.name", "t");
    fs.writeFileSync("a.txt", "1"); g("add", "."); g("commit", "-m", "init");
    ensureBaseline(process.cwd(), "mission-m1");
    fs.mkdirSync("packages/db/migrations", { recursive: true });
    fs.writeFileSync("packages/db/migrations/20261217_x.sql", "select 1;"); // phase 1
    // missions leave changes uncommitted, so phase 1 stays in the working tree
    fs.writeFileSync("ui.tsx", "x"); // phase 5 (the one being verified)
    console.log("RESULT:" + JSON.stringify(missionDeltaPathsBestEffort({ mission: "m1" })));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", child], { cwd: repo, encoding: "utf8" });
  const line = (r.stdout || "").split("\n").find((l) => l.startsWith("RESULT:"));
  assert.ok(line, `child failed: ${r.stderr}`);
  const all = JSON.parse(line.slice(7));
  assert.ok(all.includes("packages/db/migrations/20261217_x.sql"), JSON.stringify(all));
  const st = buildBrowserStatus({ runtime: { pair: { kind: "skill", playwrightVersion: "1.61.1", revision: "1228" } }, skillRoot: "/s", appCfg: { start_command: "x", migration_paths: ["packages/db/migrations/**"] }, deltaPaths: ["ui.tsx", ...all] });
  assert.equal(st.state, "db-blocked");
  const nul = spawnSync(process.execPath, ["--input-type=module", "-e", `import {missionDeltaPathsBestEffort as f} from ${JSON.stringify(pathToFileURL(path.join(here, "autopilot.mjs")).href)}; console.log("RES:" + Array.isArray(f(null)) + Array.isArray(f({mission:"nope"})))`], { cwd: repo, encoding: "utf8" });
  assert.match(nul.stdout, /RES:truetrue/, nul.stderr); // best-effort: never throws
});

fs.rmSync(root, { recursive: true, force: true });
console.log(`${pass} passed, 0 failed`);
