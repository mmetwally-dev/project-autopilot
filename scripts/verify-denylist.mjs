#!/usr/bin/env node
// Mission 038 task 1.1: importable verify-denylist gate shared by the
// standalone and GSD planning loops (SpecKit task-text scan lands in 1.3).
// Pure module — no filesystem or config side effects, safe to import from
// unit tests and from scripts/autopilot.mjs.
import { spawnSync } from "node:child_process";
import { ROLE_PROGRESS_COMMAND_MAX_CHARS } from "./phase-stage-checkpoint.mjs";
import { shards } from "./suite-schedule.mjs";
import { parseInlineRequirements } from "./role-requirements.mjs";
import { normalizeRequirement, CapabilityRequirementError } from "./capability-contract.mjs";

export const FULL_SUITE_VERIFY_ENTRY = "test-all.mjs";

function normalizeList(value) {
  return (Array.isArray(value) ? value : [])
    .map((x) => (typeof x === "string" ? x.trim() : ""))
    .filter(Boolean);
}

// Effective denylist for a loaded config `c`: operator-configured
// `planning.verify_denylist` plus the always-forbidden full-suite runner
// (`test-all.mjs`) plus every human-configured `gates.commands` entry (the
// orchestrator's full-suite gate commands — a task must never run them).
// Deduped, order-stable: config entries first, then test-all.mjs, then gates.
export function effectiveVerifyDenylist(c) {
  const base = normalizeList(c?.planning?.verify_denylist);
  const gates = normalizeList(c?.gates?.commands);
  const out = [...base];
  for (const entry of [FULL_SUITE_VERIFY_ENTRY, ...gates]) {
    if (!out.includes(entry)) out.push(entry);
  }
  return out;
}

// A matched denylist entry counts as a "full-suite" hit when it is the
// full-suite runner itself or looks like a gate shell command (gate commands
// such as "npm test" contain whitespace; operator file-name entries such as
// "test-execution-plane-safety.mjs" do not). Full-suite hits get their own
// correction text pointing at the orchestrator gate.
function isFullSuiteDenied(denied) {
  if (denied === FULL_SUITE_VERIFY_ENTRY) return true;
  if (String(denied || "").includes("test-all")) return true;
  if (/\s/.test(String(denied || ""))) return true;
  return false;
}

function fullSuiteCorrection(denied) {
  return `a task's verify must run only its linked tests — never run the full suite ("${denied}"); the orchestrator runs the full suite as a gate after code review, not as a task verify`;
}

// Clause break before a denied span resets the negation rule: a "do not" /
// "don't" / "never" only excuses a match in the same clause.
function isNegatedProse(beforeMatch) {
  const clause = String(beforeMatch || "").split(/[.;:!?]/).pop();
  return /\bdo\s+not\b|\bdon't\b|\bdo\s+n't\b|\bnever\b/i.test(clause);
}

