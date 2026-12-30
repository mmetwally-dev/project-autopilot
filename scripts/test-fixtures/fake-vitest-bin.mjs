#!/usr/bin/env node
// Fake `node_modules/.bin/vitest` for backlog #3 (j) fixtures. Logs `FULL` or
// `RELATED:<sorted files>` to .autopilot/gate-log.txt. While .autopilot/red
// exists and .autopilot/test-fixed does not, fails (FAIL tests/a.test.ts).
import fs from "node:fs";
const args = process.argv.slice(2);
fs.mkdirSync(".autopilot", { recursive: true });
let line = "FULL";
if (args[0] === "related") {
  const files = [];
  for (let i = 1; i < args.length; i++) {
    const a = args[i];
    if (a === "--exclude" || a === "--config" || a === "-c") { i += 1; continue; }
    if (a.startsWith("-")) continue;
    files.push(a);
  }
  line = `RELATED:${files.sort().join(",")}`;
}
fs.appendFileSync(".autopilot/gate-log.txt", line + "\n");
if (fs.existsSync(".autopilot/red") && !fs.existsSync(".autopilot/test-fixed")) {
  console.log([" ✓ tests/b.test.ts (2 tests) 5ms", " ❯ tests/a.test.ts (1 test | 1 failed) 7ms", "   × a fails 3ms", " FAIL  tests/a.test.ts > a fails", "AssertionError: nope", "", " Test Files  1 failed | 1 passed (2)", "      Tests  1 failed | 2 passed (3)", ""].join("\n"));
  process.exit(1);
}
console.log("Test Files  1 passed (1)");
process.exit(0);
