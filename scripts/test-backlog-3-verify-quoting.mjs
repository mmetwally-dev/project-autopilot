#!/usr/bin/env node
// Backlog #3: planner writes TASKS `verify:` commands with unquoted Next.js
// route-group / dynamic-segment paths (`(app)`, `[locale]`) causing bash
// syntax errors or globbing. Tests:
//   1. Unit: standalone `verifyShellFindings` + SpecKit `speckitTaskVerifyShellFindings`
//      - unquoted `(app)` -> bash syntax finding with task id + parser error
//      - unquoted `[locale]` (parses in bash) -> quoting finding with task id
//      - unquoted `*`, `?`, escaped spaces -> quoting finding with task id
//      - properly double-quoted paths -> no finding
//      - non-execution check: `bash -n -c` never executes commands
//   2. Prompt + gate wiring pins in scripts/autopilot.mjs (both standalone & SpecKit)
//   3. E2E standalone + SpecKit runs: round-1 bad verify fails deterministically
//      BEFORE LLM plan_reviewer runs, sends task id + parser/quoting finding
//      to the revision planner, and double-quoted round-2 passes cleanly.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  verifyShellFindings,
  speckitTaskVerifyShellFindings,
  findUnquotedVerifyPathTokens,
} from "./verify-denylist.mjs";
import {
  makeFixtureRepo,
  makeSpecKitPhaseFixture,
  writeConfig,
  runAutopilot,
  readObservedEvents,
  cleanup,
} from "./test-fixtures/workflow-order-harness.mjs";

let passed = 0;
let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`PASS ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL ${name}${detail !== undefined ? ` :: ${JSON.stringify(detail)}` : ""}`);
  }
}

// ── 1. Unit: standalone verifyShellFindings ──────────────────────────────────
{
  const syntaxHits = verifyShellFindings([
    { taskLabel: "3.4", verify: "npx vitest run apps/web/src/app/[locale]/(app)/X.test.tsx" },
  ]);
  check("standalone unit: unquoted (app) yields 1 syntax finding", syntaxHits.length === 1, syntaxHits);
  check("standalone unit: syntax finding cites task id 3.4 and parser error",
    syntaxHits.length === 1
    && syntaxHits[0].location === "TASKS.md 3.4"
    && /syntax error/i.test(syntaxHits[0].problem)
    && syntaxHits[0].problem.includes("(")
    && /double quotes/i.test(syntaxHits[0].correction), syntaxHits);

  const globHits = verifyShellFindings([
    { taskLabel: "3.5", verify: "npx vitest run apps/web/src/app/[locale]/X.test.tsx" },
  ]);
  check("standalone unit: unquoted [locale] (parses in bash) yields 1 quoting finding",
    globHits.length === 1, globHits);
  check("standalone unit: quoting finding cites task id 3.5 and unquoted token",
    globHits.length === 1
    && globHits[0].location === "TASKS.md 3.5"
    && globHits[0].problem.includes("unquoted")
    && globHits[0].problem.includes("[locale]")
    && /double quotes/i.test(globHits[0].correction), globHits);

  const starHits = verifyShellFindings([
    { taskLabel: "3.6", verify: "npx vitest run tests/*.test.ts" },
    { taskLabel: "3.7", verify: "npx vitest run tests/a?.test.ts" },
    { taskLabel: "3.8", verify: "npx vitest run apps/web/my\\ file.test.tsx" },
  ]);
  check("standalone unit: unquoted *, ?, and escaped space each flagged with task id",
    starHits.length === 3
    && starHits[0].location === "TASKS.md 3.6"
    && starHits[1].location === "TASKS.md 3.7"
    && starHits[2].location === "TASKS.md 3.8", starHits);

  const quotedClean = verifyShellFindings([
    { taskLabel: "3.4", verify: 'npx vitest run "apps/web/src/app/[locale]/(app)/X.test.tsx"' },
    { taskLabel: "3.5", verify: 'npx vitest run "apps/web/src/app/[locale]/X.test.tsx"' },
    { taskLabel: "3.6", verify: 'npx vitest run "apps/web/my file.test.tsx"' },
    { taskLabel: "3.7", verify: 'npx vitest run -t "handles (a) [b]?" "tests/unit/x.test.ts"' },
    { taskLabel: "3.8", verify: "node scripts/test-config-validation.mjs" },
    { taskLabel: "3.9", verify: '`npx vitest run "apps/web/src/app/[locale]/(app)/X.test.tsx"`' },
    { taskLabel: "3.10", verify: "none" },
    { taskLabel: "3.11", verify: "" },
  ]);
  check("standalone unit: properly double-quoted paths and plain commands produce 0 findings",
    quotedClean.length === 0, quotedClean);

  check("tokenizer: single-quoted paths also produce 0 unquoted tokens",
    findUnquotedVerifyPathTokens("npx vitest run 'apps/web/src/app/[locale]/(app)/X.test.tsx'").length === 0);

  // Non-execution safety: command must only be parsed (`bash -n -c`), never run.
  const sentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-noexec-"));
  try {
    const marker = path.join(sentinelDir, "should-not-exist.txt");
    verifyShellFindings([
      { taskLabel: "9.1", verify: `node -e "1" && touch "${marker}"` },
      { taskLabel: "9.2", verify: `echo $(touch "${marker}")` },
    ]);
    check("safety: bash -n -c never executes verify commands", !fs.existsSync(marker));
  } finally {
    fs.rmSync(sentinelDir, { recursive: true, force: true });
  }
}

