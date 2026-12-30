// Backlog #4/#5: exit-0 write-role runs with no progress are never COMPLETED.
import assert from "node:assert/strict";
import {makeRelayResult} from "./autopilot.mjs";
import {classifyNoProgressWriteRun} from "./failure-contract.mjs";
import {unsupportedWriteRoleCombos, validateRoleSelection} from "./config-validation.mjs";

let passed = 0, failed = 0;
function check(name, fn) {
  try { fn(); console.log(`PASS: ${name}`); passed++; }
  catch (err) { console.error(`FAIL: ${name} -> ${err?.stack || err}`); failed++; }
}

const snap = (fingerprint, files = {}) => ({
  head: "1".repeat(40), headSymbolic: "refs/heads/main", refs: `${"1".repeat(40)} refs/heads/main`,
  config: {"--local": "0:", "--worktree": "0:", "--global": "0:", "--system": "0:"},
  sequencer: "", reflogs: "", objects: "count: 0", indexState: "idx1", hooksDigest: "h1", administrativeDigest: "a1",
  status: Buffer.from(""), diff: Buffer.from(""), files, fingerprint,
});
const ZERO = {input: 0, output: 0, cacheCreation: 0, cacheRead: 0, turns: 1, maxSingleTurnContext: 0, priceWeighted: 0};
const REAL = {input: 38428, output: 1686, cacheCreation: 0, cacheRead: 342614, turns: 10, maxSingleTurnContext: 39554, priceWeighted: 81119.4};

function relay({roleName = "implementer", adapter = "antigravity", model = "gemini-4-hydrogen-medium", output = "", usage = ZERO, stdout = "", stderr = "", changed = false, sessionNumber = null}) {
  const before = snap("fp-before");
  const after = changed ? snap("fp-after", {"src/a.js": {kind: "tracked", sha256: "x"}}) : snap("fp-before");
  return makeRelayResult({
    roleName, role: {adapter, model}, a: {binary: adapter, read_only: [], write: []},
    p: {status: 0, stdout, stderr, error: null, timedOut: false}, args: [], invocationVerification: {ok: true},
    output, sessionId: "s1", before, after, guard: {logFile: "/nonexistent/blocked.log", guardDir: "/nonexistent"},
    started: "2026-12-17T07:52:32.000Z", finished: "2026-12-17T07:52:43.000Z",
    reviewContract: {contract: {status: "not_required", error: null}, verdict: {status: "not_applicable", decision: null, findings: []}, failure: null},
    cwd: "/tmp/sample-app", readOnly: false, observations: [], events: [], usage, resolvedBinary: adapter, sessionNumber,
  });
}

const QUOTA_STDOUT = '{"event":"result","result":{"status":"ERROR","error":"Individual quota reached. Resets in 61h58m0s.","num_turns":1}}';
const CLAIM = "I updated the hand-built DDL in both restoration test files and verify passes.";

// #4
check("#4 quota-marker empty agy run (0 tokens, no tree change) -> RATE_LIMITED, not retryable", () => {
  const r = relay({stdout: QUOTA_STDOUT});
  assert.equal(r.failure?.class, "RATE_LIMITED");
  assert.equal(r.failure.retryable, false);
  assert.equal(r.treeChanged, false);
});
check("#4 captured run-120 shape (SUCCESS, empty, 0 tokens, no marker) -> retryable PROVIDER_ERROR", () => {
  const r = relay({stdout: '{"event":"result","result":{"status":"SUCCESS","response":"","num_turns":1}}'});
  assert.equal(r.failure?.class, "PROVIDER_ERROR");
  assert.equal(r.failure.retryable, true);
});
check("#4 normal successful agy run with edits stays COMPLETED, no failure", () => {
  const r = relay({output: CLAIM, usage: REAL, changed: true});
  assert.equal(r.status, "completed");
  assert.equal(r.failure, null);
});
check("#4 zero-token agy run that changed the tree is not classified", () => {
  assert.equal(relay({changed: true}).failure, null);
});
check("#4 non-antigravity empty run with zero usage is not touched by the agy rule", () => {
  assert.equal(relay({adapter: "claude", model: "claude-opus-4-6"}).failure, null);
});

