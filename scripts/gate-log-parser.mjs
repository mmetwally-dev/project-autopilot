// Parse the live progress of the gate from the tail of its test log (backlog
// #35h). A gate can run the whole suite as one command, so `gate_progress`
// events never arrive mid-run; the log prints one line per test file with the
// running position (`PASS … file.mjs [73/365]`, `TEST FAILED: … [n/total]`).
// The LAST bracket wins (some PASS lines carry two), and failures are the
// distinct `TEST FAILED` files still visible in the tail. Returns null when no
// progress line is present so the event-based figure can stay in charge.
export function parseGateLogProgress(text) {
  let position = null;
  let total = null;
  const failed = new Set();
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const brackets = [...line.matchAll(/\[(\d+)\/(\d+)\]/g)];
    if (brackets.length) {
      const last = brackets[brackets.length - 1];
      position = Number(last[1]);
      total = Number(last[2]);
    }
    const fail = line.match(/^TEST FAILED:?\s*(.+?)(?:\s+\[.*\]|\s*$)/);
    if (fail) failed.add(fail[1].trim());
  }
  if (!Number.isFinite(position) || !Number.isFinite(total) || total <= 0) return null;
  const failedCount = failed.size;
  const passed = Math.max(0, Math.min(position, total) - failedCount);
  return { position, total, passed, failed: failedCount };
}

function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

function isTestFileToken(token) {
  return typeof token === "string" && (token.includes("/") || /\.(?:test|spec)\.[^.\s/]+$/i.test(token));
}

