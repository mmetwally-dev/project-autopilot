// Backlog #3 (j) wiring driver: runs gatesSkippingDocsOnly() once in <repo>
// with the options in argv[3] (JSON) and prints `RESULT <json>`.
import fs from "node:fs";
import path from "node:path";
import { greenFingerprint } from "../gate-docs-only.mjs";
import { pathToFileURL } from "node:url";

const repo = process.argv[2];
const opts = JSON.parse(process.argv[3] || "{}");
process.argv.push("--repo", repo);
const { gatesSkippingDocsOnly } = await import(pathToFileURL(path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "autopilot.mjs")).href);
const cfg = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "config.json"), "utf8"));
const st = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
const chunks = (opts.chunks || ["src/g01.ts"]).map((p) => ({ path: p, text: "+x" }));
const phaseTasks = opts.phaseTasks || [];
const checkpoint = opts.checkpoint || {};
if (opts.greenFromChunks) checkpoint.greenFullSuite = { fingerprint: greenFingerprint(chunks, phaseTasks), ref: "r@now" };
const g = await gatesSkippingDocsOnly(cfg, st, checkpoint, phaseTasks, () => chunks, {
  ...(opts.forceFull ? { forceFull: true } : {}),
  ...(opts.noRelatedKey ? {} : { relatedGatePhaseKey: opts.phaseKey }),
  ...(opts.resumeKey ? { resumeKey: opts.resumeKey } : {}),
});
console.log("RESULT " + JSON.stringify({ ok: g.ok, fullReason: g.fullReason ?? null, relatedGate: g.relatedGate ?? null, label: g.label ?? null, docsOnlySkip: g.docsOnlySkip === true, commands: g.commands }));
process.exit(0);
