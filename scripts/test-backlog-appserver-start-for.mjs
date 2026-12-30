#!/usr/bin/env node
// Backlog #5 (was #9): tests.app_server.start_for ("gate" | "verifier" | "both").
// (a) key absent -> gate starts the server and verifier uses it, exactly as before
// (b) "verifier" -> gate does NOT start it (incl. network isolation, allow_hosts,
//     docs-only skip, related gate, FULL CONFIRMATION, baseline); verifier DOES
// (c) "gate" -> gate starts & stops it (not retained for verifier); verifier does
//     NOT start it (nor run prepare_command)
// (d) invalid value -> clear validation error
// (e) changing start_for changes lastGateKeyOf (gate cache/resume key)
// Also checks config layout, schema, config.example.json, and config show --explain.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  appServerStartFor,
  appServerRunsForGate,
  appServerRunsForVerifier,
  isPortFree,
} from "./app-server.mjs";
import { lastGateKeyOf } from "./autopilot.mjs";
import { validateAppServerConfig, validateNewConfig } from "./config-validation.mjs";
import { DEFAULTS, toRuntimeConfig, toNewLayoutConfig } from "./config-layout.mjs";
import { getEffectiveConfigForTest, renderConfigShow } from "./config-show.mjs";
import { descriptionFor } from "./gen-config-schema.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const FIXTURE = path.join(here, "test-fixtures", "fake-app-server.mjs");
const autopilotUrl = pathToFileURL(path.join(here, "autopilot.mjs")).href;

let passed = 0;
let failed = 0;
function check(name, ok, detail) {
  if (ok) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.error(`  FAIL ${name}${detail === undefined ? "" : ` - ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
  }
}

