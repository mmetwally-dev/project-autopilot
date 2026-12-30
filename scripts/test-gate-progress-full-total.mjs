#!/usr/bin/env node
// Backlog 3(h) display: a FULL gate's progress ~total uses the latest completed FULL run.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findPreviousGateExpected } from "./run-history.mjs";

let failed = 0;
function test(name, fn) { try { fn(); console.log(`PASS ${name}`); } catch (e) { failed++; console.error(`FAIL ${name}\n${e.stack}`); } }
const log = (n) => ` Test Files  ${n} passed (${n})\n`;
function setup(files) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ap-fulltotal-"));
  const gates = path.join(repo, ".autopilot", "missions", "m", "gates");
  fs.mkdirSync(gates, { recursive: true });
  let t = 1000;
  for (const [name, text] of files) {
    const f = path.join(gates, name); fs.writeFileSync(f, text);
    fs.utimesSync(f, new Date(t * 1e3), new Date(t * 1e3)); t += 1000;
  }
  return { repo, gates };
}
const relatedEvent = (gates, name) => ({ type: "gate_result", phase: 1, relatedGate: { files: 11 }, results: [{ logFile: path.join(gates, name) }] });

test("FULL -> RELATED -> FULL: running FULL uses the earlier FULL total", () => {
  const { repo, gates } = setup([["phase-1-1.log", log(1154)], ["phase-1-2.log", log(755)], ["phase-2-3.log", " running\n"]]);
  try {
    const ev = [relatedEvent(gates, "phase-1-2.log.merged")]; // real events point at the .merged file
    assert.equal(findPreviousGateExpected(repo, "m", 2, { events: ev })?.total, 1154);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test("RELATED running gate: unaffected by the lookup (no events = last gate total)", () => {
  const { repo } = setup([["phase-1-1.log", log(1154)], ["phase-1-2.log", log(755)], ["phase-2-3.log", " running\n"]]);
  try { assert.equal(findPreviousGateExpected(repo, "m", 2)?.total, 755); } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});

test("no prior FULL: falls back to the last (related) gate total", () => {
  const { repo, gates } = setup([["phase-1-2.log", log(755)], ["phase-2-3.log", " running\n"]]);
  try {
    const ev = [relatedEvent(gates, "phase-1-2.log.merged")];
    assert.equal(findPreviousGateExpected(repo, "m", 2, { events: ev })?.total, 755);
  } finally { fs.rmSync(repo, { recursive: true, force: true }); }
});
process.exit(failed ? 1 : 0);
