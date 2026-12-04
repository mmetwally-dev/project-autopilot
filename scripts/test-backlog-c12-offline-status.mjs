import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  makeFixtureRepo,
  makeFixtureBin,
  writeConfig,
  withoutOuterGitGuard,
  cleanup,
  skillRoot,
} from "./test-fixtures/workflow-order-harness.mjs";

import { offlineGateBriefLine } from "./offline-gate-brief.mjs";
import {
  VERIFIER_VERIFY_LINE,
  recordVerifierRound,
  consecutiveNotFixedReports,
  verifierRepeatEscalation,
} from "./escalation-model.mjs";
import {
  CODE_REVIEW_VERIFY_LINE,
  normalizePreviousStatuses,
  recordCodeReviewRound,
  evaluateRereviewPreviousStatuses,
  buildRereviewPreviousRetryPrompt,
} from "./code-review-rounds.mjs";
import {
  updateReviewOpenFindings,
  formatReviewOpenFindingsBrief,
  loadReviewOpenFindings,
} from "./review-feedback.mjs";
import {
  buildReportModel,
  renderReport,
  implementationNote,
} from "./watch-report.mjs";
import {
  recordAcceptedOfflineLimitFindings,
  reportAcceptedOfflineLimitFindings,
} from "./autopilot.mjs";

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

check("brief text instructs verifier and code_reviewer to use accepted_offline_limit", () => {
  assert.match(VERIFIER_VERIFY_LINE, /"accepted_offline_limit"/);
  assert.match(CODE_REVIEW_VERIFY_LINE, /"accepted_offline_limit"/);
  const retryPrompt = buildRereviewPreviousRetryPrompt(["lock wait check"]);
  assert.match(retryPrompt, /"accepted_offline_limit"/);
  const openBrief = formatReviewOpenFindingsBrief([{ id: "F1", text: "lock wait check" }]);
  assert.match(openBrief, /"accepted_offline_limit"/);

  const cfg = { gates: { network_isolation: true, commands: ["npm test"], offline_test_tools: "PGlite" } };
  const vrLine = offlineGateBriefLine({ roleName: "verifier", config: cfg });
  const crLine = offlineGateBriefLine({ roleName: "code_reviewer", config: cfg });
  assert.match(vrLine, /accepted_offline_limit/);
  assert.match(crLine, /accepted_offline_limit/);
});

check("normalizePreviousStatuses keeps accepted_offline_limit distinct and drops unknown", () => {
  const norm = normalizePreviousStatuses([
    { finding: "Concurrent lock wait", status: "accepted_offline_limit" },
    { finding: "Alias format", status: "accepted-offline-limit" },
    { finding: "Unknown status", status: "made_up_status" },
    { finding: "Fixed item", status: "fixed" },
  ]);
  assert.deepEqual(norm, [
    { finding: "Concurrent lock wait", status: "accepted_offline_limit" },
    { finding: "Alias format", status: "accepted_offline_limit" },
    { finding: "Fixed item", status: "fixed" },
  ]);
});

check("evaluateRereviewPreviousStatuses treats accepted_offline_limit as resolved without losing status", () => {
  const f1 = "Concurrent lock wait on PGlite";
  const f2 = "Missing null check";
  const res = evaluateRereviewPreviousStatuses(
    [f1, f2],
    [
      { finding: f1, status: "accepted_offline_limit" },
      { finding: f2, status: "fixed" },
    ]
  );
  assert.equal(res.ok, true);
  assert.deepEqual(res.missing, []);
  assert.deepEqual(res.notFixed, []);
  assert.deepEqual(res.acceptedOfflineLimit, [f1]);
  assert.deepEqual(res.fixed, [f2]);
  assert.equal(res.previous[0].status, "accepted_offline_limit");
});

