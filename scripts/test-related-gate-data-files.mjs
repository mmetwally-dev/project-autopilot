#!/usr/bin/env node
// Backlog #6 part (e): allow vitest related gates for data/docs files
// (.json, .md, .mdx, .sql, .yaml, .yml, .txt, .csv) + path-reader scan.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { gateRow } from "./watch-report.mjs";
import {
  RELATED_GATE_DATA_EXTS,
  formatFullGateReasonLabel,
  formatRelatedGateLabel,
  recordPhaseGateForRelatedRetry,
  selectRetryGate,
} from "./related-gate.mjs";

function runGuardedCommand(cwd, command) {
  return spawnSync("sh", ["-c", command], { cwd, encoding: "utf8", shell: false });
}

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

function makeTempGitRepo(setupFn = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-rg-data-"));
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
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "tmp-data-gate", type: "module" }) + "\n");
  fs.writeFileSync(path.join(dir, "vitest.config.ts"), "export default {};\n");
  fs.writeFileSync(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  fs.writeFileSync(path.join(dir, "tests", "unrelated.test.ts"), "test('unrelated', () => {});\n");
  if (typeof setupFn === "function") setupFn(dir, git);
  git("add", ".");
  git("commit", "-q", "-m", "init");
  return { dir, git, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function seedPassingAnchor(config, dir, phaseKey = "016:standalone:phase-0") {
  const state = {};
  const ok = recordPhaseGateForRelatedRetry({
    config,
    state,
    phaseKey,
    gate: { ok: true, commands: config.gates.commands },
    repo: dir,
    gateId: "full-anchor-0",
  });
  assert.equal(ok, true);
  return state;
}

// 1. Constant check
await test("RELATED_GATE_DATA_EXTS matches the allowed data/docs extensions", () => {
  assert.deepEqual(RELATED_GATE_DATA_EXTS, [".json", ".md", ".mdx", ".sql", ".yaml", ".yml", ".txt", ".csv"]);
});

// 2. JSON change + test importing it -> related, json in inputs
await test("json change with importing test selects related mode with json in inputs", () => {
  const { dir, cleanup } = makeTempGitRepo((d) => {
    fs.mkdirSync(path.join(d, "data"), { recursive: true });
    fs.writeFileSync(path.join(d, "data", "config.json"), '{"v":1}\n');
    fs.writeFileSync(path.join(d, "tests", "import-json.test.ts"), 'import cfg from "../data/config.json";\ntest("cfg", () => expect(cfg.v).toBe(1));\n');
  });
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = seedPassingAnchor(config, dir, phaseKey);

    fs.writeFileSync(path.join(dir, "data", "config.json"), '{"v":2}\n');
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel.mode, "related");
    assert.deepEqual(sel.dataFiles, ["data/config.json"]);
    assert.deepEqual(sel.pathReaders, []);
    assert.deepEqual(sel.files, ["data/config.json"]);
    assert.equal(sel.commands[0], 'npx vitest related --run "data/config.json"');
  } finally {
    cleanup();
  }
});

// 3. JSON + test doing readFileSync by full repo-relative path -> added as path reader
await test("json change finds test reading it via readFileSync by full repo-relative path", () => {
  const { dir, cleanup } = makeTempGitRepo((d) => {
    fs.mkdirSync(path.join(d, "data"), { recursive: true });
    fs.writeFileSync(path.join(d, "data", "items.json"), '[{"id":1}]\n');
    fs.writeFileSync(
      path.join(d, "tests", "fs-fullpath.test.ts"),
      'import { readFileSync } from "node:fs";\ntest("read", () => { JSON.parse(readFileSync("data/items.json", "utf8")); });\n'
    );
  });
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = seedPassingAnchor(config, dir, phaseKey);

    fs.writeFileSync(path.join(dir, "data", "items.json"), '[{"id":2}]\n');
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel.mode, "related");
    assert.deepEqual(sel.dataFiles, ["data/items.json"]);
    assert.deepEqual(sel.pathReaders, ["tests/fs-fullpath.test.ts"]);
    assert.deepEqual(sel.pathReaderTests, ["tests/fs-fullpath.test.ts"]);
    assert.deepEqual(sel.pathReaderSources, []);
    assert.deepEqual(sel.files, ["data/items.json", "tests/fs-fullpath.test.ts"]);
  } finally {
    cleanup();
  }
});

