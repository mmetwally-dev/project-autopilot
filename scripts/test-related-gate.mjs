// Backlog #4 (Part 4A): related retry gates unit & integration tests.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { DEFAULTS, toRuntimeConfig, toNewLayoutConfig } from "./config-layout.mjs";
import { validateNewConfig } from "./config-validation.mjs";
import { buildEffectiveConfig, renderConfigShow } from "./config-show.mjs";
import { classifyRedGate } from "./red-gate-classifier.mjs";
import { gateRow, renderReport } from "./watch-report.mjs";
import { runFullConfirmationGate } from "./autopilot.mjs";
import {
  DEFAULT_RETRY_FULL_GATE_PATHS,
  RELATED_GATE_STATE_KEY,
  retryGateMode,
  relatedGateConfigDigest,
  captureAnchorTree,
  diffAnchorTrees,
  deriveVitestRelatedTemplate,
  buildRelatedGateCommands,
  evaluateFullGateTriggers,
  extractUnresolvedTestFiles,
  updateUnresolvedTests,
  selectRetryGate,
  recordPhaseGateForRelatedRetry,
  clearRelatedGateState,
  formatRelatedGateLabel,
} from "./related-gate.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL ${name}`);
    console.error(err?.stack || err);
  }
}

function makeTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-related-gate-"));
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
    return r.stdout;
  };
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 2;\n");
  fs.writeFileSync(path.join(dir, "src", "c.ts"), "export const c = 3;\n");
  fs.writeFileSync(path.join(dir, "tests", "a.test.ts"), "test('a', () => {});\n");
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
  fs.writeFileSync(path.join(dir, "package.json"), '{"name":"tmp"}\n');
  fs.writeFileSync(path.join(dir, "vitest.config.ts"), "export default {};\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return { dir, git, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// 1. Config layout, validation, schema, example, docs, and config-show
await test("config layout, validation, schema, example, docs, and config-show support retry_gate options", () => {
  assert.equal(DEFAULTS.tests.retry_gate, "full");
  assert.equal(DEFAULTS.tests.retry_test_command, null);
  assert.equal(DEFAULTS.tests.retry_max_files, 40);
  assert.ok(Array.isArray(DEFAULTS.tests.retry_full_gate_paths) && DEFAULTS.tests.retry_full_gate_paths.length > 0);

  const rt = toRuntimeConfig({
    tests: {
      retry_gate: "related",
      retry_test_command: "npx vitest related --run {files}",
      retry_max_files: 25,
      retry_full_gate_paths: ["**/custom.config.ts"],
    },
  });
  assert.equal(rt.gates.retry_gate, "related");
  assert.equal(rt.gates.retry_test_command, "npx vitest related --run {files}");
  assert.equal(rt.gates.retry_max_files, 25);
  assert.deepEqual(rt.gates.retry_full_gate_paths, ["**/custom.config.ts"]);

  const back = toNewLayoutConfig(rt);
  assert.equal(back.tests.retry_gate, "related");
  assert.equal(back.tests.retry_test_command, "npx vitest related --run {files}");
  assert.equal(back.tests.retry_max_files, 25);
  assert.deepEqual(back.tests.retry_full_gate_paths, ["**/custom.config.ts"]);

  assert.equal(validateNewConfig({
    tests: {
      retry_gate: "related",
      retry_test_command: "npx vitest related --run {files}",
      retry_max_files: 15,
      retry_full_gate_paths: ["**/setup.ts"],
    },
  }).errors.length, 0);

  assert.ok(validateNewConfig({ tests: { retry_gate: "partial" } }).errors.length > 0);
  assert.ok(validateNewConfig({ tests: { retry_test_command: "npx vitest run" } }).errors.length > 0);
  assert.ok(validateNewConfig({ tests: { retry_max_files: 0 } }).errors.length > 0);
  assert.ok(validateNewConfig({ tests: { retry_max_files: 1.5 } }).errors.length > 0);
  assert.ok(validateNewConfig({ tests: { retry_full_gate_paths: "package.json" } }).errors.length > 0);
  assert.ok(validateNewConfig({ tests: { retry_full_gate_paths: [123] } }).errors.length > 0);

  const eff = buildEffectiveConfig({
    tests: { retry_gate: "related", retry_max_files: 20 },
  });
  const showMode = renderConfigShow(eff, { showOnly: "tests.retry_gate" });
  assert.ok(showMode.includes('tests.retry_gate: "related" [from config.json]'), showMode);
  const showMax = renderConfigShow(eff, { showOnly: "tests.retry_max_files" });
  assert.ok(showMax.includes("tests.retry_max_files: 20 [from config.json]"), showMax);

  const schema = JSON.parse(fs.readFileSync(path.join(repoRoot, "config.schema.json"), "utf8"));
  assert.deepEqual(schema.properties.tests.properties.retry_gate.enum, ["full", "related"]);
  assert.equal(schema.properties.tests.properties.retry_gate.default, "full");
  assert.equal(schema.properties.tests.properties.retry_max_files.minimum, 1);

  const example = JSON.parse(fs.readFileSync(path.join(repoRoot, "config.example.json"), "utf8"));
  assert.equal(example.tests.retry_gate, "full");
  assert.equal(example.tests.retry_test_command, null);
  assert.equal(example.tests.retry_max_files, 40);

  const docs = fs.readFileSync(path.join(repoRoot, "docs", "configuration.md"), "utf8");
  assert.ok(docs.includes("`tests.retry_gate`"));
  assert.ok(docs.includes("`tests.retry_test_command`"));
  assert.ok(docs.includes("`tests.retry_max_files`"));
  assert.ok(docs.includes("`tests.retry_full_gate_paths`"));
});

// 2. retry_gate "full" -> identical gate commands as today, no state mutation
await test('retry_gate "full" leaves gate selection and state completely unchanged', () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = {
      gates: {
        retry_gate: "full",
        commands: ["npx tsc --noEmit", "npx vitest run"],
      },
    };
    const state = {};
    const recorded = recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey: "001:standalone:phase-0",
      gate: { ok: false, commands: config.gates.commands },
      repo: dir,
    });
    assert.equal(recorded, false);
    assert.equal(state[RELATED_GATE_STATE_KEY], undefined);

    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 99;\n");
    const sel = selectRetryGate({
      config,
      state,
      phaseKey: "001:standalone:phase-0",
      repo: dir,
    });
    assert.equal(sel.mode, "full");
    assert.equal(sel.reason, "disabled");
    assert.equal(retryGateMode(config), "full");
  } finally {
    cleanup();
  }
});

