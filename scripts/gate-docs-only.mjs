// Backlog #4: decide whether a phase gate may skip the full suite because only
// docs changed since the last green full-suite run. Pure: no I/O.
import {deltaDigest} from "./phase-stage-checkpoint.mjs";
import {taskLinkedTestFiles} from "./gate-failure-locality.mjs";
import {linkedVerifyCommandsForPhase} from "./failure-contract.mjs";
import {timeoutRerunTemplate} from "./gate-timeout-rerun.mjs";

// Docs: `*.md`, `docs/**`, `CHANGELOG*`.
export function isDocPath(file) {
  const p = String(file).replaceAll("\\", "/");
  return /\.md$/i.test(p) || p.startsWith("docs/") || /^CHANGELOG/.test(p.slice(p.lastIndexOf("/") + 1));
}

// A doc test is a test file (`test-*`, `*.test.*`, `*.spec.*`) named by the phase's tasks whose path names docs.
function docTestFiles(phaseTasks) {
  return taskLinkedTestFiles(phaseTasks).filter((f) => /(^|\/)(test-[^/]*|[^/]*\.(test|spec)\.[^/]*)$/.test(f) && /(^|[/._-])docs?([/._-]|$)/i.test(f));
}

// Fingerprint of the phase delta without docs and doc tests.
function nonDocFingerprint(chunks, docTests) {
  const code = chunks.filter((ch) => !isDocPath(ch.path) && !docTests.has(ch.path)).map((ch) => [ch.path, ch.text]);
  return deltaDigest(JSON.stringify(code.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))));
}

export function greenFingerprint(chunks, phaseTasks) {
  return nonDocFingerprint(chunks, new Set(docTestFiles(phaseTasks)));
}

export function hasNonDocChange(chunks, phaseTasks) {
  const docTests = new Set(docTestFiles(phaseTasks));
  return chunks.some((ch) => !isDocPath(ch.path) && !docTests.has(ch.path));
}

// Fingerprint of the whole working tree (`files` = [{path, text}] of tracked and
// untracked non-ignored files) without .autopilot/, docs and doc tests.
export function repoFingerprint(files, phaseTasks) {
  return greenFingerprint(files.filter((f) => !f.path.startsWith(".autopilot/")), phaseTasks);
}

// Returns {commands} to run instead of the full suite, or null for the full suite.
// `green` is the fingerprint recorded at the last green full-suite run, or null.
export function docsOnlyGateCommands({chunks, green, phaseTasks, gateCommands, timeoutRerunCommand}) {
  if (!green) return null;
  const docTests = new Set(docTestFiles(phaseTasks));
  if (nonDocFingerprint(chunks, docTests) !== green) return null;
  const changedTests = chunks.map((ch) => ch.path).filter((p) => docTests.has(p));
  const template = gateCommands.map((cmd) => timeoutRerunTemplate(cmd, timeoutRerunCommand)).find(Boolean);
  if (changedTests.length && !template) return null;
  const commands = [...new Set([
    ...changedTests.map((file) => template.replaceAll("{files}", `"${file.startsWith("-") ? `./${file}` : file}"`)),
    ...linkedVerifyCommandsForPhase(phaseTasks, []),
  ])];
  return commands.length ? commands : null;
}