// ── 2. Unit: SpecKit speckitTaskVerifyShellFindings ──────────────────────────
{
  const mdSyntax = [
    "## Phase 1: Web Routes",
    "",
    "- [ ] T001 Add route test — accept: passes ; verify: npx vitest run apps/web/src/app/[locale]/(app)/X.test.tsx",
  ].join("\n");
  const syntaxHits = speckitTaskVerifyShellFindings(mdSyntax);
  check("speckit unit: unquoted (app) yields 1 syntax finding", syntaxHits.length === 1, syntaxHits);
  check("speckit unit: syntax finding cites T001, heading, and parser error",
    syntaxHits.length === 1
    && syntaxHits[0].location.includes("Phase 1: Web Routes")
    && syntaxHits[0].location.includes("T001")
    && /syntax error/i.test(syntaxHits[0].problem), syntaxHits);

  const mdGlob = [
    "## Phase 2: Locale Routes",
    "",
    "- [ ] T002 Add locale test — accept: passes ; verify: npx vitest run apps/web/src/app/[locale]/X.test.tsx",
    "- [ ] T003 Add wildcard test — accept: passes ; verify: npx vitest run tests/*.test.ts",
  ].join("\n");
  const globHits = speckitTaskVerifyShellFindings(mdGlob);
  check("speckit unit: unquoted [locale] and * yield 2 quoting findings", globHits.length === 2, globHits);
  check("speckit unit: quoting findings cite T002 and T003",
    globHits.length === 2
    && globHits[0].location.includes("T002")
    && globHits[0].problem.includes("unquoted")
    && globHits[1].location.includes("T003"), globHits);

  const mdClean = [
    "## Phase 3: Clean",
    "",
    '- [ ] T004 Add route test — accept: passes ; verify: npx vitest run "apps/web/src/app/[locale]/(app)/X.test.tsx"',
    '- [ ] T005 Add locale test ; verify: npx vitest run "apps/web/src/app/[locale]/X.test.tsx" <!-- autopilot-requires: none -->',
    "- [ ] T006 No verify clause at all",
    "```md",
    "- [ ] T999 Fenced example ; verify: npx vitest run apps/web/src/app/[locale]/(app)/X.test.tsx",
    "```",
  ].join("\n");
  check("speckit unit: double-quoted paths, no-verify lines, and fenced examples produce 0 findings",
    speckitTaskVerifyShellFindings(mdClean).length === 0, speckitTaskVerifyShellFindings(mdClean));
}

