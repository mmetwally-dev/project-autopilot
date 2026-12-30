import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  buildBaselineCommandList,
  detectUncoveredTsconfigs,
  collectCoveredTsconfigs,
  matchesBaselineSkip,
  isSettingsOnlyTsconfig,
  parseJsonc,
  classifyBaselineRun,
  formatBaselineStopMessage,
  baselineCommandTimeoutMs,
  DEFAULT_AUTO_BASELINE_TIMEOUT_MS,
  AUTO_DETECTED_SKIP_HINT,
  autoSkipHint,
  NODE_MODULES_ONLY_TS_NOTE,
} from "./baseline-check.mjs";
import { DEFAULTS, toRuntimeConfig, toNewLayoutConfig } from "./config-layout.mjs";
import { validateNewConfig } from "./config-validation.mjs";
import { buildEffectiveConfig, renderConfigShow } from "./config-show.mjs";
import { buildReportModel, renderReport } from "./watch-report.mjs";

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`PASS: ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL: ${name}`);
    console.error(err?.stack || err);
  }
}

function makeTempDir(prefix = "ap-baseline2-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(obj, null, 2) + "\n");
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

// 1. Large monorepo: uncovered tsconfigs found; covered/settings-only/excluded-folder skipped
await test("detectUncoveredTsconfigs finds uncovered tsconfigs and skips covered, settings-only, and excluded folders", () => {
  const dir = makeTempDir();
  try {
    // Root package.json with npm run chain -> --workspace=apps/web -> tsc --noEmit
    writeJson(path.join(dir, "package.json"), {
      name: "monorepo",
      workspaces: ["apps/*", "packages/*"],
      scripts: {
        "type-check": "npm run type-check:web",
        "type-check:web": "npm run type-check --workspace=apps/web",
      },
    });
    writeJson(path.join(dir, "apps/web/package.json"), {
      name: "@app/web",
      scripts: {
        "type-check": "tsc --noEmit",
      },
    });

    // Covered by apps/web npm run type-check (bare tsc in apps/web)
    writeJson(path.join(dir, "apps/web/tsconfig.json"), { include: ["src/**/*.ts"] });

    // Settings-only configs (no include/files, or empty files + references) -> MUST be skipped
    writeFile(
      path.join(dir, "tsconfig.base.json"),
      `{\n  // shared base settings only\n  "compilerOptions": { "strict": true, }\n}\n`
    );
    writeJson(path.join(dir, "tsconfig.solution.json"), {
      files: [],
      references: [{ path: "./packages/core" }],
    });

    // Uncovered real configs -> MUST be detected
    writeJson(path.join(dir, "tsconfig.e2e.json"), { include: ["tests/e2e/**/*.ts"] });
    writeJson(path.join(dir, "packages/core/tsconfig.json"), { include: ["src"] });
    writeJson(path.join(dir, "packages/db/tsconfig.json"), { files: ["src/index.ts"] });

    // Excluded folders -> MUST be skipped
    for (const folder of ["node_modules/pkg", ".next/types", "dist", "build", "coverage", ".autopilot/scratch", "tmp", "fixtures/sub"]) {
      writeJson(path.join(dir, folder, "tsconfig.json"), { include: ["src"] });
    }

    const config = {
      gates: {
        commands: ["npm run type-check"],
      },
    };
    const detected = detectUncoveredTsconfigs(dir, config);
    assert.deepEqual(
      detected.map((e) => e.tsconfig),
      ["packages/core/tsconfig.json", "packages/db/tsconfig.json", "tsconfig.e2e.json"]
    );
    assert.deepEqual(
      detected.map((e) => ({ kind: e.kind, command: e.command, note: e.note })),
      [
        { kind: "auto", command: "npx tsc --noEmit -p packages/core/tsconfig.json", note: "auto-detected" },
        { kind: "auto", command: "npx tsc --noEmit -p packages/db/tsconfig.json", note: "auto-detected" },
        { kind: "auto", command: "npx tsc --noEmit -p tsconfig.e2e.json", note: "auto-detected" },
      ]
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 2. Covered by `tsc -p <file>` and bare `tsc` at root
await test("collectCoveredTsconfigs covers tsc -p <file>, bare tsc at root, and npm run --workspace", () => {
  const dir = makeTempDir();
  try {
    writeJson(path.join(dir, "tsconfig.json"), { include: ["src"] });
    writeJson(path.join(dir, "tsconfig.custom.json"), { include: ["custom"] });
    writeJson(path.join(dir, "tsconfig.uncovered.json"), { include: ["other"] });

    const covered1 = collectCoveredTsconfigs(dir, ["npx tsc --noEmit", "npx tsc --noEmit -p tsconfig.custom.json"]);
    assert.equal(covered1.has("tsconfig.json"), true);
    assert.equal(covered1.has("tsconfig.custom.json"), true);
    assert.equal(covered1.has("tsconfig.uncovered.json"), false);

    const detected = detectUncoveredTsconfigs(dir, {
      gates: { commands: ["npx tsc --noEmit", "npx tsc --noEmit -p tsconfig.custom.json"] },
    });
    assert.deepEqual(detected.map((d) => d.tsconfig), ["tsconfig.uncovered.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 3. baseline_skip exact path and glob patterns
await test("tests.baseline_skip honours both exact paths and globs", () => {
  const dir = makeTempDir();
  try {
    writeJson(path.join(dir, "tsconfig.e2e.json"), { include: ["tests/e2e"] });
    writeJson(path.join(dir, "packages/legacy/tsconfig.json"), { include: ["src"] });
    writeJson(path.join(dir, "packages/legacy/sub/tsconfig.test.json"), { include: ["test"] });
    writeJson(path.join(dir, "packages/core/tsconfig.json"), { include: ["src"] });

    assert.equal(matchesBaselineSkip("tsconfig.e2e.json", ["tsconfig.e2e.json"]), true);
    assert.equal(matchesBaselineSkip("packages/legacy/sub/tsconfig.test.json", ["packages/legacy/**"]), true);
    assert.equal(matchesBaselineSkip("packages/core/tsconfig.json", ["packages/legacy/**"]), false);

    const detected = detectUncoveredTsconfigs(dir, {
      tests: {
        baseline_skip: ["tsconfig.e2e.json", "packages/legacy/**"],
      },
    });
    assert.deepEqual(detected.map((d) => d.tsconfig), ["packages/core/tsconfig.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 4. Extra commands run with kind "extra" and duplicates across gate/final/extra/auto run once (first kind wins)
await test("buildBaselineCommandList appends baseline_extra_commands (kind extra) and de-duplicates across gate/final/extra/auto", () => {
  const cfg = {
    gates: {
      commands: ["npm test", "npx tsc --noEmit -p tsconfig.e2e.json"],
      final_commands: ["npm run build"],
      baseline_extra_commands: ["npm run build", "pytest -q", "pytest -q"],
    },
  };
  const autoEntries = [
    { kind: "auto", command: "npx tsc --noEmit -p tsconfig.e2e.json", note: "auto-detected" },
    { kind: "auto", command: "npx tsc --noEmit -p packages/core/tsconfig.json", note: "auto-detected" },
  ];
  const list = buildBaselineCommandList(cfg, autoEntries);
  assert.deepEqual(
    list.map((e) => ({ kind: e.kind, command: e.command })),
    [
      { kind: "gate", command: "npm test" },
      { kind: "gate", command: "npx tsc --noEmit -p tsconfig.e2e.json" },
      { kind: "final", command: "npm run build" },
      { kind: "extra", command: "pytest -q" },
      { kind: "auto", command: "npx tsc --noEmit -p packages/core/tsconfig.json" },
    ]
  );
});

// 5. Failing auto-detected row NOTE + stop message + WATCH-REPORT show exact skip hint
await test("failing auto-detected row, stop message, and WATCH-REPORT show the baseline_skip hint", () => {
  const tsLog = "tests/e2e/expiry-popup-multitab.spec.ts(12,5): error TS2339: Property 'foo' does not exist.\n";
  const entries = [
    { index: 0, kind: "auto", command: "npx tsc --noEmit -p tsconfig.e2e.json", note: "auto-detected" },
  ];
  const results = [
    { command: "npx tsc --noEmit -p tsconfig.e2e.json", ok: false, exitCode: 2, durationMs: 4000, tail: tsLog },
  ];
  const classified = classifyBaselineRun({ entries, results });
  assert.equal(classified.ok, false);
  // Backlog #5: a real type error must NOT invite skipping the check.
  assert.ok(!classified.results[0].note.includes("baseline_skip"), `no skip hint on a real error, got: ${classified.results[0].note}`);

  const stopMsg = formatBaselineStopMessage(classified, { acceptAvailable: false });
  assert.ok(!stopMsg.includes("baseline_skip"), `no skip hint on a real error, got:\n${stopMsg}`);
  assert.ok(stopMsg.includes("tests/e2e/expiry-popup-multitab.spec.ts:12 TS2339"));

  // WATCH-REPORT renders failing auto row with the hint
  const model = buildReportModel({
    state: { mission: "001-auto", phase: "escalated", step: "baseline_red" },
    events: [
      { type: "baseline_start", at: "2026-12-11T15:00:00+03:00", entries },
      {
        type: "baseline_result",
        at: "2026-12-11T15:00:04+03:00",
        ok: false,
        skipped: false,
        passedCount: 0,
        failedCount: 1,
        infraCount: 0,
        hasInfraFailure: false,
        results: classified.results,
        failureSummary: classified.failureSummary,
      },
    ],
  });
  const report = renderReport(model);
  assert.ok(!report.includes("baseline_skip"));
  assert.ok(report.includes("auto"));
});

// 6. End-to-end runMissionBaselineCheck runs extra + auto-detected commands in a temp git repo
await test("runMissionBaselineCheck executes baseline_extra_commands and auto-detected uncovered tsconfigs", () => {
  const dir = makeTempDir();
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    writeJson(path.join(dir, "tsconfig.e2e.json"), { include: ["tests/e2e"] });
    writeFile(path.join(dir, "extra-check.mjs"), "import fs from 'node:fs'; fs.appendFileSync('.autopilot/ran.log', 'extra\\n');\n");
    execFileSync("git", ["add", "tsconfig.e2e.json", "extra-check.mjs"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    const scriptFile = path.join(dir, ".tmp-part2-driver.mjs");
    const autopilotUrl = new URL("./autopilot.mjs", import.meta.url).href;
    fs.writeFileSync(scriptFile, `
      import fs from "node:fs";
      import path from "node:path";
      import assert from "node:assert/strict";
      import { runMissionBaselineCheck } from ${JSON.stringify(autopilotUrl)};
      const repo = process.cwd();
      const missionDir = path.join(repo, ".autopilot", "missions", "001-p2");
      fs.mkdirSync(missionDir, { recursive: true });
      const c = {
        gates: {
          network_isolation: false,
          commands: [],
          baseline_extra_commands: ["node extra-check.mjs"],
          baseline_skip: [],
        },
      };
      const s = {
        mission: "001-p2",
        missionDir,
        phase: "planning",
        command: { name: "run", stopAfter: null },
        baselineCheck: { status: "pending" },
      };
      let capturedEntries = null;
      const res = await runMissionBaselineCheck(c, s, {
        resumePhase: "planning",
        stage: null,
        gatesFn: async (_c, _s, opts) => {
          capturedEntries = opts.baselineEntries;
          return {
            ok: true,
            commands: opts.commands,
            results: opts.commands.map((command) => ({ command, ok: true, exitCode: 0, durationMs: 10, tail: "" })),
          };
        },
        saveStateFn: () => {},
        refreshFn: () => {},
      });
      assert.equal(res.ok, true);
      assert.deepEqual(
        capturedEntries.map((e) => ({ kind: e.kind, command: e.command })),
        [
          { kind: "extra", command: "node extra-check.mjs" },
          { kind: "auto", command: "npx tsc --noEmit -p tsconfig.e2e.json" },
        ]
      );
    `);
    try {
      execFileSync(process.execPath, [scriptFile, "--repo", dir], {
        cwd: dir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } finally {
      try { fs.unlinkSync(scriptFile); } catch {}
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 7. Config layout, validation, schema, docs, and ap config show for baseline_extra_commands & baseline_skip
await test("config layout, validation, schema, docs, and config-show support baseline_extra_commands and baseline_skip", () => {
  assert.deepEqual(DEFAULTS.tests.baseline_extra_commands, []);
  assert.deepEqual(DEFAULTS.tests.baseline_skip, []);

  const rt = toRuntimeConfig({
    tests: {
      baseline_extra_commands: ["pytest -q"],
      baseline_skip: ["tsconfig.e2e.json", "packages/legacy/**"],
    },
  });
  assert.deepEqual(rt.gates.baseline_extra_commands, ["pytest -q"]);
  assert.deepEqual(rt.gates.baseline_skip, ["tsconfig.e2e.json", "packages/legacy/**"]);

  const back = toNewLayoutConfig(rt);
  assert.deepEqual(back.tests.baseline_extra_commands, ["pytest -q"]);
  assert.deepEqual(back.tests.baseline_skip, ["tsconfig.e2e.json", "packages/legacy/**"]);

  const valid = validateNewConfig({
    tests: {
      baseline_extra_commands: ["pytest -q"],
      baseline_skip: ["tsconfig.e2e.json"],
    },
  });
  assert.equal(valid.valid, true, JSON.stringify(valid.errors));

  const badExtraType = validateNewConfig({ tests: { baseline_extra_commands: "pytest" } });
  assert.equal(badExtraType.valid, false);
  const badExtraElem = validateNewConfig({ tests: { baseline_extra_commands: [42] } });
  assert.equal(badExtraElem.valid, false);
  const badSkipType = validateNewConfig({ tests: { baseline_skip: "tsconfig.e2e.json" } });
  assert.equal(badSkipType.valid, false);
  const badSkipElem = validateNewConfig({ tests: { baseline_skip: [true] } });
  assert.equal(badSkipElem.valid, false);

  // ap config show renders both keys
  const eff = buildEffectiveConfig({
    tests: {
      baseline_extra_commands: ["pytest -q"],
      baseline_skip: ["tsconfig.e2e.json"],
    },
  });
  const showExtra = renderConfigShow(eff, { showOnly: "tests.baseline_extra_commands" });
  assert.ok(showExtra.includes('tests.baseline_extra_commands: ["pytest -q"] [from config.json]'), showExtra);
  const showSkip = renderConfigShow(eff, { showOnly: "tests.baseline_skip" });
  assert.ok(showSkip.includes('tests.baseline_skip: ["tsconfig.e2e.json"] [from config.json]'), showSkip);

  // Schema & docs/configuration.md include both keys
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const schema = JSON.parse(fs.readFileSync(path.join(root, "config.schema.json"), "utf8"));
  assert.equal(schema.properties.tests.properties.baseline_extra_commands.type, "array");
  assert.equal(schema.properties.tests.properties.baseline_skip.type, "array");
  const docs = fs.readFileSync(path.join(root, "docs", "configuration.md"), "utf8");
  assert.ok(docs.includes("`tests.baseline_extra_commands`"));
  assert.ok(docs.includes("`tests.baseline_skip`"));

  // parseJsonc + isSettingsOnlyTsconfig sanity
  assert.equal(isSettingsOnlyTsconfig(parseJsonc('{ /* comment */ "compilerOptions": { "strict": true, } }')), true);
  assert.equal(isSettingsOnlyTsconfig(parseJsonc('{ "include": ["src"] }')), false);
});

// 8. Follow-up 1: exit 134 heap OOM + exit 137 -> infrastructure (never acceptable), auto rows include skip hint
await test("exit 134 with heap OOM and exit 137 classify as infrastructure with crash reason and auto skip hint", () => {
  const oomEntry = { index: 0, kind: "auto", command: "npx tsc --noEmit -p tsconfig.json", note: "auto-detected" };
  const oomResult = {
    command: "npx tsc --noEmit -p tsconfig.json",
    ok: false,
    exitCode: 134,
    durationMs: 209000,
    tail: "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\n",
  };
  const clsOom = classifyBaselineRun({ entries: [oomEntry], results: [oomResult] });
  assert.equal(clsOom.ok, false);
  assert.equal(clsOom.hasInfraFailure, true);
  assert.equal(clsOom.canAccept, false);
  assert.equal(clsOom.results[0].infra, true);
  assert.equal(clsOom.results[0].infraReason, "command crashed (exit 134, out of memory)");
  assert.ok(clsOom.results[0].note.includes("command crashed (exit 134, out of memory)"));
  assert.ok(clsOom.results[0].note.includes(autoSkipHint(oomEntry.command)));
  assert.ok(clsOom.results[0].note.includes('add "tsconfig.json" to `tests.baseline_skip`'), clsOom.results[0].note);

  const stopOom = formatBaselineStopMessage(clsOom, { acceptAvailable: true });
  assert.ok(stopOom.includes("[infrastructure] command crashed (exit 134, out of memory)"));
  assert.ok(stopOom.includes(autoSkipHint(oomEntry.command)));
  assert.ok(!stopOom.includes("--accept-baseline"), "infra crash must never be acceptable");

  const killEntry = { index: 0, kind: "gate", command: "npm test" };
  const killResult = { command: "npm test", ok: false, exitCode: 137, durationMs: 5000, tail: "Killed\n" };
  const clsKill = classifyBaselineRun({ entries: [killEntry], results: [killResult] });
  assert.equal(clsKill.hasInfraFailure, true);
  assert.equal(clsKill.canAccept, false);
  assert.equal(clsKill.results[0].infra, true);
  assert.equal(clsKill.results[0].infraReason, "command crashed (exit 137, killed)");
});

// 9. Follow-up 1: node_modules-only TS errors vs mixed node_modules + src errors
await test("tsc errors only under node_modules get skipLibCheck note; mixed node_modules + src errors get normal note", () => {
  const libOnlyLog = [
    "node_modules/@electric-sql/pglite/dist/pglite-1.d.ts(10,5): error TS2503: Cannot find namespace 'Emscripten'.",
    "node_modules/@electric-sql/pglite/dist/pglite-2.d.ts(22,3): error TS2503: Cannot find namespace 'Emscripten'.",
  ].join("\n");
  const autoEntry = { index: 0, kind: "auto", command: "npx tsc --noEmit -p packages/db/tsconfig.json", note: "auto-detected" };
  const clsLib = classifyBaselineRun({
    entries: [autoEntry],
    results: [{ command: autoEntry.command, ok: false, exitCode: 2, durationMs: 4000, tail: libOnlyLog }],
  });
  assert.equal(clsLib.ok, false);
  assert.equal(clsLib.hasInfraFailure, false, "node_modules-only TS errors remain a real failure, not infra");
  assert.equal(clsLib.results[0].nodeModulesOnly, true);
  assert.ok(clsLib.results[0].note.includes(NODE_MODULES_ONLY_TS_NOTE));
  assert.ok(!clsLib.results[0].note.includes("baseline_skip"));
  const stopLib = formatBaselineStopMessage(clsLib, { acceptAvailable: false });
  assert.ok(stopLib.includes(NODE_MODULES_ONLY_TS_NOTE));
  assert.ok(!stopLib.includes("baseline_skip"));

  const mixedLog = [
    "node_modules/@electric-sql/pglite/dist/pglite-1.d.ts(10,5): error TS2503: Cannot find namespace 'Emscripten'.",
    "packages/db/src/client.ts(18,9): error TS2322: Type 'string' is not assignable to type 'number'.",
  ].join("\n");
  const clsMixed = classifyBaselineRun({
    entries: [autoEntry],
    results: [{ command: autoEntry.command, ok: false, exitCode: 2, durationMs: 4000, tail: mixedLog }],
  });
  assert.equal(clsMixed.ok, false);
  assert.equal(clsMixed.results[0].nodeModulesOnly, false);
  assert.ok(!clsMixed.results[0].note.includes(NODE_MODULES_ONLY_TS_NOTE), `mixed errors must not use skipLibCheck note: ${clsMixed.results[0].note}`);
  assert.ok(clsMixed.results[0].note.includes("2 errors"));
  assert.ok(!clsMixed.results[0].note.includes("baseline_skip"));
});

// 10. Follow-up 1: auto row timeout defaults to 15 min (or gate timeout) and classifies as infrastructure
await test("auto row timeout defaults to 15 min, respects gate timeout, and classifies timedOut as infrastructure", () => {
  assert.equal(baselineCommandTimeoutMs({ kind: "auto" }, {}), DEFAULT_AUTO_BASELINE_TIMEOUT_MS);
  assert.equal(DEFAULT_AUTO_BASELINE_TIMEOUT_MS, 15 * 60 * 1000);
  assert.equal(baselineCommandTimeoutMs({ kind: "gate" }, {}), null);
  assert.equal(baselineCommandTimeoutMs({ kind: "auto" }, { gates: { timeout_ms: 300000 } }), 300000);

  const autoEntry = { index: 0, kind: "auto", command: "npx tsc --noEmit -p tsconfig.json", note: "auto-detected" };
  const timedOutRes = {
    command: autoEntry.command,
    ok: false,
    exitCode: 124,
    timedOut: true,
    timeoutMs: DEFAULT_AUTO_BASELINE_TIMEOUT_MS,
    durationMs: DEFAULT_AUTO_BASELINE_TIMEOUT_MS,
    tail: "",
  };
  const cls = classifyBaselineRun({ entries: [autoEntry], results: [timedOutRes] });
  assert.equal(cls.ok, false);
  assert.equal(cls.hasInfraFailure, true);
  assert.equal(cls.canAccept, false);
  assert.equal(cls.results[0].infra, true);
  assert.equal(cls.results[0].infraReason, "timed out after 15 min");
  assert.ok(cls.results[0].note.includes("timed out after 15 min"));
  assert.ok(cls.results[0].note.includes(autoSkipHint(autoEntry.command)));
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
