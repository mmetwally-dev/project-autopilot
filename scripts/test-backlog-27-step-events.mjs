#!/usr/bin/env node
// Backlog #27: step watch events + scripts/step-times.mjs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { emitStep, stepTimer, timedStepSync, timedStepAsync } from "./step-events.mjs";
import { analyze, render } from "./step-times.mjs";

const assert = (c, m) => { if (!c) throw new Error(m); };
const root = fs.mkdtempSync(path.join(os.tmpdir(), "b27-"));
const dir = path.join(root, "m");
fs.mkdirSync(path.join(dir, "runs", "01-implementer-a"), { recursive: true });
const t0 = Date.parse("2026-12-25T10:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
fs.writeFileSync(path.join(dir, "runs", "01-implementer-a", "status.json"), JSON.stringify({ role: "implementer", started_at: iso(t0), updated_at: iso(t0 + 60000) }));
const ev = [
  { type: "step", step: "snapshot_after", phase: 1, at: iso(t0 + 62000), durationMs: 2000 },        // covers 60-62
  { type: "step", step: "app_server_start", phase: 1, at: iso(t0 + 100000), durationMs: 30000 },  // 70-100, gap 62->70 = 8s
  { type: "step", step: "app_server_start", phase: 1, at: iso(t0 + 140000), durationMs: 10000 },  // 130-140, gap 100->130 = 30s
  { type: "gate_start", phase: 1, at: iso(t0 + 141000) },
  { type: "gate_result", phase: 1, at: iso(t0 + 200000), durationMs: 59000 },
];
fs.writeFileSync(path.join(dir, "watch-events.jsonl"), ev.map((e) => JSON.stringify(e)).join("\n") + "\n");

// 1. sums
const r = analyze(dir);
const a = r.steps.get("app_server_start");
assert(a.count === 2 && a.totalMs === 40000, "app_server_start sum " + JSON.stringify(a));
assert(r.steps.get("snapshot_after").count === 1, "snapshot_after count");
// 2. uncovered gaps
assert(r.gaps.length === 2, "gaps " + JSON.stringify(r.gaps));
assert(r.gaps[0].ms === 8000 && r.gaps[1].ms === 30000, "gap sizes " + JSON.stringify(r.gaps));
assert(r.gaps[1].from === "step:app_server_start" && r.gaps[1].to === "step:app_server_start", "gap labels");
const text = render(r);
assert(/app_server_start\s+2\s+/.test(text) && /Uncovered gaps: 2/.test(text), "render:\n" + text);
console.log("PASS sums + uncovered gaps");

// 3. emitters write at/durationMs and never throw
const live = path.join(root, "live");
assert(emitStep(live, "brief", 3, { durationMs: 12.4, mode: "x" }) === true, "emit ok");
const e = JSON.parse(fs.readFileSync(path.join(live, "watch-events.jsonl"), "utf8").trim());
assert(e.type === "step" && e.step === "brief" && e.phase === 3 && e.durationMs === 12 && e.at && e.mode === "x", JSON.stringify(e));
const end = stepTimer(live, "t", 1); end(); end();
assert(fs.readFileSync(path.join(live, "watch-events.jsonl"), "utf8").trim().split("\n").length === 2, "timer emits once");
assert(timedStepSync(live, "s", 1, () => 7) === 7 && (await timedStepAsync(live, "a", 1, async () => 8)) === 8, "wrapped return values");
console.log("PASS emit shape");

// 4. a write failure never throws and never alters the step's outcome
const boom = () => { throw new Error("disk full"); };
assert(emitStep(live, "x", 1, {}, boom) === false, "swallowed");
assert(timedStepSync(live, "x", 1, () => 5, boom) === 5, "sync value kept on write failure");
assert((await timedStepAsync(live, "x", 1, async () => 6, boom)) === 6, "async value kept");
let threw = false; try { timedStepSync(live, "x", 1, () => { throw new Error("step err"); }, boom); } catch (er) { threw = er.message === "step err"; }
assert(threw, "step error propagates, not the write error");
assert(emitStep(null, "x", 1) === false, "no mission dir is a no-op");
console.log("PASS write failure is harmless");
fs.rmSync(root, { recursive: true, force: true });