// ── 3. Prompt rule + deterministic gate wiring pins ──────────────────────────
{
  const src = fs.readFileSync(new URL("./autopilot.mjs", import.meta.url), "utf8");
  const sliceBetween = (startMarker, endMarker, fromIndex = 0) => {
    const start = src.indexOf(startMarker, fromIndex);
    if (start < 0) return "";
    const end = src.indexOf(endMarker, start + startMarker.length);
    if (end < 0) return "";
    return src.slice(start, end + endMarker.length);
  };

  const ruleDef = sliceBetween('const VERIFY_QUOTING_RULE=', "';");
  check("prompt rule: VERIFY_QUOTING_RULE defined once with double-quote guidance",
    (src.match(/const VERIFY_QUOTING_RULE=/g) || []).length === 1
    && ruleDef.includes("Quote every path in a `verify:` command with double quotes")
    && !ruleDef.slice('const VERIFY_QUOTING_RULE=\''.length, -2).includes(";"));

  const tasksLineDef = sliceBetween('const tasksLine="Content for TASKS.md:', 'const taskSizeLine="');
  check("prompt rule: standalone planner tasksLine includes VERIFY_QUOTING_RULE",
    tasksLineDef.includes("VERIFY_QUOTING_RULE"));

  const tasksContract = sliceBetween('if(step==="tasks") return `', 'return "";', src.indexOf("function artifactContractNoteFor"));
  check("prompt rule: SpecKit tasks artifact contract includes VERIFY_QUOTING_RULE",
    tasksContract.includes("- ${VERIFY_QUOTING_RULE}"));

  const standaloneGate = sliceBetween("const standaloneVerifyEntries=standaloneTaskVerifyEntries(tasksFile)", "if(denied.length)");
  check("wiring: standalone gate merges verifyShellFindings before plan_reviewer",
    standaloneGate.includes("verifyShellFindings(standaloneVerifyEntries)"));

  const speckitInitialGate = sliceBetween('let tasksMdText="";', "if(denied.length)");
  check("wiring: SpecKit initial tasks gate merges speckitTaskVerifyShellFindings",
    speckitInitialGate.includes("speckitTaskVerifyShellFindings(tasksMdText)"));

  const speckitRetryGate = sliceBetween("async function runGateReReview(findings){", "if(stillDenied.length)");
  check("wiring: SpecKit retry tasks gate merges speckitTaskVerifyShellFindings",
    speckitRetryGate.includes("speckitTaskVerifyShellFindings(revisedText)"));
}