check("updateReviewOpenFindings resolves accepted_offline_limit like fixed and keeps unknown carried", () => {
  const s = {};
  const key = "phase:0";
  updateReviewOpenFindings(s, key, {
    newFindings: ["Concurrent lock wait on PGlite", "Unrelated bug"],
    previous: [],
  });
  assert.equal(loadReviewOpenFindings(s, key).length, 2);

  const round2 = updateReviewOpenFindings(s, key, {
    newFindings: [],
    previous: [
      { finding: "Concurrent lock wait on PGlite", status: "accepted_offline_limit" },
      { finding: "Unrelated bug", status: "bogus_unknown" },
    ],
  });
  assert.equal(round2.dropped.length, 1);
  assert.match(round2.dropped[0].text, /Concurrent lock wait/);
  assert.equal(round2.openFindings.length, 1);
  assert.match(round2.openFindings[0].text, /Unrelated bug/);
});

check("recordCodeReviewRound and recordVerifierRound preserve accepted_offline_limit and break not_fixed streak", () => {
  const s = {};
  const key = "standalone-phase:0";
  recordCodeReviewRound(s, key, ["Lock wait"], [{ finding: "Lock wait", status: "not_fixed" }]);
  recordCodeReviewRound(s, key, ["Lock wait"], [{ finding: "Lock wait", status: "accepted_offline_limit" }]);
  assert.equal(s.codeReviewHistory[key][1].previous[0].status, "accepted_offline_limit");

  const vKey = "standalone-phase:1";
  recordVerifierRound(s, vKey, ["Lock wait"], [{ finding: "Lock wait", status: "not_fixed" }]);
  recordVerifierRound(s, vKey, ["Lock wait"], [{ finding: "Lock wait", status: "not_fixed" }]);
  recordVerifierRound(s, vKey, ["Lock wait"], [{ finding: "Lock wait", status: "not_fixed" }]);
  recordVerifierRound(s, vKey, ["Lock wait"], [{ finding: "Lock wait", status: "accepted_offline_limit" }]);
  assert.equal(s.verifierHistory[vKey][3].previous[0].status, "accepted_offline_limit");

  const prev = [{ finding: "Lock wait", status: "accepted_offline_limit" }];
  assert.equal(consecutiveNotFixedReports(prev, s.verifierHistory[vKey], "Lock wait"), 0);
  const esc = verifierRepeatEscalation({ previous: prev, history: s.verifierHistory[vKey], round: 4, minConsecutiveNotFixed: 1 });
  assert.equal(esc.escalate, false);
  assert.equal(esc.count, 0);
});

check("watch-report.mjs shows accepted (offline limit) instead of fixed", () => {
  const run = {
    id: "run-1",
    role: "verifier",
    status: "completed",
    decision: "PASS",
    findings: [],
    previous: [{ finding: "Lock wait on PGlite", status: "accepted_offline_limit" }],
  };
  const note = implementationNote(run, null);
  assert.match(note, /1 accepted \(offline limit\)/);
  assert.doesNotMatch(note, /\bfixed\b/i);

  const model = buildReportModel({
    state: {
      mission: "001-offline-test",
      phase: "complete",
      step: "human_commit",
      acceptedOfflineLimitFindings: [{ finding: "Lock wait on PGlite", scope: "standalone-phase:0" }],
    },
    runs: [run],
    phases: [],
    now: "2026-11-29T12:00:00Z",
  });
  const report = renderReport(model, { stamp: "2026-11-29 12:00:00" });
  assert.match(report, /=== Findings accepted \(offline limit\) ===/);
  assert.match(report, /Lock wait on PGlite — accepted \(offline limit\)/);
});