function parseGateResumeMarker(clean) {
  if (typeof clean !== "string" || !clean) return null;
  const reusedMatch = clean.match(/^# Gate resumed: reused (\d+) previously passed test file\(s\)/m);
  const liveMatch = clean.match(/\[gate\] resumed interrupted gate:[^\n]*?\bskipped\s+(\d+)\/(\d+)\s+passed test file\(s\)/i);
  if (!liveMatch && !reusedMatch) return null;
  const resumedSkipped = liveMatch ? Number(liveMatch[1]) : Number(reusedMatch[1]);
  const resumedTotal = liveMatch ? Number(liveMatch[2]) : null;
  if (!Number.isFinite(resumedSkipped) || resumedSkipped <= 0) return null;
  if (resumedTotal !== null && (!Number.isFinite(resumedTotal) || resumedTotal < resumedSkipped)) return null;
  return {
    resumedSkipped,
    resumedTotal,
    alreadyMerged: Boolean(reusedMatch),
  };
}

// Parse live vitest / jest test files progress (backlog #9). Strips ANSI codes
// and counts top-level file lines only (ignoring deeper-indented per-test lines).
// Returns null when no file line and no summary is present.
export function parseVitestGateLog(text) {
  if (text == null) return null;
  const clean = stripAnsi(text);
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let lastFile = null;
  let lastMark = null;
  let lastTests = null;
  const failedFiles = [];
  const passedFiles = [];
  const seenFiles = new Set();
  let filesSummary = null;
  let testsSummary = null;
  let stopCounting = false;

  for (const raw of clean.split(/\r?\n/)) {
    if (!raw.trim()) continue;

    const filesMatch = raw.match(/^\s*Test Files\s+(.+)$/i);
    if (filesMatch) {
      const rest = filesMatch[1];
      const p = rest.match(/(\d+)\s+passed/i);
      const f = rest.match(/(\d+)\s+failed/i);
      const s = rest.match(/(\d+)\s+skipped/i);
      const t = rest.match(/\((\d+)\)/) || rest.match(/(\d+)\s+total/i);
      const pCount = p ? Number(p[1]) : 0;
      const fCount = f ? Number(f[1]) : 0;
      const sCount = s ? Number(s[1]) : 0;
      const total = t ? Number(t[1]) : (pCount + fCount + sCount);
      filesSummary = { passed: pCount, failed: fCount, skipped: sCount, total };
      continue;
    }

    const testsMatch = raw.match(/^\s*Tests\s+(.+)$/i);
    if (testsMatch) {
      const rest = testsMatch[1];
      const p = rest.match(/(\d+)\s+passed/i);
      const f = rest.match(/(\d+)\s+failed/i);
      const s = rest.match(/(\d+)\s+skipped/i);
      const t = rest.match(/\((\d+)\)/) || rest.match(/(\d+)\s+total/i);
      const pCount = p ? Number(p[1]) : 0;
      const fCount = f ? Number(f[1]) : 0;
      const sCount = s ? Number(s[1]) : 0;
      const total = t ? Number(t[1]) : (pCount + fCount + sCount);
      testsSummary = { passed: pCount, failed: fCount, skipped: sCount, total };
      continue;
    }

    // Stop counting file lines after a `Failed Tests` separator line
    if (/Failed Tests/i.test(raw)) {
      stopCounting = true;
      continue;
    }
    if (stopCounting) continue;

    // Ignore deeper-indented per-test lines (2 or more spaces, or tab)
    if (/^[ ]{2,}|\t/.test(raw)) continue;

    // Vitest top-level line: symbol then optional project label then path then `(N test...` group
    // e.g. ` ✓ path (21 tests) 2733ms`, ` ✓ jsdom path (21 tests) 3901ms`, ` ✓ |jsdom| path (21 tests) 3901ms`,
    // ` ❯ path (3 tests | 3 failed) 56ms`, ` ↓ path (2 tests | 2 skipped)`
    const vitestMatch = raw.match(/^[ ]?([✓✔×✕✗❯↓])\s+(?:\|([^|]+)\|\s+|(\S+)\s+)?(\S+)\s+\((\d+)\s+test/i);
    if (vitestMatch) {
      const symbol = vitestMatch[1];
      const project = (vitestMatch[2] || vitestMatch[3] || "").trim() || null;
      const file = vitestMatch[4];
      const testCount = Number(vitestMatch[5]);

      const fileKey = project ? `${project}:${file}` : file;
      if (seenFiles.has(fileKey)) continue;
      seenFiles.add(fileKey);

      lastFile = file;
      lastTests = testCount;

      if (symbol === "✓" || symbol === "✔") {
        passed++;
        lastMark = "✓";
        passedFiles.push(file);
      } else if (symbol === "↓") {
        skipped++;
        lastMark = "↓";
      } else {
        failed++;
        lastMark = "×";
        failedFiles.push(file);
      }
      continue;
    }

    // Vitest ` FAIL  path > test name` lines are per-test failure details, not jest file lines: ignore them.
    if (raw.includes(" > ")) continue;

    // Jest top-level line: 0 or 1 leading space then PASS/FAIL (no ` > `)
    const jestMatch = raw.match(/^[ ]?(PASS|FAIL)\s+(?:\|[^|]+\|\s+)?(\S+)(.*)$/);
    if (jestMatch) {
      const verdict = jestMatch[1];
      let file = jestMatch[2];
      let rest = jestMatch[3] || "";
      if (!isTestFileToken(file)) {
        const nextMatch = rest.match(/^\s+(\S+)(.*)$/);
        if (nextMatch && isTestFileToken(nextMatch[1])) {
          file = nextMatch[1];
          rest = nextMatch[2] || "";
        }
      }
      const testMatch = rest.match(/\((\d+)\s+test/i);
      const testCount = testMatch ? Number(testMatch[1]) : null;

      if (seenFiles.has(file)) continue;
      seenFiles.add(file);

      lastFile = file;
      lastTests = testCount;

      if (verdict === "PASS") {
        passed++;
        lastMark = "PASS";
        passedFiles.push(file);
      } else {
        failed++;
        lastMark = "FAIL";
        failedFiles.push(file);
      }
      continue;
    }
  }

  const done = passed + failed + skipped;
  const summary = (filesSummary || testsSummary)
    ? {
        files: filesSummary || { passed, failed, skipped, total: done },
        tests: testsSummary || { passed: 0, failed: 0, skipped: 0, total: 0 },
      }
    : null;
  const resume = parseGateResumeMarker(clean);

  if (done === 0 && !summary) {
    if (!resume || resume.resumedTotal == null) return null;
    return {
      done: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      lastFile: null,
      lastMark: null,
      lastTests: null,
      passedFiles: [],
      failedFiles: [],
      failureDetails: [],
      timeoutFiles: [],
      summary: null,
      resumedSkipped: resume.resumedSkipped,
      resumedTotal: resume.resumedTotal,
    };
  }

  // Failure detail blocks are authoritative; missing or ambiguous details must
  // never turn a real failure into a retryable timeout.
  const failureDetails = [];
  const detailPattern = /^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+)(?:\s+(\S+))?(?:\s+>[^\n]*)?\s*$/gm;
  const matches = [...clean.matchAll(detailPattern)];
  const rawBlocks = matches.map((match, i) => {
    const start = match.index;
    const end = matches[i + 1]?.index ?? clean.length;
    const block = clean.slice(start, end);
    const body = clean.slice(start + match[0].length, end);
    const file = [match[1], match[2]].find(isTestFileToken) ?? null;
    const errors = [...block.matchAll(/^\s*(?:Error|\w*Error):\s*([^\n]*)/gm)].map(m => m[1]);
    return { match, block, body, file, errors };
  });
  for (let i = 0; i < rawBlocks.length; i++) {
    const cur = rawBlocks[i];
    let effectiveErrors = cur.errors;
    // Vitest stacks multiple `FAIL ...` headers above a single shared error
    // block when a hook (beforeEach/beforeAll/afterEach) fails multiple tests.
    if (effectiveErrors.length === 0 && cur.body.trim() === "") {
      for (let j = i + 1; j < rawBlocks.length; j++) {
        if (rawBlocks[j].body.trim() !== "") {
          effectiveErrors = rawBlocks[j].errors;
          break;
        }
      }
    }
    failureDetails.push({
      file: cur.file ?? cur.match[1],
      text: cur.block,
      timeout: cur.file !== null && effectiveErrors.length > 0 && effectiveErrors.every(e => /^(?:Test|Hook) timed out in \d+\s*ms\b/i.test(e)),
    });
  }
  const detailsComplete = !!filesSummary && filesSummary.failed === new Set(failureDetails.map(d => d.file)).size &&
    (!testsSummary || testsSummary.failed <= failureDetails.length) &&
    !/Unhandled Errors?|Unhandled Rejection|Uncaught Exception/i.test(clean);
  const timeoutFiles = detailsComplete ? [...new Set(failureDetails.map(d => d.file))].filter(file => failureDetails.filter(d => d.file === file).every(d => d.timeout)) : [];

  const out = {
    done,
    passed,
    failed,
    skipped,
    lastFile,
    lastMark,
    lastTests,
    passedFiles,
    failedFiles,
    failureDetails,
    timeoutFiles,
    summary,
  };
  if (resume) {
    out.resumedSkipped = resume.resumedSkipped;
    if (resume.resumedTotal != null) out.resumedTotal = resume.resumedTotal;
    if (out.summary?.files && !resume.alreadyMerged && (resume.resumedTotal == null || out.summary.files.total < resume.resumedTotal)) {
      const f = out.summary.files;
      out.summary = {
        ...out.summary,
        files: {
          ...f,
          passed: (Number(f.passed) || 0) + resume.resumedSkipped,
          total: (Number(f.total) || 0) + resume.resumedSkipped,
        },
      };
    }
  }
  return out;
}

// Normalize a parsed vitest/jest summary or test-all progress into a counts
// object for a finished gate. Returns null when no counts can be derived.
export function parseGateCountsFromLog(text) {
  const vitest = parseVitestGateLog(text);
  if (vitest && vitest.summary) {
    const files = vitest.summary.files;
    const tests = vitest.summary.tests;
    const normFile = {
      passed: Number(files.passed) || 0,
      failed: Number(files.failed) || 0,
      skipped: Number(files.skipped) || 0,
      total: Number(files.total) || (Number(files.passed) || 0) + (Number(files.failed) || 0) + (Number(files.skipped) || 0),
    };
    const normTest = {
      passed: Number(tests.passed) || 0,
      failed: Number(tests.failed) || 0,
      skipped: Number(tests.skipped) || 0,
      total: Number(tests.total) || (Number(tests.passed) || 0) + (Number(tests.failed) || 0) + (Number(tests.skipped) || 0),
    };
    return { style: "vitest", files: normFile, tests: normTest };
  }
  const progress = parseGateLogProgress(text);
  if (progress) {
    return {
      style: "test-all",
      files: { passed: progress.passed || 0, failed: progress.failed || 0, skipped: 0, total: progress.total || 0 },
      tests: null,
    };
  }
  return null;
}

function normalizeParsedPath(value) {
  let text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) return "";
  text = text.replace(/\\/g, "/");
  text = text.replace(/:\d+(:\d+)?$/, "");
  text = text.replace(/^\.\/+/, "").replace(/^\/+/, "");
  return text;
}

function normalizeParsedTitle(value) {
  let text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) return "";
  text = text.replace(/\s+\(\d+(?:\.\d+)?\s*m?s\)\s*$/i, "").replace(/\s+\d+(?:\.\d+)?\s*m?s\s*$/i, "").trim();
  return text;
}

