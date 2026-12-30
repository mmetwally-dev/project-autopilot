// Backlog #8: a running PRECHECK must be visible in WATCH-REPORT.md while it
// runs (the precheck blocks the orchestrator, so the report is flushed in onStart).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const autopilot = pathToFileURL(path.join(here, "autopilot.mjs")).href;
const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "ap-precheck-vis-"));
try {
  const mission = "001-precheck-vis";
  const missionDir = path.join(tmpRepo, ".autopilot", "missions", mission);
  fs.mkdirSync(missionDir, { recursive: true });
  const child = `
    import fs from "node:fs";
    import path from "node:path";
    import { runPhasePrecheck } from ${JSON.stringify(autopilot)};
    const root = ${JSON.stringify(path.join(tmpRepo, ".autopilot", "missions"))};
    const reports = () => fs.readdirSync(root).map((d) => path.join(root, d, "WATCH-REPORT.md")).filter((f) => fs.existsSync(f));
    let during = null;
    const s = { mission: ${JSON.stringify(mission)}, missionDir: ${JSON.stringify(missionDir)}, phaseIndex: 0, phase: "implementation" };
    const cfg = { gates: { precheck_commands: ["npm run typecheck"], network_isolation: false, env_allowlist: [] } };
    runPhasePrecheck(cfg, s, { cwd: process.cwd(), env: {}, shellGuard: {}, emitWatch: true, runCommand: () => {
      during = reports().map((f) => fs.readFileSync(f, "utf8")).join("\\n");
      return { status: 0, stdout: "", stderr: "", tail: "" };
    } });
    console.log("RESULT:" + JSON.stringify({ during }));
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", child], { cwd: tmpRepo, encoding: "utf8" });
  const line = (r.stdout || "").split("\n").find((l) => l.startsWith("RESULT:"));
  assert.ok(line, `child failed: ${r.stderr}\n${r.stdout}`);
  const { during } = JSON.parse(line.slice(7));
  assert.ok(during, "WATCH-REPORT.md must exist before the precheck command finishes");
  assert.match(during, /PRECHECK/);
  assert.match(during, /RUNNING/);
  console.log("PASS: running PRECHECK is in WATCH-REPORT.md before the precheck result event exists");
} finally {
  fs.rmSync(tmpRepo, { recursive: true, force: true });
}
