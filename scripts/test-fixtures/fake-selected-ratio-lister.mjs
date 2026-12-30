// Test double for scripts/selected-ratio-lister.mjs (backlog #3 (j)): selected
// through AUTOPILOT_TEST_SELECTED_RATIO_LISTER. Logs every call to
// <repo>/.autopilot/lister-log.jsonl and answers from
// <repo>/.autopilot/fake-ratio.json: {ratios:[{selected,total},...], mode}.
// Call N answers ratios[min(N, len-1)]. Modes: ok (default), crash, invalid,
// oom (SIGKILL itself), hang (leaves a grandchild and never exits), zero.
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";

const spec = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
const dir = path.join(spec.repo, ".autopilot");
fs.mkdirSync(dir, { recursive: true });
const logFile = path.join(dir, "lister-log.jsonl");
const prior = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).length : 0;
fs.appendFileSync(logFile, JSON.stringify({ files: spec.files, exclude: spec.exclude, config: spec.config }) + "\n");
let cfg = { ratios: [{ selected: 1, total: 100 }], mode: "ok" };
try { cfg = { ...cfg, ...JSON.parse(fs.readFileSync(path.join(dir, "fake-ratio.json"), "utf8")) }; } catch { /* defaults */ }
const r = cfg.ratios[Math.min(prior, cfg.ratios.length - 1)];
if (cfg.mode === "crash") process.exit(3);
if (cfg.mode === "invalid") { console.log("AUTOPILOT_SELECTED_RATIO={not json"); process.exit(0); }
if (cfg.mode === "oom") process.kill(process.pid, "SIGKILL");
if (cfg.mode === "hang") {
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  fs.writeFileSync(path.join(dir, "grandchild.pid"), String(child.pid));
  setInterval(() => {}, 1000);
} else {
  const out = cfg.mode === "zero" ? { selected: 0, total: 0 } : r;
  console.log(`AUTOPILOT_SELECTED_RATIO=${JSON.stringify(out)}`);
  process.exit(0);
}
