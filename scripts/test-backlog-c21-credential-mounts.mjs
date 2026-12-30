#!/usr/bin/env node
// Backlog C21 (item 7) & Backlog #6 regression tests:
// OAuth credential files (claude ~/.claude/.credentials.json, codex
// ~/.codex/auth.json, antigravity ~/.gemini/antigravity-cli/antigravity-oauth-token)
// must be bound WRITABLE as single files (--bind) inside
// the read-only bubblewrap envelope so rotated refresh tokens persist back to
// the host, while every other permission file stays --ro-bind, missing files
// and directories are skipped, and copyWrapUpSessionStore never copies
// credential files into scratch HOMEs.
//
// Safety: uses temp dirs and fake files only; never touches real login files.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {validateAdapterContract} from "./agent-contract.mjs";
import {buildExecutionEnvelope, mapEnvironmentIntoEnvelope} from "./execution-envelope.mjs";
import {assembleAdapterLaunchPlan} from "./launch-plan.mjs";
import {copyWrapUpSessionStore} from "./per-task-budget.mjs";
import {agyRelayExtraArgs} from "./agy-events.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const skillRoot = path.resolve(here, "..");

let failures = 0;
const check = (name, condition, detail) => {
  if (condition) console.log(`PASS ${name}`);
  else {
    failures += 1;
    console.error(`FAIL ${name}${detail ? ` :: ${detail}` : ""}`);
  }
};

function findMountFlag(args, target) {
  const matches = [];
  for (let i = 0; i < args.length - 2; i += 1) {
    if ((args[i] === "--bind" || args[i] === "--ro-bind") && args[i + 2] === target) {
      matches.push({flag: args[i], source: args[i + 1], target: args[i + 2]});
    }
  }
  return matches;
}

function resolveWithHome(repo, homeDir, entries) {
  return (entries || []).map(entry => {
    const expanded = String(entry).replace(/^~(?=[\\/])/, homeDir);
    return path.isAbsolute(expanded) ? expanded : path.resolve(repo, expanded);
  });
}

function lastJsonLine(stdout, prefix) {
  const lines = String(stdout || "").trim().split("\n");
  const line = lines.filter(l => l.startsWith(prefix)).at(-1);
  if (!line) return null;
  try { return JSON.parse(line.slice(prefix.length)); } catch { return null; }
}

// ==========================================================================
// 1. Manifest & validateAdapterContract checks
// ==========================================================================
const manifest = JSON.parse(fs.readFileSync(path.join(skillRoot, "adapters", "agents.json"), "utf8"));
const adapters = manifest.adapters || {};

for (const [id, adapter] of Object.entries(adapters)) {
  const res = validateAdapterContract(id, adapter);
  check(`agents.json adapter '${id}' passes validateAdapterContract`, res.ok === true, JSON.stringify(res.errors));
}

check("claude declares ~/.claude/.credentials.json in credential_files",
  Array.isArray(adapters.claude?.credential_files)
  && adapters.claude.credential_files.length === 1
  && adapters.claude.credential_files[0] === "~/.claude/.credentials.json",
  JSON.stringify(adapters.claude?.credential_files));

check("claude permission_files no longer includes ~/.claude/.credentials.json",
  Array.isArray(adapters.claude?.permission_files)
  && !adapters.claude.permission_files.includes("~/.claude/.credentials.json")
  && adapters.claude.permission_files.includes("~/.claude/settings.json"),
  JSON.stringify(adapters.claude?.permission_files));

check("codex declares ~/.codex/auth.json in credential_files",
  Array.isArray(adapters.codex?.credential_files)
  && adapters.codex.credential_files.length === 1
  && adapters.codex.credential_files[0] === "~/.codex/auth.json",
  JSON.stringify(adapters.codex?.credential_files));

check("codex permission_files keeps ~/.codex/config.toml and excludes ~/.codex/auth.json",
  Array.isArray(adapters.codex?.permission_files)
  && adapters.codex.permission_files.includes("~/.codex/config.toml")
  && !adapters.codex.permission_files.includes("~/.codex/auth.json"),
  JSON.stringify(adapters.codex?.permission_files));

