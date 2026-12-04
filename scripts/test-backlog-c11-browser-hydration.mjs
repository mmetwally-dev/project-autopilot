#!/usr/bin/env node
// Backlog #5 (c11): verifier browser hydration wait, preload default timeouts,
// goto load-state wait, and app_server.verifier_warmup_urls.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath, pathToFileURL} from "node:url";
import {
  verifierBrowserBrief,
  installVerifierBrowserWrapper,
  DEFAULT_NAVIGATION_TIMEOUT_MS,
  DEFAULT_ACTION_TIMEOUT_MS,
} from "./verifier-browser.mjs";
import {discoverPlaywrightRuntime} from "./playwright-runtime.mjs";
import {startAppServer} from "./app-server.mjs";
import {validateAppServerConfig} from "./config-validation.mjs";
import {DEFAULTS, toRuntimeConfig, toNewLayoutConfig} from "./config-layout.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const FIXTURE = path.join(here, "test-fixtures", "fake-app-server.mjs");

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}${detail === undefined ? "" : ` - ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
  }
}

const tmpDirs = [];
function tmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

const VALID_PNG_HEX =
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082";
const VALID_ZIP_HEX = "504b0506000000000000000000000000000000000000";

function installStubPlaywrightModule(rootDir) {
  const nmDir = path.join(rootDir, "node_modules");
  const pwDir = path.join(nmDir, "playwright");
  fs.mkdirSync(pwDir, {recursive: true});
  fs.writeFileSync(
    path.join(pwDir, "package.json"),
    JSON.stringify({name: "playwright", version: "1.60.0", main: "index.js"}, null, 2)
  );
  fs.writeFileSync(path.join(pwDir, "index.js"), `
const fs = require("node:fs");
const path = require("node:path");
const PNG = Buffer.from(${JSON.stringify(VALID_PNG_HEX)}, "hex");
const ZIP = Buffer.from(${JSON.stringify(VALID_ZIP_HEX)}, "hex");

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function makeStubPage() {
  const navTimeouts = [];
  const actionTimeouts = [];
  const gotoCalls = [];
  const waitLoadCalls = [];
  return {
    navTimeouts,
    actionTimeouts,
    gotoCalls,
    waitLoadCalls,
    setDefaultNavigationTimeout(ms) {
      navTimeouts.push(ms);
    },
    setDefaultTimeout(ms) {
      actionTimeouts.push(ms);
    },
    async goto(url, opts) {
      gotoCalls.push({url, opts: opts === undefined ? undefined : {...opts}});
      if (opts && opts.__simulateDelayMs) {
        await sleep(opts.__simulateDelayMs);
      }
      return {status: () => 200, url: () => url};
    },
    async waitForLoadState(state, opts) {
      waitLoadCalls.push({state, opts: opts === undefined ? undefined : {...opts}});
    },
    async screenshot(shotOpts = {}) {
      if (shotOpts?.path) {
        fs.mkdirSync(path.dirname(shotOpts.path), {recursive: true});
        fs.writeFileSync(shotOpts.path, PNG);
      }
      return PNG;
    },
    isClosed: () => false,
    async close() {},
  };
}

function makeStubContext(ctxOpts) {
  const navTimeouts = [];
  const actionTimeouts = [];
  const existingPages = ctxOpts?.__preExistingPage ? [makeStubPage()] : [];
  return {
    ctxOpts,
    navTimeouts,
    actionTimeouts,
    setDefaultNavigationTimeout(ms) {
      navTimeouts.push(ms);
    },
    setDefaultTimeout(ms) {
      actionTimeouts.push(ms);
    },
    tracing: {
      async start() {},
      async stop(stopOpts = {}) {
        if (stopOpts?.path) {
          fs.mkdirSync(path.dirname(stopOpts.path), {recursive: true});
          fs.writeFileSync(stopOpts.path, ZIP);
        }
      },
    },
    async addInitScript() {},
    pages() {
      return existingPages;
    },
    async newPage() {
      return makeStubPage();
    },
    async close() {},
  };
}

const chromium = {
  async launch(opts = {}) {
    return {
      launchOpts: opts,
      async newContext(ctxOpts = {}) {
        return makeStubContext(ctxOpts);
      },
      async newPage(ctxOpts = {}) {
        const ctx = await this.newContext(ctxOpts);
        return ctx.newPage();
      },
      async close() {},
    };
  },
  async launchPersistentContext(userDataDir, opts = {}) {
    return makeStubContext({userDataDir, ...opts});
  },
};

module.exports = {chromium, default: {chromium}};
`);
  const browserRoot = path.join(nmDir, "playwright-core", ".local-browsers");
  const exeDir = path.join(browserRoot, "chromium-1223", process.platform === "win32" ? "chrome-win" : "chrome-linux");
  fs.mkdirSync(exeDir, {recursive: true});
  const exePath = path.join(exeDir, process.platform === "win32" ? "chrome.exe" : "chrome");
  fs.writeFileSync(exePath, "#!/bin/sh\nexit 0\n", {mode: 0o755});
  try { fs.chmodSync(exePath, 0o755); } catch {}
  const stubEnv = {...process.env};
  delete stubEnv.PLAYWRIGHT_MODULE_DIR;
  delete stubEnv.PLAYWRIGHT_BROWSERS_PATH;
  return discoverPlaywrightRuntime({repository: rootDir, env: stubEnv});
}

try {
  // --- 1. Verifier browser brief ---------------------------------------------
  console.log("1. Verifier browser brief includes hydration, API login, and >=90 s rules");
  {
    const brief = verifierBrowserBrief({
      session: {alive: () => true, baseUrl: "http://127.0.0.1:4123"},
      playwrightRuntime: {readyForLaunchProbe: true},
      appCfg: {},
      repo: tmp("ap-c11-repo-"),
    });
    check("brief mentions waiting for hydration before interacting", /hydrate/i.test(brief), brief);
    check("brief recommends goto waitUntil 'load' or enabled control", /waitUntil:\s*'load'/.test(brief) && /enabled/i.test(brief), brief);
    check("brief prefers page.request.post login API before navigating", brief.includes("page.request.post"), brief);
    check("brief allows at least 90 s for first navigation on dev server", /90\s*s/.test(brief), brief);
    check("brief stays generic and is not project-specific", !/sampleapp/i.test(brief), brief);
  }

  // --- 2. Preload default timeouts + goto load wait behavior -----------------
  console.log("2. Preload sets default timeouts (90s nav / 60s action) and waits for load on domcontentloaded/default goto");
  {
    check("exported timeout constants match 90000 / 60000", DEFAULT_NAVIGATION_TIMEOUT_MS === 90000 && DEFAULT_ACTION_TIMEOUT_MS === 60000);

    const stubRoot = tmp("ap-c11-stub-pkg-");
    const stubRuntime = installStubPlaywrightModule(stubRoot);
    const guardDir = tmp("ap-c11-stub-guard-");
    const artDir = tmp("ap-c11-stub-art-");
    const {preloadPath} = installVerifierBrowserWrapper({
      guardDir,
      runDir: artDir,
      scratchDir: artDir,
      repo: stubRoot,
      playwrightRuntime: stubRuntime,
    });

    const scriptPath = path.join(tmp("ap-c11-stub-script-"), "check-hydration-preload.mjs");
    fs.writeFileSync(scriptPath, `
import {chromium} from "playwright";

const browser = await chromium.launch();

// A) Default timeouts applied to newContext + newPage, browser.newPage, and launchPersistentContext
const ctxA = await browser.newContext();
const pageA = await ctxA.newPage();

// goto with waitUntil: "domcontentloaded" -> waits for load bounded by default 90000 ms
await pageA.goto("http://127.0.0.1/login", {waitUntil: "domcontentloaded"});
// goto with no opts -> also waits for load bounded by default 90000 ms
await pageA.goto("http://127.0.0.1/dashboard");
// goto with explicit timeout + simulated delay -> explicit timeout wins and bounds load wait
await pageA.goto("http://127.0.0.1/slow", {waitUntil: "domcontentloaded", timeout: 5000, __simulateDelayMs: 40});
// goto with waitUntil: "load" / "networkidle" / "commit" -> no extra waitForLoadState
await pageA.goto("http://127.0.0.1/already-load", {waitUntil: "load"});
await pageA.goto("http://127.0.0.1/idle", {waitUntil: "networkidle"});
await pageA.goto("http://127.0.0.1/commit", {waitUntil: "commit"});
// goto with timeout: 0 -> passes timeout: 0 to waitForLoadState
await pageA.goto("http://127.0.0.1/no-timeout", {waitUntil: "domcontentloaded", timeout: 0});

const resA = {
  ctxNav: ctxA.navTimeouts,
  ctxAction: ctxA.actionTimeouts,
  pageNav: pageA.navTimeouts,
  pageAction: pageA.actionTimeouts,
  gotoCalls: pageA.gotoCalls,
  waitLoadCalls: pageA.waitLoadCalls,
};

// B) Script sets custom timeouts on context BEFORE newPage -> newPage must NOT overwrite them
const ctxB = await browser.newContext();
ctxB.setDefaultNavigationTimeout(15000);
ctxB.setDefaultTimeout(12000);
const pageB = await ctxB.newPage();
await pageB.goto("http://127.0.0.1/custom-ctx", {waitUntil: "domcontentloaded"});
const resB = {
  ctxNav: ctxB.navTimeouts,
  ctxAction: ctxB.actionTimeouts,
  pageNav: pageB.navTimeouts,
  pageAction: pageB.actionTimeouts,
  waitLoadCalls: pageB.waitLoadCalls,
};

// C) Script sets custom timeout on page, and context later changes its timeout:
//    page with its own timeout keeps it; sibling page without its own gets context's update.
const ctxC = await browser.newContext();
const pageC1 = await ctxC.newPage();
const pageC2 = await ctxC.newPage();
pageC1.setDefaultNavigationTimeout(7000);
pageC1.setDefaultTimeout(6500);
ctxC.setDefaultNavigationTimeout(22000);
ctxC.setDefaultTimeout(18000);
await pageC1.goto("http://127.0.0.1/c1", {waitUntil: "domcontentloaded"});
await pageC2.goto("http://127.0.0.1/c2", {waitUntil: "domcontentloaded"});
const resC = {
  page1Nav: pageC1.navTimeouts,
  page1Action: pageC1.actionTimeouts,
  page1Load: pageC1.waitLoadCalls,
  page2Nav: pageC2.navTimeouts,
  page2Action: pageC2.actionTimeouts,
  page2Load: pageC2.waitLoadCalls,
};

// D) browser.newPage() and chromium.launchPersistentContext() also apply default timeouts
const pageD = await browser.newPage();
const pCtx = await chromium.launchPersistentContext("/tmp/fake-profile-c11", {__preExistingPage: true});
const pPage = pCtx.pages()[0];
const resD = {
  browserNewPageNav: pageD.navTimeouts,
  browserNewPageAction: pageD.actionTimeouts,
  persistentCtxNav: pCtx.navTimeouts,
  persistentCtxAction: pCtx.actionTimeouts,
  persistentPageNav: pPage.navTimeouts,
  persistentPageAction: pPage.actionTimeouts,
};

await pCtx.close();
await ctxC.close();
await ctxB.close();
await ctxA.close();
await pageD.close();
await browser.close();

console.log(JSON.stringify({resA, resB, resC, resD}));
`);

    const stubChildEnv = {
      ...process.env,
      AUTOPILOT_PLAYWRIGHT_MODULE_ROOT: stubRuntime.module.nodeModulesDir,
      PLAYWRIGHT_BROWSERS_PATH: stubRuntime.browser.root,
      AUTOPILOT_BROWSER_ARTIFACT_DIR: artDir,
    };
    delete stubChildEnv.PLAYWRIGHT_MODULE_DIR;

    const r = spawnSync(process.execPath, ["--import", pathToFileURL(preloadPath).href, scriptPath], {
      env: stubChildEnv,
      encoding: "utf8",
      timeout: 15000,
    });
    let out = null;
    try { out = JSON.parse((r.stdout || "").trim().split("\n").pop()); } catch {}

    check("stub preload script exited 0", r.status === 0, {status: r.status, stdout: r.stdout, stderr: r.stderr});
    check(
      "newContext and newPage set default 90000 ms nav and 60000 ms action timeouts",
      out?.resA?.ctxNav?.[0] === 90000
        && out?.resA?.ctxAction?.[0] === 60000
        && out?.resA?.pageNav?.[0] === 90000
        && out?.resA?.pageAction?.[0] === 60000,
      out?.resA
    );
    check(
      "goto adds waitForLoadState('load') for domcontentloaded, omitted opts, explicit timeout, and timeout:0, and skips load/networkidle/commit",
      out?.resA?.waitLoadCalls?.length === 4
        && out.resA.waitLoadCalls.every((c) => c.state === "load")
        && out.resA.waitLoadCalls[0].opts.timeout <= 90000 && out.resA.waitLoadCalls[0].opts.timeout > 80000
        && out.resA.waitLoadCalls[1].opts.timeout <= 90000 && out.resA.waitLoadCalls[1].opts.timeout > 80000
        && out.resA.waitLoadCalls[2].opts.timeout > 0 && out.resA.waitLoadCalls[2].opts.timeout < 5000
        && out.resA.waitLoadCalls[3].opts.timeout === 0,
      out?.resA?.waitLoadCalls
    );
    check(
      "goto preserves script explicit options when forwarding to origGoto",
      out?.resA?.gotoCalls?.[2]?.opts?.timeout === 5000 && out?.resA?.gotoCalls?.[2]?.opts?.waitUntil === "domcontentloaded",
      out?.resA?.gotoCalls?.[2]
    );
    check(
      "context custom timeouts set before newPage are not overwritten and bound goto load wait",
      out?.resB?.ctxNav?.at(-1) === 15000
        && out?.resB?.ctxAction?.at(-1) === 12000
        && out?.resB?.pageNav?.length === 0
        && out?.resB?.pageAction?.length === 0
        && out?.resB?.waitLoadCalls?.length === 1
        && out.resB.waitLoadCalls[0].opts.timeout <= 15000
        && out.resB.waitLoadCalls[0].opts.timeout > 10000,
      out?.resB
    );
    check(
      "page custom timeouts win over later context updates while sibling page inherits context update",
      out?.resC?.page1Nav?.at(-1) === 7000
        && out?.resC?.page1Action?.at(-1) === 6500
        && out?.resC?.page1Load?.[0]?.opts?.timeout <= 7000
        && out?.resC?.page2Nav?.at(-1) === 22000
        && out?.resC?.page2Action?.at(-1) === 18000
        && out?.resC?.page2Load?.[0]?.opts?.timeout <= 22000
        && out?.resC?.page2Load?.[0]?.opts?.timeout > 15000,
      out?.resC
    );
    check(
      "browser.newPage and launchPersistentContext apply default 90000/60000 timeouts",
      out?.resD?.browserNewPageNav?.[0] === 90000
        && out?.resD?.browserNewPageAction?.[0] === 60000
        && out?.resD?.persistentCtxNav?.[0] === 90000
        && out?.resD?.persistentCtxAction?.[0] === 60000
        && out?.resD?.persistentPageNav?.[0] === 90000
        && out?.resD?.persistentPageAction?.[0] === 60000,
      out?.resD
    );
  }

  // --- 3. Config validation, layout, and schema for verifier_warmup_urls -----
  console.log("3. Config validation, layout defaults, and schema support verifier_warmup_urls");
  {
    const errs = (block) => { const e = []; validateAppServerConfig(block, "tests.app_server", e); return e; };
    check("DEFAULTS.tests.app_server.verifier_warmup_urls defaults to []", Array.isArray(DEFAULTS.tests.app_server.verifier_warmup_urls) && DEFAULTS.tests.app_server.verifier_warmup_urls.length === 0);
    check("default app_server block validates", errs(DEFAULTS.tests.app_server).length === 0, errs(DEFAULTS.tests.app_server));
    check("valid verifier_warmup_urls accepted", errs({verifier_warmup_urls: ["/en/login", "/en/dashboard"]}).length === 0, errs({verifier_warmup_urls: ["/en/login", "/en/dashboard"]}));
    check("non-array verifier_warmup_urls rejected", errs({verifier_warmup_urls: "/en/login"}).length === 1, errs({verifier_warmup_urls: "/en/login"}));
    check("verifier_warmup_urls entry without leading / rejected", errs({verifier_warmup_urls: ["en/login"]}).length === 1, errs({verifier_warmup_urls: ["en/login"]}));
    check("verifier_warmup_urls non-string entry rejected", errs({verifier_warmup_urls: [42]}).length === 1, errs({verifier_warmup_urls: [42]}));

    const layout = {tests: {app_server: {start_command: "npm run dev", warmup_urls: ["/a"], verifier_warmup_urls: ["/en/login"]}}};
    const runtime = toRuntimeConfig(layout);
    const roundTrip = toNewLayoutConfig(runtime);
    check(
      "config-layout round-trips verifier_warmup_urls",
      JSON.stringify(runtime.gates?.app_server?.verifier_warmup_urls) === JSON.stringify(["/en/login"])
        && JSON.stringify(roundTrip.tests?.app_server?.verifier_warmup_urls) === JSON.stringify(["/en/login"]),
      {runtime: runtime.gates?.app_server, roundTrip: roundTrip.tests?.app_server}
    );

    const schema = JSON.parse(fs.readFileSync(path.join(root, "config.schema.json"), "utf8"));
    const prop = schema.properties?.tests?.properties?.app_server?.properties?.verifier_warmup_urls;
    check(
      "config.schema.json defines tests.app_server.verifier_warmup_urls with default [] and description",
      prop?.type === "array" && Array.isArray(prop?.default) && prop.default.length === 0 && typeof prop?.description === "string" && prop.description.length > 0,
      prop
    );
  }

  // --- 4. app-server warms verifier_warmup_urls in order after warmup_urls ---
  console.log("4. app-server warms verifier_warmup_urls in order after warmup_urls and is unchanged when absent");
  {
    const work1 = tmp("ap-c11-appsrv-1-");
    const reqLog1 = path.join(work1, "requests.log");
    const logs1 = [];
    const res1 = await startAppServer({
      cfg: {
        start_command: `node ${JSON.stringify(FIXTURE)}`,
        port: "auto",
        ready_url: "/ready",
        warmup_urls: ["/warm-a", "/warm-b"],
        verifier_warmup_urls: ["/en/login", "/en/dashboard"],
        ready_timeout_ms: 15000,
        env: {FIXTURE_REQUEST_LOG: reqLog1, FIXTURE_DELAY_MS: "50"},
      },
      repo: work1,
      log: (m) => logs1.push(m),
    });
    try {
      check("app-server with verifier_warmup_urls started cleanly", res1.ok === true, res1);
      const requests1 = fs.existsSync(reqLog1)
        ? fs.readFileSync(reqLog1, "utf8").split("\n").filter(Boolean)
        : [];
      const warmRequests1 = requests1.filter((line) => line !== "/ready");
      check(
        "app-server requests warmup_urls then verifier_warmup_urls in exact order",
        JSON.stringify(warmRequests1) === JSON.stringify(["/warm-a", "/warm-b", "/en/login", "/en/dashboard"]),
        warmRequests1
      );
    } finally {
      if (res1.ok) await res1.server.stop();
    }

    const work2 = tmp("ap-c11-appsrv-2-");
    const reqLog2 = path.join(work2, "requests.log");
    const res2 = await startAppServer({
      cfg: {
        start_command: `node ${JSON.stringify(FIXTURE)}`,
        port: "auto",
        ready_url: "/ready",
        warmup_urls: ["/warm-only"],
        ready_timeout_ms: 15000,
        env: {FIXTURE_REQUEST_LOG: reqLog2, FIXTURE_DELAY_MS: "50"},
      },
      repo: work2,
      log: () => {},
    });
    try {
      check("app-server without verifier_warmup_urls started cleanly", res2.ok === true, res2);
      const requests2 = fs.existsSync(reqLog2)
        ? fs.readFileSync(reqLog2, "utf8").split("\n").filter(Boolean)
        : [];
      const warmRequests2 = requests2.filter((line) => line !== "/ready");
      check(
        "app-server behavior unchanged when verifier_warmup_urls is absent",
        JSON.stringify(warmRequests2) === JSON.stringify(["/warm-only"]),
        warmRequests2
      );
    } finally {
      if (res2.ok) await res2.server.stop();
    }
  }
} finally {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, {recursive: true, force: true}); } catch {}
  }
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