// 4. path.join("apps","web","messages","ar.json") reader found
await test('finds path.join("apps","web","messages","ar.json") reader', () => {
  const { dir, cleanup } = makeTempGitRepo((d) => {
    fs.mkdirSync(path.join(d, "apps", "web", "messages"), { recursive: true });
    fs.writeFileSync(path.join(d, "apps", "web", "messages", "ar.json"), '{"hi":"مرحبا"}\n');
    fs.writeFileSync(
      path.join(d, "tests", "messages-join.test.ts"),
      'import fs from "node:fs";\nimport path from "node:path";\ntest("ar", () => { fs.readFileSync(path.join(process.cwd(), "apps", "web", "messages", "ar.json"), "utf8"); });\n'
    );
  });
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = seedPassingAnchor(config, dir, phaseKey);

    fs.writeFileSync(path.join(dir, "apps", "web", "messages", "ar.json"), '{"hi":"أهلا"}\n');
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel.mode, "related");
    assert.deepEqual(sel.dataFiles, ["apps/web/messages/ar.json"]);
    assert.deepEqual(sel.pathReaders, ["tests/messages-join.test.ts"]);
    assert.deepEqual(sel.files, ["apps/web/messages/ar.json", "tests/messages-join.test.ts"]);
  } finally {
    cleanup();
  }
});

// 5. Directory reader readdirSync("docs/admin") found for docs/admin/X.md
await test('directory reader readdirSync("docs/admin") found for docs/admin/X.md', () => {
  const { dir, cleanup } = makeTempGitRepo((d) => {
    fs.mkdirSync(path.join(d, "docs", "admin"), { recursive: true });
    fs.writeFileSync(path.join(d, "docs", "admin", "X.md"), "# Admin\n");
    fs.writeFileSync(
      path.join(d, "tests", "docs-dir.test.ts"),
      'import { readdirSync } from "node:fs";\ntest("admin docs", () => { readdirSync("docs/admin"); });\n'
    );
  });
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = seedPassingAnchor(config, dir, phaseKey);

    fs.writeFileSync(path.join(dir, "docs", "admin", "X.md"), "# Admin v2\n");
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel.mode, "related");
    assert.deepEqual(sel.dataFiles, ["docs/admin/X.md"]);
    assert.deepEqual(sel.pathReaders, ["tests/docs-dir.test.ts"]);
    assert.deepEqual(sel.files, ["docs/admin/X.md", "tests/docs-dir.test.ts"]);
  } finally {
    cleanup();
  }
});

// 6. Non-test source file reading json by path -> added as source input (even .cjs)
await test("non-test source file reading json by path is added as source input", () => {
  const { dir, cleanup } = makeTempGitRepo((d) => {
    fs.mkdirSync(path.join(d, "data"), { recursive: true });
    fs.writeFileSync(path.join(d, "data", "lookup.json"), '{"k":1}\n');
    fs.writeFileSync(
      path.join(d, "src", "loader.ts"),
      'import { readFileSync } from "node:fs";\nexport const load = () => JSON.parse(readFileSync("data/lookup.json", "utf8"));\n'
    );
    fs.writeFileSync(
      path.join(d, "src", "legacy-reader.cjs"),
      'const fs = require("node:fs");\nexports.load = () => JSON.parse(fs.readFileSync("data/lookup.json", "utf8"));\n'
    );
  });
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = seedPassingAnchor(config, dir, phaseKey);

    fs.writeFileSync(path.join(dir, "data", "lookup.json"), '{"k":2}\n');
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel.mode, "related");
    assert.deepEqual(sel.dataFiles, ["data/lookup.json"]);
    assert.deepEqual(sel.pathReaders, ["src/legacy-reader.cjs", "src/loader.ts"]);
    assert.deepEqual(sel.pathReaderSources, ["src/legacy-reader.cjs", "src/loader.ts"]);
    assert.deepEqual(sel.pathReaderTests, []);
    assert.deepEqual(sel.files, ["data/lookup.json", "src/legacy-reader.cjs", "src/loader.ts"]);
  } finally {
    cleanup();
  }
});