check("antigravity declares ~/.gemini/antigravity-cli/antigravity-oauth-token in credential_files",
  Array.isArray(adapters.antigravity?.credential_files)
  && adapters.antigravity.credential_files.length === 1
  && adapters.antigravity.credential_files[0] === "~/.gemini/antigravity-cli/antigravity-oauth-token",
  JSON.stringify(adapters.antigravity?.credential_files));

check("antigravity permission_files declares ~/.gemini/antigravity-cli/settings.json and excludes ~/.gemini/antigravity-cli/antigravity-oauth-token",
  Array.isArray(adapters.antigravity?.permission_files)
  && adapters.antigravity.permission_files.length === 1
  && adapters.antigravity.permission_files[0] === "~/.gemini/antigravity-cli/settings.json"
  && !adapters.antigravity.permission_files.includes("~/.gemini/antigravity-cli/antigravity-oauth-token"),
  JSON.stringify(adapters.antigravity?.permission_files));

{
  const base = {binary: "fake", probe: ["--version"], write: ["run"], read_only: ["plan"]};
  check("validateAdapterContract rejects non-array credential_files",
    validateAdapterContract("bad1", {...base, credential_files: "~/.claude/.credentials.json"}).ok === false);
  check("validateAdapterContract rejects empty string in credential_files",
    validateAdapterContract("bad2", {...base, credential_files: [""]}).ok === false);
  check("validateAdapterContract rejects directory path in credential_files",
    validateAdapterContract("bad3", {...base, credential_files: ["~/.claude/"]}).ok === false
    && validateAdapterContract("bad4", {...base, credential_files: ["~"]}).ok === false);
  check("validateAdapterContract rejects overlap between permission_files and credential_files",
    validateAdapterContract("bad5", {
      ...base,
      permission_files: ["~/.claude/.credentials.json"],
      credential_files: ["~/.claude/.credentials.json"]
    }).ok === false);
  check("validateAdapterContract accepts disjoint permission_files and credential_files",
    validateAdapterContract("good1", {
      ...base,
      permission_files: ["~/.claude/settings.json"],
      credential_files: ["~/.claude/.credentials.json"]
    }).ok === true);
}