// SpecKit tasks.md scan: SpecKit tasks carry no per-task `verify` field, so
// the gate scans each task line's full text for a forbidden command span
// (`test-all.mjs` or any `gates.commands` entry). Prose that tells the reader
// NOT to run the command ("do not run npm test") is not flagged — a match
// preceded by 'do not', "don't" or 'never' in the same clause is skipped.
// Findings cite the task by its phase heading and line text.
export function speckitTaskDenylistFindings(tasksMdText, denylist) {
  const list = normalizeList(denylist);
  if (!tasksMdText || list.length === 0) return [];
  const findings = [];
  let heading = "";
  for (const rawLine of String(tasksMdText).split(/\r?\n/)) {
    const h = rawLine.match(/^\s*#{1,6}\s+(.*\S)\s*$/);
    if (h) {
      heading = h[1].trim();
      continue;
    }
    if (!/^\s*[-*]\s*\[[ xX]\]/.test(rawLine)) continue;
    const line = rawLine.trim();
    for (const denied of list) {
      const idx = line.indexOf(denied);
      if (idx === -1) continue;
      if (isNegatedProse(line.slice(0, idx))) continue;
      const fullSuiteHit = isFullSuiteDenied(denied);
      findings.push({
        location: heading ? `tasks.md "${heading}" ${line.slice(0, 120)}` : `tasks.md ${line.slice(0, 120)}`,
        problem: `task line names the denied entry "${denied}" (${line.slice(0, 200)})`,
        correction: fullSuiteHit
          ? fullSuiteCorrection(denied)
          : "pick a verify that runs in this project's suite",
      });
    }
  }
  return findings;
}
// Task-TEXT full-suite scan. The verify denylist only looks at `verify:`, so a
// task whose text tells the implementer to run the whole suite (or the gate
// commands) slipped through. Matcher (simple on purpose): a task text is
// flagged when it contains (a) test-all.mjs or a gates.commands entry
// (fullSuiteEntries), or (b) a bare whole-suite runner with no file/pattern
// argument: `npm test`, `npm run test`, `pnpm test`, `yarn test`,
// `npx vitest run` / `vitest run`, `npx jest` / `jest`. Arguments are read up to
// the next backtick / ; , ( ) or period+space; a path-like token (contains `/`,
// `.test.`/`.spec.`, or a source-file extension) or -t/--grep/--testNamePattern
// makes the command file-scoped, so it is not flagged. `npm run test:unit`
// (script variants) is not flagged. A match preceded by "do not" / "don't" /
// "never" in the same clause is skipped (same rule as the SpecKit scan).
export function fullSuiteTaskEntries(c) {
  return [FULL_SUITE_VERIFY_ENTRY, ...normalizeList(c?.gates?.commands)].filter((x, i, a) => a.indexOf(x) === i);
}

const BARE_RUNNER_RE = /(?<![\w./-])(?:npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|(?:npx\s+)?vitest\s+run|(?:npx\s+)?jest)(?![\w:.-])/g;

function bareRunnerIsScoped(rest) {
  const args = String(rest || "").split(/[`;,()\n]|\.\s|\.$/)[0];
  return args.split(/\s+/).some((t) => /[\/]|\.(?:test|spec)\b|\.[cm]?[jt]sx?$/.test(t) || /^(?:-t|--grep|--testNamePattern)(?:=|$)/.test(t));
}

function fullSuiteTextMatches(text, fullSuiteEntries) {
  const t = String(text || "");
  const hits = [];
  for (const entry of normalizeList(fullSuiteEntries)) {
    const idx = t.indexOf(entry);
    if (idx !== -1 && !isNegatedProse(t.slice(0, idx))) hits.push(entry);
  }
  for (const m of t.matchAll(BARE_RUNNER_RE)) {
    if (isNegatedProse(t.slice(0, m.index))) continue;
    if (bareRunnerIsScoped(t.slice(m.index + m[0].length))) continue;
    if (!hits.includes(m[0])) hits.push(m[0]);
  }
  return hits;
}

function fullSuiteTextCorrection(hit) {
  return `a task must not run the full suite or the gate commands ("${hit}") in its text or verify: the orchestrator runs them as a gate after code review; a task that records the full-suite result must take the numbers from the gate's own output, or be dropped`;
}

// Standalone / GSD: `entries` are {taskLabel, text[, file]} (text = the task
// line before `verify:`, or the GSD task action).
export function taskTextFullSuiteFindings(entries, fullSuiteEntries) {
  const findings = [];
  for (const e of entries || []) {
    for (const hit of fullSuiteTextMatches(e?.text, fullSuiteEntries)) {
      findings.push({
        location: `${e.file || "TASKS.md"} ${e.taskLabel}`,
        problem: `task text runs the full suite or a gate command "${hit}" (${String(e.text).slice(0, 200)})`,
        correction: fullSuiteTextCorrection(hit),
      });
    }
  }
  return findings;
}

// SpecKit tasks.md: text = the checklist line before `; verify:`.
export function speckitTaskTextFullSuiteFindings(tasksMdText, fullSuiteEntries) {
  if (!tasksMdText) return [];
  const findings = [];
  let heading = "";
  for (const rawLine of String(tasksMdText).split(/\r?\n/)) {
    const h = rawLine.match(/^\s*#{1,6}\s+(.*\S)\s*$/);
    if (h) { heading = h[1].trim(); continue; }
    if (!/^\s*[-*]\s*\[[ xX]\]/.test(rawLine)) continue;
    const line = rawLine.trim();
    const text = line.split(/(?:;\s*|\.\s+)verify:/)[0];
    for (const hit of fullSuiteTextMatches(text, fullSuiteEntries)) {
      findings.push({
        location: heading ? `tasks.md "${heading}" ${line.slice(0, 120)}` : `tasks.md ${line.slice(0, 120)}`,
        problem: `task text runs the full suite or a gate command "${hit}" (${text.slice(0, 200)})`,
        correction: fullSuiteTextCorrection(hit),
      });
    }
  }
  return findings;
}

// Mission 054 task 1.2: plan-time verify-length gate. The recorded verify is
// re-run verbatim downstream (taskLocalCheck.command is bounded to
// ROLE_PROGRESS_COMMAND_MAX_CHARS in scripts/phase-stage-checkpoint.mjs),
// so a verify longer than that bound can never execute as recorded: every
// task verify must be ONE short command naming a test file. One
// {location,problem,correction} finding per entry whose verify exceeds the
// bound; an entry without a verify is never flagged. Exactly-at-bound is
// accepted (only strictly-over is flagged).
export function verifyLengthFindings(entries) {
  const findings = [];
  for (const e of entries || []) {
    const verify = e?.verify;
    if (typeof verify !== "string" || !verify) continue;
    if (verify.length <= ROLE_PROGRESS_COMMAND_MAX_CHARS) continue;
    findings.push({
      location: `${e.file || "TASKS.md"} ${e.taskLabel}`,
      problem: `verify exceeds ${ROLE_PROGRESS_COMMAND_MAX_CHARS} characters (observed ${verify.length} characters): ${verify.slice(0, 200)}`,
      correction: "make the task verify ONE short command naming a test file (at most 500 characters); a script the task needs must live in its own test file instead of an inline command",
    });
  }
  return findings;
}

// Mission 054 task 1.2: SpecKit tasks.md length scan. SpecKit task lines
// carry no per-task `verify` field, so each checklist line is scanned for an
// inline `verify:` segment extracted the same way
// scripts/autopilot.mjs's standaloneTaskVerifyEntries() does
// (`/;\s*verify:\s*(.+?)(?:\s*<!--|$)/`, trimmed); a line without a verify
// segment is never flagged. Findings cite the task by its phase heading and
// line text, mirroring speckitTaskDenylistFindings().
export function speckitTaskVerifyLengthFindings(tasksMdText) {
  if (!tasksMdText) return [];
  const findings = [];
  let heading = "";
  for (const rawLine of String(tasksMdText).split(/\r?\n/)) {
    const h = rawLine.match(/^\s*#{1,6}\s+(.*\S)\s*$/);
    if (h) {
      heading = h[1].trim();
      continue;
    }
    if (!/^\s*[-*]\s*\[[ xX]\]/.test(rawLine)) continue;
    const line = rawLine.trim();
    const vm = line.match(/;\s*verify:\s*(.+?)(?:\s*<!--|$)/);
    if (!vm) continue;
    const verify = vm[1].trim();
    if (!verify || verify.length <= ROLE_PROGRESS_COMMAND_MAX_CHARS) continue;
    findings.push({
      location: heading ? `tasks.md "${heading}" ${line.slice(0, 120)}` : `tasks.md ${line.slice(0, 120)}`,
      problem: `verify exceeds ${ROLE_PROGRESS_COMMAND_MAX_CHARS} characters (observed ${verify.length} characters): ${verify.slice(0, 200)}`,
      correction: "make the task verify ONE short command naming a test file (at most 500 characters); a script the task needs must live in its own test file instead of an inline command",
    });
  }
  return findings;
}
// Mission 061 task 1.1: plan-time sharded-verify gate. Files listed in
// scripts/suite-schedule.mjs's `shards` run far too long bare (e.g.
// test-finding-task-locality.mjs: 20 end-to-end cases, ~31 min serially), so
// a task verify naming a sharded file must pin one shard via an AP_TEST_SHARD
// k/n assignment (`AP_TEST_SHARD=3/20`, single/double-quoted forms accepted).
// A bare mention — including a bare `AP_TEST_SHARD` mention without a k/n
// assignment — is rejected; a fast file (not in `shards`) is never flagged.
export const SHARD_ASSIGNMENT_RE = /\bAP_TEST_SHARD=(["']?)\d+\/\d+\1(?![\w\/])/;

function shardedFilesIn(text) {
  const out = [];
  for (const file of Object.keys(shards || {})) {
    if (shards[file] > 1 && String(text || "").includes(file)) out.push(file);
  }
  return out;
}

function shardCorrection(file) {
  return `a task's verify must not run the whole slow sharded file "${file}" — pin one shard with AP_TEST_SHARD=k/n (e.g. AP_TEST_SHARD=3/20 node scripts/${file}); the full file belongs to the gate, not a task verify`;
}

// Standalone loop: `entries` are {taskLabel, verify[, file]}; one finding per
// entry naming a sharded file without a shard assignment. An entry without a
// verify is never flagged.
export function verifyShardFindings(entries) {
  const findings = [];
  for (const e of entries || []) {
    const verify = e?.verify;
    if (typeof verify !== "string" || !verify) continue;
    if (SHARD_ASSIGNMENT_RE.test(verify)) continue;
    for (const file of shardedFilesIn(verify)) {
      findings.push({
        location: `${e.file || "TASKS.md"} ${e.taskLabel}`,
        problem: `verify runs the sharded file "${file}" without an AP_TEST_SHARD=k/n assignment (${verify.slice(0, 200)})`,
        correction: shardCorrection(file),
      });
    }
  }
  return findings;
}

// SpecKit loop: SpecKit task lines carry no per-task `verify` field, so the
// inline `verify:` segment is extracted the same way
// speckitTaskVerifyLengthFindings() does
// (`/;\s*verify:\s*(.+?)(?:\s*<!--|$)/`, trimmed); a line without a verify
// segment is never flagged. Only the verify text is scanned: a line that
// merely names a sharded file outside a fast verify is not flagged. A verify
// naming a sharded file without an AP_TEST_SHARD=k/n assignment is flagged.
// Findings cite the task by its phase heading and line text, mirroring
// speckitTaskDenylistFindings().
export function speckitTaskVerifyShardFindings(tasksMdText) {
  if (!tasksMdText) return [];
  const findings = [];
  let heading = "";
  for (const rawLine of String(tasksMdText).split(/\r?\n/)) {
    const h = rawLine.match(/^\s*#{1,6}\s+(.*\S)\s*$/);
    if (h) {
      heading = h[1].trim();
      continue;
    }
    if (!/^\s*[-*]\s*\[[ xX]\]/.test(rawLine)) continue;
    const line = rawLine.trim();
    const vm = line.match(/;\s*verify:\s*(.+?)(?:\s*<!--|$)/);
    if (!vm) continue;
    const verify = vm[1].trim();
    if (!verify) continue;
    if (SHARD_ASSIGNMENT_RE.test(verify)) continue;
    for (const file of shardedFilesIn(verify)) {
      findings.push({
        location: heading ? `tasks.md "${heading}" ${line.slice(0, 120)}` : `tasks.md ${line.slice(0, 120)}`,
        problem: `task line runs the sharded file "${file}" without an AP_TEST_SHARD=k/n assignment (${line.slice(0, 200)})`,
        correction: shardCorrection(file),
      });
    }
  }
  return findings;
}

const VERIFY_SENTINEL_RE = /^(none|n\/a|-|\(configured gates\))$/i;
const SHELL_UNQUOTED_RISK_CHARS = new Set(["(", ")", "[", "]", "*", "?"]);
const SHELL_TOKEN_SPLIT_OPS = new Set([";", "&", "|", "<", ">"]);

function normalizeVerifyShellCommand(rawVerify) {
  if (typeof rawVerify !== "string") return "";
  let cmd = rawVerify.trim();
  if (!cmd) return "";
  if (cmd.startsWith("`") && cmd.endsWith("`") && cmd.length >= 2 && cmd.indexOf("`", 1) === cmd.length - 1) {
    cmd = cmd.slice(1, -1).trim();
  }
  if (!cmd || VERIFY_SENTINEL_RE.test(cmd)) return "";
  return cmd;
}

function checkVerifyBashSyntax(cmd) {
  const res = spawnSync("bash", ["-n", "-c", cmd], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.error) {
    if (res.error.code === "ENOENT") return null;
    return res.error.message || String(res.error);
  }
  if (res.status === 0) return null;
  const rawErr = String(res.stderr || res.stdout || "").trim();
  const firstLine = rawErr.split(/\r?\n/).find((l) => l.trim()) || `bash -n exited ${res.status}`;
  return firstLine.replace(/^bash:\s*(?:-c:\s*)?(?:line\s+\d+:\s*)?/i, "").trim() || `bash -n exited ${res.status}`;
}

function tokenizeVerifyCommand(cmd) {
  const tokens = [];
  let current = null;
  let quote = null;
  const ensureToken = () => {
    if (!current) current = { raw: "", riskChars: new Set() };
  };
  const flushToken = () => {
    if (current) {
      tokens.push(current);
      current = null;
    }
  };
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      ensureToken();
      current.raw += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      ensureToken();
      if (ch === "\\" && i + 1 < cmd.length) {
        current.raw += ch + cmd[i + 1];
        i++;
        continue;
      }
      current.raw += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < cmd.length) {
      const next = cmd[i + 1];
      ensureToken();
      current.raw += ch + next;
      if (SHELL_UNQUOTED_RISK_CHARS.has(next) || next === " " || next === "\t") {
        current.riskChars.add(next === "\t" ? " " : next);
      }
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      ensureToken();
      current.raw += ch;
      quote = ch;
      continue;
    }
    if (/\s/.test(ch) || SHELL_TOKEN_SPLIT_OPS.has(ch)) {
      flushToken();
      continue;
    }
    ensureToken();
    current.raw += ch;
    if (SHELL_UNQUOTED_RISK_CHARS.has(ch)) {
      current.riskChars.add(ch);
    }
  }
  flushToken();
  return tokens;
}

function isVerifyPathToken(raw, riskChars) {
  if (raw === "[" || raw === "]" || raw === "[[" || raw === "]]") return false;
  if (/[\\/]/.test(raw)) return true;
  if (/\.[a-z0-9_-]{1,10}\b/i.test(raw)) return true;
  return riskChars.has("*") || riskChars.has("?") || riskChars.has("[") || riskChars.has("]") || riskChars.has(" ");
}

export function findUnquotedVerifyPathTokens(cmd) {
  const flagged = [];
  for (const tok of tokenizeVerifyCommand(cmd)) {
    if (tok.riskChars.size === 0) continue;
    if (!isVerifyPathToken(tok.raw, tok.riskChars)) continue;
    flagged.push({ token: tok.raw, chars: [...tok.riskChars] });
  }
  return flagged;
}

function verifyShellFindingFor(location, rawVerify) {
  const cmd = normalizeVerifyShellCommand(rawVerify);
  if (!cmd) return null;
  const syntaxErr = checkVerifyBashSyntax(cmd);
  if (syntaxErr) {
    return {
      location,
      problem: `verify command has a bash syntax error (${syntaxErr}): ${String(rawVerify).slice(0, 200)}`,
      correction: 'quote every path in the verify command with double quotes (e.g. "apps/web/src/app/[locale]/(app)/X.test.tsx") and fix any shell syntax error',
    };
  }
  const unquoted = findUnquotedVerifyPathTokens(cmd);
  if (unquoted.length > 0) {
    const preview = unquoted.map((u) => u.token).join(", ").slice(0, 160);
    return {
      location,
      problem: `verify command has unquoted path token(s) with shell/glob characters (${preview}): ${String(rawVerify).slice(0, 200)}`,
      correction: 'quote every path in the verify command with double quotes (e.g. "apps/web/src/app/[locale]/(app)/X.test.tsx")',
    };
  }
  return null;
}

// Standalone loop: parse each task's `verify:` with `bash -n -c` (noexec)
// and check unquoted path tokens for glob/space hazards before launching the
// LLM plan reviewer.
export function verifyShellFindings(entries) {
  const findings = [];
  for (const e of entries || []) {
    const finding = verifyShellFindingFor(`${e.file || "TASKS.md"} ${e.taskLabel}`, e?.verify);
    if (finding) findings.push(finding);
  }
  return findings;
}

// SpecKit loop: extract each checklist line's inline `verify:` segment and run
// the same bash syntax + unquoted-path checks, ignoring fenced code blocks.
export function speckitTaskVerifyShellFindings(tasksMdText) {
  if (!tasksMdText) return [];
  const findings = [];
  let heading = "";
  let inFence = false;
  for (const rawLine of String(tasksMdText).split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(rawLine)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const h = rawLine.match(/^\s*#{1,6}\s+(.*\S)\s*$/);
    if (h) {
      heading = h[1].trim();
      continue;
    }
    if (!/^\s*[-*]\s*\[[ xX]\]/.test(rawLine)) continue;
    const line = rawLine.trim();
    const vm = line.match(/(?:;\s*|\.\s+)verify:\s*(.+?)(?:\s*<!--|$)/i);
    if (!vm) continue;
    const location = heading ? `tasks.md "${heading}" ${line.slice(0, 120)}` : `tasks.md ${line.slice(0, 120)}`;
    const finding = verifyShellFindingFor(location, vm[1].trim());
    if (finding) findings.push(finding);
  }
  return findings;
}

// One denied-verify finding per offending task. `entries` are
// {taskLabel, verify[, file]}; substring match against every denylist entry.
// A task without a verify is never flagged. Same contract as the former
// inline `verifyDenylistFindings` in scripts/autopilot.mjs.
// Optional third arg `fullSuiteEntries` lets a caller mark extra entries as
// full-suite (full-suite correction); defaults to the test-all heuristic.
export function verifyDenylistFindings(entries, denylist, fullSuiteEntries) {
  const list = normalizeList(denylist);
  const fullSuite = fullSuiteEntries === undefined ? null : new Set(normalizeList(fullSuiteEntries));
  const findings = [];
  for (const e of entries || []) {
    for (const denied of list) {
      if (String(e.verify || "").includes(denied)) {
        const fullSuiteHit = fullSuite ? fullSuite.has(denied) : isFullSuiteDenied(denied);
        findings.push({
          location: `${e.file || "TASKS.md"} ${e.taskLabel}`,
          problem: `verify names the denied entry "${denied}" (${e.verify})`,
          correction: fullSuiteHit
            ? fullSuiteCorrection(denied)
            : "pick a verify that runs in this project's suite",
        });
      }
    }
  }
  return findings;
}

// Backlog #85: plan-time phase-size gate. The standalone planner prompt caps a
// phase at MAX_PHASE_TASKS tasks; this enforces it deterministically. Parses
// TASKS.md text with the same rules as autopilot.mjs's
// standaloneTaskVerifyEntries(): ``` / ~~~ fences ignored, one task per
// `- [ ]` / `- [x]` line. Tasks are attributed to the most recent `## ` heading
// (`## Phase N: name`); one finding per phase over the cap.
// Backlog #13: the per-phase limit counts WORK, not tasks. With small
// one-action tasks (task size wins over phase count) 10 is still cheap,
// whereas every extra phase costs a full suite gate plus reviews.
export const MAX_PHASE_TASKS = 10;

export function phaseTaskCountFindings(tasksText, max = MAX_PHASE_TASKS) {
  const findings = [];
  let phase = null;
  const flush = () => {
    if (phase && phase.count > max) {
      findings.push({
        location: `TASKS.md ${phase.label}`,
        problem: `${phase.label} has ${phase.count} tasks (maximum ${max} per phase)`,
        correction: `split this phase: at most ${max} tasks per phase — move the extra tasks into an additional phase`,
      });
    }
  };
  let inFence = false;
  for (const line of String(tasksText || "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const h = line.match(/^\s*##\s+(.*\S)\s*$/);
    if (h && !/^#/.test(h[1])) {
      flush();
      const pm = h[1].match(/^Phase\s+(\d+)/i);
      phase = { label: pm ? `Phase ${pm[1]}` : h[1].slice(0, 80), count: 0 };
      continue;
    }
    if (phase && /^\s*-\s*\[\s*([xX ]?)\s*\]\s+(.+)$/.test(line)) phase.count++;
  }
  flush();
  return findings;
}

// Backlog #3: TASKS.md phases run in FILE order, so their heading numbers must
// increase down the file. A prerequisite inserted between existing phases
// ("Phase 9: Prepare fixtures" between Phase 5 and Phase 6) makes every report
// label disagree with the phase actually run. Flag each inversion (a lower
// number after a higher one) and each duplicate; the planner's fix is to insert
// the prerequisite at its run position and renumber the later phases — never to
// reorder execution.
export function phaseOrderFindings(tasksText) {
  const findings = [];
  let previous = null;
  let inFence = false;
  for (const line of String(tasksText || "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const h = line.match(/^\s*##\s+Phase\s+(\d+)\s*:?\s*(.*)$/i);
    if (!h) continue;
    const number = Number(h[1]);
    if (previous != null && number < previous.number) {
      findings.push({
        location: `TASKS.md Phase ${previous.number}`,
        problem: `Phase ${previous.number} appears before Phase ${number}: number phases in run order`,
        correction: "renumber the phases in run order: insert the new prerequisite phase at its run position and renumber the later phases so their numbers increase down TASKS.md",
      });
    } else if (previous != null && number === previous.number) {
      findings.push({
        location: `TASKS.md Phase ${number}`,
        problem: `Phase ${number} appears more than once: number phases in run order`,
        correction: "renumber the phases in run order: every phase heading gets a unique number that increases down TASKS.md",
      });
    }
    previous = { number };
  }
  return findings;
}

export function specContentFindings(specText) {
  let hasFr = false;
  let inFence = false;
  let hasClarification = false;
  for (const line of String(specText || "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (line.includes("[NEEDS CLARIFICATION")) {
      hasClarification = true;
    }
    if (/\*\*(FR-\d{3,})\*\*/.test(line)) {
      hasFr = true;
    }
  }

  if (!hasFr) {
    return [{
      location: "SPEC.md",
      problem: "SPEC.md is missing or defines no **FR-###** requirements",
      correction: "write SPEC.md from the spec template with numbered **FR-###** MUST requirements, then cite them in TASKS.md tasks",
    }];
  }

  const findings = [];
  if (hasClarification) {
    findings.push({
      location: "SPEC.md",
      problem: "SPEC.md still has [NEEDS CLARIFICATION] markers",
      correction: "nobody answers questions during a mission: replace each marker with a reasonable default and record it under ## Assumptions",
    });
  }
  return findings;
}

export function specCoverageFindings(specText, tasksText) {
  const contentFindings = specContentFindings(specText);
  const definedFrs = [];
  const definedSet = new Set();
  let inFence = false;
  for (const line of String(specText || "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const matches = line.matchAll(/\*\*(FR-\d{3,})\*\*/g);
    for (const m of matches) {
      const id = m[1];
      if (!definedSet.has(id)) {
        definedSet.add(id);
        definedFrs.push(id);
      }
    }
  }

  if (definedFrs.length === 0) {
    return contentFindings;
  }

  const coveredSet = new Set();
  inFence = false;
  for (const line of String(tasksText || "").split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    if (/^\s*-\s*\[\s*([xX ]?)\s*\]\s+(.+)$/.test(line)) {
      const matches = line.matchAll(/\b(FR-\d{3,})\b/g);
      for (const m of matches) {
        coveredSet.add(m[1]);
      }
    }
  }

  const findings = [];
  for (const fr of definedFrs) {
    if (!coveredSet.has(fr)) {
      findings.push({
        location: `SPEC.md ${fr}`,
        problem: `${fr} has no task in TASKS.md`,
        correction: `add a task that implements ${fr} (cite "${fr}" in its text) or extend an existing related task to cover it`,
      });
    }
  }

  return [...findings, ...contentFindings];
}

// Backlog #85: the planner is told not to add `autopilot-requires` annotations;
// a recognised capability is tolerated, but an UNRECOGNISED token (anything
// normalizeRequirement() rejects, after dropping an optional `role:` scope)
// would fail the mission at verification, so flag it at plan time. Fences
// ignored like the other standalone TASKS.md scans.
export function unrecognizedAnnotationFindings(tasksText) {
  const findings = [];
  let inFence = false;
  const lines = String(tasksText || "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(```|~~~)/.test(line)) { inFence = !inFence; continue; }
    if (inFence) continue;
    const m = line.match(/^\s*-\s*\[\s*([xX ]?)\s*\]\s+(.+)$/);
    if (!m) continue;
    const idm = m[2].match(/\*\*(\d+\.\d+)\*\*/);
    const label = idm ? idm[1] : `line ${i + 1}`;
    for (const raw of parseInlineRequirements(m[2])) {
      const sep = raw.indexOf(":");
      const token = sep > 0 && /^(planner|plan_reviewer|implementer|code_reviewer|verifier)$/.test(raw.slice(0, sep)) ? raw.slice(sep + 1) : raw;
      try { normalizeRequirement(token); } catch (err) {
        if (!(err instanceof CapabilityRequirementError)) throw err;
        findings.push({
          location: `TASKS.md ${label}`,
          problem: `autopilot-requires annotation '${raw}' is not a capability Project Autopilot recognises`,
          correction: "remove the autopilot-requires annotation from this task — capability needs are detected from the accept/verify text, and an unrecognized annotation fails the mission at verification",
        });
      }
    }
  }
  return findings;
}

// Merge findings that point to the same task line (`location`) into a single
// finding listing all distinct problems and corrections, preserving order.
export function mergeTaskFindings(findings) {
  if (!Array.isArray(findings) || findings.length <= 1) return Array.isArray(findings) ? [...findings] : [];
  const byLocation = new Map();
  const out = [];
  for (const f of findings) {
    if (!f || typeof f !== "object") {
      out.push(f);
      continue;
    }
    const key = typeof f.location === "string" ? f.location.trim() : "";
    if (!key) {
      out.push(f);
      continue;
    }
    const existing = byLocation.get(key);
    if (!existing) {
      const entry = {
        ...f,
        _problems: f.problem ? [f.problem] : [],
        _corrections: f.correction ? [f.correction] : [],
      };
      byLocation.set(key, entry);
      out.push(entry);
    } else {
      if (f.problem && !existing._problems.includes(f.problem)) existing._problems.push(f.problem);
      if (f.correction && !existing._corrections.includes(f.correction)) existing._corrections.push(f.correction);
    }
  }
  return out.map((entry) => {
    if (!entry || typeof entry !== "object" || !entry._problems) return entry;
    const { _problems, _corrections, ...rest } = entry;
    return {
      ...rest,
      problem: _problems.join("; "),
      correction: _corrections.join("; "),
    };
  });
}