const tmpDirs = [];
function tmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function alive(pid) {
  if (!pid) return false;
  try {
    if (process.platform === "linux" && fs.existsSync(`/proc/${pid}/stat`)) {
      const st = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const state = st.slice(st.lastIndexOf(")") + 1).trim().split(/\s+/)[0];
      if (state === "Z" || state === "X") return false;
    }
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function runScenario({
  startFor,
  omitStartFor = false,
  networkIsolation = true,
  allowHosts = [],
  commands = [
    `node -e "console.log('GATE-APP', Boolean(process.env.APP_BASE_URL), Boolean(process.env.PORT))"`,
  ],
  gateOpts = { keepForVerifier: true },
  alsoRunVerifier = true,
  prepareCommand = "",
  verifierDeltaPaths = [],
}) {
  const repo = tmp("ap-startfor-repo-");
  const work = tmp("ap-startfor-work-");
  spawnSync("git", ["init", "-q", repo]);
  const reqLog = path.join(work, "requests.log");
  const stateFile = path.join(work, "server-state.json");
  const prepareMarker = path.join(work, "prepare-ran.txt");

  const appServer = {
    start_command: `node ${JSON.stringify(FIXTURE)}`,
    port: "auto",
    ready_url: "/ready",
    warmup_urls: ["/warm-a"],
    ready_timeout_ms: 20000,
    ...(allowHosts.length ? { allow_hosts: allowHosts } : {}),
    ...(prepareCommand ? { prepare_command: prepareCommand.replace("__MARKER__", prepareMarker) } : {}),
    env: {
      FIXTURE_REQUEST_LOG: reqLog,
      FIXTURE_STATE_FILE: stateFile,
      FIXTURE_503_REQUESTS: "1",
    },
  };
  if (!omitStartFor && startFor !== undefined) {
    appServer.start_for = startFor;
  }

  const cfg = {
    gates: {
      commands,
      network_isolation: networkIsolation,
      app_server: appServer,
    },
  };

  const driver = path.join(work, "driver.mjs");
  fs.writeFileSync(
    driver,
    `
import fs from "node:fs";
import { gatesForTests, relayVerifierWithAppForTests, phaseAppForTests } from ${JSON.stringify(autopilotUrl)};

const cfg = ${JSON.stringify(cfg)};
const state = { phaseIndex: 0 };
const reqLog = ${JSON.stringify(reqLog)};
const stateFile = ${JSON.stringify(stateFile)};

const gate = await gatesForTests(cfg, state, ${JSON.stringify(gateOpts)});
const keptAfterGate = Boolean(phaseAppForTests());
const serverStateAfterGate = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : null;
const requestsAfterGate = fs.existsSync(reqLog) ? fs.readFileSync(reqLog, "utf8").split("\\n").filter(Boolean) : [];
const gateLogText = gate?.logFile && fs.existsSync(gate.logFile) ? fs.readFileSync(gate.logFile, "utf8") : "";

let verifierSawUrl = false;
let verifierPhaseAppUp = false;
let verifierPrompt = "";
if (${JSON.stringify(alsoRunVerifier)}) {
  await relayVerifierWithAppForTests(
    "verify phase",
    cfg,
    state,
    { deltaPaths: ${JSON.stringify(verifierDeltaPaths)} },
    async (_role, task) => {
      verifierPrompt = task;
      verifierPhaseAppUp = Boolean(phaseAppForTests());
      verifierSawUrl = /APP_BASE_URL=http:\\/\\/127\\.0\\.0\\.1:\\d+/.test(task);
      return { ok: true, review: { decision: "PASS", findings: [] } };
    }
  );
}

const keptAfterVerifier = Boolean(phaseAppForTests());
const serverStateFinal = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : null;
const requestsFinal = fs.existsSync(reqLog) ? fs.readFileSync(reqLog, "utf8").split("\\n").filter(Boolean) : [];

console.log("SCENARIO:" + JSON.stringify({
  gateOk: gate?.ok === true,
  gateLogText,
  keptAfterGate,
  serverStateAfterGate,
  requestsAfterGate,
  verifierSawUrl,
  verifierPhaseAppUp,
  verifierPromptHasServerNote: /already running|APP_BASE_URL/i.test(verifierPrompt),
  keptAfterVerifier,
  serverStateFinal,
  requestsFinal,
}));
process.exit(0);
`,
  );

  const res = spawnSync(process.execPath, [driver], {
    cwd: repo,
    encoding: "utf8",
    timeout: 90000,
  });
  const line = (res.stdout || "").split("\n").find((l) => l.startsWith("SCENARIO:"));
  const parsed = line ? JSON.parse(line.slice(9)) : null;
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    parsed,
    prepareRan: fs.existsSync(prepareMarker),
  };
}

// ── 1. Pure helpers ──────────────────────────────────────────────────────────
console.log("1. helpers");
{
  check("absent start_for defaults to 'both'", appServerStartFor({ start_command: "x" }) === "both");
  check("explicit values resolve cleanly",
    appServerStartFor({ start_command: "x", start_for: "gate" }) === "gate" &&
    appServerStartFor({ start_command: "x", start_for: "verifier" }) === "verifier" &&
    appServerStartFor({ start_command: "x", start_for: "both" }) === "both");
  check("runsForGate/runsForVerifier matrix",
    appServerRunsForGate({ start_command: "x" }) === true &&
    appServerRunsForVerifier({ start_command: "x" }) === true &&
    appServerRunsForGate({ start_command: "x", start_for: "both" }) === true &&
    appServerRunsForVerifier({ start_command: "x", start_for: "both" }) === true &&
    appServerRunsForGate({ start_command: "x", start_for: "verifier" }) === false &&
    appServerRunsForVerifier({ start_command: "x", start_for: "verifier" }) === true &&
    appServerRunsForGate({ start_command: "x", start_for: "gate" }) === true &&
    appServerRunsForVerifier({ start_command: "x", start_for: "gate" }) === false &&
    appServerRunsForGate(null) === false &&
    appServerRunsForVerifier(null) === false);
}

// ── 2. (a) Key absent -> gate starts server & verifier uses it ───────────────
console.log("2. (a) key absent -> gate starts server and verifier uses it (default behaviour)");
{
  const r = runScenario({
    omitStartFor: true,
    commands: [
      `node -e "fetch(process.env.APP_BASE_URL+'/hello').then(r=>console.log('GATE-FETCH',r.status,Boolean(process.env.PORT)))"`,
    ],
  });
  check("gate passed", r.status === 0 && r.parsed?.gateOk === true, { status: r.status, stderr: r.stderr.slice(-400) });
  check("gate started app server, waited for ready, ran warm-up, and fetched it",
    /GATE-FETCH 200 true/.test(r.parsed?.gateLogText || "") &&
    r.parsed?.requestsAfterGate?.includes("/ready") &&
    r.parsed?.requestsAfterGate?.includes("/warm-a") &&
    r.parsed?.requestsAfterGate?.includes("/hello"),
    r.parsed);
  check("gate retained phaseApp for verifier (keepForVerifier:true)", r.parsed?.keptAfterGate === true, r.parsed);
  check("verifier saw APP_BASE_URL with phaseApp active", r.parsed?.verifierPhaseAppUp === true && r.parsed?.verifierSawUrl === true, r.parsed);
  const p2 = Number(r.parsed?.serverStateFinal?.port);
  check("server stopped after verifier",
    r.parsed?.keptAfterVerifier === false &&
    r.parsed?.serverStateFinal?.pid &&
    !alive(r.parsed.serverStateFinal.pid) &&
    Number.isInteger(p2) && p2 > 0 &&
    await isPortFree(p2),
    r.parsed?.serverStateFinal);
}

// ── 3. (b) "verifier" -> gate does NOT start server; verifier DOES ───────────
console.log("3. (b) start_for='verifier' -> gate skips server; verifier starts and stops it");
{
  // Full gate with network_isolation=true AND allow_hosts configured (ensures host-bridge is NOT set up for gate)
  const r = runScenario({
    startFor: "verifier",
    networkIsolation: true,
    allowHosts: ["example.com"],
    commands: [
      `node -e "console.log('GATE-APP', process.env.APP_BASE_URL === undefined, process.env.PORT === undefined)"`,
    ],
    gateOpts: { keepForVerifier: true },
    alsoRunVerifier: true,
  });
  check("gate passed without starting server", r.status === 0 && r.parsed?.gateOk === true, { status: r.status, stderr: r.stderr.slice(-400) });
  check("gate command saw no APP_BASE_URL / PORT", /GATE-APP true true/.test(r.parsed?.gateLogText || ""), r.parsed?.gateLogText);
  check("gate did not start app server or send ready/warm-up requests",
    r.parsed?.serverStateAfterGate === null &&
    (r.parsed?.requestsAfterGate || []).length === 0 &&
    r.parsed?.keptAfterGate === false,
    { afterGate: r.parsed?.serverStateAfterGate, reqs: r.parsed?.requestsAfterGate, kept: r.parsed?.keptAfterGate });
  check("verifier started the app server (ready + warm-up) and received APP_BASE_URL",
    r.parsed?.verifierPhaseAppUp === true &&
    r.parsed?.verifierSawUrl === true &&
    r.parsed?.serverStateFinal !== null &&
    r.parsed?.requestsFinal?.includes("/ready") &&
    r.parsed?.requestsFinal?.includes("/warm-a"),
    r.parsed);
  const p3 = Number(r.parsed?.serverStateFinal?.port);
  check("verifier stopped the server cleanly afterwards",
    r.parsed?.keptAfterVerifier === false &&
    !alive(r.parsed?.serverStateFinal?.pid) &&
    Number.isInteger(p3) && p3 > 0 &&
    await isPortFree(p3),
    r.parsed?.serverStateFinal);

  // Also check docs-only skip, related gate, FULL CONFIRMATION, and baseline modes do not start server
  for (const [label, gateOpts] of [
    ["docs-only skip", { keepForVerifier: true, docsOnlySkip: { greenRef: "abc@now" } }],
    ["related gate", { keepForVerifier: true, label: "RELATED GATE (1 file)", relatedGate: { fileCount: 1, files: ["a.ts"], label: "RELATED GATE (1 file)" } }],
    ["FULL CONFIRMATION", { keepForVerifier: false, fullConfirmation: true, label: "FULL CONFIRMATION" }],
    ["baseline", { eventMode: "baseline", skipAppServer: true, label: "baseline check" }],
  ]) {
    const m = runScenario({
      startFor: "verifier",
      networkIsolation: true,
      gateOpts,
      alsoRunVerifier: false,
    });
    check(`start_for='verifier' (${label}): gate passes without starting server`,
      m.status === 0 &&
      m.parsed?.gateOk === true &&
      m.parsed?.serverStateAfterGate === null &&
      (m.parsed?.requestsAfterGate || []).length === 0 &&
      !/\[app-server\] starting/.test(m.stdout),
      { status: m.status, parsed: m.parsed, stdout: m.stdout.slice(-300) });
  }
}

// ── 4. (c) "gate" -> gate starts & stops it; verifier does NOT start it ──────
console.log("4. (c) start_for='gate' -> gate starts & stops server; verifier does NOT start it");
{
  const r = runScenario({
    startFor: "gate",
    networkIsolation: false,
    commands: [
      `node -e "fetch(process.env.APP_BASE_URL+'/from-gate').then(r=>console.log('GATE-ONLY',r.status))"`,
    ],
    gateOpts: { keepForVerifier: true },
    alsoRunVerifier: true,
    prepareCommand: `node -e "require('fs').writeFileSync('__MARKER__','ran')"`,
    verifierDeltaPaths: ["packages/db/migrations/001.sql"],
  });
  check("gate passed and fetched app server",
    r.status === 0 && r.parsed?.gateOk === true && /GATE-ONLY 200/.test(r.parsed?.gateLogText || ""),
    { status: r.status, parsed: r.parsed, stderr: r.stderr.slice(-400) });
  check("gate stopped server immediately after gate (did NOT retain phaseApp even with keepForVerifier:true)",
    r.parsed?.keptAfterGate === false &&
    r.parsed?.serverStateAfterGate?.pid &&
    !alive(r.parsed.serverStateAfterGate.pid),
    r.parsed);
  check("verifier did NOT start app server or receive APP_BASE_URL",
    r.parsed?.verifierPhaseAppUp === false &&
    r.parsed?.verifierSawUrl === false &&
    r.parsed?.verifierPromptHasServerNote === false &&
    JSON.stringify(r.parsed?.requestsFinal) === JSON.stringify(r.parsed?.requestsAfterGate),
    r.parsed);
  check("verifier did NOT run prepare_command for gate-only app server", r.prepareRan === false, { prepareRan: r.prepareRan });
  const p4 = Number(r.parsed?.serverStateAfterGate?.port);
  check("port is free after run", Number.isInteger(p4) && p4 > 0 && await isPortFree(p4));
}

// ── 5. (d) Validation ────────────────────────────────────────────────────────
console.log("5. (d) validation");
{
  const errs = (block) => {
    const e = [];
    validateAppServerConfig(block, "tests.app_server", e);
    return e;
  };
  check("accepts omitted start_for", errs({ start_command: "npm run dev" }).length === 0);
  check("accepts 'gate', 'verifier', 'both'",
    errs({ start_command: "npm run dev", start_for: "gate" }).length === 0 &&
    errs({ start_command: "npm run dev", start_for: "verifier" }).length === 0 &&
    errs({ start_command: "npm run dev", start_for: "both" }).length === 0);
  for (const bad of ["all", "", "Gate", "none", "never", true, null, 42, ["verifier"]]) {
    const e = errs({ start_command: "npm run dev", start_for: bad });
    check(`rejects invalid start_for=${JSON.stringify(bad)} with clear message`,
      e.length === 1 && /tests\.app_server\.start_for: must be one of "gate", "verifier", "both"\./.test(e[0]),
      e);
  }
  const example = JSON.parse(fs.readFileSync(path.join(root, "config.example.json"), "utf8"));
  check("config.example.json has start_for='both' and validates",
    example.tests?.app_server?.start_for === "both" && validateNewConfig(example).valid === true);
  const badCfg = JSON.parse(JSON.stringify(example));
  badCfg.tests.app_server.start_for = "invalid-mode";
  const badRes = validateNewConfig(badCfg);
  check("validateNewConfig rejects invalid tests.app_server.start_for",
    badRes.valid === false && badRes.errors.some((m) => m.includes("tests.app_server.start_for")),
    badRes.errors);
}

// ── 6. (e) Gate cache / resume key (lastGateKeyOf) ───────────────────────────
console.log("6. (e) lastGateKeyOf changes when start_for changes");
{
  const makeCfg = (startFor) => ({
    gates: {
      commands: ["npx vitest run"],
      env_allowlist: [],
      network_isolation: true,
      app_server: {
        start_command: "npm run dev",
        ...(startFor !== undefined ? { start_for: startFor } : {}),
      },
    },
  });
  const kAbsent = lastGateKeyOf("base-delta|base-cmds", makeCfg(undefined));
  const kBoth = lastGateKeyOf("base-delta|base-cmds", makeCfg("both"));
  const kVerifier = lastGateKeyOf("base-delta|base-cmds", makeCfg("verifier"));
  const kGate = lastGateKeyOf("base-delta|base-cmds", makeCfg("gate"));

  check("absent and 'both' share the same key (default equivalence)", kAbsent === kBoth, { kAbsent, kBoth });
  check("'both' vs 'verifier' produce different keys", kBoth !== kVerifier);
  check("'both' vs 'gate' produce different keys", kBoth !== kGate);
  check("'verifier' vs 'gate' produce different keys", kVerifier !== kGate);
  check("absent vs 'verifier' produce different keys", kAbsent !== kVerifier);
  check("absent vs 'gate' produce different keys", kAbsent !== kGate);

  const disabledA = { gates: { commands: ["npx vitest run"], app_server: { start_command: "", start_for: "both" } } };
  const disabledB = { gates: { commands: ["npx vitest run"], app_server: { start_command: "", start_for: "verifier" } } };
  check("disabled app_server (empty start_command) is unaffected by start_for",
    lastGateKeyOf("base", disabledA) === lastGateKeyOf("base", disabledB));
}

// ── 7. Config layout, schema, docs, and `ap config show --explain` ───────────
console.log("7. layout, schema, docs, and config show --explain");
{
  check("DEFAULTS.tests.app_server.start_for is 'both'", DEFAULTS.tests.app_server.start_for === "both");
  const rt = toRuntimeConfig({ tests: { app_server: { start_command: "npm run dev", start_for: "verifier" } } });
  check("toRuntimeConfig preserves start_for", rt.gates?.app_server?.start_for === "verifier", rt.gates?.app_server);
  const back = toNewLayoutConfig(rt);
  check("toNewLayoutConfig preserves start_for", back.tests?.app_server?.start_for === "verifier", back.tests?.app_server);

  const eff = getEffectiveConfigForTest({ tests: { app_server: { start_for: "verifier" } } });
  const explained = renderConfigShow(eff, { showOnly: "tests.app_server", explain: true });
  check("config show --explain renders tests.app_server.start_for with its explanation",
    explained.includes('tests.app_server.start_for: "verifier" [from config.json]') &&
    explained.includes(`  # ${descriptionFor("tests.app_server.start_for")}`),
    explained);

  const schema = JSON.parse(fs.readFileSync(path.join(root, "config.schema.json"), "utf8"));
  const sfSchema = schema.properties.tests.properties.app_server.properties.start_for;
  check("config.schema.json defines tests.app_server.start_for enum and default",
    sfSchema?.default === "both" &&
    JSON.stringify(sfSchema?.enum) === JSON.stringify(["gate", "verifier", "both"]) &&
    typeof sfSchema?.description === "string" && sfSchema.description.length > 0,
    sfSchema);

  const docs = fs.readFileSync(path.join(root, "docs", "configuration.md"), "utf8");
  check("docs/configuration.md documents tests.app_server.start_for", docs.includes("`tests.app_server.start_for`"));
  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  check("README.md mentions start_for", readme.includes("start_for"));
  const skill = fs.readFileSync(path.join(root, "SKILL.md"), "utf8");
  check("SKILL.md mentions start_for", skill.includes("start_for"));
}

for (const d of tmpDirs) {
  try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
