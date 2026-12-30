#!/usr/bin/env node
// Backlog #5 (open item 5): Claude Code's own scheduler lock
// (.claude/scheduled_tasks.lock) written by the operator's session during a
// read-only relay must not trigger read_only_violation, while every other
// write under .claude/ stays a violation.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {withoutOuterGitGuard} from "./test-fixtures/workflow-order-harness.mjs";
import {
  gitSnapshot,
  touchedFilesBetween,
  formatRelayPolicyViolation,
  isIgnoredOperatorRuntimePath,
} from "./relay-guards.mjs";
import {makeRelayResult} from "./autopilot.mjs";

let passed = 0;
let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
    passed += 1;
  } catch (err) {
    failures += 1;
    console.error(`FAIL ${name} :: ${err?.stack || err}`);
  }
}

function git(cwd, args, env = withoutOuterGitGuard(process.env)) {
  const r = spawnSync("git", args, {cwd, encoding: "utf8", env, shell: false, stdio: "pipe"});
  if (r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout || "").trim()}`);
  }
  return r;
}

function writeRel(repo, rel, content) {
  const full = path.join(repo, rel);
  fs.mkdirSync(path.dirname(full), {recursive: true});
  fs.writeFileSync(full, content);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-backlog5-lock-"));
const guardLog = path.join(tmpDir, "blocked.log");

function makeRelayArgs({repo, before, after, roleName = "code_reviewer", adapter = "claude", events = null}) {
  const defaultEvents = [
    {type: "system", subtype: "init", session_id: "sess-item5"},
    {
      type: "assistant",
      message: {
        content: [
          // Non-allowlisted shell command (e.g. running tests) forces strict
          // attribution so any non-ignored touched file becomes a violation.
          {type: "tool_use", name: "Bash", input: {command: "npm test"}},
        ],
      },
    },
    {type: "result", subtype: "success", is_error: false, result: "DECISION=PASS"},
  ];
  return {
    roleName,
    role: {adapter, model: "claude-opus-4-6"},
    a: {binary: adapter, read_only: [], write: []},
    p: {status: 0, stdout: "", stderr: "", error: null, timedOut: false},
    args: [],
    invocationVerification: {ok: true},
    output: "DECISION=PASS",
    sessionId: "sess-item5",
    before,
    after,
    guard: {logFile: guardLog, guardDir: tmpDir},
    started: "2026-12-25T13:33:00.000Z",
    finished: "2026-12-25T13:34:00.000Z",
    reviewContract: {
      contract: {status: "valid", error: null},
      verdict: {status: "available", decision: "PASS", findings: []},
      failure: null,
    },
    cwd: repo,
    readOnly: true,
    observations: [],
    events: events ?? defaultEvents,
    resolvedBinary: adapter,
  };
}

try {
  // 1. Exact-path matcher check
  check("isIgnoredOperatorRuntimePath matches only exact root .claude/scheduled_tasks.lock", () => {
    assert.equal(isIgnoredOperatorRuntimePath(".claude/scheduled_tasks.lock"), true);
    assert.equal(isIgnoredOperatorRuntimePath(".claude\\scheduled_tasks.lock"), true);
    assert.equal(isIgnoredOperatorRuntimePath(".claude/settings.json"), false);
    assert.equal(isIgnoredOperatorRuntimePath(".claude/settings.local.json"), false);
    assert.equal(isIgnoredOperatorRuntimePath(".claude/other.lock"), false);
    assert.equal(isIgnoredOperatorRuntimePath(".claude/scheduled_tasks.lock.bak"), false);
    assert.equal(isIgnoredOperatorRuntimePath("apps/web/.claude/scheduled_tasks.lock"), false);
    assert.equal(isIgnoredOperatorRuntimePath(".claude/agents/a.md"), false);
    assert.equal(isIgnoredOperatorRuntimePath(".claude/commands/c.md"), false);
    assert.equal(isIgnoredOperatorRuntimePath(".claude/skills/s/SKILL.md"), false);
  });

  // 2. Real git repo with gitignored .claude/ (operator project scenario)
  const ignoredRepo = path.join(tmpDir, "repo-ignored");
  fs.mkdirSync(ignoredRepo, {recursive: true});
  git(ignoredRepo, ["init", "-q"]);
  git(ignoredRepo, ["config", "user.email", "item5@example.invalid"]);
  git(ignoredRepo, ["config", "user.name", "Item 5 Test"]);
  writeRel(ignoredRepo, ".gitignore", ".claude/\n");
  writeRel(ignoredRepo, "src/app.js", "export const x = 1;\n");
  writeRel(ignoredRepo, ".claude/settings.json", "{\"model\":\"sonnet\"}\n");
  writeRel(ignoredRepo, ".claude/scheduled_tasks.lock", "{\"sessionId\":\"s1\",\"pid\":100}\n");
  git(ignoredRepo, ["add", "-A"]);
  git(ignoredRepo, ["commit", "-q", "-m", "init"]);

  check("gitignored .claude/scheduled_tasks.lock changed during read-only relay -> no violation", () => {
    const before = gitSnapshot(ignoredRepo);
    writeRel(ignoredRepo, ".claude/scheduled_tasks.lock", "{\"sessionId\":\"s2\",\"pid\":200,\"acquiredAt\":1700000000}\n");
    const after = gitSnapshot(ignoredRepo);
    assert.equal(after.fingerprint, before.fingerprint);
    assert.deepEqual(touchedFilesBetween(before, after, ignoredRepo), []);
    const res = makeRelayResult(makeRelayArgs({repo: ignoredRepo, before, after, roleName: "verifier"}));
    assert.equal(res.readOnlyViolation, false);
    assert.equal(res.policyViolation, null);
    assert.equal(res.policy.violation, null);
    assert.deepEqual(res.touchedFiles, []);
  });

  check("gitignored .claude/settings.json changed during read-only relay -> still read_only_violation", () => {
    const before = gitSnapshot(ignoredRepo);
    writeRel(ignoredRepo, ".claude/settings.json", "{\"model\":\"opus\"}\n");
    const after = gitSnapshot(ignoredRepo);
    assert.notEqual(after.fingerprint, before.fingerprint);
    assert.deepEqual(touchedFilesBetween(before, after, ignoredRepo), [".claude/settings.json"]);
    const res = makeRelayResult(makeRelayArgs({repo: ignoredRepo, before, after, roleName: "code_reviewer"}));
    assert.equal(res.readOnlyViolation, true);
    assert.equal(res.policyViolation, "read_only_violation");
    assert.deepEqual(res.touchedFiles, [".claude/settings.json"]);
    const msg = formatRelayPolicyViolation(res.policyViolation, res.touchedFiles);
    assert.ok(msg.includes(".claude/settings.json (protected agent directory)"), msg);
  });

  check("gitignored new .claude/other.lock during read-only relay -> still read_only_violation", () => {
    const before = gitSnapshot(ignoredRepo);
    writeRel(ignoredRepo, ".claude/other.lock", "{\"pid\":999}\n");
    const after = gitSnapshot(ignoredRepo);
    assert.notEqual(after.fingerprint, before.fingerprint);
    assert.deepEqual(touchedFilesBetween(before, after, ignoredRepo), [".claude/other.lock"]);
    const res = makeRelayResult(makeRelayArgs({repo: ignoredRepo, before, after, roleName: "plan_reviewer"}));
    assert.equal(res.readOnlyViolation, true);
    assert.equal(res.policyViolation, "read_only_violation");
    assert.deepEqual(res.touchedFiles, [".claude/other.lock"]);
    const msg = formatRelayPolicyViolation(res.policyViolation, res.touchedFiles);
    assert.ok(msg.includes(".claude/other.lock (protected agent directory)"), msg);
  });

  check("other .claude/ subpaths (settings.local.json, agents/, commands/, skills/, nested) -> still read_only_violation", () => {
    for (const rel of [
      ".claude/settings.local.json",
      ".claude/agents/reviewer.md",
      ".claude/commands/custom.md",
      ".claude/skills/foo/SKILL.md",
      "packages/app/.claude/scheduled_tasks.lock",
    ]) {
      const before = gitSnapshot(ignoredRepo);
      writeRel(ignoredRepo, rel, "modified\n");
      const after = gitSnapshot(ignoredRepo);
      const res = makeRelayResult(makeRelayArgs({repo: ignoredRepo, before, after}));
      assert.equal(res.readOnlyViolation, true, rel);
      assert.equal(res.policyViolation, "read_only_violation", rel);
      assert.deepEqual(res.touchedFiles, [rel], rel);
    }
  });

  // 3. Real git repo where .claude/scheduled_tasks.lock is NOT gitignored (untracked)
  const untrackedRepo = path.join(tmpDir, "repo-untracked");
  fs.mkdirSync(untrackedRepo, {recursive: true});
  git(untrackedRepo, ["init", "-q"]);
  git(untrackedRepo, ["config", "user.email", "item5@example.invalid"]);
  git(untrackedRepo, ["config", "user.name", "Item 5 Test"]);
  writeRel(untrackedRepo, "src/app.js", "export const y = 2;\n");
  writeRel(untrackedRepo, ".claude/settings.json", "{}\n");
  git(untrackedRepo, ["add", "-A"]);
  git(untrackedRepo, ["commit", "-q", "-m", "init"]);

  check("untracked new .claude/scheduled_tasks.lock during read-only relay -> no violation", () => {
    const before = gitSnapshot(untrackedRepo);
    writeRel(untrackedRepo, ".claude/scheduled_tasks.lock", "{\"pid\":123}\n");
    const after = gitSnapshot(untrackedRepo);
    assert.equal(after.fingerprint, before.fingerprint);
    assert.deepEqual(touchedFilesBetween(before, after, untrackedRepo), []);
    const res = makeRelayResult(makeRelayArgs({repo: untrackedRepo, before, after}));
    assert.equal(res.readOnlyViolation, false);
    assert.equal(res.policyViolation, null);
  });

  check("tracked .claude/settings.json modified + .claude/scheduled_tasks.lock modified -> violation names only settings.json", () => {
    const before = gitSnapshot(untrackedRepo);
    writeRel(untrackedRepo, ".claude/scheduled_tasks.lock", "{\"pid\":456}\n");
    writeRel(untrackedRepo, ".claude/settings.json", "{\"edited\":true}\n");
    const after = gitSnapshot(untrackedRepo);
    const res = makeRelayResult(makeRelayArgs({repo: untrackedRepo, before, after}));
    assert.equal(res.readOnlyViolation, true);
    assert.equal(res.policyViolation, "read_only_violation");
    assert.deepEqual(res.touchedFiles, [".claude/settings.json"]);
  });

  // 4. Synthetic snapshot unit checks for makeRelayResult directly
  check("synthetic snapshots: .claude/scheduled_tasks.lock ignored, .claude/other.lock and .claude/settings.json violate", () => {
    const base = {
      head: "1111111111111111111111111111111111111111",
      headSymbolic: "refs/heads/main",
      refs: "1111111111111111111111111111111111111111 refs/heads/main",
      config: {"--local": "0:", "--worktree": "0:", "--global": "0:", "--system": "0:"},
      sequencer: "",
      reflogs: "",
      objects: "count: 0",
      indexState: "idx1",
      hooksDigest: "h1",
      administrativeDigest: "a1",
      status: Buffer.from(""),
      diff: Buffer.from(""),
      files: {".claude/scheduled_tasks.lock": {hash: "old", mode: 33188, type: "file"}},
      fingerprint: "fp-before",
    };

    const afterLock = {
      ...base,
      files: {".claude/scheduled_tasks.lock": {hash: "new", mode: 33188, type: "file"}},
      fingerprint: "fp-after-lock",
    };
    const resLock = makeRelayResult(makeRelayArgs({repo: tmpDir, before: base, after: afterLock, adapter: "cursor", events: []}));
    assert.equal(resLock.readOnlyViolation, false);
    assert.equal(resLock.policyViolation, null);

    for (const badPath of [".claude/settings.json", ".claude/other.lock"]) {
      const afterBad = {
        ...base,
        files: {...base.files, [badPath]: {hash: "bad", mode: 33188, type: "file"}},
        fingerprint: `fp-after-${badPath}`,
      };
      const resBad = makeRelayResult(makeRelayArgs({repo: tmpDir, before: base, after: afterBad, adapter: "cursor", events: []}));
      assert.equal(resBad.readOnlyViolation, true, badPath);
      assert.equal(resBad.policyViolation, "read_only_violation", badPath);
      assert.deepEqual(resBad.touchedFiles, [badPath], badPath);
    }
  });
} finally {
  fs.rmSync(tmpDir, {recursive: true, force: true});
}

if (failures > 0) {
  console.error(`${failures} check(s) failed.`);
  process.exit(1);
}
console.log(`backlog-5 scheduled_tasks.lock tests passed (${passed}/${passed})`);