// Parse failing (file, full test title) pairs from Vitest, Jest, or node:test output.
// Returns Array<{ file: string, title: string }>. Never fabricates titles: if a
// file's output has no parseable test titles, it is omitted so callers fail closed.
export function parseFailingTestTitles(logText, { defaultFile = null } = {}) {
  const clean = stripAnsi(logText);
  const fallbackFile = defaultFile ? normalizeParsedPath(defaultFile) : "";
  const authoritative = [];
  const secondary = [];
  const seenAuth = new Set();
  const seenSec = new Set();
  const authFiles = new Set();

  const addAuth = (rawFile, rawTitle) => {
    const file = normalizeParsedPath(rawFile) || fallbackFile;
    const title = normalizeParsedTitle(rawTitle);
    if (!file || !title) return;
    const key = `${file}\0${title}`;
    if (seenAuth.has(key)) return;
    seenAuth.add(key);
    authFiles.add(file);
    authoritative.push({ file, title });
  };

  const addSec = (rawFile, rawTitle) => {
    const file = normalizeParsedPath(rawFile) || fallbackFile;
    const title = normalizeParsedTitle(rawTitle);
    if (!file || !title) return;
    const key = `${file}\0${title}`;
    if (seenSec.has(key)) return;
    seenSec.add(key);
    secondary.push({ file, title });
  };

  let currentFile = fallbackFile;

  for (const raw of clean.split(/\r?\n/)) {
    if (!raw.trim()) continue;

    // 1. Vitest authoritative detail line: ` FAIL  [|project|] [project] <file> > <suite > test>`
    const vitestDetail = raw.match(/^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+)(?:\s+(\S+))?\s+>\s+(.+?)\s*$/);
    if (vitestDetail) {
      const fileTok = isTestFileToken(vitestDetail[1])
        ? vitestDetail[1]
        : (vitestDetail[2] && isTestFileToken(vitestDetail[2]) ? vitestDetail[2] : vitestDetail[1]);
      addAuth(fileTok, vitestDetail[3]);
      currentFile = normalizeParsedPath(fileTok) || currentFile;
      continue;
    }

    // 2. Vitest top-level file header: ` ❯ [|proj|] <file> (N tests ...)`
    const vitestHeader = raw.match(/^[ ]?([✓✔×✕✗❯↓])\s+(?:\|([^|]+)\|\s+|(\S+)\s+)?(\S+)\s+\(\d+\s+test/i);
    if (vitestHeader) {
      currentFile = normalizeParsedPath(vitestHeader[4]) || currentFile;
      continue;
    }

    // 3. Jest top-level file header: `FAIL <file>` (no ` > `)
    if (!raw.includes(" > ")) {
      const jestFile = raw.match(/^[ ]?FAIL\s+(?:\|[^|]+\|\s+)?(\S+)(.*)$/);
      if (jestFile) {
        let f = jestFile[1];
        if (!isTestFileToken(f)) {
          const next = (jestFile[2] || "").match(/^\s+(\S+)/);
          if (next && isTestFileToken(next[1])) f = next[1];
        }
        if (isTestFileToken(f)) {
          currentFile = normalizeParsedPath(f) || currentFile;
          continue;
        }
      }
    }

    // 4. Jest authoritative bullet: `  ● Suite › test name`
    const jestBullet = raw.match(/^\s*●\s+(.+?)\s*$/);
    if (jestBullet) {
      const title = jestBullet[1].trim();
      if (!/^(?:Test suite failed to run|Console)$/i.test(title)) {
        addAuth(currentFile, title);
      }
      continue;
    }

    // 5. node:test TAP: `not ok 1 - test name`
    const tapFail = raw.match(/^\s*not ok\s+\d+\s*-\s*(.+?)\s*$/i);
    if (tapFail) {
      addAuth(currentFile, tapFail[1]);
      continue;
    }

    // 6. node:test spec reporter: `✖ test name (1.2ms)` (skip `✖ failing tests:` summary)
    const nodeSpecFail = raw.match(/^\s*✖\s+(.+?)\s*$/);
    if (nodeSpecFail) {
      const title = nodeSpecFail[1].trim();
      if (!/^failing tests:?$/i.test(title)) {
        addAuth(currentFile, title);
      }
      continue;
    }

    // 7. Indented Vitest/Jest per-test failure line: `   × suite > test name 5ms`
    const indentedFail = raw.match(/^(?:[ ]{2,}|\t)[×✕✗]\s+(.+?)\s*$/);
    if (indentedFail) {
      addSec(currentFile, indentedFail[1]);
    }
  }

  // Merge: authoritative wins for any file that has authoritative entries;
  // secondary covers files that only printed indented × lines.
  const out = [...authoritative];
  for (const item of secondary) {
    if (!authFiles.has(item.file)) out.push(item);
  }
  return out;
}

