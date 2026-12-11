#!/usr/bin/env node
// Regression test for Backlog #5: codex wrap-up resume failed live with
// "no rollout found for thread id" because runRelay() called
// deleteCodexRollout(rolloutFile) immediately after reading usage, BEFORE the
// wrap-up block copied `.autopilot-home/.codex` via copyWrapUpSessionStore().

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildRelayArgsForTests } from "./autopilot.mjs";
import {
  codexUsageFromRollout,
  deleteCodexRollout,
  findCodexRollout,
  resolveCodexHomes,
} from "./codex-rollout.mjs";
import {
  copyWrapUpSessionStore,
  wrapUpSessionStoreSubpath,
} from "./per-task-budget.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const agents = JSON.parse(fs.readFileSync(path.join(root, "adapters", "agents.json"), "utf8")).adapters;
const autopilotSrc = fs.readFileSync(path.join(root, "scripts", "autopilot.mjs"), "utf8");

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log(`PASS ${name}`);
    return true;
  }
  failures += 1;
  console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
  return false;
}

// ---------------------------------------------------------------------------
// 1. Structural ordering in runRelay(): rollout MUST NOT be deleted before
//    the wrap-up turn copies the session store.
// ---------------------------------------------------------------------------
{
  const runRelayStart = autopilotSrc.indexOf("async function runRelay(");
  const runRelayEnd = autopilotSrc.indexOf("function guardedShell(", runRelayStart);
  const body = runRelayStart >= 0 && runRelayEnd > runRelayStart
    ? autopilotSrc.slice(runRelayStart, runRelayEnd)
    : "";

  check("runRelay body extracted", body.length > 0);

  const usageReadIdx = body.indexOf("codexUsageFromRollout(rolloutFile)");
  const deferAssignIdx = body.indexOf("codexRolloutToDelete=rolloutFile;");
  const wrapUpBlockIdx = body.indexOf("result.wrapUp=await runWrapUp();");
  const postWrapCleanupIdx = body.indexOf("cleanupCodexRollout();", wrapUpBlockIdx);
  const catchIdx = body.indexOf("} catch(error){", postWrapCleanupIdx);
  const catchCleanupIdx = body.indexOf("cleanupCodexRollout();", catchIdx);
  const failClosingIdx = body.indexOf("const failClosingWorkspace=(m)=>{");
  const failClosingCleanupIdx = body.indexOf("cleanupCodexRollout();", failClosingIdx);

  check("runRelay reads rollout usage before wrap-up",
    usageReadIdx > 0 && wrapUpBlockIdx > usageReadIdx,
    { usageReadIdx, wrapUpBlockIdx });

  check("runRelay defers rollout deletion via codexRolloutToDelete instead of unlinking before wrap-up",
    deferAssignIdx > usageReadIdx && deferAssignIdx < wrapUpBlockIdx,
    { usageReadIdx, deferAssignIdx, wrapUpBlockIdx });

  const betweenUsageAndWrapUp = usageReadIdx > 0 && wrapUpBlockIdx > usageReadIdx
    ? body.slice(usageReadIdx, wrapUpBlockIdx)
    : "";
  check("runRelay does NOT call deleteCodexRollout or cleanupCodexRollout between usage read and wrap-up",
    !betweenUsageAndWrapUp.includes("deleteCodexRollout(")
      && !betweenUsageAndWrapUp.includes("cleanupCodexRollout("),
    { snippet: betweenUsageAndWrapUp.slice(0, 300) });

  check("runRelay cleans up codex rollout after wrap-up completes",
    postWrapCleanupIdx > wrapUpBlockIdx,
    { wrapUpBlockIdx, postWrapCleanupIdx });

  check("runRelay cleans up codex rollout in catch(error) backstop",
    catchIdx > postWrapCleanupIdx && catchCleanupIdx > catchIdx,
    { catchIdx, catchCleanupIdx });

  check("runRelay cleans up codex rollout in failClosingWorkspace",
    failClosingIdx > 0 && failClosingCleanupIdx > failClosingIdx && failClosingCleanupIdx < usageReadIdx,
    { failClosingIdx, failClosingCleanupIdx });
}