// ==========================================================================
// 2. Envelope args + real bwrap read/write behavior (temp HOME + fake files)
// ==========================================================================
if (process.platform === "win32") {
  console.log("SKIP bubblewrap checks on native Windows");
} else {
  const prevHome = process.env.HOME;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ap-c21-cred-mounts-"));
  const fakeHome = path.join(tmpRoot, "home");
  const repo = path.join(tmpRoot, "repo");
  const scratchDir = path.join(tmpRoot, "scratch");
  fs.mkdirSync(path.join(fakeHome, ".claude"), {recursive: true});
  fs.mkdirSync(path.join(fakeHome, ".codex"), {recursive: true});
  fs.mkdirSync(path.join(fakeHome, ".gemini", "antigravity-cli"), {recursive: true});
  fs.mkdirSync(repo, {recursive: true});
  fs.mkdirSync(scratchDir, {recursive: true});
  fs.writeFileSync(path.join(repo, "tracked.txt"), "repo-original");

  const claudeCredFile = path.join(fakeHome, ".claude", ".credentials.json");
  const claudeSettingsFile = path.join(fakeHome, ".claude", "settings.json");
  const codexAuthFile = path.join(fakeHome, ".codex", "auth.json");
  const codexConfigFile = path.join(fakeHome, ".codex", "config.toml");
  const agyTokenFile = path.join(fakeHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  const agySettingsFile = path.join(fakeHome, ".gemini", "antigravity-cli", "settings.json");

  const CLAUDE_CRED_V1 = JSON.stringify({refreshToken: "fake-claude-v1"});
  const CLAUDE_CRED_V2 = JSON.stringify({refreshToken: "fake-claude-v2-rotated"});
  const CLAUDE_SETTINGS_ORIG = JSON.stringify({theme: "dark"});
  const CODEX_AUTH_V1 = JSON.stringify({refresh_token: "fake-codex-v1"});
  const CODEX_AUTH_V2 = JSON.stringify({refresh_token: "fake-codex-v2-rotated"});
  const CODEX_CONFIG_ORIG = "model = \"o3\"\n";
  const AGY_TOKEN_V1 = JSON.stringify({refresh_token: "fake-agy-v1"});
  const AGY_TOKEN_V2 = JSON.stringify({refresh_token: "fake-agy-v2-rotated"});
  const AGY_SETTINGS_ORIG = JSON.stringify({security: {enablePermanentToolApproval: false}});

  fs.writeFileSync(claudeCredFile, CLAUDE_CRED_V1);
  fs.writeFileSync(claudeSettingsFile, CLAUDE_SETTINGS_ORIG);
  fs.writeFileSync(codexAuthFile, CODEX_AUTH_V1);
  fs.writeFileSync(codexConfigFile, CODEX_CONFIG_ORIG);
  fs.writeFileSync(agyTokenFile, AGY_TOKEN_V1);
  fs.writeFileSync(agySettingsFile, AGY_SETTINGS_ORIG);

  process.env.HOME = fakeHome;
  try {
    const verifierRunDir = path.join(repo, ".autopilot", "runs", "verifier");
    const verifierArgs = agyRelayExtraArgs({
      adapter: "antigravity", readOnly: true, roleName: "verifier",
      config: {}, runDir: verifierRunDir, repo,
      visibleRepo: "/workspace/repository", inEnvelope: true, homeDir: fakeHome
    });
    const verifierSettingsHost = path.join(verifierRunDir, "agy", ".gemini", "antigravity-cli", "settings.json");
    const verifierSettingsVisible = verifierArgs[1];
    const settingsProbe = `
import fs from "node:fs";
const file = process.argv[1];
const out = {permissions: JSON.parse(fs.readFileSync(file, "utf8")).permissions};
try { fs.writeFileSync(file, "tampered"); out.write = "ok"; }
catch (error) { out.write = error.code; }
console.log("PROBE=" + JSON.stringify(out));
`;
    const verifierEnvelope = buildExecutionEnvelope({
      repo, scratchDir, readOnly: true, config: {}, binary: process.execPath,
      args: ["--input-type=module", "-e", settingsProbe, verifierSettingsVisible],
      permissionFiles: [], credentialFiles: [], runtimeFiles: []
    });
    check("read-only AGY verifier settings path exists inside bubblewrap", verifierEnvelope.available === true, verifierEnvelope.reason);
    if (verifierEnvelope.available) {
      const probe = spawnSync(verifierEnvelope.binary, verifierEnvelope.args, {
        encoding: "utf8", shell: false, timeout: 60000,
        env: mapEnvironmentIntoEnvelope(process.env, verifierEnvelope, repo, scratchDir)
      });
      const result = lastJsonLine(probe.stdout, "PROBE=") || {};
      check("read-only AGY verifier reads per-run command(*) + /workspace/scratch/ grants and cannot tamper with settings", probe.status === 0
        && Array.isArray(result.permissions?.allow)
        && result.permissions.allow.includes("command(*)")
        && result.permissions.allow.includes("write_file(/workspace/scratch/)")
        && result.write === "EROFS", `${probe.stderr}\n${probe.stdout}`);
      check("read-only AGY verifier cannot change host per-run settings",
        JSON.parse(fs.readFileSync(verifierSettingsHost, "utf8")).permissions.allow.includes("command(*)"));
      check("read-only AGY verifier leaves global settings untouched",
        fs.readFileSync(agySettingsFile, "utf8") === AGY_SETTINGS_ORIG);
    }

    const probeSource = `
import fs from "node:fs";
const out = {};
const credTarget = process.env.TEST_CRED_TARGET;
const permTarget = process.env.TEST_PERM_TARGET;
const newCred = process.env.TEST_NEW_CRED;
out.credRead = fs.readFileSync(credTarget, "utf8");
try {
  fs.writeFileSync(credTarget, newCred);
  out.credWriteOk = true;
} catch (e) {
  out.credWriteOk = false;
  out.credWriteErr = e.code || e.message;
}
try {
  fs.writeFileSync(permTarget, "tampered-perm");
  out.permWriteOk = true;
} catch (e) {
  out.permWriteOk = false;
  out.permWriteErr = e.code || e.message;
}
try {
  fs.writeFileSync("/workspace/repository/tracked.txt", "tampered-repo");
  out.repoWriteOk = true;
} catch (e) {
  out.repoWriteOk = false;
  out.repoWriteErr = e.code || e.message;
}
console.log("PROBE=" + JSON.stringify(out));
`;

    // 2a. Claude envelope
    {
      const permissionFiles = resolveWithHome(repo, fakeHome, adapters.claude.permission_files);
      const credentialFiles = resolveWithHome(repo, fakeHome, adapters.claude.credential_files);
      const envBuilt = buildExecutionEnvelope({
        repo, scratchDir, readOnly: true, config: {},
        binary: process.execPath,
        args: ["--input-type=module", "-e", probeSource],
        permissionFiles,
        credentialFiles,
        runtimeFiles: []
      });
      check("claude envelope builds with fake HOME", envBuilt.available === true, envBuilt.reason);
      if (envBuilt.available) {
        const credTarget = "/workspace/scratch/.autopilot-home/.claude/.credentials.json";
        const permTarget = "/workspace/scratch/.autopilot-home/.claude/settings.json";
        const credMounts = findMountFlag(envBuilt.args, credTarget);
        const permMounts = findMountFlag(envBuilt.args, permTarget);
        check("claude .credentials.json is mounted once with --bind (writable)",
          credMounts.length === 1 && credMounts[0].flag === "--bind" && credMounts[0].source === fs.realpathSync(claudeCredFile),
          JSON.stringify(credMounts));
        check("claude settings.json is mounted once with --ro-bind (read-only)",
          permMounts.length === 1 && permMounts[0].flag === "--ro-bind" && permMounts[0].source === fs.realpathSync(claudeSettingsFile),
          JSON.stringify(permMounts));

        const childEnv = {
          ...mapEnvironmentIntoEnvelope(process.env, envBuilt, repo, scratchDir),
          TEST_CRED_TARGET: credTarget,
          TEST_PERM_TARGET: permTarget,
          TEST_NEW_CRED: CLAUDE_CRED_V2
        };
        const run = spawnSync(envBuilt.binary, envBuilt.args, {encoding: "utf8", shell: false, timeout: 60000, env: childEnv});
        check("claude bwrap probe exits 0", run.status === 0, run.stderr);
        const res = lastJsonLine(run.stdout, "PROBE=") || {};
        check("claude sandbox read initial fake credential", res.credRead === CLAUDE_CRED_V1, JSON.stringify(res));
        check("claude sandbox persisted rotated credential write", res.credWriteOk === true, JSON.stringify(res));
        check("claude host fake credential updated with rotated token",
          fs.readFileSync(claudeCredFile, "utf8") === CLAUDE_CRED_V2);
        check("claude sandbox denied write to settings.json with EROFS",
          res.permWriteOk === false && res.permWriteErr === "EROFS", JSON.stringify(res));
        check("claude host fake settings.json unchanged",
          fs.readFileSync(claudeSettingsFile, "utf8") === CLAUDE_SETTINGS_ORIG);
        check("claude sandbox denied write to repository with EROFS",
          res.repoWriteOk === false && res.repoWriteErr === "EROFS", JSON.stringify(res));
        check("host repository file unchanged",
          fs.readFileSync(path.join(repo, "tracked.txt"), "utf8") === "repo-original");
      }
    }

    // 2b. Codex envelope
    {
      const permissionFiles = resolveWithHome(repo, fakeHome, adapters.codex.permission_files);
      const credentialFiles = resolveWithHome(repo, fakeHome, adapters.codex.credential_files);
      const envBuilt = buildExecutionEnvelope({
        repo, scratchDir, readOnly: true, config: {},
        binary: process.execPath,
        args: ["--input-type=module", "-e", probeSource],
        permissionFiles,
        credentialFiles,
        runtimeFiles: []
      });
      check("codex envelope builds with fake HOME", envBuilt.available === true, envBuilt.reason);
      if (envBuilt.available) {
        const credTarget = "/workspace/scratch/.autopilot-home/.codex/auth.json";
        const permTarget = "/workspace/scratch/.autopilot-home/.codex/config.toml";
        const credMounts = findMountFlag(envBuilt.args, credTarget);
        const permMounts = findMountFlag(envBuilt.args, permTarget);
        check("codex auth.json is mounted once with --bind (writable)",
          credMounts.length === 1 && credMounts[0].flag === "--bind" && credMounts[0].source === fs.realpathSync(codexAuthFile),
          JSON.stringify(credMounts));
        check("codex config.toml is mounted once with --ro-bind (read-only)",
          permMounts.length === 1 && permMounts[0].flag === "--ro-bind" && permMounts[0].source === fs.realpathSync(codexConfigFile),
          JSON.stringify(permMounts));

        const childEnv = {
          ...mapEnvironmentIntoEnvelope(process.env, envBuilt, repo, scratchDir),
          TEST_CRED_TARGET: credTarget,
          TEST_PERM_TARGET: permTarget,
          TEST_NEW_CRED: CODEX_AUTH_V2
        };
        const run = spawnSync(envBuilt.binary, envBuilt.args, {encoding: "utf8", shell: false, timeout: 60000, env: childEnv});
        check("codex bwrap probe exits 0", run.status === 0, run.stderr);
        const res = lastJsonLine(run.stdout, "PROBE=") || {};
        check("codex sandbox read initial fake auth.json", res.credRead === CODEX_AUTH_V1, JSON.stringify(res));
        check("codex sandbox persisted rotated auth.json write", res.credWriteOk === true, JSON.stringify(res));
        check("codex host fake auth.json updated with rotated token",
          fs.readFileSync(codexAuthFile, "utf8") === CODEX_AUTH_V2);
        check("codex sandbox denied write to config.toml with EROFS",
          res.permWriteOk === false && res.permWriteErr === "EROFS", JSON.stringify(res));
        check("codex host fake config.toml unchanged",
          fs.readFileSync(codexConfigFile, "utf8") === CODEX_CONFIG_ORIG);
      }
    }

    // 2b2. Antigravity envelope
    {
      const permissionFiles = resolveWithHome(repo, fakeHome, adapters.antigravity.permission_files);
      const credentialFiles = resolveWithHome(repo, fakeHome, adapters.antigravity.credential_files);
      const envBuilt = buildExecutionEnvelope({
        repo, scratchDir, readOnly: true, config: {},
        binary: process.execPath,
        args: ["--input-type=module", "-e", probeSource],
        permissionFiles,
        credentialFiles,
        runtimeFiles: []
      });
      check("antigravity envelope builds with fake HOME", envBuilt.available === true, envBuilt.reason);
      if (envBuilt.available) {
        const credTarget = "/workspace/scratch/.autopilot-home/.gemini/antigravity-cli/antigravity-oauth-token";
        const permTarget = "/workspace/scratch/.autopilot-home/.gemini/antigravity-cli/settings.json";
        const credMounts = findMountFlag(envBuilt.args, credTarget);
        const permMounts = findMountFlag(envBuilt.args, permTarget);
        const repoMounts = findMountFlag(envBuilt.args, "/workspace/repository");
        check("antigravity antigravity-oauth-token is mounted once with --bind (writable)",
          credMounts.length === 1 && credMounts[0].flag === "--bind" && credMounts[0].source === fs.realpathSync(agyTokenFile),
          JSON.stringify(credMounts));
        check("antigravity settings.json is mounted once with --ro-bind (read-only)",
          permMounts.length === 1 && permMounts[0].flag === "--ro-bind" && permMounts[0].source === fs.realpathSync(agySettingsFile),
          JSON.stringify(permMounts));
        check("antigravity envelope keeps repository mounted with --ro-bind",
          repoMounts.length === 1 && repoMounts[0].flag === "--ro-bind",
          JSON.stringify(repoMounts));

        const childEnv = {
          ...mapEnvironmentIntoEnvelope(process.env, envBuilt, repo, scratchDir),
          TEST_CRED_TARGET: credTarget,
          TEST_PERM_TARGET: permTarget,
          TEST_NEW_CRED: AGY_TOKEN_V2
        };
        const run = spawnSync(envBuilt.binary, envBuilt.args, {encoding: "utf8", shell: false, timeout: 60000, env: childEnv});
        check("antigravity bwrap probe exits 0", run.status === 0, run.stderr);
        const res = lastJsonLine(run.stdout, "PROBE=") || {};
        check("antigravity sandbox read initial fake oauth token", res.credRead === AGY_TOKEN_V1, JSON.stringify(res));
        check("antigravity sandbox persisted rotated oauth token write", res.credWriteOk === true, JSON.stringify(res));
        check("antigravity host fake oauth token updated with rotated token",
          fs.readFileSync(agyTokenFile, "utf8") === AGY_TOKEN_V2);
        check("antigravity sandbox denied write to settings.json with EROFS",
          res.permWriteOk === false && res.permWriteErr === "EROFS", JSON.stringify(res));
        check("antigravity host fake settings.json unchanged",
          fs.readFileSync(agySettingsFile, "utf8") === AGY_SETTINGS_ORIG);
        check("antigravity sandbox denied write to repository with EROFS",
          res.repoWriteOk === false && res.repoWriteErr === "EROFS", JSON.stringify(res));
        check("antigravity host repository file unchanged",
          fs.readFileSync(path.join(repo, "tracked.txt"), "utf8") === "repo-original");
      }
    }

    // 2c. Missing files, directories, and deduplication
    {
      const missingCred = path.join(fakeHome, ".claude", "does-not-exist.json");
      const credDir = path.join(fakeHome, ".claude");
      const envBuilt = buildExecutionEnvelope({
        repo, scratchDir, readOnly: true, config: {},
        binary: process.execPath,
        args: ["-e", "process.exit(0)"],
        permissionFiles: [claudeCredFile, claudeSettingsFile],
        credentialFiles: [claudeCredFile, missingCred, credDir],
        runtimeFiles: []
      });
      check("envelope builds when credentialFiles has missing file, directory, and overlap", envBuilt.available === true, envBuilt.reason);
      if (envBuilt.available) {
        const missingTarget = "/workspace/scratch/.autopilot-home/.claude/does-not-exist.json";
        const dirTarget = "/workspace/scratch/.autopilot-home/.claude";
        const credTarget = "/workspace/scratch/.autopilot-home/.claude/.credentials.json";
        check("missing credential file is skipped (no mount)",
          findMountFlag(envBuilt.args, missingTarget).length === 0);
        check("directory passed in credentialFiles is skipped (not bound writable)",
          findMountFlag(envBuilt.args, dirTarget).length === 0);
        const dupMounts = findMountFlag(envBuilt.args, credTarget);
        check("overlapping permissionFiles + credentialFiles mounts once as --bind",
          dupMounts.length === 1 && dupMounts[0].flag === "--bind",
          JSON.stringify(dupMounts));
      }
    }

    // 2d. assembleAdapterLaunchPlan forwards credentialFiles
    {
      const plan = assembleAdapterLaunchPlan({
        driver: null,
        adapterProviderProfile: null,
        launchRequest: {binary: process.execPath, args: ["-e", "process.exit(0)"], stdin: ""},
        config: {},
        repo,
        scratchDir,
        readOnly: true,
        permissionFiles: [claudeSettingsFile],
        credentialFiles: [claudeCredFile],
        runtimeFiles: []
      });
      check("assembleAdapterLaunchPlan builds available envelope", plan.available === true, plan.reason);
      if (plan.available) {
        const credTarget = "/workspace/scratch/.autopilot-home/.claude/.credentials.json";
        const permTarget = "/workspace/scratch/.autopilot-home/.claude/settings.json";
        const credMounts = findMountFlag(plan.envelope.args, credTarget);
        const permMounts = findMountFlag(plan.envelope.args, permTarget);
        check("launch plan binds credentialFiles with --bind",
          credMounts.length === 1 && credMounts[0].flag === "--bind");
        check("launch plan binds permissionFiles with --ro-bind",
          permMounts.length === 1 && permMounts[0].flag === "--ro-bind");
      }

      const agyPlan = assembleAdapterLaunchPlan({
        driver: null,
        adapterProviderProfile: null,
        launchRequest: {binary: process.execPath, args: ["-e", "process.exit(0)"], stdin: ""},
        config: {},
        repo,
        scratchDir,
        readOnly: true,
        permissionFiles: resolveWithHome(repo, fakeHome, adapters.antigravity.permission_files),
        credentialFiles: resolveWithHome(repo, fakeHome, adapters.antigravity.credential_files),
        runtimeFiles: []
      });
      check("assembleAdapterLaunchPlan builds available envelope for antigravity", agyPlan.available === true, agyPlan.reason);
      if (agyPlan.available) {
        const credTarget = "/workspace/scratch/.autopilot-home/.gemini/antigravity-cli/antigravity-oauth-token";
        const permTarget = "/workspace/scratch/.autopilot-home/.gemini/antigravity-cli/settings.json";
        const credMounts = findMountFlag(agyPlan.envelope.args, credTarget);
        const permMounts = findMountFlag(agyPlan.envelope.args, permTarget);
        const repoMounts = findMountFlag(agyPlan.envelope.args, "/workspace/repository");
        check("antigravity launch plan binds antigravity-oauth-token with --bind",
          credMounts.length === 1 && credMounts[0].flag === "--bind",
          JSON.stringify(credMounts));
        check("antigravity launch plan binds settings.json with --ro-bind",
          permMounts.length === 1 && permMounts[0].flag === "--ro-bind",
          JSON.stringify(permMounts));
        check("antigravity launch plan keeps repository --ro-bind",
          repoMounts.length === 1 && repoMounts[0].flag === "--ro-bind",
          JSON.stringify(repoMounts));
      }
    }
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    fs.rmSync(tmpRoot, {recursive: true, force: true});
  }
}

// ==========================================================================
// 3. copyWrapUpSessionStore skips credential files across adapters
// ==========================================================================
{
  const tmpWrap = fs.mkdtempSync(path.join(os.tmpdir(), "ap-c21-wrapup-"));
  try {
    const cases = [
      {adapterId: "claude", skip: ".credentials.json", keep: "session-1.jsonl"},
      {adapterId: "codex", skip: "auth.json", keep: "rollout-1.jsonl"},
      {adapterId: "opencode", skip: "auth.json", keep: "opencode.db"},
      {adapterId: "antigravity", skip: "antigravity-oauth-token", keep: "session.json"}
    ];
    for (const tc of cases) {
      const fromDir = path.join(tmpWrap, `${tc.adapterId}-from`);
      const toDir = path.join(tmpWrap, `${tc.adapterId}-to`);
      fs.mkdirSync(fromDir, {recursive: true});
      fs.writeFileSync(path.join(fromDir, tc.skip), "stale-token-data");
      fs.writeFileSync(path.join(fromDir, tc.keep), "session-data");
      const ok = copyWrapUpSessionStore({fromDir, toDir, adapterId: tc.adapterId});
      check(`copyWrapUpSessionStore(${tc.adapterId}) copies session file and skips ${tc.skip}`,
        ok === true
        && fs.existsSync(path.join(toDir, tc.keep))
        && fs.readFileSync(path.join(toDir, tc.keep), "utf8") === "session-data"
        && !fs.existsSync(path.join(toDir, tc.skip)));
    }
  } finally {
    fs.rmSync(tmpWrap, {recursive: true, force: true});
  }
}

if (failures > 0) {
  console.error(`test-backlog-c21-credential-mounts: ${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("test-backlog-c21-credential-mounts: ALL CHECKS PASSED");