// ── 4. E2E behavioral checks: standalone AND SpecKit loops ───────────────────
function makeQuotingStubBin(prefix) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), `ap-quote-bin-${prefix}-`));
  const stub = `#!/bin/sh
set -eu
if [ "\${1:-}" = "--version" ]; then echo "fake-cursor-agent 1.0.0"; exit 0; fi
if [ "\${1:-}" = "--help" ]; then printf 'Usage: cursor-agent\\n'; exit 0; fi
PROMPT="$(cat)"
ROLE=$(printf '%s\\n' "$PROMPT" | sed -n '1s/^ROLE=//p')
case "$ROLE" in
  planner)
    if printf '%s\\n' "$PROMPT" | grep -q '^Planning phase: specify\\.'; then
      mkdir -p specs/001-fixture-feature .specify
      printf '{"feature_directory": "specs/001-fixture-feature"}\\n' > .specify/feature.json
      printf '# Spec\\n\\n- **FR-001**: System MUST work.\\n' > specs/001-fixture-feature/spec.md
    elif printf '%s\\n' "$PROMPT" | grep -q '^Planning phase: plan\\.'; then
      mkdir -p specs/001-fixture-feature
      printf '# Plan\\n\\nObjective: fixture.\\n' > specs/001-fixture-feature/plan.md
    elif printf '%s\\n' "$PROMPT" | grep -q '^Planning phase: tasks\\.'; then
      mkdir -p specs/001-fixture-feature
      if printf '%s\\n' "$PROMPT" | grep -q 'The automatic task check REJECTED'; then
        cat <<'EOF' > specs/001-fixture-feature/tasks.md
## Phase 1: Web Routes

- [ ] T001 Add route test — accept: passes ; verify: npx vitest run "apps/web/src/app/[locale]/(app)/X.test.tsx"
- [ ] T002 Add locale test — accept: passes ; verify: npx vitest run "apps/web/src/app/[locale]/Y.test.tsx"
EOF
      else
        cat <<'EOF' > specs/001-fixture-feature/tasks.md
## Phase 1: Web Routes

- [ ] T001 Add route test — accept: passes ; verify: npx vitest run apps/web/src/app/[locale]/(app)/X.test.tsx
- [ ] T002 Add locale test — accept: passes ; verify: npx vitest run apps/web/src/app/[locale]/Y.test.tsx
EOF
      fi
    else
      PLAN_FILE=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Write the narrative plan to exactly: //p' | head -n 1)
      TASKS_FILE=$(printf '%s\\n' "$PROMPT" | sed -n 's/^Write the phased checklist to exactly: //p' | head -n 1)
      mkdir -p "$(dirname "$PLAN_FILE")" "$(dirname "$TASKS_FILE")"
      printf '# Plan\\n\\nObjective: fixture.\\n' > "$PLAN_FILE"
      if printf '%s\\n' "$PROMPT" | grep -q 'The automatic task check REJECTED'; then
        cat <<'EOF' > "$TASKS_FILE"
## Phase 1: Web Routes

- [ ] **3.4** Add route test — accept: passes ; verify: npx vitest run "apps/web/src/app/[locale]/(app)/X.test.tsx"
- [ ] **3.5** Add locale test — accept: passes ; verify: npx vitest run "apps/web/src/app/[locale]/Y.test.tsx"
EOF
      else
        cat <<'EOF' > "$TASKS_FILE"
## Phase 1: Web Routes

- [ ] **3.4** Add route test — accept: passes ; verify: npx vitest run apps/web/src/app/[locale]/(app)/X.test.tsx
- [ ] **3.5** Add locale test — accept: passes ; verify: npx vitest run apps/web/src/app/[locale]/Y.test.tsx
EOF
      fi
    fi
    echo "planner ok"
    ;;
  plan_reviewer|code_reviewer|verifier)
    printf 'AUTOPILOT_REVIEW={"decision":"PASS","findings":[]}\\n'
    ;;
  implementer)
    printf 'done\\n' >> README.md
    printf 'AUTOPILOT_TASK_RESULT={"summary":"ok","taskLocalCheck":{"command":"true","status":"passed","exitCode":0,"summary":"ok"}}\\n'
    ;;
  *)
    echo "ok"
    ;;
esac
`;
  const target = path.join(binDir, "cursor-agent");
  fs.writeFileSync(target, stub);
  fs.chmodSync(target, 0o755);
  return binDir;
}