// Parse the first error line under each Vitest `FAIL <file> > <title>` block.
// Returns a Map keyed by `${normalizedFile}\0${normalizedTitle}` -> first error line.
// Stacked `FAIL` headers above a shared hook error inherit that shared error line.
// Titles without an explicit error line in their block are omitted.
export function parseFailingTestErrors(logText) {
  const clean = stripAnsi(logText);
  const out = new Map();
  const detailPattern = /^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+)(?:\s+(\S+))?(?:\s+>\s+(.+?))?\s*$/gm;
  const matches = [...clean.matchAll(detailPattern)];
  const rawBlocks = matches.map((match, i) => {
    const start = match.index;
    const end = matches[i + 1]?.index ?? clean.length;
    const body = clean.slice(start + match[0].length, end);
    const fileTok = isTestFileToken(match[1])
      ? match[1]
      : (match[2] && isTestFileToken(match[2]) ? match[2] : match[1]);
    const file = normalizeParsedPath(fileTok);
    const title = match[3] ? normalizeParsedTitle(match[3]) : "";
    const errMatch = body.match(/^\s*((?:Error|\w*Error):\s*[^\n]*)/m);
    const firstError = errMatch ? errMatch[1].trim() : "";
    return { file, title, body, firstError };
  });
  for (let i = 0; i < rawBlocks.length; i += 1) {
    const cur = rawBlocks[i];
    if (!cur.file || !cur.title) continue;
    let firstError = cur.firstError;
    if (!firstError && cur.body.trim() === "") {
      for (let j = i + 1; j < rawBlocks.length; j += 1) {
        if (rawBlocks[j].body.trim() !== "") {
          firstError = rawBlocks[j].firstError;
          break;
        }
      }
    }
    if (firstError) {
      const key = `${cur.file}\0${cur.title}`;
      if (!out.has(key)) out.set(key, firstError);
    }
  }
  return out;
}

// Parse passing test file paths from a gate log (Vitest, Jest, or test-all PASS lines).
export function parsePassingTestFiles(logText) {
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    const norm = normalizeParsedPath(raw);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    out.push(norm);
  };
  const vitest = parseVitestGateLog(logText);
  if (vitest && Array.isArray(vitest.passedFiles)) {
    for (const f of vitest.passedFiles) add(f);
  }
  const clean = stripAnsi(logText);
  for (const raw of clean.split(/\r?\n/)) {
    const m = raw.match(/^\s*PASS\s+(?:\[\d+\/\d+\]\s+)?(\S+)/);
    if (m && isTestFileToken(m[1])) add(m[1]);
  }
  return out;
}