// ---------------------------------------------------------------------------
// 2. End-to-end filesystem lifecycle: capped run -> read usage -> copy session
//    store for wrap-up (rollout intact) -> wrap-up reads rollout -> both cleaned.
// ---------------------------------------------------------------------------
{
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ap-codex-wrapup-resume-"));
  try {
    const threadId = "01a2483a-20e0-7d62-87fa-96a1631e4d45";
    const startedAt = "2026-12-06T01:01:36.000Z";
    const subpath = wrapUpSessionStoreSubpath("codex");
    check("wrapUpSessionStoreSubpath('codex') is '.codex'", subpath === ".codex", subpath);

    const run55Scratch = path.join(tmpRoot, "55-plan_reviewer", "scratch");
    const run55Codex = path.join(run55Scratch, ".autopilot-home", subpath);
    const run55SessionDir = path.join(run55Codex, "sessions", "2026", "12", "06");
    fs.mkdirSync(run55SessionDir, { recursive: true });
    fs.mkdirSync(path.join(run55Codex, "thread-writer-locks"), { recursive: true });

    const rolloutName = `rollout-2026-12-06T01-01-44-${threadId}.jsonl`;
    const run55Rollout = path.join(run55SessionDir, rolloutName);
    const rolloutContent = [
      JSON.stringify({ type: "session_meta", payload: { id: threadId, cwd: "/workspace/repository" } }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 414025, cached_input_tokens: 360576, output_tokens: 2940 },
            last_token_usage: { input_tokens: 66360 },
            model_context_window: 828400,
          },
        },
      }),
    ].join("\n") + "\n";

    fs.writeFileSync(run55Rollout, rolloutContent);
    fs.writeFileSync(path.join(run55Codex, "state_5.sqlite"), "sqlite-placeholder");
    fs.writeFileSync(path.join(run55Codex, "auth.json"), ""); // 0-byte bwrap mountpoint
    fs.writeFileSync(path.join(run55Codex, "thread-writer-locks", `${threadId}.lock`), "");

    // Step A: Parent run reads usage from rollout (must NOT delete yet)
    const run55Homes = resolveCodexHomes({ effectiveScratchDir: run55Scratch });
    const foundParentRollout = findCodexRollout({ threadId, codexHome: run55Homes, startedAt });
    check("parent run finds rollout file in scratch/.autopilot-home/.codex",
      foundParentRollout === run55Rollout,
      { foundParentRollout, run55Rollout });

    const usage = codexUsageFromRollout(foundParentRollout);
    check("parent run reads usage from rollout (input/cacheRead/maxSingleTurnContext/contextWindow)",
      usage?.input === 53449
        && usage?.cacheRead === 360576
        && usage?.output === 2940
        && usage?.maxSingleTurnContext === 66360
        && usage?.contextWindow === 828400,
      usage);

    check("rollout file remains on disk after usage read (deferred cleanup)",
      fs.existsSync(run55Rollout));

    // Step B: Wrap-up run copies parent's session store
    const run56Scratch = path.join(tmpRoot, "56-plan_reviewer", "scratch");
    const run56Codex = path.join(run56Scratch, ".autopilot-home", subpath);
    const copied = copyWrapUpSessionStore({ fromDir: run55Codex, toDir: run56Codex, adapterId: "codex" });
    check("copyWrapUpSessionStore returns true for codex", copied === true);

    const run56Homes = resolveCodexHomes({ effectiveScratchDir: run56Scratch });
    const foundWrapUpRollout = findCodexRollout({ threadId, codexHome: run56Homes, startedAt });
    const expectedRun56Rollout = path.join(run56Codex, "sessions", "2026", "12", "06", rolloutName);
    check("wrap-up run finds copied rollout file in its own .codex/sessions/",
      foundWrapUpRollout === expectedRun56Rollout
        && fs.readFileSync(foundWrapUpRollout, "utf8") === rolloutContent,
      { foundWrapUpRollout, expectedRun56Rollout });

    check("wrap-up run copies state_5.sqlite and skips auth.json mountpoint",
      fs.existsSync(path.join(run56Codex, "state_5.sqlite"))
        && !fs.existsSync(path.join(run56Codex, "auth.json")));

    // Step C: Deferred cleanup removes both copies after wrap-up finishes
    deleteCodexRollout(foundWrapUpRollout);
    deleteCodexRollout(foundParentRollout);
    check("deferred cleanup removes both wrap-up and parent rollout files",
      !fs.existsSync(expectedRun56Rollout) && !fs.existsSync(run55Rollout));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 3. Codex wrap-up resume argv stays valid for both envelope and plain paths
// ---------------------------------------------------------------------------
{
  const codex = agents.codex;
  const role = { adapter: "codex", model: "gpt-6-sol", reasoning: "medium", resume: false };
  const state = {
    __relayRoleName: "plan_reviewer",
    sessions: {
      plan_reviewer: { sessionId: "01a2483a-20e0-7d62-87fa-96a1631e4d45", cli: "codex", model: "gpt-6-sol" },
    },
  };
  const envArgs = buildRelayArgsForTests(role, codex, true, true, state, { trustedEnvelope: true, forceResume: true });
  check("codex wrap-up (trustedEnvelope, forceResume even when role.resume=false): exec resume + bypass + sessionId",
    envArgs[0] === "exec"
      && envArgs[1] === "resume"
      && envArgs.includes("--dangerously-bypass-approvals-and-sandbox")
      && !envArgs.includes("--sandbox")
      && envArgs[envArgs.length - 1] === "01a2483a-20e0-7d62-87fa-96a1631e4d45",
    envArgs);
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log("\nAll codex wrap-up resume regression checks passed.");
