import fs from "node:fs";
import { parseGateFailures, taskLinkedTestFiles } from "./gate-failure-locality.mjs";
import { parseVitestGateLog } from "./gate-log-parser.mjs";
import { gateCommandLines } from "./gate-command-report.mjs";

export const MAX_ISOLATED_FAILING_FILES = 10;
export const MAX_ISOLATED_FAILING_CHECKS = 20;

function normalizePath(value) {
  let text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) return "";
  text = text.replace(/\\/g, "/");
  text = text.replace(/:\d+(:\d+)?$/, "");
  text = text.replace(/^\.\/+/, "").replace(/^\/+/, "");
  return text;
}

function basenameOf(normalized) {
  const at = normalized.lastIndexOf("/");
  return at < 0 ? normalized : normalized.slice(at + 1);
}

// Classify a configured gate command into its operational kind.
// Priority: app-server > type-check > lint > test > other/unknown.
export function classifyGateCommandKind(command) {
  if (typeof command !== "string") return "unknown";
  const cmd = command.trim();
  if (!cmd) return "unknown";
  if (cmd === "app_server.start_command" || /\bapp[_-]?server\b/i.test(cmd)) {
    return "app-server";
  }
  if (/\b(?:tsc|vue-tsc|svelte-check|typecheck|type-check|type_check|check-types|check:types|types:check|mypy|pyright)\b/i.test(cmd)) {
    return "type-check";
  }
  if (/\b(?:eslint|tslint|oxlint|stylelint|ruff|flake8|pylint|rubocop|golangci-lint|clippy|lint(?:[:_-][\w-]+)?|biome\s+(?:check|lint)|prettier\s+--check)\b/i.test(cmd)) {
    return "lint";
  }
  if (/\b(?:vitest|jest|mocha|ava|pytest|phpunit|rspec|cypress|playwright\s+test|test-all(?:\.mjs)?|node\s+--test)\b/i.test(cmd)
    || /\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test(?:[:_-][\w-]+)?\b/i.test(cmd)
    || /\b(?:cargo|go|dotnet|mvn|gradle)\s+test\b/i.test(cmd)
    || /\bnode\s+[^\s;|&]*test-[\w.-]+\.[cm]?js\b/i.test(cmd)) {
    return "test";
  }
  return "other";
}

// Independent checks that still run after a test-command failure.
export function isIndependentPostTestCommand(command) {
  const kind = classifyGateCommandKind(command);
  return kind === "type-check" || kind === "lint";
}

function defaultReadLog(logFile) {
  if (typeof logFile !== "string" || !logFile) return "";
  try { return fs.readFileSync(logFile, "utf8"); } catch { return ""; }
}

function normalizeGateResults(gate) {
  if (!gate || typeof gate !== "object") return [];
  if (Array.isArray(gate.results) && gate.results.length) {
    return gate.results.filter((r) => r && typeof r === "object");
  }
  if (typeof gate.command === "string" && gate.command) {
    return [{
      command: gate.command,
      ok: !!gate.ok,
      exitCode: gate.exitCode ?? null,
      logFile: gate.logFile ?? null,
      tail: gate.tail ?? "",
      shellBlocked: !!gate.shellBlocked,
      reason: gate.reason,
    }];
  }
  return [];
}

function collectResultLogText(result, gate, readLog) {
  let text = "";
  if (result?.logFile) text += `\n${readLog(result.logFile)}`;
  if (!text.trim() && typeof result?.tail === "string" && result.tail) text += `\n${result.tail}`;
  if (!text.trim() && gate?.logFile && gate.logFile !== result?.logFile) text += `\n${readLog(gate.logFile)}`;
  if (!text.trim() && typeof gate?.tail === "string" && gate.tail) text += `\n${gate.tail}`;
  return text;
}

