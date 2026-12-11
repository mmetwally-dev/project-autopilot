// Backlog #215 — prove gate locality against the PHASE BASELINE before
// escalating "all gate failures outside the delta".
//
// The static (text/import) scan in gate-failure-locality.mjs is the fast
// path, but a test can reach phase-changed code by spawning `bin/ap.cjs` or
// `scripts/setup.mjs` (or by importing deeper than the scan's maxDepth). Such
// a test FAILS with the phase changes and PASSES on the phase-start tree.
//
// This module re-runs each failing test file once on a clean copy of the
// phase baseline: HEAD materialized with `git archive`, with the captured
// `.autopilot/baseline/<key>/files` copies overlaid (files, symlinks, and
// "absent at baseline" removals). The copy lives under the repository's own
// `.autopilot/scratch` tree (never /tmp) and is removed afterwards.
//
// Bounded and fail-open: at most five files, each with its measured or the
// 10-minute default timeout. Any error while preparing or running the check
// returns outcome "error"; the caller must then fall through to the normal
// implementer fix round (fixing is safe; a false escalation is not).
//
// The filesystem/process seams are injectable (materialize/runTest/makeId),
// so the decision logic is unit-testable without a git repository.

import fs from "node:fs";
import path from "node:path";
import {spawn, spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";

import {runBoundedInheritedProcess} from "./bounded-process-tree.mjs";
import {timeoutRerunTemplate} from "./gate-timeout-rerun.mjs";
import {parseFailingTestTitles} from "./gate-log-parser.mjs";

export const GATE_BASELINE_TIMEOUT_MS = 10 * 60 * 1000;

// Resolve bare test file names to their unique tracked repository path.
export function resolveGateTestFile({
  repo,
  file,
  exists = (p) => fs.existsSync(p),
  listTracked = () => {
    try {
      const res = spawnSync("git", ["ls-files"], {cwd: repo, encoding: "utf8", shell: false});
      if (res.status !== 0 || !res.stdout) return [];
      return res.stdout.split(/\r?\n/).filter(Boolean);
    } catch {
      return [];
    }
  },
}) {
  if (typeof file !== "string" || !file) return file;
  if (exists(path.resolve(repo, file))) return file;
  if (file.includes("/") || file.includes("\\")) return file;
  const matches = (listTracked() || []).filter((p) => path.posix.basename(p) === file);
  if (matches.length === 1) return matches[0];
  return file;
}

function isInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function runSync(command, args, options = {}) {
  const result = spawnSync(command, args, {shell: false, encoding: "utf8", ...options});
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} exited ${result.status}: ${(result.stderr || result.stdout || "").trim()}`);
  }
  return result;
}

// Copy `src` over `target`, creating parent directories.
function copyOver(src, target) {
  fs.mkdirSync(path.dirname(target), {recursive: true});
  fs.rmSync(target, {recursive: true, force: true});
  fs.copyFileSync(src, target);
}

// Overlay the captured baseline entries onto the extracted HEAD tree.
function overlayBaseline({repo, baselineKey, dest}) {
  const dir = path.join(repo, ".autopilot", "baseline", baselineKey);
  const manifestFile = path.join(dir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  const entries = manifest?.entries && typeof manifest.entries === "object" ? manifest.entries : {};
  for (const [rel, entry] of Object.entries(entries)) {
    if (!entry || typeof entry !== "object") throw new Error(`baseline entry for ${rel} is not an object`);
    const target = path.resolve(dest, rel);
    if (!isInside(dest, target) || target === path.resolve(dest)) {
      throw new Error(`baseline entry escapes the scratch copy: ${rel}`);
    }
    if (entry.type === "absent") {
      fs.rmSync(target, {recursive: true, force: true});
      continue;
    }
    if (entry.type === "file") {
      const source = path.join(dir, "files", rel);
      if (!fs.existsSync(source)) throw new Error(`baseline copy is missing for ${rel}`);
      copyOver(source, target);
      continue;
    }
    if (entry.type === "symlink") {
      fs.rmSync(target, {recursive: true, force: true});
      fs.mkdirSync(path.dirname(target), {recursive: true});
      fs.symlinkSync(String(entry.target ?? ""), target);
      continue;
    }
    throw new Error(`unsupported baseline entry type for ${rel}: ${entry.type}`);
  }
}

const IGNORED_COPY_EXCLUDED_DIRS = new Set([
  "node_modules",
  ".git",
  ".autopilot",
  ".next",
  ".turbo",
  "coverage",
  "test-results",
  "playwright-report",
]);

function shouldSkipIgnoredPath(rel) {
  const norm = String(rel || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!norm) return true;
  const segments = norm.split("/");
  if (segments.some((seg) => IGNORED_COPY_EXCLUDED_DIRS.has(seg))) return true;
  const base = segments[segments.length - 1];
  if (/\.tsbuildinfo$/i.test(base)) return true;
  return false;
}

// Make the repository's installed dependencies resolvable from the copy
// without copying them — both root `node_modules` and any nested workspace
// `node_modules` directories (e.g. `apps/*/node_modules`, `packages/*/node_modules`).
function linkSingleNodeModules(source, target) {
  if (!fs.existsSync(source) || fs.existsSync(target)) return;
  try {
    fs.mkdirSync(path.dirname(target), {recursive: true});
    fs.symlinkSync(fs.realpathSync(source), target, process.platform === "win32" ? "junction" : "dir");
  } catch {
    // best-effort; runTest reports the real result
  }
}

function linkNodeModules(repo, dest) {
  linkSingleNodeModules(path.join(repo, "node_modules"), path.join(dest, "node_modules"));
  const walk = (dir, relPrefix) => {
    let entries;
    try { entries = fs.readdirSync(dir, {withFileTypes: true}); } catch { return; }
    for (const entry of entries) {
      const name = entry.name;
      if (name === "node_modules") {
        if (relPrefix) {
          linkSingleNodeModules(path.join(dir, name), path.join(dest, relPrefix, name));
        }
        continue;
      }
      if (IGNORED_COPY_EXCLUDED_DIRS.has(name)) continue;
      if (!entry.isDirectory()) continue;
      walk(path.join(dir, name), relPrefix ? path.join(relPrefix, name) : name);
    }
  };
  walk(repo, "");
}

// Copy git-ignored files/dirs that tests depend on (e.g. `.env`, `.env.local`,
// workspace `dist/` outputs) while excluding `node_modules`, `.git`, `.autopilot`,
// and build/test caches (`.next`, `.turbo`, `coverage`, `test-results`,
// `playwright-report`, `*.tsbuildinfo`).
function copyGitIgnoredInputs(repo, dest) {
  let raw = "";
  try {
    const res = spawnSync(
      "git",
      ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
      {cwd: repo, encoding: "utf8", shell: false},
    );
    if (res.status !== 0 || !res.stdout) return;
    raw = res.stdout;
  } catch {
    return;
  }
  const rels = raw.split("\0").filter(Boolean);
  for (const rawRel of rels) {
    const rel = rawRel.replace(/\/+$/, "");
    if (!rel || shouldSkipIgnoredPath(rel)) continue;
    const src = path.resolve(repo, rel);
    const target = path.resolve(dest, rel);
    if (!isInside(dest, target) || target === path.resolve(dest)) continue;
    if (fs.existsSync(target)) continue;
    let stat;
    try { stat = fs.lstatSync(src); } catch { continue; }
    try {
      if (stat.isDirectory()) {
        fs.cpSync(src, target, {
          recursive: true,
          force: false,
          dereference: false,
          filter: (p) => {
            const subRel = path.relative(repo, p);
            return !subRel || !shouldSkipIgnoredPath(subRel);
          },
        });
      } else if (stat.isFile()) {
        fs.mkdirSync(path.dirname(target), {recursive: true});
        fs.copyFileSync(src, target);
      }
    } catch {
      // best-effort per ignored entry
    }
  }
}

// Materialize the phase-start tree (HEAD + baseline copies + workspace node_modules + git-ignored inputs) in `dest`.
export function materializePhaseBaseline({repo, baselineKey, dest}) {
  const parent = path.dirname(dest);
  const tarFile = path.join(parent, `.gate-baseline-${randomUUID()}.tar`);
  try {
    runSync("git", ["archive", "--format=tar", `--output=${tarFile}`, "HEAD"], {cwd: repo});
    runSync("tar", ["-xf", tarFile, "-C", dest], {cwd: repo});
  } finally {
    try { fs.rmSync(tarFile, {force: true}); } catch {}
  }
  overlayBaseline({repo, baselineKey, dest});
  linkNodeModules(repo, dest);
  copyGitIgnoredInputs(repo, dest);
}

// Resolve how to execute a single test file in the materialized baseline copy.
// Fail-closed: returns mode "unsupported" rather than running `node` on a TS/non-JS
// test file that would falsely fail on syntax and look "pre-existing".
export function resolveBaselineTestCommand({
  cwd,
  file,
  gateCommand = null,
  timeoutRerunCommand = null,
  isVitest = false,
} = {}) {
  const safePath = typeof file === "string" && file.startsWith("-") ? `./${file}` : String(file || "");
  const template = timeoutRerunTemplate(gateCommand, timeoutRerunCommand);
  if (template && template.includes("{files}")) {
    return {mode: "shell", command: template.replaceAll("{files}", `"${safePath}"`)};
  }
  const vitestLike = isVitest === true || (typeof gateCommand === "string" && /\bvitest\b/i.test(gateCommand));
  if (vitestLike) {
    const binName = process.platform === "win32" ? "vitest.cmd" : "vitest";
    const localBin = path.join(cwd, "node_modules", ".bin", binName);
    if (fs.existsSync(localBin)) {
      return {mode: "exec", bin: localBin, args: ["run", safePath]};
    }
    return {mode: "unsupported", error: `cannot run Vitest test file ${file} on baseline without local vitest binary or timeout_rerun_command`};
  }
  const nonNodeRunner = typeof gateCommand === "string" && /\b(?:pytest|phpunit|rspec|cargo|go|dotnet|mvn|gradle|jest|cypress|playwright)\b/i.test(gateCommand);
  if (!nonNodeRunner && /\.(?:mjs|cjs|js)$/i.test(safePath)) {
    return {mode: "exec", bin: process.execPath, args: [file]};
  }
  return {mode: "unsupported", error: `cannot determine single-file baseline runner for ${file} (command: ${gateCommand || "unknown"})`};
}

// Run one test file in the baseline copy. Injection point for tests.
export async function runBaselineTest({cwd, file, timeoutMs, commandSpec = null, captureOutput = false, spawnFn = spawn, runFn = runBoundedInheritedProcess}) {
  if (!fs.existsSync(path.resolve(cwd, file))) {
    return {passed: false, missing: true, timedOut: false, status: null, error: null, output: ""};
  }
  let bin = process.execPath;
  let args = [file];
  if (commandSpec) {
    if (commandSpec.mode === "unsupported") {
      return {passed: false, unsupported: true, timedOut: false, status: null, error: commandSpec.error || "unsupported baseline test runner", output: ""};
    }
    if (commandSpec.mode === "shell") {
      if (process.platform === "win32") {
        bin = "cmd.exe";
        args = ["/d", "/s", "/c", commandSpec.command];
      } else {
        bin = "/bin/sh";
        args = ["-c", commandSpec.command];
      }
    } else if (commandSpec.mode === "exec") {
      bin = commandSpec.bin;
      args = commandSpec.args;
    }
  }
  let outFile = null;
  let outFd = null;
  let stdio = "ignore";
  if (captureOutput && runFn === runBoundedInheritedProcess) {
    try {
      outFile = path.join(path.dirname(cwd), `.gate-baseline-out-${randomUUID()}.log`);
      outFd = fs.openSync(outFile, "w");
      stdio = ["ignore", outFd, outFd];
    } catch {
      outFile = null;
      outFd = null;
      stdio = "ignore";
    }
  }
  let result;
  let output = "";
  try {
    result = await runFn(
      spawnFn,
      bin,
      args,
      {
        cwd,
        env: {...process.env, AP_TEST_TIMEOUT_FACTOR: process.env.AP_TEST_TIMEOUT_FACTOR || "1"},
        deadlineMs: timeoutMs,
        stdio,
      },
    );
  } finally {
    if (outFd !== null) {
      try { fs.closeSync(outFd); } catch {}
    }
    if (outFile) {
      try {
        const buf = fs.readFileSync(outFile);
        output = buf.length > 2 * 1024 * 1024 ? buf.subarray(0, 2 * 1024 * 1024).toString("utf8") : buf.toString("utf8");
      } catch {}
      try { fs.rmSync(outFile, {force: true}); } catch {}
    }
  }
  return {
    passed: result?.status === 0 && !result?.timedOut && !result?.terminationFailed && !result?.error,
    timedOut: result?.timedOut === true,
    status: result?.status ?? null,
    error: result?.error ?? null,
    output,
  };
}

function positiveTimeout(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function normalizeFileForMatch(file) {
  return String(file || "").replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+/, "");
}

function sameTestFile(a, b) {
  const na = normalizeFileForMatch(a);
  const nb = normalizeFileForMatch(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  if (na.endsWith(`/${nb}`) || nb.endsWith(`/${na}`)) return true;
  return path.posix.basename(na) === path.posix.basename(nb);
}

/**
 * Backlog #3: split failing gate tests into pre-existing (same file + test
 * title also fails on the phase baseline) and new (passes on baseline, does not
 * exist on baseline, or titles cannot be parsed — fail closed).
 *
 * Also runs a control check on the first passing test file from the gate log
 * (when provided): if that passing control file fails on the baseline copy, the
 * baseline environment is unreliable and we fail closed with outcome "error".
 *
 * Materializes a single clean copy of the phase baseline under `.autopilot/scratch`
 * (never touches the live working tree), runs every failing test file against it
 * regardless of file/check count, and cleans up afterwards.
 */
export async function splitGateFailuresByBaseline({
  repo,
  baselineKey,
  failures,
  gateCommand = null,
  timeoutRerunCommand = null,
  isVitest = false,
  controlPassingFile = null,
  passingFiles = [],
  timeoutFor = () => GATE_BASELINE_TIMEOUT_MS,
  scratchRoot = null,
  materialize = materializePhaseBaseline,
  runTest = runBaselineTest,
  makeId = () => randomUUID(),
} = {}) {
  if (typeof repo !== "string" || !repo || typeof baselineKey !== "string" || !baselineKey) {
    return {outcome: "error", error: "missing repo or phase baseline key", preExisting: [], newFailures: [], attempts: []};
  }
  const list = [];
  const seen = new Set();
  for (const failure of (Array.isArray(failures) ? failures : [])) {
    const file = failure && typeof failure.file === "string" ? failure.file : "";
    if (!file || seen.has(file)) continue;
    seen.add(file);
    list.push(failure);
  }
  if (!list.length) {
    return {outcome: "error", error: "no failing files to check", preExisting: [], newFailures: [], attempts: []};
  }

  const base = scratchRoot || path.join(repo, ".autopilot", "scratch");
  const attempts = [];
  const preExisting = [];
  const newFailures = [];
  let dest = null;
  try {
    fs.mkdirSync(base, {recursive: true});
    dest = path.join(base, `gate-baseline-${makeId()}`);
    fs.mkdirSync(dest, {recursive: true});
    await materialize({repo, baselineKey, dest});

    const isDefaultRunner = runTest === runBaselineTest;

    // Control check: run one test file that PASSED in this gate run against the
    // baseline copy. If it fails on the baseline copy, the baseline environment
    // is unreliable -> fail closed (outcome "error").
    let controlFile = typeof controlPassingFile === "string" && controlPassingFile ? controlPassingFile : null;
    if (!controlFile && Array.isArray(passingFiles) && passingFiles.length) {
      if (isDefaultRunner) {
        controlFile = passingFiles.find((f) => typeof f === "string" && f && fs.existsSync(path.resolve(dest, f))) || null;
      } else {
        controlFile = passingFiles.find((f) => typeof f === "string" && f) || null;
      }
    }
    if (!controlFile) {
      return {
        outcome: "error",
        error: "no control passing test file found in the gate log",
        preExisting: [],
        newFailures: [],
        attempts,
      };
    }
    const controlTimeoutMs = positiveTimeout(timeoutFor({file: controlFile}), GATE_BASELINE_TIMEOUT_MS);
    const controlSpec = isDefaultRunner
      ? resolveBaselineTestCommand({cwd: dest, file: controlFile, gateCommand, timeoutRerunCommand, isVitest})
      : null;
    if (controlSpec && controlSpec.mode === "unsupported") {
      attempts.push({file: controlFile, control: true, passed: null, error: controlSpec.error, timeoutMs: controlTimeoutMs});
      return {outcome: "error", error: `baseline control check unsupported for '${controlFile}': ${controlSpec.error}`, preExisting: [], newFailures: [], attempts};
    }
    const controlRes = await runTest({cwd: dest, file: controlFile, timeoutMs: controlTimeoutMs, commandSpec: controlSpec, captureOutput: false});
    const controlPassed = controlRes === true || controlRes?.passed === true;
    attempts.push({file: controlFile, control: true, passed: controlPassed, status: controlRes?.status ?? null, timeoutMs: controlTimeoutMs});
    if (!controlPassed) {
      const detail = controlRes?.error
        ? String(controlRes.error?.message ?? controlRes.error)
        : (controlRes?.timedOut ? "timed out" : (controlRes?.missing ? "missing in baseline copy" : `exit ${controlRes?.status ?? "non-zero"}`));
      return {
        outcome: "error",
        error: `baseline control check failed: passing gate test '${controlFile}' failed on the baseline copy (${detail})`,
        preExisting: [],
        newFailures: [],
        attempts,
      };
    }

    for (const failure of list) {
      const file = failure.file;
      const timeoutMs = positiveTimeout(timeoutFor(failure), GATE_BASELINE_TIMEOUT_MS);
      const gateTitles = Array.isArray(failure.testTitles)
        ? [...new Set(failure.testTitles.map((t) => (typeof t === "string" ? t.trim() : "")).filter(Boolean))]
        : [];

      // Fail closed: if failing test titles cannot be parsed from the gate log
      // for this file, treat all failures in this file as NEW.
      if (!gateTitles.length) {
        attempts.push({file, passed: null, unparseableTitles: true, classification: "new", timeoutMs});
        newFailures.push(failure);
        continue;
      }

      if (isDefaultRunner && !fs.existsSync(path.resolve(dest, file))) {
        attempts.push({file, passed: null, missing: true, classification: "new", timeoutMs});
        for (const title of gateTitles) {
          newFailures.push({file, title, firstCheck: failure.firstCheck || title, checks: 1});
        }
        continue;
      }
      const commandSpec = isDefaultRunner
        ? resolveBaselineTestCommand({cwd: dest, file, gateCommand, timeoutRerunCommand, isVitest})
        : null;
      if (commandSpec && commandSpec.mode === "unsupported") {
        attempts.push({file, passed: null, error: commandSpec.error, timeoutMs});
        return {outcome: "error", error: commandSpec.error, preExisting: [], newFailures: [], attempts};
      }
      const result = await runTest({cwd: dest, file, timeoutMs, commandSpec, captureOutput: true});
      if (result?.missing === true) {
        attempts.push({file, passed: null, missing: true, classification: "new", timeoutMs});
        for (const title of gateTitles) {
          newFailures.push({file, title, firstCheck: failure.firstCheck || title, checks: 1});
        }
        continue;
      }
      if (result?.unsupported === true || result?.timedOut === true || result?.error) {
        const msg = result?.error
          ? String(result.error?.message ?? result.error)
          : (result?.timedOut ? `baseline test timed out: ${file}` : `baseline check unsupported for ${file}`);
        attempts.push({file, passed: null, error: msg, timeoutMs});
        return {outcome: "error", error: msg, preExisting: [], newFailures: [], attempts};
      }
      const passed = result === true || result?.passed === true;
      if (passed) {
        attempts.push({file, passed: true, classification: "new", timeoutMs});
        for (const title of gateTitles) {
          newFailures.push({file, title, firstCheck: failure.firstCheck || title, checks: 1});
        }
        continue;
      }

      // Baseline run failed: parse failing test titles from the baseline run's
      // output and compare per-test (file + full test title). If titles cannot
      // be parsed from the baseline output, fail closed (all titles are NEW).
      const parsedBaseline = parseFailingTestTitles(result?.output || "", {defaultFile: file});
      const baselineTitles = new Set(
        parsedBaseline
          .filter((entry) => sameTestFile(entry.file, file))
          .map((entry) => entry.title),
      );
      if (!baselineTitles.size) {
        attempts.push({file, passed: false, unparseableBaselineTitles: true, classification: "new", timeoutMs});
        for (const title of gateTitles) {
          newFailures.push({file, title, firstCheck: failure.firstCheck || title, checks: 1});
        }
        continue;
      }

      const filePre = [];
      const fileNew = [];
      for (const title of gateTitles) {
        const perTitleErr = typeof failure?.titleErrors?.[title] === "string" ? failure.titleErrors[title].trim() : "";
        const titleErr = perTitleErr || failure.firstCheck || title;
        const item = {
          file,
          title,
          firstCheck: titleErr,
          ...(perTitleErr ? {error: perTitleErr, errorSource: "title"} : {}),
          checks: 1,
        };
        if (baselineTitles.has(title)) {
          filePre.push(item);
        } else {
          fileNew.push(item);
        }
      }
      attempts.push({
        file,
        passed: false,
        preExistingCount: filePre.length,
        newCount: fileNew.length,
        classification: fileNew.length === 0 ? "pre-existing" : (filePre.length === 0 ? "new" : "mixed"),
        timeoutMs,
      });
      preExisting.push(...filePre);
      newFailures.push(...fileNew);
    }
    return {outcome: "ok", preExisting, newFailures, attempts};
  } catch (error) {
    return {outcome: "error", error: String(error?.message ?? error), preExisting: [], newFailures: [], attempts};
  } finally {
    if (dest) {
      try { fs.rmSync(dest, {recursive: true, force: true}); } catch {}
    }
  }
}
