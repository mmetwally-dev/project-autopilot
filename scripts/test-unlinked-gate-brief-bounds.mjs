#!/usr/bin/env node
// Backlog #8/#9: the implementer "Unlinked Gate Failures To Fix" appendix is bounded,
// and a CAPPED write-role run is a retryable implementation failure, never
// INTERNAL_CONTRACT_ERROR.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildUnlinkedGateFailurePromptAppendixForTests as build, recordAttemptFailureForTests as record } from "./autopilot.mjs";

let failed = 0;
const check = (name, ok, detail) => {
  if (ok) console.log(`PASS ${name}`);
  else { failed++; console.log(`FAIL ${name}${detail === undefined ? "" : " " + JSON.stringify(detail)}`); }
};
const here = path.dirname(fileURLToPath(import.meta.url));

// (a) oversized input
const files = ["tests/unit/a.test.ts", "tests/unit/b.test.ts", "tests/unit/c.test.ts"];
const gate = {
  unlinked: true,
  failedCommands: ["npm test"],
  logFile: "/tmp/gate-run.log",
  failures: files.map((file, i) => ({ file, titles: [i === 0 ? "X".repeat(300000) : `title ${i}`] })),
  gateFindings: Array.from({ length: 120 }, (_, i) => `finding ${i}: ${"y".repeat(5000)}`),
};
const big = build({ failedGate: gate });
check("a: appendix bounded", big.length <= 26000, big.length);
check("a: every failing file path kept", files.every((f) => big.includes(f)));
check("a: +N more tail present with gate log path", /\+\d+ more \(see gate log \/tmp\/gate-run\.log\)/.test(big));
check("a: huge title cut", !big.includes("X".repeat(2000)));

// (b) small input unchanged
const small = build({ failedGate: { failedCommands: ["npm test"], failures: [{ file: "t.test.ts", titles: ["a", "b"] }, { file: "u.test.ts", firstCheck: "boom" }], gateFindings: ["T1: one", "two"] }, resumeNote: "RESUME", operatorNote: "OP" });
const expected = [
  "## Unlinked Gate Failures To Fix",
  "The phase gate failed on checks that are not linked to any individual phase task.",
  "Fix ALL listed gate failures in this single run. Do NOT re-implement unrelated phase tasks.",
  "You may edit the files the failing checks need (test files or implementation files).",
  "", "Verification gate failed: npm test",
  "", "Failing test files:", "- t.test.ts — a; b", "- u.test.ts — boom",
  "", "All gate findings (fix all in this single run):", "- T1: one", "- two",
  "RESUME", "", "OP",
].join("\n");
check("b: small input byte-identical", small === expected, small);

// (c) capped implementer result
const cfg = { policy: {} };
const cappedResult = { role: "implementer", status: "capped", capped: { type: "tokens", used: 222729, limit: 180000 }, failure: null };
const r = record(cfg, { mission: "m", failureBudgets: {} }, "standalone:phase-0", [cappedResult], { ok: true }, { persist: false });
check("c: not INTERNAL_CONTRACT_ERROR", r.failure.class !== "INTERNAL_CONTRACT_ERROR", r.failure);
check("c: retryable implementation failure", r.failure.retryable === true && r.failure.domain === "implementation" && r.failure.class === "IMPLEMENTATION_REJECTED", r.failure);
check("c: budget allows first capped run", r.budget.allowed === true && r.budget.budget === "implementationFailureBudget", r.budget);
const none = record(cfg, { mission: "m", failureBudgets: {} }, "standalone:phase-0", [{ role: "implementer", status: "failed" }], { ok: true }, { persist: false });
check("c: unclassified non-capped keeps fallback", none.failure.class === "INTERNAL_CONTRACT_ERROR", none.failure);

// (d) both loops use the one shared builder
const src = fs.readFileSync(path.join(here, "autopilot.mjs"), "utf8");
const defs = src.match(/function buildUnlinkedGateFailurePromptAppendix\(/g) || [];
const calls = src.match(/=buildUnlinkedGateFailurePromptAppendix\(\{/g) || [];
const passCalls = src.match(/await runUnlinkedGateImplementerPass\(\{\s*framework:"(standalone|speckit)"/g) || [];
check("d: single builder definition", defs.length === 1, defs.length);
check("d: only runUnlinkedGateImplementerPass builds it", calls.length === 1, calls.length);
check("d: standalone and speckit both call the shared pass", new Set(passCalls.map((x) => x.match(/"(\w+)"/)[1])).size === 2, passCalls);

console.log(failed ? `\n${failed} FAILED` : "\nAll passed");
process.exit(failed ? 1 : 0);