// 7. Full-gate fallbacks: css, package.json, config path, deleted json, excluded dirs (node_modules/.next/dist/build/coverage)
await test("css, package.json, config path, deleted json, and excluded dirs still force FULL", () => {
  const { dir, git, cleanup } = makeTempGitRepo((d) => {
    fs.mkdirSync(path.join(d, "data"), { recursive: true });
    fs.writeFileSync(path.join(d, "data", "keep.json"), "{}\n");
    fs.writeFileSync(path.join(d, "styles.css"), "body {}\n");
    fs.writeFileSync(path.join(d, "tsconfig.json"), "{}\n");
    fs.mkdirSync(path.join(d, "dist"), { recursive: true });
    fs.writeFileSync(path.join(d, "dist", "bundle.json"), "{}\n");
  });
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";

    // css -> non_code_file
    {
      const state = seedPassingAnchor(config, dir, phaseKey);
      fs.writeFileSync(path.join(dir, "styles.css"), "body { margin: 0; }\n");
      const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "non_code_file");
      git("checkout", "--", "styles.css");
    }

    // package.json -> shared_or_config_path
    {
      const state = seedPassingAnchor(config, dir, phaseKey);
      fs.writeFileSync(path.join(dir, "package.json"), '{"name":"changed"}\n');
      const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "shared_or_config_path");
      git("checkout", "--", "package.json");
    }

    // config path (tsconfig.json) -> shared_or_config_path
    {
      const state = seedPassingAnchor(config, dir, phaseKey);
      fs.writeFileSync(path.join(dir, "tsconfig.json"), '{"strict":true}\n');
      const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "shared_or_config_path");
      git("checkout", "--", "tsconfig.json");
    }

    // deleted json -> deleted_or_renamed
    {
      const state = seedPassingAnchor(config, dir, phaseKey);
      fs.unlinkSync(path.join(dir, "data", "keep.json"));
      const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "deleted_or_renamed");
      git("checkout", "--", "data/keep.json");
    }

    // file under dist/ -> shared_or_config_path (FULL)
    {
      const state = seedPassingAnchor(config, dir, phaseKey);
      fs.writeFileSync(path.join(dir, "dist", "bundle.json"), '{"v":2}\n');
      const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "shared_or_config_path");
      git("checkout", "--", "dist/bundle.json");
    }
  } finally {
    cleanup();
  }
});

// 8. Total inputs (code + data + path readers + unresolved) over retry_max_files -> FULL too_many_files
await test("inputs exceeding retry_max_files force FULL too_many_files", () => {
  const { dir, cleanup } = makeTempGitRepo((d) => {
    fs.mkdirSync(path.join(d, "data"), { recursive: true });
    fs.writeFileSync(path.join(d, "data", "shared.json"), '{"x":1}\n');
    fs.writeFileSync(path.join(d, "tests", "r1.test.ts"), 'import { readFileSync } from "node:fs"; readFileSync("data/shared.json");\n');
    fs.writeFileSync(path.join(d, "tests", "r2.test.ts"), 'import { readFileSync } from "node:fs"; readFileSync("data/shared.json");\n');
  });
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"], retry_max_files: 2 } };
    const phaseKey = "016:standalone:phase-0";
    const state = seedPassingAnchor(config, dir, phaseKey);

    // 1 data file + 2 path readers = 3 inputs > max 2 -> too_many_files
    fs.writeFileSync(path.join(dir, "data", "shared.json"), '{"x":2}\n');
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel.mode, "full");
    assert.equal(sel.reason, "too_many_files");
    assert.equal(sel.details?.count, 3);
    assert.equal(sel.details?.maxFiles, 2);
  } finally {
    cleanup();
  }
});

// 9. Non-vitest test command -> FULL non_code_file as today
await test("non-vitest test commands keep FULL non_code_file for data files", () => {
  const { dir, cleanup } = makeTempGitRepo((d) => {
    fs.mkdirSync(path.join(d, "data"), { recursive: true });
    fs.writeFileSync(path.join(d, "data", "items.json"), "[]\n");
  });
  try {
    let n = 0;
    for (const gates of [
      { retry_gate: "related", commands: ["npm test"] },
      { retry_gate: "related", commands: ["npm test"], retry_test_command: "npx jest --findRelatedTests {files}" },
    ]) {
      n += 1;
      const config = { gates };
      const phaseKey = "016:standalone:phase-0";
      const state = seedPassingAnchor(config, dir, phaseKey);
      fs.writeFileSync(path.join(dir, "data", "items.json"), `[${n}]\n`);
      const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
      assert.equal(sel.mode, "full");
      assert.equal(sel.reason, "non_code_file");
    }
  } finally {
    cleanup();
  }
});

