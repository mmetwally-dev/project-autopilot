import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prepareVerifierDatabase, cleanupVerifierDatabase, sweepLegacyVerifierDbLogs } from "./verifier-db-prepare.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "ap-verifier-logs-"));
try {
  const missions = path.join(root, ".autopilot", "missions");
  const one = path.join(missions, "001-one");
  const two = path.join(missions, "002-two");
  const external = path.join(root, "external");
  for (const dir of [one, two, external]) fs.mkdirSync(dir, { recursive: true });
  const cfg = { prepare_command: "echo prepared", cleanup_command: "echo cleaned" };
  const messages = [];
  const prepare = await prepareVerifierDatabase({ appCfg: cfg, repo: root, logDir: one, log: m => messages.push(m) });
  const cleanup = await cleanupVerifierDatabase({ appCfg: cfg, repo: root, logDir: one, log: m => messages.push(m) });
  assert.equal(prepare.state, "prepared");
  assert.equal(cleanup.ok, true);
  for (const result of [prepare, cleanup]) {
    assert.equal(path.dirname(result.logFile), path.join(one, "logs", "verifier-db"));
    assert.ok(fs.existsSync(result.logFile));
    assert.ok(messages.some(m => m.includes(result.logFile)));
  }
  for (const dir of [one, two, external]) {
    for (const name of ["verifier-db-prepare-old.log", "verifier-db-cleanup-old.log", "SPEC.md", "orchestrator.log", "verifier-db-prepare-no.log.bak"]) {
      fs.writeFileSync(path.join(dir, name), `${path.basename(dir)}:${name}`);
    }
    fs.mkdirSync(path.join(dir, "runs"));
    fs.writeFileSync(path.join(dir, "runs", "verifier-db-prepare-nested.log"), "nested");
  }
  const collision = "verifier-db-prepare-collision.log";
  fs.writeFileSync(path.join(two, collision), "source");
  fs.mkdirSync(path.join(two, "logs", "verifier-db"), { recursive: true });
  fs.writeFileSync(path.join(two, "logs", "verifier-db", collision), "destination");
  fs.symlinkSync(path.join(one, "SPEC.md"), path.join(two, "verifier-db-cleanup-link.log"));
  sweepLegacyVerifierDbLogs(missions, external);
  sweepLegacyVerifierDbLogs(missions, external);
  for (const dir of [one, two, external]) {
    for (const name of ["verifier-db-prepare-old.log", "verifier-db-cleanup-old.log"]) {
      assert.equal(fs.readFileSync(path.join(dir, "logs", "verifier-db", name), "utf8"), `${path.basename(dir)}:${name}`);
      assert.equal(fs.existsSync(path.join(dir, name)), false);
    }
    for (const name of ["SPEC.md", "orchestrator.log", "verifier-db-prepare-no.log.bak"]) assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), `${path.basename(dir)}:${name}`);
    assert.equal(fs.readFileSync(path.join(dir, "runs", "verifier-db-prepare-nested.log"), "utf8"), "nested");
  }
  assert.equal(fs.readFileSync(path.join(two, collision), "utf8"), "source");
  assert.equal(fs.readFileSync(path.join(two, "logs", "verifier-db", collision), "utf8"), "destination");
  assert.ok(fs.lstatSync(path.join(two, "verifier-db-cleanup-link.log")).isSymbolicLink());
  assert.doesNotThrow(() => sweepLegacyVerifierDbLogs(path.join(root, "missing")));
  const blocked = path.join(missions, "003-blocked");
  fs.mkdirSync(blocked);
  fs.writeFileSync(path.join(blocked, "logs"), "not a directory");
  fs.writeFileSync(path.join(blocked, "verifier-db-prepare-blocked.log"), "keep");
  assert.doesNotThrow(() => sweepLegacyVerifierDbLogs(missions));
  assert.equal(fs.readFileSync(path.join(blocked, "verifier-db-prepare-blocked.log"), "utf8"), "keep");
  // The shared entry point runs before dispatching either framework's loop.
  const source = fs.readFileSync(fileURLToPath(new URL("./autopilot.mjs", import.meta.url)), "utf8");
  const entry = source.slice(source.indexOf('if(command==="implement"||command==="run"||command==="resume"||command==="full") {'));
  assert.ok(entry.indexOf("sweepLegacyVerifierDbLogs(") < entry.indexOf("return await runImplementation(c)"));
  assert.ok(entry.includes("sweepLegacyVerifierDbLogs("));
  console.log("PASS backlog #12 verifier DB log directory and migration");
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