// Parse failing test files + check count + truncation from a test command log.
// Reuses parseGateFailures (gate-failure-locality.mjs) and parseVitestGateLog (gate-log-parser.mjs).
export function extractGateTestFailures(logText) {
  const text = typeof logText === "string" ? logText : "";
  const parsed = parseGateFailures(text);
  const vitest = parseVitestGateLog(text);
  let truncated = parsed.truncated === true;
  let failures = Array.isArray(parsed.failures) ? [...parsed.failures] : [];
  let checkCount = failures.length;

  if (vitest) {
    if (failures.length === 0) {
      const seen = new Set();
      const details = Array.isArray(vitest.failureDetails) ? vitest.failureDetails : [];
      for (const detail of details) {
        const norm = normalizePath(detail?.file);
        if (!norm || seen.has(norm)) continue;
        seen.add(norm);
        const lines = String(detail?.text || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const errLine = lines.find((l) => /^(?:Error|\w*Error):/.test(l)) || lines[0] || "test failed";
        failures.push({ file: norm, firstCheck: errLine });
      }
      if (failures.length === 0 && Array.isArray(vitest.failedFiles)) {
        for (const f of vitest.failedFiles) {
          const norm = normalizePath(f);
          if (!norm || seen.has(norm)) continue;
          seen.add(norm);
          failures.push({ file: norm, firstCheck: "test failed" });
        }
      }
    }
    const summaryFailedFiles = vitest.summary?.files?.failed ?? 0;
    const summaryFailedTests = vitest.summary?.tests?.failed ?? 0;
    const detailCount = Array.isArray(vitest.failureDetails) ? vitest.failureDetails.length : 0;
    if (summaryFailedFiles > failures.length) truncated = true;
    checkCount = Math.max(failures.length, summaryFailedTests, detailCount);
  }

  return { failures, checkCount, truncated };
}

// Classify a red gate result after timeout reruns and baseline attribution.
// Returns {
//   classification: "GREEN" | "BASELINE_EXONERATED" | "ISOLATED" | "BLOCKING",
//   reason: string | null,
//   failedCommands: string[],
//   failures: Array<{file: string, firstCheck: string}>,
//   fileCount: number,
//   checkCount: number,
//   truncated: boolean,
// }
export function classifyRedGate({ gate, logText = null, readLog = defaultReadLog, baselineExonerated = false } = {}) {
  if (!gate || typeof gate !== "object" || gate.ok === true) {
    return {
      classification: "GREEN",
      reason: null,
      infrastructure: false,
      failedCommands: [],
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }
  if (baselineExonerated === true) {
    return {
      classification: "BASELINE_EXONERATED",
      reason: "baseline-exonerated",
      infrastructure: false,
      failedCommands: [],
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }

  const results = normalizeGateResults(gate);
  const failedResults = results.filter((r) => r && r.ok === false);
  const failedCommands = failedResults.map((r) => r.command).filter((c) => typeof c === "string" && c);

  if (gate.reason === "app-server-start-failed"
    || failedResults.some((r) => classifyGateCommandKind(r.command) === "app-server")) {
    return {
      classification: "BLOCKING",
      reason: "app-server-start",
      infrastructure: true,
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }

  if (failedResults.length === 0) {
    return {
      classification: "BLOCKING",
      reason: "unknown",
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }

  if (gate.shellBlocked || failedResults.some((r) => r.shellBlocked)) {
    return {
      classification: "BLOCKING",
      reason: "shell-blocked",
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }

  const kinds = failedResults.map((r) => classifyGateCommandKind(r.command));
  if (kinds.includes("type-check")) {
    return {
      classification: "BLOCKING",
      reason: "type-check",
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }
  if (kinds.includes("lint")) {
    return {
      classification: "BLOCKING",
      reason: "lint",
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }
  if (kinds.includes("other")) {
    return {
      classification: "BLOCKING",
      reason: "other-command",
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }
  if (kinds.includes("unknown") || !kinds.every((k) => k === "test")) {
    return {
      classification: "BLOCKING",
      reason: "unknown",
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }

  // Only test command(s) failed: parse the log(s) and check truncation and fixed limits.
  const allFailures = [];
  const seenFiles = new Set();
  let totalChecks = 0;
  let anyTruncated = false;

  for (const r of failedResults) {
    const text = typeof logText === "string" ? logText : collectResultLogText(r, gate, readLog);
    const extracted = extractGateTestFailures(text);
    if (extracted.truncated) anyTruncated = true;
    totalChecks += extracted.checkCount;
    for (const f of extracted.failures) {
      if (!seenFiles.has(f.file)) {
        seenFiles.add(f.file);
        allFailures.push(f);
      }
    }
  }

  const fileCount = allFailures.length;
  const checkCount = Math.max(totalChecks, fileCount);

  if (anyTruncated) {
    return {
      classification: "BLOCKING",
      reason: "truncated-output",
      failedCommands,
      failures: allFailures,
      fileCount,
      checkCount,
      truncated: true,
    };
  }
  if (fileCount === 0) {
    return {
      classification: "BLOCKING",
      reason: "unparseable-output",
      failedCommands,
      failures: [],
      fileCount: 0,
      checkCount: 0,
      truncated: false,
    };
  }
  if (fileCount > MAX_ISOLATED_FAILING_FILES) {
    return {
      classification: "BLOCKING",
      reason: `too-many-files (${fileCount}>${MAX_ISOLATED_FAILING_FILES})`,
      failedCommands,
      failures: allFailures,
      fileCount,
      checkCount,
      truncated: false,
    };
  }
  if (checkCount > MAX_ISOLATED_FAILING_CHECKS) {
    return {
      classification: "BLOCKING",
      reason: `too-many-checks (${checkCount}>${MAX_ISOLATED_FAILING_CHECKS})`,
      failedCommands,
      failures: allFailures,
      fileCount,
      checkCount,
      truncated: false,
    };
  }

  return {
    classification: "ISOLATED",
    reason: null,
    failedCommands,
    failures: allFailures,
    fileCount,
    checkCount,
    truncated: false,
  };
}

function taskRefForFile(file, phaseTasks) {
  const norm = normalizePath(file);
  if (!norm || !Array.isArray(phaseTasks) || !phaseTasks.length) return "";
  const base = basenameOf(norm);
  for (const t of phaseTasks) {
    if (!t || typeof t !== "object") continue;
    const linked = taskLinkedTestFiles([t]);
    const matched = linked.some((l) => l === norm || basenameOf(l) === base || l.endsWith(`/${norm}`) || norm.endsWith(`/${l}`));
    if (!matched) continue;
    const m = /^(T[\d.]+)/.exec(String(t.id || t.text || "").trim());
    if (m) return `${m[1]}: `;
  }
  return "";
}

function firstErrorSnippet(result, gate, readLog) {
  const raw = collectResultLogText(result, gate, readLog).replace(/\x1b\[[0-9;]*m/g, "");
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return "";
  const errorLines = lines.filter((l) => /\berror\b|\bTS\d+\b|^FAIL\b|\bfailed\b|exception/i.test(l));
  const selected = (errorLines.length ? errorLines : lines).slice(0, 3);
  return selected.join(" | ").slice(0, 300);
}

// Build actionable findings from a red gate for both BLOCKING (sent directly to
// implementer) and ISOLATED (included in verifier brief + merged into FAIL).
export function buildRedGateFindings({ gate, classification = null, phaseTasks = [], readLog = defaultReadLog } = {}) {
  const results = normalizeGateResults(gate);
  const failedResults = results.filter((r) => r && r.ok === false);
  const cls = classification || classifyRedGate({ gate, readLog });
  const out = [];

  // 1. Add parsed test-file failures mapped to tasks where possible.
  if (Array.isArray(cls.failures) && cls.failures.length) {
    const testCmd = failedResults.find((r) => classifyGateCommandKind(r.command) === "test")?.command || gate?.command || "";
    const cmdNote = testCmd ? ` (${String(testCmd).slice(0, 120)})` : "";
    for (const f of cls.failures.slice(0, MAX_ISOLATED_FAILING_FILES)) {
      const ref = taskRefForFile(f.file, phaseTasks);
      const check = f.firstCheck ? ` — ${f.firstCheck}` : "";
      out.push(`${ref}Phase gate FAIL${cmdNote}: ${f.file}${check}`);
    }
    if (cls.failures.length > MAX_ISOLATED_FAILING_FILES) {
      out.push(`Phase gate FAIL${cmdNote}: ${cls.failures.length} failing files total (showing first ${MAX_ISOLATED_FAILING_FILES}; reason: ${cls.reason || "over-limit"}).`);
    }
  }

  // 2. Add findings for any non-test failed commands (app-server, type-check, lint, other)
  // or for test commands whose output was unparseable/truncated.
  for (const r of failedResults) {
    const kind = classifyGateCommandKind(r.command);
    const alreadyCovered = kind === "test" && Array.isArray(cls.failures) && cls.failures.length > 0;
    if (alreadyCovered) continue;
    const snippet = firstErrorSnippet(r, gate, readLog);
    const reasonSuffix = cls.reason ? ` [${cls.reason}]` : "";
    out.push(`Phase gate FAIL (${String(r.command).slice(0, 160)})${reasonSuffix}${snippet ? `: ${snippet}` : ""}`);
  }

  if (!out.length) {
    const cmd = failedResults[0]?.command || gate?.command || "unknown";
    const reasonSuffix = cls.reason ? ` [${cls.reason}]` : "";
    out.push(`Phase gate FAIL (${String(cmd).slice(0, 160)})${reasonSuffix}`);
  }

  return out;
}

// Merge pre-parsed ISOLATED gate findings with the verifier's own findings so
// the combined FAIL always carries both gate failures and independent gaps.
export function mergeIsolatedGateFindings(verifierFindings, gateFindings) {
  const base = Array.isArray(verifierFindings) ? verifierFindings.filter(Boolean) : [];
  const gates = Array.isArray(gateFindings) ? gateFindings.filter(Boolean) : [];
  if (!gates.length) return base;
  const renderedBase = base.map((f) => (typeof f === "string" ? f : JSON.stringify(f))).join("\n");
  const out = [...base];
  for (const gf of gates) {
    const text = String(gf);
    // Avoid duplicating a gate finding whose file is already named in verifierFindings.
    const fileMatch = /Phase gate FAIL(?:\s*\([^)]*\))?:\s*([^\s—:]+)/.exec(text);
    const needle = fileMatch ? fileMatch[1] : text;
    if (needle && renderedBase.includes(needle)) continue;
    out.push(text);
  }
  return out;
}

// Format the single WATCH-REPORT / REPORT.md summary line for a classified red gate.
export function formatRedGateReportLine({ classification, reason = null, commands = [], results = [] } = {}) {
  const header = classification === "ISOLATED"
    ? "GATE FAIL — verification continued (isolated)"
    : `GATE FAIL — verification skipped (blocking: ${reason || "unknown"})`;
  const cmdLines = gateCommandLines(commands, results);
  return cmdLines.length ? `${header} · ${cmdLines.join(" · ")}` : header;
}
