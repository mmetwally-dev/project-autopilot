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

  if (done === 0 && !summary) return null;

  // Failure detail blocks are authoritative; missing or ambiguous details must
  // never turn a real failure into a retryable timeout.
  const failureDetails = [];
  const detailPattern = /^\s*FAIL\s+(?:\|[^|]+\|\s+)?(\S+)(?:\s+(\S+))?(?:\s+>[^\n]*)?\s*$/gm;
  const matches = [...clean.matchAll(detailPattern)];
  for (let i = 0; i < matches.length; i++) {
    const match = matches[i];
    const block = clean.slice(match.index, matches[i + 1]?.index ?? clean.length);
    const file = [match[1], match[2]].find(isTestFileToken) ?? null;
    const errors = [...block.matchAll(/^\s*(?:Error|\w*Error):\s*([^\n]*)/gm)].map(m => m[1]);
    failureDetails.push({
      file: file ?? match[1],
      text: block,
      timeout: file !== null && errors.length > 0 && errors.every(e => /^(?:Test|Hook) timed out in \d+\s*ms\b/i.test(e)),
    });
  }
  const detailsComplete = !!filesSummary && filesSummary.failed === new Set(failureDetails.map(d => d.file)).size &&
    (!testsSummary || testsSummary.failed <= failureDetails.length) &&
    !/Unhandled Errors?|Unhandled Rejection|Uncaught Exception/i.test(clean);
  const timeoutFiles = detailsComplete ? [...new Set(failureDetails.map(d => d.file))].filter(file => failureDetails.filter(d => d.file === file).every(d => d.timeout)) : [];

  return {
    done,
    passed,
    failed,
    skipped,
    lastFile,
    lastMark,
    lastTests,
    failedFiles,
    failureDetails,
    timeoutFiles,
    summary,
  };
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