// 10. Scan throws or fails -> FULL data_scan_failed + label
await test("scan failure forces FULL data_scan_failed and formats label", () => {
  assert.equal(formatFullGateReasonLabel({ reason: "data_scan_failed" }), "FULL (data scan failed)");

  const { dir, cleanup } = makeTempGitRepo((d) => {
    fs.mkdirSync(path.join(d, "data"), { recursive: true });
    fs.writeFileSync(path.join(d, "data", "items.json"), "[]\n");
  });
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = seedPassingAnchor(config, dir, phaseKey);

    fs.writeFileSync(path.join(dir, "data", "items.json"), "[1]\n");
    const sel = selectRetryGate({
      config,
      state,
      phaseKey,
      repo: dir,
      scanHook: () => {
        throw new Error("unreadable");
      },
    });
    assert.equal(sel.mode, "full");
    assert.equal(sel.reason, "data_scan_failed");

    // Also test real unreadable repo path (non-git temp dir with synthetic currentTree) -> data_scan_failed
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), "ap-rg-nogit-"));
    try {
      const selNoGit = selectRetryGate({
        config,
        state,
        phaseKey,
        repo: nonGit,
        currentTree: {
          head: state.phaseRelatedGate.anchor.head,
          dirty: { "data/items.json": { deleted: false, renamed: false, hash: "abc" } },
          treeDigest: "fake",
        },
        fileExists: () => true,
      });
      assert.equal(selNoGit.mode, "full");
      assert.equal(selNoGit.reason, "data_scan_failed");
    } finally {
      fs.rmSync(nonGit, { recursive: true, force: true });
    }
  } finally {
    cleanup();
  }
});

// 11. Label formatting + WATCH-REPORT gateRow
await test("formatRelatedGateLabel and WATCH-REPORT gateRow render data files and path reader count", () => {
  assert.equal(
    formatRelatedGateLabel(4, {
      pendingConfirmation: false,
      dataFiles: ["apps/web/messages/ar.json", "apps/web/messages/en.json"],
      pathReaderCount: 2,
    }),
    "RELATED GATE (4 files · data: ar.json, en.json · +2 path readers)"
  );
  assert.equal(
    formatRelatedGateLabel(6, {
      pendingConfirmation: true,
      dataFiles: ["a.json", "b.json", "c.md", "d.sql", "e.yml"],
      pathReaderCount: 1,
    }),
    "RELATED GATE (6 files · data: a.json, b.json, c.md +2 · +1 path reader) — full confirmation pending"
  );

  const row = gateRow({
    status: "completed",
    ok: true,
    relatedGate: {
      fileCount: 4,
      files: ["apps/web/messages/ar.json", "apps/web/messages/en.json", "tests/a.test.ts", "tests/b.test.ts"],
      dataFiles: ["apps/web/messages/ar.json", "apps/web/messages/en.json"],
      pathReaders: ["tests/a.test.ts", "tests/b.test.ts"],
    },
    commands: ['npx vitest related --run "apps/web/messages/ar.json"'],
    results: [{ command: 'npx vitest related --run "apps/web/messages/ar.json"', ok: true, exitCode: 0, durationMs: 500 }],
    durationMs: 500,
  }, {}, "T1.1");
  assert.ok(row.note.includes("RELATED GATE (4 files · data: ar.json, en.json · +2 path readers)"), row.note);
});