check("final summary reportAcceptedOfflineLimitFindings writes accepted (offline limit) to REPORT.md", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-offline-limit-"));
  try {
    const reportFile = path.join(tmpDir, "REPORT.md");
    fs.writeFileSync(reportFile, "# Mission Report\n");
    const s = { mission: "001-test" };
    recordAcceptedOfflineLimitFindings(s, "speckit-phase:0", [
      { finding: "Concurrent lock wait on PGlite", status: "accepted_offline_limit" },
      { finding: "Real bug", status: "fixed" },
    ]);
    assert.equal(s.acceptedOfflineLimitFindings.length, 1);
    reportAcceptedOfflineLimitFindings(s, { reportFile, repoRoot: tmpDir });
    const content = fs.readFileSync(reportFile, "utf8");
    assert.match(content, /Findings accepted \(offline limit\):/);
    assert.match(content, /Concurrent lock wait on PGlite — accepted \(offline limit\)/);
    assert.doesNotMatch(content, /Real bug/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

check("standalone verifier PASS path records accepted_offline_limit without crashing", () => {
  const repo = makeFixtureRepo("c12-verifier-pass");
  const binDir = makeFixtureBin("c12-verifier-pass");
  try {
    writeConfig(repo, { planningFramework: "standalone" });
    const adapterPath = path.join(binDir, "cursor-agent");
    if (fs.existsSync(adapterPath)) {
      const orig = fs.readFileSync(adapterPath, "utf8");
      const patched = orig.replace(
        "ROLE=$(printf '%s\\n' \"$PROMPT\" | sed -n '1s/^ROLE=//p')",
        [
          "ROLE=$(printf '%s\\n' \"$PROMPT\" | sed -n '1s/^ROLE=//p')",
          "if [ \"$ROLE\" = \"verifier\" ] && printf '%s\\n' \"$PROMPT\" | grep -q '^Phase: '; then",
          "  printf 'AUTOPILOT_REVIEW={\"decision\":\"PASS\",\"findings\":[],\"previous\":[{\"finding\":\"Concurrent lock wait on PGlite\",\"status\":\"accepted_offline_limit\"}]}\\n'",
          "  exit 0",
          "fi",
        ].join("\n")
      );
      assert.notEqual(patched, orig, "expected cursor-agent stub to match ROLE= line");
      fs.writeFileSync(adapterPath, patched, { mode: 0o755 });
    }

    const delimiter = process.platform === "win32" ? ";" : ":";
    const base = withoutOuterGitGuard(process.env);
    delete base.AUTOPILOT_SPEC;
    const env = { ...base, PATH: `${binDir}${delimiter}${base.PATH || ""}` };
    const result = spawnSync(
      process.execPath,
      [path.join(skillRoot, "scripts", "autopilot.mjs"), "run", "fixture request", "--repo", repo],
      { cwd: repo, encoding: "utf8", env, timeout: 180000, stdio: ["ignore", "pipe", "pipe"], shell: false }
    );
    const combined = `${result.stdout || ""}\n${result.stderr || ""}`;
    assert.equal(result.status, 0, `autopilot run failed (status=${result.status}):\n${combined.slice(-1500)}`);

    const state = JSON.parse(fs.readFileSync(path.join(repo, ".autopilot", "state.json"), "utf8"));
    assert.ok(
      Array.isArray(state.acceptedOfflineLimitFindings) &&
        state.acceptedOfflineLimitFindings.some(
          (e) => e.finding === "Concurrent lock wait on PGlite" && e.scope === "standalone-phase:0"
        ),
      `expected acceptedOfflineLimitFindings in state.json, got: ${JSON.stringify(state.acceptedOfflineLimitFindings)}`
    );

    assert.match(result.stdout || "", /Findings accepted \(offline limit\):/);
    assert.match(result.stdout || "", /Concurrent lock wait on PGlite — accepted \(offline limit\)/);

    const missionsDir = path.join(repo, ".autopilot", "missions");
    const missionDirs = fs.readdirSync(missionsDir);
    assert.ok(missionDirs.length >= 1, "expected a mission directory");
    const reportPath = path.join(missionsDir, missionDirs[0], "REPORT.md");
    if (fs.existsSync(reportPath)) {
      const reportContent = fs.readFileSync(reportPath, "utf8");
      assert.match(reportContent, /Concurrent lock wait on PGlite — accepted \(offline limit\)/);
    }
  } finally {
    cleanup(repo, binDir);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
