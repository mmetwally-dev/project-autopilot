import { parseVitestGateLog } from "./watch-report.mjs";

// Derive only uncomplicated direct Vitest invocations: shell pipelines, npm
// scripts and commands with existing file filters require explicit config.
export function timeoutRerunTemplate(command, configured) {
  if (configured !== null && configured !== undefined) return configured || null;
  if (typeof command !== "string") return null;
  const optionVal = String.raw`(?:"(?:[^"\\\x60$]|\\.)*"|'[^']*'|[^\s;|&><$\x60\\'"(){}\n\r]+)`;
  const spaceVal = String.raw`(?:"(?:[^"\\\x60$]|\\.)*"|'[^']*'|(?!-)[^\s;|&><$\x60\\'"(){}\n\r]+)`;
  const optionRe = new RegExp(
    String.raw`^\s*(?:(?:npx|pnpm\s+exec|yarn|bunx)\s+)?(?:\.\/node_modules\/\.bin\/)?vitest\s+run(?:\s+(?:--[\w-]+|-[A-Za-z])(?:=${optionVal}|\s+${spaceVal})?)*\s*$`
  );
  if (!optionRe.test(command)) return null;
  return `${command.trim()} {files}`;
}

export const SAFE_FILE_PATH_RE = /^(?!-)[A-Za-z0-9_./@+\[\]() -]+$/;

export function timeoutRerunPlan(command, configured, text) {
  const template = timeoutRerunTemplate(command, configured);
  const parsed = parseVitestGateLog(text);
  if (!template || !template.includes("{files}") || !parsed?.timeoutFiles?.length) return null;
  const files = parsed.timeoutFiles.filter(file => SAFE_FILE_PATH_RE.test(file));
  if (!files.length) return null;
  return {parsed, files, commandFor(file) {
    // A leading dash could otherwise be interpreted as a runner option.
    const safePath = file.startsWith("-") ? `./${file}` : file;
    return template.replaceAll("{files}", `"${safePath}"`);
  }};
}

export function timeoutRerunOutcome(plan, passed) {
  const slowFiles = plan.files.filter(file => passed.includes(file));
  const remaining = plan.parsed.failureDetails.filter(d => !slowFiles.includes(d.file));
  const failedFiles = [...new Set(remaining.map(d => d.file))];
  const lines = slowFiles.map(file => `${file}: slow under load (passed on isolated rerun)`);
  // A compact classified log prevents downstream consumers from reading the
  // superseded timeout failures; the original gate log remains on disk.
  const summary = plan.parsed.summary;
  const fixedTests = Math.min(summary.tests.failed, plan.parsed.failureDetails.filter(d => slowFiles.includes(d.file)).length);
  const fileCounts = summary.files;
  const testCounts = summary.tests;
  const failureSummary = failedFiles.length ? [
    `${failedFiles.length} test file(s) failed (--keep-going):`,
    ...failedFiles.map(file => {
      const detail = remaining.find(entry => entry.file === file);
      const firstCheck = detail?.text.split(/\r?\n/).find(line => /^\s*(?:Error|\w*Error):/.test(line))?.trim() || "test failed";
      return `- ${file}: ${firstCheck}`;
    }),
  ] : [];
  const text = [...lines, ...remaining.map(d => d.text.replace(/\n\s*Test Files\s+[\s\S]*$/i, "").trim()),
    `Test Files  ${fileCounts.failed - slowFiles.length} failed | ${fileCounts.passed + slowFiles.length} passed | ${fileCounts.skipped} skipped (${fileCounts.total})`,
    `Tests  ${testCounts.failed - fixedTests} failed | ${testCounts.passed + fixedTests} passed | ${testCounts.skipped} skipped (${testCounts.total})`,
    ...failureSummary].join("\n\n") + "\n";
  return {ok: failedFiles.length === 0, slowFiles, failedFiles, text};
}