// 3. Derived vitest related command keeps --exclude flags
await test("deriveVitestRelatedTemplate and buildRelatedGateCommands preserve --exclude flags and non-test commands", () => {
  assert.equal(
    deriveVitestRelatedTemplate("npx vitest run --exclude tests/e2e/** --exclude 'tests/live/**'"),
    "npx vitest related --run --exclude tests/e2e/** --exclude 'tests/live/**' {files}"
  );
  assert.equal(
    deriveVitestRelatedTemplate('pnpm exec vitest run --exclude="tests/slow/**" --reporter=verbose'),
    'pnpm exec vitest related --run --exclude="tests/slow/**" {files}'
  );
  assert.equal(
    deriveVitestRelatedTemplate("vitest --run -c vitest.unit.ts --exclude foo.test.ts"),
    "vitest related --run -c vitest.unit.ts --exclude foo.test.ts {files}"
  );
  // Cannot derive from npm script, shell pipe, or positional file filter
  assert.equal(deriveVitestRelatedTemplate("npm test"), null);
  assert.equal(deriveVitestRelatedTemplate("npx vitest run | tee out.log"), null);
  assert.equal(deriveVitestRelatedTemplate("npx vitest run src/foo.test.ts"), null);

  const built = buildRelatedGateCommands({
    gateCommands: [
      "npx tsc --noEmit",
      "npm run lint",
      "npx vitest run --exclude tests/e2e/**",
    ],
    files: ["src/a.ts", "tests/fail.test.ts"],
  });
  assert.deepEqual(built, [
    "npx tsc --noEmit",
    "npm run lint",
    'npx vitest related --run --exclude tests/e2e/** "src/a.ts" "tests/fail.test.ts"',
  ]);

  // Explicit retry_test_command overrides derivation (e.g. for npm test)
  const custom = buildRelatedGateCommands({
    gateCommands: ["npx tsc --noEmit", "npm test"],
    retryTestCommand: "npx vitest related --run --exclude tests/e2e/** {files}",
    files: ["src/a.ts"],
  });
  assert.deepEqual(custom, [
    "npx tsc --noEmit",
    'npx vitest related --run --exclude tests/e2e/** "src/a.ts"',
  ]);

  // Non-vitest without retry_test_command -> null (full gate)
  assert.equal(
    buildRelatedGateCommands({
      gateCommands: ["npx tsc --noEmit", "npm test"],
      files: ["src/a.ts"],
    }),
    null
  );
});