// #5
check("#5 captured run-122 shape (agy+claude, claims edits, tree unchanged) -> IMPLEMENTATION_REJECTED retryable", () => {
  const r = relay({model: "claude-sonnet-5-5-medium", output: CLAIM, usage: REAL});
  assert.equal(r.failure?.class, "IMPLEMENTATION_REJECTED");
  assert.equal(r.failure.domain, "implementation");
  assert.equal(r.failure.retryable, true);
  assert.deepEqual(r.touchedFiles, []);
});
check("#5 claude implementer, tree unchanged, 'updated' message -> stays COMPLETED (rule is antigravity-only)", () => {
  const r = relay({adapter: "claude", model: "claude-opus-4-6", output: CLAIM, usage: REAL});
  assert.equal(r.status, "completed");
  assert.equal(r.failure, null);
});
check("#5 antigravity session 2 continuation with 'already updated' -> not rejected", () => {
  const r = relay({model: "claude-sonnet-5-5-medium", output: "Fixtures were already updated in session 1; verify passes.", usage: REAL, sessionNumber: 2});
  assert.equal(r.failure, null);
});
check("#5 antigravity session 1 claiming edits, no tree change -> rejected", () => {
  assert.equal(relay({output: CLAIM, usage: REAL, sessionNumber: 1}).failure?.class, "IMPLEMENTATION_REJECTED");
});
check("#5 normal implementer edit run stays COMPLETED", () => {
  const r = relay({adapter: "claude", model: "claude-opus-4-6", output: CLAIM, usage: REAL, changed: true});
  assert.equal(r.status, "completed");
  assert.equal(r.failure, null);
});
check("#5 documented no-op ('already satisfied / no changes needed') is not rejected", () => {
  for (const msg of ["No changes needed; the requirement is already satisfied.", "Nothing to change - already implemented in an earlier session."]) {
    assert.equal(relay({output: msg, usage: REAL}).failure, null, msg);
  }
});
check("#5 read-only roles are never subject to the rule", () => {
  assert.equal(classifyNoProgressWriteRun({roleName: "code_reviewer", adapter: "claude", readOnly: true, output: CLAIM, usage: REAL, treeChanged: false, touchedFiles: []}), null);
  assert.equal(classifyNoProgressWriteRun({roleName: "verifier", adapter: "claude", output: CLAIM, usage: REAL, treeChanged: false, touchedFiles: []}), null);
});

// #5(b) config validation
check("#5b implementer on antigravity with claude-* model is an unsupported combo", () => {
  const msgs = unsupportedWriteRoleCombos("implementer", {adapter: "antigravity", model: "claude-sonnet-5-5-medium"});
  assert.equal(msgs.length, 1);
  assert.match(msgs[0], /unsupported for write roles/);
});
check("#5b fallback entry is checked; gemini/other adapters/read-only roles are fine", () => {
  assert.equal(unsupportedWriteRoleCombos("implementer", {adapter: "claude", model: "claude-opus-4-6", fallbacks: [{adapter: "antigravity", model: "claude-x"}]}).length, 1);
  assert.equal(unsupportedWriteRoleCombos("implementer", {adapter: "antigravity", model: "gemini-4-hydrogen-medium"}).length, 0);
  assert.equal(unsupportedWriteRoleCombos("implementer", {adapter: "claude", model: "claude-opus-4-6"}).length, 0);
  assert.equal(unsupportedWriteRoleCombos("code_reviewer", {adapter: "antigravity", model: "claude-sonnet-5-5-medium"}).length, 0);
});
try {
  const res = await validateRoleSelection({roleName: "implementer", role: {adapter: "antigravity", model: "claude-sonnet-5-5-medium"}, adapter: undefined, agents: {}});
  assert.ok(res.errors.some((e) => /unsupported for write roles/.test(e)), JSON.stringify(res.errors));
  console.log("PASS: #5b validateRoleSelection surfaces the error"); passed++;
} catch (err) { console.error(`FAIL: #5b validateRoleSelection -> ${err?.stack || err}`); failed++; }

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
