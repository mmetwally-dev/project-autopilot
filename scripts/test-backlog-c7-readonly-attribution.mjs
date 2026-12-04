import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import {
  attributeReadOnlyTouchedFiles,
  isShellCommandProvablyReadOnly,
  formatRelayPolicyViolation,
  formatUnattributedTouchedWarning,
} from "./relay-guards.mjs";
import { makeRelayResult } from "./autopilot.mjs";

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL: ${name} -> ${err?.stack || err}`);
    failed++;
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-backlog-c7-"));
const guardLog = path.join(tmpDir, "blocked.log");
const repoCwd = "/tmp/sample-app";

function makeSnapshots(extraAfterFiles = {}) {
  const baseFiles = {
    "specs/010-demo/tasks.md": { kind: "tracked", sha256: "aaa" },
  };
  const before = {
    head: "1111111111111111111111111111111111111111",
    headSymbolic: "refs/heads/main",
    refs: "1111111111111111111111111111111111111111 refs/heads/main",
    config: { "--local": "0:", "--worktree": "0:", "--global": "0:", "--system": "0:" },
    sequencer: "",
    reflogs: "",
    objects: "count: 0",
    indexState: "idx1",
    hooksDigest: "h1",
    administrativeDigest: "a1",
    status: Buffer.from(""),
    diff: Buffer.from(""),
    files: { ...baseFiles },
    fingerprint: "fp-before",
  };
  const after = {
    ...before,
    files: { ...baseFiles, ...extraAfterFiles },
    fingerprint: Object.keys(extraAfterFiles).length > 0 ? "fp-after" : "fp-before",
  };
  return { before, after };
}

function makeRelayArgs({ adapter, events, extraAfterFiles, reviewDecision = "FAIL" }) {
  const { before, after } = makeSnapshots(extraAfterFiles);
  return {
    roleName: "plan_reviewer",
    role: { adapter, model: "claude-opus-4-6" },
    a: { binary: adapter, read_only: [], write: [] },
    p: { status: 0, stdout: "", stderr: "", error: null, timedOut: false },
    args: [],
    invocationVerification: { ok: true },
    output: `DECISION=${reviewDecision}\n- Finding 1: missing test coverage`,
    sessionId: "sess-84",
    before,
    after,
    guard: { logFile: guardLog, guardDir: tmpDir },
    started: "2026-11-28T17:13:00.000Z",
    finished: "2026-11-28T17:19:00.000Z",
    reviewContract: {
      contract: { status: "valid", error: null },
      verdict: {
        status: "available",
        decision: reviewDecision,
        findings: reviewDecision === "FAIL" ? ["Finding 1: missing test coverage"] : [],
      },
      failure: null,
    },
    cwd: repoCwd,
    readOnly: true,
    observations: [],
    events,
    resolvedBinary: adapter,
  };
}

try {
  // (a) Claude reviewer events with NO write + untracked file appearing -> no violation, verdict kept, warning
  check("(a) claude reviewer with no write + untracked docs/TET.md -> no violation, verdict kept, warning", () => {
    const claudeReadOnlyEvents = [
      { type: "system", subtype: "init", session_id: "sess-84" },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "Read", input: { file_path: `${repoCwd}/specs/010-demo/tasks.md` } },
            { type: "tool_use", name: "Bash", input: { command: "git status && grep -n TODO specs/010-demo/tasks.md 2>/dev/null" } },
          ],
        },
      },
      { type: "result", subtype: "success", is_error: false, result: "DECISION=FAIL\n- Finding 1" },
    ];

    const attr = attributeReadOnlyTouchedFiles({
      adapter: "claude",
      events: claudeReadOnlyEvents,
      touchedFiles: ["docs/TET.md"],
      cwd: repoCwd,
    });
    assert.equal(attr.attributionAvailable, true);
    assert.deepEqual(attr.attributedFiles, []);
    assert.deepEqual(attr.unattributedFiles, ["docs/TET.md"]);

    const warning = formatUnattributedTouchedWarning(attr.unattributedFiles);
    assert.ok(warning.includes("docs/TET.md"), `warning should name path: ${warning}`);
    assert.ok(
      warning.includes("changed outside the role during the run — not attributed"),
      `warning should include standard phrase: ${warning}`
    );

    const res = makeRelayResult(makeRelayArgs({
      adapter: "claude",
      events: claudeReadOnlyEvents,
      extraAfterFiles: { "docs/TET.md": { kind: "untracked", sha256: "tet" } },
      reviewDecision: "FAIL",
    }));
    assert.equal(res.readOnlyViolation, false);
    assert.equal(res.policyViolation, null);
    assert.equal(res.policy.violation, null);
    assert.deepEqual(res.touchedFiles, []);
    assert.deepEqual(res.unattributedTouchedFiles, ["docs/TET.md"]);
    assert.deepEqual(res.policy.unattributedTouchedFiles, ["docs/TET.md"]);
    assert.equal(res.review?.decision, "FAIL");
    assert.deepEqual(res.review?.findings, ["Finding 1: missing test coverage"]);
    assert.equal(res.failure?.class, "PLANNING_REJECTED");
  });

  // (b) Claude reviewer with a Write tool_use to that path -> violation
  check("(b) claude reviewer with Write tool_use to docs/TET.md -> read_only_violation", () => {
    const claudeWriteEvents = [
      { type: "system", subtype: "init", session_id: "sess-85" },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "Write", input: { file_path: `${repoCwd}/docs/TET.md`, content: "hi" } },
          ],
        },
      },
      { type: "result", subtype: "success", is_error: false, result: "DECISION=PASS" },
    ];

    const res = makeRelayResult(makeRelayArgs({
      adapter: "claude",
      events: claudeWriteEvents,
      extraAfterFiles: { "docs/TET.md": { kind: "untracked", sha256: "tet" } },
      reviewDecision: "PASS",
    }));
    assert.equal(res.readOnlyViolation, true);
    assert.equal(res.policyViolation, "read_only_violation");
    assert.deepEqual(res.touchedFiles, ["docs/TET.md"]);
    assert.equal(res.unattributedTouchedFiles, undefined);
    assert.equal(res.failure?.class, "READ_ONLY_VIOLATION");
    assert.ok(formatRelayPolicyViolation(res.policyViolation, res.touchedFiles).includes("docs/TET.md"));
  });

  // (b2) Claude Write targeting /workspace/repository/... (bwrap envelope path) -> violation
  check("(b2) claude Edit via /workspace/repository envelope path -> read_only_violation", () => {
    const claudeEnvelopeEditEvents = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "Edit", input: { file_path: "/workspace/repository/src/app.js", old_string: "a", new_string: "b" } },
          ],
        },
      },
    ];
    const attr = attributeReadOnlyTouchedFiles({
      adapter: "claude",
      events: claudeEnvelopeEditEvents,
      touchedFiles: ["src/app.js", "docs/TET.md"],
      cwd: repoCwd,
    });
    assert.equal(attr.attributionAvailable, true);
    assert.deepEqual(attr.attributedFiles, ["src/app.js"]);
    assert.deepEqual(attr.unattributedFiles, ["docs/TET.md"]);
  });

  // (c) Codex file_change on a repo path -> violation
  check("(c) codex file_change on a repo path -> read_only_violation", () => {
    const codexWriteEvents = [
      { type: "thread.started", thread_id: "thr-1" },
      {
        type: "item.completed",
        item: {
          type: "file_change",
          status: "completed",
          changes: [{ path: "src/index.mjs", kind: "update" }],
        },
      },
      { type: "turn.completed" },
    ];
    const res = makeRelayResult(makeRelayArgs({
      adapter: "codex",
      events: codexWriteEvents,
      extraAfterFiles: { "src/index.mjs": { kind: "tracked", sha256: "bbb" } },
      reviewDecision: "PASS",
    }));
    assert.equal(res.readOnlyViolation, true);
    assert.equal(res.policyViolation, "read_only_violation");
    assert.deepEqual(res.touchedFiles, ["src/index.mjs"]);
    assert.equal(res.failure?.class, "READ_ONLY_VIOLATION");
  });

  // (d) Shell `sed -i` / `> path` / `tee` / `mv` / `cp` / `rm` naming the path -> violation
  check("(d1) shell sed -i naming the path -> read_only_violation", () => {
    const events = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "Bash", input: { command: "sed -i 's/foo/bar/' src/app.js" } },
          ],
        },
      },
    ];
    const res = makeRelayResult(makeRelayArgs({
      adapter: "claude",
      events,
      extraAfterFiles: { "src/app.js": { kind: "tracked", sha256: "ccc" } },
      reviewDecision: "PASS",
    }));
    assert.equal(res.readOnlyViolation, true);
    assert.equal(res.policyViolation, "read_only_violation");
    assert.deepEqual(res.touchedFiles, ["src/app.js"]);
  });

  check("(d2) shell redirect `> path` (including codex bash -lc wrapper) -> read_only_violation", () => {
    const events = [
      {
        type: "item.completed",
        item: {
          type: "command_execution",
          command: "/bin/bash -lc 'echo hello > docs/TET.md'",
          status: "completed",
          exit_code: 0,
        },
      },
    ];
    const res = makeRelayResult(makeRelayArgs({
      adapter: "codex",
      events,
      extraAfterFiles: { "docs/TET.md": { kind: "untracked", sha256: "ddd" } },
      reviewDecision: "PASS",
    }));
    assert.equal(res.readOnlyViolation, true);
    assert.equal(res.policyViolation, "read_only_violation");
    assert.deepEqual(res.touchedFiles, ["docs/TET.md"]);
  });

  check("(d3) shell read-only command with 2>/dev/null does NOT attribute docs/TET.md", () => {
    const events = [
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", name: "Bash", input: { command: "cat docs/TET.md 2>/dev/null | head -n 5" } },
          ],
        },
      },
    ];
    const attr = attributeReadOnlyTouchedFiles({
      adapter: "claude",
      events,
      touchedFiles: ["docs/TET.md"],
      cwd: repoCwd,
    });
    assert.equal(attr.attributionAvailable, true);
    assert.deepEqual(attr.attributedFiles, []);
    assert.deepEqual(attr.unattributedFiles, ["docs/TET.md"]);
  });

  check("(d4) opencode edit and agy write_to_file events -> attributed violation", () => {
    const ocEvents = [
      { type: "tool_use", part: { type: "tool", tool: "edit", state: { status: "completed", input: { filePath: "src/oc.mjs" } } } },
    ];
    const ocAttr = attributeReadOnlyTouchedFiles({
      adapter: "opencode",
      events: ocEvents,
      touchedFiles: ["src/oc.mjs", "docs/TET.md"],
      cwd: repoCwd,
    });
    assert.deepEqual(ocAttr.attributedFiles, ["src/oc.mjs"]);
    assert.deepEqual(ocAttr.unattributedFiles, ["docs/TET.md"]);

    const agyEvents = [
      { step_update: { step_type: "tool", tool_name: "write_to_file", tool_info: { parameters: { TargetFile: `${repoCwd}/src/agy.mjs` } } } },
    ];
    const agyAttr = attributeReadOnlyTouchedFiles({
      adapter: "antigravity",
      events: agyEvents,
      touchedFiles: ["src/agy.mjs", "docs/TET.md"],
      cwd: repoCwd,
    });
    assert.deepEqual(agyAttr.attributedFiles, ["src/agy.mjs"]);
    assert.deepEqual(agyAttr.unattributedFiles, ["docs/TET.md"]);
  });

  // (e) Adapter without parseable events -> strict (violation) as today
  check("(e1) driverless adapter (cursor) -> strict read_only_violation", () => {
    const res = makeRelayResult(makeRelayArgs({
      adapter: "cursor",
      events: [],
      extraAfterFiles: { "docs/TET.md": { kind: "untracked", sha256: "eee" } },
      reviewDecision: "FAIL",
    }));
    assert.equal(res.readOnlyViolation, true);
    assert.equal(res.policyViolation, "read_only_violation");
    assert.deepEqual(res.touchedFiles, ["docs/TET.md"]);
    assert.equal(res.unattributedTouchedFiles, undefined);
  });

  check("(e2) structured adapter with only unparsed_stdout/stderr -> strict read_only_violation", () => {
    const unparsedOnly = [
      { type: "unparsed_stdout", text: "DECISION=FAIL" },
      { type: "stderr", text: "some warning" },
    ];
    const res = makeRelayResult(makeRelayArgs({
      adapter: "claude",
      events: unparsedOnly,
      extraAfterFiles: { "docs/TET.md": { kind: "untracked", sha256: "fff" } },
      reviewDecision: "FAIL",
    }));
    assert.equal(res.readOnlyViolation, true);
    assert.equal(res.policyViolation, "read_only_violation");
    assert.deepEqual(res.touchedFiles, ["docs/TET.md"]);
    assert.equal(res.unattributedTouchedFiles, undefined);
  });
  // (f) Fail-closed shell allowlist cases: non-provably-read-only shell commands
  // attribute ALL touched paths even when the command never names the touched path.
  function claudeBashEvents(commands) {
    return [
      { type: "system", subtype: "init", session_id: "sess-shell" },
      {
        type: "assistant",
        message: {
          content: commands.map((command) => ({ type: "tool_use", name: "Bash", input: { command } })),
        },
      },
      { type: "result", subtype: "success", is_error: false, result: "DECISION=PASS" },
    ];
  }

  const strictShellCases = [
    ["npx prettier --write .", "npx prettier --write ."],
    ["git apply p.patch", "git apply p.patch"],
    ["python x.py", "python x.py"],
    ["sed -i 's/a/b/' $(grep -l foo .)", "sed -i 's/a/b/' $(grep -l foo .)"],
    ["grep -rn foo . > out.txt", "grep -rn foo . > out.txt"],
    ["find . -name x -delete", "find . -name x -delete"],
    ["npm run fix", "npm run fix"],
    ["git checkout -- .", "git checkout -- ."],
    ["node tool.mjs", "node tool.mjs"],
    ["make", "make"],
    ["xargs sed -i 's/a/b/'", "grep -l foo . | xargs sed -i 's/a/b/'"],
    ["sed w command", "sed -n '1,5w out.txt' src/a.js"],
    ["awk print redirect", "awk '{print $1 > \"out.txt\"}' src/a.js"],
    ["awk system()", "awk 'BEGIN { system(\"touch x\") }'"],
    ["tee to file", "cat a | tee out.txt"],
    ["unsafe command substitution", "echo \"$(python x.py)\""],
  ];

  for (const [label, cmd] of strictShellCases) {
    check(`(f) strict (attributed): ${label}`, () => {
      assert.equal(isShellCommandProvablyReadOnly(cmd), false, `expected unsafe: ${cmd}`);
      const res = makeRelayResult(makeRelayArgs({
        adapter: "claude",
        events: claudeBashEvents([cmd]),
        extraAfterFiles: { "src/unrelated.js": { kind: "tracked", sha256: "mut" } },
        reviewDecision: "PASS",
      }));
      assert.equal(res.readOnlyViolation, true);
      assert.equal(res.policyViolation, "read_only_violation");
      assert.deepEqual(res.touchedFiles, ["src/unrelated.js"]);
      assert.equal(res.unattributedTouchedFiles, undefined);
      assert.equal(res.failure?.class, "READ_ONLY_VIOLATION");
    });
  }

  const readOnlyShellCases = [
    ["cat a | grep b > /dev/null", ["cat a | grep b > /dev/null"]],
    ["git log -1 + rg foo", ["git log -1", "rg foo"]],
    ["cd + git diff + sed read-only + awk read-only", ["cd src && git diff HEAD | sed -n '1,20p' | awk '{if ($1 > 1) print $2}' 2>&1"]],
    ["subshell with read-only commands", ["(cd src && git rev-parse HEAD && find . -name '*.mjs' | wc -l)"]],
  ];

  for (const [label, cmds] of readOnlyShellCases) {
    check(`(g) read-only (unattributed): ${label}`, () => {
      for (const cmd of cmds) {
        assert.equal(isShellCommandProvablyReadOnly(cmd), true, `expected read-only: ${cmd}`);
      }
      const res = makeRelayResult(makeRelayArgs({
        adapter: "claude",
        events: claudeBashEvents(cmds),
        extraAfterFiles: { "docs/TET.md": { kind: "untracked", sha256: "tet" } },
        reviewDecision: "FAIL",
      }));
      assert.equal(res.readOnlyViolation, false);
      assert.equal(res.policyViolation, null);
      assert.deepEqual(res.touchedFiles, []);
      assert.deepEqual(res.unattributedTouchedFiles, ["docs/TET.md"]);
      assert.equal(res.review?.decision, "FAIL");
    });
  }

  check("(g2) codex /bin/bash -lc with read-only body -> unattributed", () => {
    const events = [
      {
        type: "item.completed",
        item: {
          type: "command_execution",
          command: "/bin/bash -lc 'git log -1 && rg foo > /dev/null'",
          status: "completed",
          exit_code: 0,
        },
      },
    ];
    const attr = attributeReadOnlyTouchedFiles({
      adapter: "codex",
      events,
      touchedFiles: ["docs/TET.md"],
      cwd: repoCwd,
    });
    assert.equal(attr.attributionAvailable, true);
    assert.deepEqual(attr.attributedFiles, []);
    assert.deepEqual(attr.unattributedFiles, ["docs/TET.md"]);
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