// 4. Related after red gate + cumulative files across two retries + unresolved test carried to attempt 3
await test("related after red gate, cumulative files across retries, and unresolved failing test included in attempt 3", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = {
      gates: {
        retry_gate: "related",
        commands: ["npx tsc --noEmit", "npx vitest run --exclude tests/e2e/**"],
      },
    };
    const state = {};
    const phaseKey = "011:standalone:phase-0";

    // Attempt 1: no anchor yet -> FULL gate
    const sel1 = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel1.mode, "full");
    assert.equal(sel1.reason, "missing_anchor");

    // Attempt 1 full gate fails with tests/a.test.ts
    const redGate1 = {
      classification: "ISOLATED",
      failures: [{ file: "tests/a.test.ts", title: "a works" }],
    };
    assert.equal(recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: { ok: false, commands: config.gates.commands, results: [{ command: "npx vitest run --exclude tests/e2e/**", ok: false }] },
      redGate: redGate1,
      repo: dir,
      gateId: "full-attempt-1",
    }), true);
    assert.equal(state[RELATED_GATE_STATE_KEY].anchor.gateId, "full-attempt-1");
    assert.deepEqual(state[RELATED_GATE_STATE_KEY].unresolvedTests, ["tests/a.test.ts"]);

    // Retry 1 (Attempt 2): implementer edits src/a.ts
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 2;\n");
    const sel2 = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel2.mode, "related");
    assert.equal(sel2.anchorGateId, "full-attempt-1");
    assert.deepEqual(sel2.files, ["src/a.ts", "tests/a.test.ts"]);
    assert.equal(sel2.label, "RELATED GATE (2 files) — full confirmation pending");
    assert.deepEqual(sel2.commands, [
      "npx tsc --noEmit",
      'npx vitest related --run --exclude tests/e2e/** "src/a.ts" "tests/a.test.ts"',
    ]);

    // Suppose Attempt 2 fails at tsc BEFORE vitest ran -> unresolved tests/a.test.ts MUST remain!
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: {
        ok: false,
        commands: sel2.commands,
        results: [{ command: "npx tsc --noEmit", ok: false }],
        relatedGate: { fileCount: sel2.files.length, files: sel2.files, testCommands: sel2.testCommands, anchorGateId: sel2.anchorGateId },
      },
      redGate: { classification: "BLOCKING", reason: "type-check", failures: [] },
      repo: dir,
    });
    assert.equal(state[RELATED_GATE_STATE_KEY].anchor.gateId, "full-attempt-1");
    assert.deepEqual(state[RELATED_GATE_STATE_KEY].unresolvedTests, ["tests/a.test.ts"]);

    // Retry 2 (Attempt 3): implementer touches src/b.ts (another file)
    fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 20;\n");
    const sel3 = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel3.mode, "related");
    // Cumulative: src/a.ts + src/b.ts + unresolved tests/a.test.ts!
    assert.deepEqual(sel3.files, ["src/a.ts", "src/b.ts", "tests/a.test.ts"]);
    assert.equal(sel3.label, "RELATED GATE (3 files) — full confirmation pending");
  } finally {
    cleanup();
  }
});

// 5. Related after verifier denial with a GREEN previous gate
await test("related gate runs after verifier denial even when previous full gate was green", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = {
      gates: {
        retry_gate: "related",
        commands: ["npx vitest run"],
      },
    };
    const state = {};
    const phaseKey = "011:speckit:phase-0";

    // Attempt 1 full gate PASSES
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: { ok: true, commands: config.gates.commands },
      redGate: null,
      repo: dir,
      gateId: "full-green-1",
    });
    assert.deepEqual(state[RELATED_GATE_STATE_KEY].unresolvedTests, []);

    // Verifier denies -> implementer edits src/c.ts -> Attempt 2 runs RELATED gate!
    fs.writeFileSync(path.join(dir, "src", "c.ts"), "export const c = 30;\n");
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel.mode, "related");
    assert.equal(sel.anchorGateId, "full-green-1");
    assert.deepEqual(sel.files, ["src/c.ts"]);
    assert.equal(sel.label, "RELATED GATE (1 files) — full confirmation pending");
  } finally {
    cleanup();
  }
});