// 12. Real end-to-end check with a real vitest install (AP_TEST_VITEST_HOME/node_modules; skipped when absent)
await test("real vitest E2E: json change runs direct, transitive, and fsread tests, and skips unrelated", () => {
  const vitestNodeModules = path.join(process.env.AP_TEST_VITEST_HOME || "", "node_modules");
  const realVitest = path.join(vitestNodeModules, ".bin", "vitest");
  if (!process.env.AP_TEST_VITEST_HOME || !fs.existsSync(realVitest)) {
    console.log(`SKIP real vitest E2E (${realVitest} not present; set AP_TEST_VITEST_HOME)`);
    return;
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ap-rg-vitest-e2e-"));
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
    return r.stdout;
  };
  try {
    fs.symlinkSync(vitestNodeModules, path.join(dir, "node_modules"));
    fs.mkdirSync(path.join(dir, "msgs"), { recursive: true });
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });

    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\nran.log\n");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "vitest-e2e-tmp", type: "module" }) + "\n");
    fs.writeFileSync(path.join(dir, "msgs", "ar.json"), JSON.stringify({ greeting: "v1" }) + "\n");
    fs.writeFileSync(path.join(dir, "src", "helper.ts"), 'import ar from "../msgs/ar.json";\nexport const getGreeting = () => ar.greeting;\n');
    fs.writeFileSync(path.join(dir, "src", "route.ts"), 'import { getGreeting } from "./helper";\nexport const handle = () => getGreeting();\n');

    fs.writeFileSync(
      path.join(dir, "tests", "direct.test.ts"),
      'import fs from "node:fs";\nimport { test, expect } from "vitest";\nimport ar from "../msgs/ar.json";\ntest("direct", () => { fs.appendFileSync("ran.log", "direct\\n"); expect(ar.greeting).toBe("v2"); });\n'
    );
    fs.writeFileSync(
      path.join(dir, "tests", "transitive.test.ts"),
      'import fs from "node:fs";\nimport { test, expect } from "vitest";\nimport { handle } from "../src/route";\ntest("transitive", () => { fs.appendFileSync("ran.log", "transitive\\n"); expect(handle()).toBe("v2"); });\n'
    );
    fs.writeFileSync(
      path.join(dir, "tests", "fsread.test.ts"),
      'import fs from "node:fs";\nimport { test, expect } from "vitest";\ntest("fsread", () => { fs.appendFileSync("ran.log", "fsread\\n"); const parsed = JSON.parse(fs.readFileSync("msgs/ar.json", "utf8")); expect(parsed.greeting).toBe("v2"); });\n'
    );
    fs.writeFileSync(
      path.join(dir, "tests", "unrelated.test.ts"),
      'import fs from "node:fs";\nimport { test, expect } from "vitest";\ntest("unrelated", () => { fs.appendFileSync("ran.log", "unrelated\\n"); expect(1).toBe(1); });\n'
    );

    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    git("add", ".");
    git("commit", "-q", "-m", "init");

    const config = { gates: { retry_gate: "related", commands: ["./node_modules/.bin/vitest run"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = seedPassingAnchor(config, dir, phaseKey);

    // Edit only msgs/ar.json
    fs.writeFileSync(path.join(dir, "msgs", "ar.json"), JSON.stringify({ greeting: "v2" }) + "\n");
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel.mode, "related");
    assert.deepEqual(sel.dataFiles, ["msgs/ar.json"]);
    assert.deepEqual(sel.pathReaders, ["tests/fsread.test.ts"]);
    assert.equal(sel.commands.length, 1);

    const runRes = runGuardedCommand(dir, sel.commands[0]);
    assert.equal(runRes.status, 0, `vitest failed:\n${runRes.stdout}\n${runRes.stderr}`);

    const ran = fs.readFileSync(path.join(dir, "ran.log"), "utf8").trim().split(/\r?\n/).sort();
    assert.deepEqual(ran, ["direct", "fsread", "transitive"]);
    console.log("E2E_COMMAND:", sel.commands[0]);
    for (const line of runRes.stdout.split(/\r?\n/)) {
      if (line.trim()) console.log("E2E_VITEST:", line);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 13. MESSAGES_DIR parent segment reader (app with a messages folder)
await test("MESSAGES_DIR join(__dirname, '../../../../../../messages') + readFileSync is a path reader", () => {
  const { dir, cleanup } = makeTempGitRepo((d) => {
    fs.mkdirSync(path.join(d, "apps", "web", "messages"), { recursive: true });
    fs.writeFileSync(path.join(d, "apps", "web", "messages", "ar.json"), '{"hi":"مرحبا"}\n');
    fs.writeFileSync(
      path.join(d, "tests", "i18n-completeness.test.ts"),
      [
        'import { readFileSync } from "node:fs";',
        'import { join } from "node:path";',
        "const MESSAGES_DIR = join(__dirname, '../../../../../../messages');",
        'const locale = "ar";',
        'test("messages", () => {',
        "  JSON.parse(readFileSync(join(MESSAGES_DIR, `${locale}.json`), 'utf-8'));",
        "});",
        "",
      ].join("\n")
    );
  });
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = seedPassingAnchor(config, dir, phaseKey);

    fs.writeFileSync(path.join(dir, "apps", "web", "messages", "ar.json"), '{"hi":"أهلا"}\n');
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel.mode, "related");
    assert.deepEqual(sel.dataFiles, ["apps/web/messages/ar.json"]);
    assert.deepEqual(sel.pathReaders, ["tests/i18n-completeness.test.ts"]);
    assert.deepEqual(sel.files, ["apps/web/messages/ar.json", "tests/i18n-completeness.test.ts"]);
  } finally {
    cleanup();
  }
});

// 14. globalThis + import (and existsSync) is NOT a path reader
await test("file with globalThis and import of messages/ar.json (no fs read call) is not a path reader", () => {
  const { dir, cleanup } = makeTempGitRepo((d) => {
    fs.mkdirSync(path.join(d, "apps", "web", "messages"), { recursive: true });
    fs.mkdirSync(path.join(d, "apps", "web", "tests"), { recursive: true });
    fs.writeFileSync(path.join(d, "apps", "web", "messages", "ar.json"), '{"hi":"مرحبا"}\n');
    fs.writeFileSync(
      path.join(d, "apps", "web", "tests", "import-globalthis.test.ts"),
      [
        'import ar from "../messages/ar.json";',
        'test("globalThis", () => {',
        "  expect(globalThis).toBeDefined();",
        "  expect(ar).toBeDefined();",
        "});",
        "",
      ].join("\n")
    );
    fs.writeFileSync(
      path.join(d, "tests", "exists-only.test.ts"),
      'import { existsSync } from "node:fs";\ntest("exists", () => { expect(existsSync("apps/web/messages/ar.json")).toBe(true); });\n'
    );
  });
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = seedPassingAnchor(config, dir, phaseKey);

    fs.writeFileSync(path.join(dir, "apps", "web", "messages", "ar.json"), '{"hi":"أهلا"}\n');
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel.mode, "related");
    assert.deepEqual(sel.dataFiles, ["apps/web/messages/ar.json"]);
    assert.deepEqual(sel.pathReaders, []);
    assert.deepEqual(sel.files, ["apps/web/messages/ar.json"]);
  } finally {
    cleanup();
  }
});

