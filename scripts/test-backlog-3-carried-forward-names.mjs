import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildReportModel, renderImplementationStage } from "./watch-report.mjs";
import { buildImplementerRerunReason, mapFindingsToTasks } from "./finding-task-locality.mjs";
import { prepareFixFindingBatch } from "./finding-batches.mjs";

const ids = ["standalone:P2:T0:aaaa", "standalone:P2:T1:bbbb", "standalone:P2:T2:cccc", "standalone:P2:T3:dddd", "standalone:P2:T4:eeee"];
const paths = ["db/a.sql", "db/b.sql", "db/c.sql", "db/d.sql", "db/e.sql"];
const ownership = Object.fromEntries(ids.map((id, i) => [id, { taskId: id, files: [paths[i]] }]));
const findings = [
  "db/c.sql:6: First problem", "db/d.sql:6: Second problem",
  "db/c.sql:13: Third problem", "db/b.sql:2: Fourth problem", "db/a.sql:2: Fifth problem",
];
const structured = findings.map((text) => ({ location: text.split(":")[0], problem: text }));
const entries = mapFindingsToTasks({ findings: structured, taskIds: ids, taskOwnership: ownership });
const record = { taskIds: ids, entries, factsByTask: ownership };
const state = { phase: "implementing", step: "implement", phaseIndex: 1, taskOwnership: ownership };
state.fixFindingBatches = { phase: { total: findings.length, remainingIndexes: [0, 2, 4] } };
const batch = prepareFixFindingBatch({ state, key: "phase", findings, record, policy: { max_findings_per_fix_run: 4 } });
const reason = buildImplementerRerunReason({ taskRef: "T2.1", taskId: ids[0], findingRecord: batch.record, findings: batch.findings, findingIndexes: batch.batch.indexes });
const explicitReason = buildImplementerRerunReason({
  taskRef: "T2.1", taskId: ids[0],
  findingRecord: { entries: [{ source: "file", taskIds: [ids[0]] }] },
  findings: [{ id: "V2", problem: "Review issue" }], findingIndexes: [4],
});
assert.equal(explicitReason, "re-run T2.1: review finding V2");
const phases = [{ number: 1, name: "Earlier phase", tasks: [] }, { number: 2, name: "Migrations", tasks: ids.map((id, i) => ({ ref: `T2.${i + 1}`, text: id })) }];
const runs = [
  { id: "1-code_reviewer", role: "code_reviewer", phase: 2, attempt: 1, status: "completed", decision: "FAIL", findings, started_at: "2026-12-12T07:00:00Z" },
  { id: "2-implementer", role: "implementer", phase: 2, attempt: 2, status: "completed", taskRef: "T2.1", reason, carriedForwardTasks: ids, started_at: "2026-12-12T07:01:00Z" },
];
const report = renderImplementationStage(buildReportModel({ state, phases, runs }));
const carried = report.split("\n").find((line) => line.includes("carried forward →"));
assert.match(report, /findings → 1\. db\/c\.sql:6: First problem/);
assert.match(report, /\+3 more/);
assert.match(report, /re-run: review finding F5/);
assert.ok(carried, report);
assert.doesNotMatch(carried, /T2\.1/);
assert.match(carried, /carried forward → T2\.2, T2\.3, T2\.4 · T2\.5 \(not named by the findings\)$/);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "watch-finding-"));
try {
  fs.writeFileSync(path.join(dir, "brief.txt"), `Findings for this task:\n1. ${findings[4]}\n`);
  const oldRuns = [runs[0], { ...runs[1], dir, reason: "re-run T2.1: review finding F2" }];
  const oldReport = renderImplementationStage(buildReportModel({ state, phases, runs: oldRuns }));
  assert.match(oldReport, /re-run: review finding F5/);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log("8 passed, 0 failed");