// 6. Known failures are NEVER included in the unresolved set
await test("known/pre-existing failures and slow timeout-rerun passes are excluded from unresolved set", () => {
  const knownEntries = [
    { file: "tests/preexisting.test.ts", title: "old broken test" },
  ];
  // Case A: classifyRedGate returns BASELINE_EXONERATED
  const exonerated = extractUnresolvedTestFiles({
    gate: { ok: false, slowFiles: [] },
    redGate: { classification: "BASELINE_EXONERATED", failures: [] },
    knownEntries,
  });
  assert.deepEqual(exonerated, []);

  // Case B: mixed known + new + slow-under-load
  const mixed = extractUnresolvedTestFiles({
    gate: { ok: false, slowFiles: ["tests/slow.test.ts"] },
    redGate: {
      classification: "ISOLATED",
      failures: [
        { file: "tests/preexisting.test.ts", title: "old broken test" },
        { file: "tests/slow.test.ts", title: "slow test" },
        { file: "tests/new-regression.test.ts", title: "new bug" },
      ],
    },
    knownEntries,
  });
  assert.deepEqual(mixed, ["tests/new-regression.test.ts"]);

  // Case C: updateUnresolvedTests with BASELINE_EXONERATED clears unresolved
  const cleared = updateUnresolvedTests({
    prevUnresolved: ["tests/new-regression.test.ts"],
    gate: { ok: false, baselineExonerated: true },
    redGate: { classification: "BASELINE_EXONERATED", failures: [] },
    wasRelated: false,
  });
  assert.deepEqual(cleared, []);
});