// 15. migrations SQL change -> FULL shared_or_config_path
await test("packages/db/migrations/manual/x.sql change forces FULL shared_or_config_path", () => {
  const { dir, cleanup } = makeTempGitRepo((d) => {
    fs.mkdirSync(path.join(d, "packages", "db", "migrations", "manual"), { recursive: true });
    fs.writeFileSync(path.join(d, "packages", "db", "migrations", "manual", "x.sql"), "SELECT 1;\n");
  });
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = seedPassingAnchor(config, dir, phaseKey);

    fs.writeFileSync(path.join(dir, "packages", "db", "migrations", "manual", "x.sql"), "SELECT 2;\n");
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel.mode, "full");
    assert.equal(sel.reason, "shared_or_config_path");
    assert.equal(sel.details?.file, "packages/db/migrations/manual/x.sql");
  } finally {
    cleanup();
  }
});

// 16. import.meta.glob("../messages/*.json") is a path reader
await test('import.meta.glob("../messages/*.json") is detected as a path reader', () => {
  const { dir, cleanup } = makeTempGitRepo((d) => {
    fs.mkdirSync(path.join(d, "apps", "web", "messages"), { recursive: true });
    fs.mkdirSync(path.join(d, "apps", "web", "src"), { recursive: true });
    fs.writeFileSync(path.join(d, "apps", "web", "messages", "ar.json"), '{"hi":"مرحبا"}\n');
    fs.writeFileSync(
      path.join(d, "apps", "web", "src", "load-messages.ts"),
      'export const messageModules = import.meta.glob("../messages/*.json");\n'
    );
  });
  try {
    const config = { gates: { retry_gate: "related", commands: ["npx vitest run"] } };
    const phaseKey = "016:standalone:phase-0";
    const state = seedPassingAnchor(config, dir, phaseKey);

    fs.writeFileSync(path.join(dir, "apps", "web", "messages", "ar.json"), '{"hi":"أهلا"}\n');
    const sel = selectRetryGate({ config, state, phaseKey, repo: dir });
    assert.equal(sel.mode, "related");
    assert.deepEqual(sel.dataFiles, ["apps/web/messages/ar.json"]);
    assert.deepEqual(sel.pathReaders, ["apps/web/src/load-messages.ts"]);
    assert.deepEqual(sel.pathReaderSources, ["apps/web/src/load-messages.ts"]);
    assert.deepEqual(sel.files, ["apps/web/messages/ar.json", "apps/web/src/load-messages.ts"]);
  } finally {
    cleanup();
  }
});

console.log(`\nSummary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
