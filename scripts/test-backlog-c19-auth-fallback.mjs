import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawn, spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {decideRoleFallback, stampStickyFallback, resolveEffectiveRoleModel, retryAuthFallbackAtRoleStart} from "./role-fallback.mjs";
import {applyPendingFallbackReset, readResetRequests, enqueueResetRequest} from "./reset-request-queue.mjs";
import {writeOwnerPid} from "./owner-pid.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ap-c19-"));
const role = {adapter:"antigravity", model:"gemini-4-hydrogen-medium", fallbacks:[{adapter:"opencode", model:"beam-free"}]};
const timestamp = new Date().toISOString();
const select = (failureClass) => {
  const decision = decideRoleFallback({role:"implementer", roleConfig:role, failureClass});
  assert.equal(decision.action, "switch");
  return stampStickyFallback(decision.next, role, timestamp, failureClass === "AUTH_REQUIRED" ? failureClass : null);
};
try {
  // The policy re-probes every independent start, including after login changes.
  const authFile = path.join(root, "antigravity-oauth-token");
  fs.writeFileSync(authFile, "old token");
  const state = {activeRoleModels:{implementer:select("AUTH_REQUIRED")}, triedFreeModels:{implementer:["primary"]}};
  assert.equal(retryAuthFallbackAtRoleStart(state, "implementer", {fallbackDepth:1}), false);
  assert.equal(resolveEffectiveRoleModel(role, state.activeRoleModels.implementer).model, "beam-free");
  fs.writeFileSync(authFile, "new token");
  assert.equal(retryAuthFallbackAtRoleStart(state, "implementer"), true);
  assert.equal(resolveEffectiveRoleModel(role, state.activeRoleModels.implementer).model, role.model);
  assert.equal(state.triedFreeModels.implementer, undefined);
  // A repeated auth failure switches again and its immediate retry remains on fallback.
  state.activeRoleModels.implementer = select("AUTH_REQUIRED");
  assert.equal(retryAuthFallbackAtRoleStart(state, "implementer", {fallbackDepth:1}), false);
  assert.equal(resolveEffectiveRoleModel(role, state.activeRoleModels.implementer).model, "beam-free");
  state.activeRoleModels.implementer = select("RATE_LIMITED");
  assert.equal(retryAuthFallbackAtRoleStart(state, "implementer"), false);
  assert.equal(resolveEffectiveRoleModel(role, state.activeRoleModels.implementer).model, "beam-free");

  // Exercise the real CLI live detection and its on-disk queue, then the same
  // queue consumer the running relay calls at the role boundary.
  const dir = path.join(root, ".autopilot");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "config.json"), "{}");
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify(state));
  const cli = fileURLToPath(new URL("./autopilot.mjs", import.meta.url));
  const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "autopilot.mjs", "run", "--repo", root], {stdio:"ignore"});
  try {
    writeOwnerPid(owner.pid, root);
    const run = spawnSync(process.execPath, [cli, "reset", "--scope", "fallback:implementer", "--repo", root], {encoding:"utf8"});
    assert.equal(run.status, 0, `${run.stdout}
${run.stderr}`);
    const queue = path.join(dir, "reset-request.json");
    assert.equal(readResetRequests(queue)[0].key, "fallback:implementer");
    enqueueResetRequest(queue, {key:"fallback:planner", scope:"fallback:planner"});
    state.activeRoleModels.planner = select("RATE_LIMITED");
    state.triedFreeModels = {implementer:["one"], planner:["two"]};
    state.exhaustedModels = {a:{by:"implementer"}, b:{by:"planner"}};
    assert.equal(applyPendingFallbackReset(queue, state, "reviewer", timestamp), false);
    assert.equal(applyPendingFallbackReset(queue, state, "implementer", timestamp), true);
    assert.equal(resolveEffectiveRoleModel(role, state.activeRoleModels.implementer).model, role.model);
    assert.ok(state.activeRoleModels.planner);
    assert.deepEqual(state.triedFreeModels, {planner:["two"]});
    assert.deepEqual(state.exhaustedModels, {b:{by:"planner"}});
    assert.equal(state.lastReset.appliedLive, true);
    assert.deepEqual(readResetRequests(queue).map(x => x.key), ["fallback:planner"]);
  } finally { owner.kill(); }
  console.log("test-backlog-c19-auth-fallback: ok");
} finally { fs.rmSync(root, {recursive:true, force:true}); }
