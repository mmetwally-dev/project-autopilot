#!/usr/bin/env node
// Backlog #9: no tracked `scripts/**/*.mjs` or `bin/*.cjs` file may contain a
// literal control byte (< 0x20 other than tab/LF/CR) or DEL (0x7F), which
// causes grep/git/tools to treat JS sources as binary.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

const tracked = execFileSync(
  "git",
  ["ls-files", "scripts/*.mjs", "scripts/**/*.mjs", "bin/*.cjs"],
  { cwd: root, encoding: "utf8" }
).split(/\r?\n/).filter(Boolean);

assert.ok(tracked.length > 0, "expected tracked scripts/**/*.mjs or bin/*.cjs files");

const offenders = [];
for (const rel of tracked) {
  const buf = fs.readFileSync(path.join(root, rel));
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if ((b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) || b === 0x7f) {
      offenders.push(`${rel}: offset ${i} (0x${b.toString(16).padStart(2, "0")})`);
      break;
    }
  }
}

assert.deepEqual(offenders, [], `Files contain raw control/DEL bytes:\n${offenders.join("\n")}`);
console.log(`PASS: ${tracked.length} tracked scripts/**/*.mjs and bin/*.cjs files contain no raw control/DEL bytes`);