// 7. Full-gate triggers: delete, rename, .md, .json, shared config, > max_files, empty selection
await test("full-gate triggers force full on delete, rename, .md/.json, shared config, > max_files, and empty selection", () => {
  const { dir, git, cleanup } = makeTempGitRepo();
  try {
    const config = {
      gates: {
        retry_gate: "related",
        commands: ["npx vitest run"],
        retry_max_files: 2,
      },
    };
    const phaseKey = "011:standalone:phase-1";
    const makeAnchorState = () => {
      const s = {};
      recordPhaseGateForRelatedRetry({
        config,
        state: s,
        phaseKey,
        gate: { ok: true, commands: config.gates.commands },
        repo: dir,
      });
      return s;
    };

    // Empty selection (no changes, no unresolved) -> full
    {
      const s = makeAnchorState();
      const sel = selectRetryGate({ config, state: s, phaseKey, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "empty_selection");
    }

    // .css non-data change -> full non_code_file
    {
      const s = makeAnchorState();
      fs.writeFileSync(path.join(dir, "styles.css"), "body { color: red; }\n");
      const sel = selectRetryGate({ config, state: s, phaseKey, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "non_code_file");
      fs.unlinkSync(path.join(dir, "styles.css"));
    }

    // .md allowed data change under vitest -> related
    {
      const s = makeAnchorState();
      fs.writeFileSync(path.join(dir, "README.md"), "# updated\n");
      const sel = selectRetryGate({ config, state: s, phaseKey, repo: dir });
      assert.equal(sel.mode, "related");
      assert.deepEqual(sel.dataFiles, ["README.md"]);
      git("checkout", "--", "README.md");
    }

    // package.json -> full shared_or_config_path
    {
      const s = makeAnchorState();
      fs.writeFileSync(path.join(dir, "package.json"), '{"name":"tmp2"}\n');
      const sel = selectRetryGate({ config, state: s, phaseKey, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "shared_or_config_path");
      git("checkout", "--", "package.json");
    }

    // Shared config file (vitest.config.ts is .ts code, but matches retry_full_gate_paths) -> full
    {
      const s = makeAnchorState();
      fs.writeFileSync(path.join(dir, "vitest.config.ts"), "export default { test: {} };\n");
      const sel = selectRetryGate({ config, state: s, phaseKey, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "shared_or_config_path");
      git("checkout", "--", "vitest.config.ts");
    }

    // Deleted tracked file -> full
    {
      const s = makeAnchorState();
      fs.unlinkSync(path.join(dir, "src", "c.ts"));
      const sel = selectRetryGate({ config, state: s, phaseKey, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "deleted_or_renamed");
      git("checkout", "--", "src/c.ts");
    }

    // Renamed file (git mv) -> full
    {
      const s = makeAnchorState();
      git("mv", "src/c.ts", "src/c-renamed.ts");
      const sel = selectRetryGate({ config, state: s, phaseKey, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "deleted_or_renamed");
      git("mv", "src/c-renamed.ts", "src/c.ts");
    }

    // > retry_max_files (3 files changed, max is 2) -> full
    {
      const s = makeAnchorState();
      fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 11;\n");
      fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 22;\n");
      fs.writeFileSync(path.join(dir, "src", "c.ts"), "export const c = 33;\n");
      const sel = selectRetryGate({ config, state: s, phaseKey, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "too_many_files");
      git("checkout", "--", "src/a.ts", "src/b.ts", "src/c.ts");
    }
  } finally {
    cleanup();
  }
});

// 8. Digest change (retry_gate or gate command changed) -> full
await test("changing retry_gate or gate commands invalidates anchor digest and forces full", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config1 = {
      gates: {
        retry_gate: "related",
        commands: ["npx vitest run"],
      },
    };
    const state = {};
    const phaseKey = "011:standalone:phase-2";
    recordPhaseGateForRelatedRetry({
      config: config1,
      state,
      phaseKey,
      gate: { ok: true, commands: config1.gates.commands },
      repo: dir,
    });
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 7;\n");

    // Same config -> related
    assert.equal(selectRetryGate({ config: config1, state, phaseKey, repo: dir }).mode, "related");

    // Gate command changed -> config_digest_changed -> full
    const config2 = {
      gates: {
        retry_gate: "related",
        commands: ["npx tsc --noEmit", "npx vitest run"],
      },
    };
    assert.notEqual(relatedGateConfigDigest(config1), relatedGateConfigDigest(config2));
    const sel2 = selectRetryGate({ config: config2, state, phaseKey, repo: dir });
    assert.equal(sel2.mode, "full");
    assert.equal(sel2.reason, "config_digest_changed");

    // Switching retry_gate back to "full" -> full (disabled)
    const config3 = {
      gates: {
        retry_gate: "full",
        commands: ["npx vitest run"],
      },
    };
    const sel3 = selectRetryGate({ config: config3, state, phaseKey, repo: dir });
    assert.equal(sel3.mode, "full");
    assert.equal(sel3.reason, "disabled");
  } finally {
    cleanup();
  }
});

// 9. Anchor persisted across resume (JSON round-trip) and reused
await test("anchor and unresolved set persist across JSON state round-trip (resume)", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    const config = {
      gates: {
        retry_gate: "related",
        commands: ["npx vitest run"],
      },
    };
    const state = {};
    const phaseKey = "011:standalone:phase-3";
    recordPhaseGateForRelatedRetry({
      config,
      state,
      phaseKey,
      gate: { ok: false, commands: config.gates.commands, results: [{ command: "npx vitest run", ok: false }] },
      redGate: { classification: "ISOLATED", failures: [{ file: "tests/a.test.ts", title: "fails" }] },
      repo: dir,
      gateId: "full-before-resume",
    });

    // Simulate process exit & resume by serializing state to disk and reloading
    const reloaded = JSON.parse(JSON.stringify(state));
    fs.writeFileSync(path.join(dir, "src", "b.ts"), "export const b = 99;\n");

    const sel = selectRetryGate({ config, state: reloaded, phaseKey, repo: dir });
    assert.equal(sel.mode, "related");
    assert.equal(sel.anchorGateId, "full-before-resume");
    assert.deepEqual(sel.files, ["src/b.ts", "tests/a.test.ts"]);

    // Clearing state on phase close removes the anchor
    clearRelatedGateState(reloaded);
    assert.equal(reloaded[RELATED_GATE_STATE_KEY], undefined);
  } finally {
    cleanup();
  }
});

// 10. WATCH-REPORT gate row says `RELATED GATE (N files)` (vs normal for full)
await test("WATCH-REPORT gateRow displays RELATED GATE (N files) for related gates and normal for full gates", () => {
  assert.equal(formatRelatedGateLabel(3, { pendingConfirmation: false }), "RELATED GATE (3 files)");
  assert.equal(
    formatRelatedGateLabel(3),
    "RELATED GATE (3 files) — full confirmation pending"
  );

  const relRow = gateRow({
    status: "completed",
    ok: true,
    label: formatRelatedGateLabel(3),
    relatedGate: { fileCount: 3, files: ["src/a.ts", "src/b.ts", "tests/a.test.ts"], anchorGateId: "full-1" },
    commands: ["npx tsc --noEmit", 'npx vitest related --run "src/a.ts"'],
    results: [
      { command: "npx tsc --noEmit", ok: true, exitCode: 0, durationMs: 1200 },
      { command: 'npx vitest related --run "src/a.ts"', ok: true, exitCode: 0, durationMs: 2500 },
    ],
    durationMs: 3700,
  }, {}, "Phase 1");
  assert.ok(relRow.note.includes("RELATED GATE (3 files)"), relRow.note);

  const fullRow = gateRow({
    status: "completed",
    ok: true,
    label: null,
    commands: ["npx vitest run"],
    results: [{ command: "npx vitest run", ok: true, exitCode: 0, durationMs: 5000 }],
    durationMs: 5000,
  }, {}, "Phase 1");
  assert.ok(!fullRow.note.includes("RELATED GATE"), fullRow.note);
});

// 11. Full confirmation gate runs for provisional verifier approval and blocks close on failure
await test("runFullConfirmationGate runs full gate for pendingConfirmation and blocks close on failure", async () => {
  const c = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
  const s = { phaseIndex: 0 };
  const cp = { deltaDigest: "d1" };
  const phaseKey = "011:standalone:phase-0";

  // No pending confirmation -> does NOT run extra full gate
  let called = 0;
  const noOp = await runFullConfirmationGate({
    c, s, checkpoint: cp, pending: null,
    phase: { name: "P1" }, phaseTasks: [], phaseBaselineKey: "b1",
    mission: "011", missionDir: null, relatedGatePhaseKey: phaseKey,
    runFullGate: async () => { called += 1; return { ok: true }; },
  });
  assert.equal(noOp.ok, true);
  assert.equal(noOp.ranConfirmation, false);
  assert.equal(called, 0);

  // Pending confirmation -> runs full gate; PASS allows close
  const pending = { phaseKey, attempt: 2, verifierRunId: "v-1", verifierFindings: [] };
  const passRes = await runFullConfirmationGate({
    c, s, checkpoint: cp, pending,
    phase: { name: "P1" }, phaseTasks: [], phaseBaselineKey: "b1",
    mission: "011", missionDir: null, relatedGatePhaseKey: phaseKey,
    runFullGate: async () => { called += 1; return { ok: true, commands: ["npx vitest run"], results: [{ command: "npx vitest run", ok: true }] }; },
  });
  assert.equal(called, 1);
  assert.equal(passRes.ok, true);
  assert.equal(passRes.ranConfirmation, true);

  // Pending confirmation -> runs full gate; FAIL blocks phase close
  const failRes = await runFullConfirmationGate({
    c, s, checkpoint: cp, pending,
    phase: { name: "P1" }, phaseTasks: [], phaseBaselineKey: "b1",
    mission: "011", missionDir: null, relatedGatePhaseKey: phaseKey,
    runFullGate: async () => { called += 1; return { ok: false, command: "npx vitest run", commands: ["npx vitest run"], results: [{ command: "npx vitest run", ok: false, exitCode: 1, tail: "FAIL tests/other.test.ts" }] }; },
  });
  assert.equal(called, 2);
  assert.equal(failRes.ok, false);
  assert.equal(failRes.ranConfirmation, true);
});

// 12. Structural check: both standalone and SpecKit twin loops are wired
await test("both standalone and SpecKit loops wire relatedGatePhaseKey, recordPhaseGateForRelatedRetry, runFullConfirmationGate, and carryRelatedGateAnchorToNextPhase", () => {
  const src = fs.readFileSync(path.join(repoRoot, "scripts", "autopilot.mjs"), "utf8");
  assert.ok(src.includes("`${mission}:standalone:phase-${s.phaseIndex}`"), "missing standalone relatedGatePhaseKey");
  assert.ok(src.includes("`${missionIdentity}:speckit:phase-${s.phaseIndex}`"), "missing SpecKit relatedGatePhaseKey");

  const countOccurrences = (needle) => src.split(needle).length - 1;
  assert.ok(countOccurrences("recordPhaseGateForRelatedRetry({") >= 3, "expected recordPhaseGateForRelatedRetry in helper + both loops");
  assert.ok(countOccurrences("runFullConfirmationGate({") >= 2, "expected runFullConfirmationGate in both loops");
  assert.ok(countOccurrences("recordPendingConfirmation(s,{") >= 1, "expected recordPendingConfirmation in provisional helper");
  assert.ok(countOccurrences("recordProvisionalVerifierPass({") >= 4, "expected recordProvisionalVerifierPass in normal + skip paths of both loops");
  assert.ok(countOccurrences("getPendingConfirmation(s,relatedGatePhaseKey)") >= 2, "expected getPendingConfirmation in both loops");
  assert.ok(countOccurrences("carryRelatedGateAnchorToNextPhase(s,") >= 2, "expected carryRelatedGateAnchorToNextPhase in both loops");
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
