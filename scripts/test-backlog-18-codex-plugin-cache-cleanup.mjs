#!/usr/bin/env node
// Backlog #18: codex plugin cache cleanup in the scratch HOME.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupCodexPluginCache, copyWrapUpSessionStore, wrapUpSessionStoreSubpath } from "./per-task-budget.mjs";

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "autopilot.mjs"), "utf8");
let failures = 0;
const check = (n, c, d) => { if (c) console.log(`PASS ${n}`); else { failures++; console.error(`FAIL ${n}${d !== undefined ? ` :: ${JSON.stringify(d)}` : ""}`); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ap18-"));
function layout(name) {
  const scratch = path.join(tmp, name, "scratch");
  const codex = path.join(scratch, ".autopilot-home", ".codex");
  fs.mkdirSync(path.join(codex, "plugins", "cache", "p"), { recursive: true });
  fs.writeFileSync(path.join(codex, "plugins", "cache", "p", "f.bin"), "x");
  fs.mkdirSync(path.join(codex, "sessions", "2026"), { recursive: true });
  fs.writeFileSync(path.join(codex, "sessions", "2026", "rollout-1.jsonl"), "{}");
  return { scratch, codex };
}
const warnings = [];
const warn = (m) => warnings.push(m);

{
  const { scratch, codex } = layout("normal");
  const r = cleanupCodexPluginCache({ scratchDir: scratch, adapterId: "codex", warn });
  check("normal codex run: cache removed", r.status === "removed" && !fs.existsSync(path.join(codex, "plugins", "cache")));
  check("normal codex run: sessions kept", fs.existsSync(path.join(codex, "sessions", "2026", "rollout-1.jsonl")));
  check("normal codex run: no warning", warnings.length === 0);
  check("second call is a no-op", cleanupCodexPluginCache({ scratchDir: scratch, adapterId: "codex", warn }).status === "absent");
}
{
  const { scratch, codex } = layout("capped");
  const wrapScratch = path.join(tmp, "capped-wrap", "scratch");
  const wrapCodex = path.join(wrapScratch, ".autopilot-home", ".codex");
  const sub = wrapUpSessionStoreSubpath("codex");
  check("copy ok", copyWrapUpSessionStore({ fromDir: codex, toDir: path.join(wrapScratch, ".autopilot-home", sub), adapterId: "codex" }));
  check("wrap-up resume finds its session", fs.existsSync(path.join(wrapCodex, "sessions", "2026", "rollout-1.jsonl")));
  cleanupCodexPluginCache({ scratchDir: wrapScratch, adapterId: "codex", warn });
  cleanupCodexPluginCache({ scratchDir: scratch, adapterId: "codex", warn });
  check("capped: both caches gone, sessions kept",
    !fs.existsSync(path.join(codex, "plugins", "cache")) && !fs.existsSync(path.join(wrapCodex, "plugins", "cache")) &&
    fs.existsSync(path.join(codex, "sessions")) && fs.existsSync(path.join(wrapCodex, "sessions")));
  const iWrap = src.indexOf("result.wrapUp=await runWrapUp()");
  const iClean = src.indexOf("cleanupCodexPluginCache({scratchDir:effectiveScratchDir");
  check("hook runs after the awaited wrap-up and before workspace cleanup",
    iWrap > 0 && iClean > iWrap && iClean < src.indexOf("  cleanupDisposableWorkspace();\n  if(workspaceCleanupError)"));
}
{
  const { scratch } = layout("symlink");
  const outside = path.join(tmp, "outside-cache");
  fs.mkdirSync(path.join(outside, "keep"), { recursive: true });
  const plugins = path.join(scratch, ".autopilot-home", ".codex", "plugins");
  fs.rmSync(path.join(plugins, "cache"), { recursive: true });
  fs.symlinkSync(outside, path.join(plugins, "cache"));
  warnings.length = 0;
  const r = cleanupCodexPluginCache({ scratchDir: scratch, adapterId: "codex", warn });
  check("symlink: nothing deleted", r.status === "failed" && fs.existsSync(path.join(outside, "keep")));
  check("symlink: one warning", warnings.length === 1, warnings);
  const { scratch: s2 } = layout("symlink2");
  const out2 = path.join(tmp, "out2"); fs.mkdirSync(path.join(out2, "cache", "x"), { recursive: true });
  const pl = path.join(s2, ".autopilot-home", ".codex", "plugins");
  fs.rmSync(pl, { recursive: true }); fs.symlinkSync(out2, pl);
  warnings.length = 0;
  cleanupCodexPluginCache({ scratchDir: s2, adapterId: "codex", warn });
  check("symlinked parent: nothing deleted + warning", fs.existsSync(path.join(out2, "cache", "x")) && warnings.length === 1);
}
{
  const { scratch, codex } = layout("claude");
  const r = cleanupCodexPluginCache({ scratchDir: scratch, adapterId: "claude", warn });
  check("non-codex adapter untouched", r.status === "skipped" && fs.existsSync(path.join(codex, "plugins", "cache", "p", "f.bin")));
}
{
  let threw = false;
  try { cleanupCodexPluginCache({ scratchDir: path.join(tmp, "nope"), adapterId: "codex", warn: () => { throw new Error("x"); } }); } catch { threw = true; }
  check("never throws", !threw);
}
fs.rmSync(tmp, { recursive: true, force: true });
if (failures) { console.error(`${failures} failure(s)`); process.exit(1); }
console.log("All backlog #18 checks passed");