if (process.platform === "win32") {
  console.log("test-backlog-3-verify-quoting: SKIP E2E — Linux/WSL2 bubblewrap required.");
} else {
  // E2E A: Standalone
  {
    const repo = makeFixtureRepo("quoting-standalone");
    const binDir = makeQuotingStubBin("standalone");
    try {
      writeConfig(repo, { planningFramework: "standalone", baselineCheck: false });
      const run = runAutopilot(repo, binDir, { request: "fixture request", stage: "planning", timeoutMs: 90000 });
      check("e2e standalone: planning completed", run.status === 0, `stderr=${run.stderr.slice(-600)}`);
      const events = readObservedEvents(repo);
      const planners = events.filter((e) => e.role === "planner");
      const reviewers = events.filter((e) => e.role === "plan_reviewer");
      check("e2e standalone: planner ran twice (1 deterministic revision)", planners.length === 2, planners.length);
      check("e2e standalone: LLM plan_reviewer ran once (skipped for bad round 1)",
        reviewers.length === 1 && events[0]?.role === "planner" && events[1]?.role === "planner" && events[2]?.role === "plan_reviewer",
        events.slice(0, 4).map((e) => e.role));
      const brief1 = planners[0] ? fs.readFileSync(path.join(path.dirname(planners[0].file), "brief.txt"), "utf8") : "";
      check("e2e standalone: planner brief 1 carries Quote-every-path rule",
        brief1.includes("Quote every path in a `verify:` command with double quotes"));
      const brief2 = planners[1] ? fs.readFileSync(path.join(path.dirname(planners[1].file), "brief.txt"), "utf8") : "";
      check("e2e standalone: revision brief carries 3.4 syntax error AND 3.5 quoting finding",
        brief2.includes("3.4") && /syntax error/i.test(brief2)
        && brief2.includes("3.5") && brief2.includes("unquoted"),
        brief2.slice(-1600));
    } finally {
      cleanup(repo, binDir);
    }
  }

  // E2E B: SpecKit
  {
    const repo = makeFixtureRepo("quoting-speckit");
    const binDir = makeQuotingStubBin("speckit");
    try {
      makeSpecKitPhaseFixture(repo);
      writeConfig(repo, { planningFramework: "speckit", baselineCheck: false });
      const run = runAutopilot(repo, binDir, { request: "fixture request", stage: "planning", timeoutMs: 90000 });
      check("e2e speckit: planning completed", run.status === 0, `stderr=${run.stderr.slice(-600)}`);
      const events = readObservedEvents(repo);
      const planners = events.filter((e) => e.role === "planner");
      const reviewers = events.filter((e) => e.role === "plan_reviewer");
      const taskPlanners = planners.filter((e) =>
        fs.readFileSync(path.join(path.dirname(e.file), "brief.txt"), "utf8").includes("Planning phase: tasks."));
      check("e2e speckit: tasks planner ran twice (1 deterministic revision)", taskPlanners.length === 2, taskPlanners.length);
      // Spec + plan gates run plan_reviewer once each; bad tasks round 1 skips LLM plan_reviewer;
      // clean tasks round 2 runs post-revision plan_reviewer (3 total).
      check("e2e speckit: plan_reviewer ran 3 times (skipped on bad tasks round 1)", reviewers.length === 3, reviewers.length);
      const firstTasksIdx = taskPlanners[0] ? events.indexOf(taskPlanners[0]) : -1;
      const secondTasksIdx = taskPlanners[1] ? events.indexOf(taskPlanners[1]) : -1;
      check("e2e speckit: no plan_reviewer ran between tasks round 1 and revision round 2",
        firstTasksIdx >= 0 && secondTasksIdx > firstTasksIdx
        && events.slice(firstTasksIdx + 1, secondTasksIdx).filter((e) => e.role === "plan_reviewer").length === 0);
      const brief1 = taskPlanners[0] ? fs.readFileSync(path.join(path.dirname(taskPlanners[0].file), "brief.txt"), "utf8") : "";
      check("e2e speckit: tasks planner brief 1 carries Quote-every-path rule",
        brief1.includes("Quote every path in a `verify:` command with double quotes"));
      const brief2 = taskPlanners[1] ? fs.readFileSync(path.join(path.dirname(taskPlanners[1].file), "brief.txt"), "utf8") : "";
      check("e2e speckit: revision brief carries T001 syntax error AND T002 quoting finding",
        brief2.includes("T001") && /syntax error/i.test(brief2)
        && brief2.includes("T002") && brief2.includes("unquoted"),
        brief2.slice(-1600));
    } finally {
      cleanup(repo, binDir);
    }
  }
}

if (failures) {
  console.error(`${failures} check(s) failed (${passed} passed).`);
  process.exit(1);
}
console.log(`\n${passed} backlog #3 verify-quoting checks passed`);
