import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseVitestGateLog } from './gate-log-parser.mjs';

// Only augment direct Vitest invocations whose shell syntax and reporter setup
// we can understand. A project-owned JSON output must never be overwritten.
export function inspectGateArtifactCommand(command, missionDir = null) {
  const unsupported = reason => ({ supported: false, reason, command });
  if (typeof command !== 'string' || !/\bvitest\s+(?:run|related)\b/.test(command)) return unsupported('unsupported test runner');
  if (/[;&|<>`\n$]/.test(command)) return unsupported('shell composition is unsupported');
  const tokens = command.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [];
  const reporters = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const m = token.match(/^--(reporter|outputFile(?:\.[\w-]+)?)(?:=(.*))?$/);
    if (!m) continue;
    const value = m[2] ?? tokens[++i];
    if (!value || value.startsWith('-')) return unsupported(`missing value for --${m[1]}`);
    if (m[1] !== 'reporter') return unsupported('project outputFile is configured');
    const name = value.replace(/^['"]|['"]$/g, '');
    if (!['default', 'verbose', 'dot', 'basic'].includes(name)) return unsupported(`conflicting reporter: ${name}`);
    reporters.push(name);
  }
  if (!missionDir) return { supported: true, command, artifactPath: null };
  const artifactPath = path.resolve(missionDir, 'logs', `gate-result-${randomUUID()}.json`);
  const quoted = `'${artifactPath.replace(/'/g, "'\\''")}'`;
  return { supported: true, artifactPath, command: `${command}${reporters.length ? '' : ' --reporter=default'} --reporter=json --outputFile.json=${quoted}` };
}

export function readGateArtifact({ artifactPath, command, logText, repoRoot, completed = true }) {
  const incomplete = reason => ({ artifactPath, command, inventoryComplete: false, inventoryReason: reason, failures: [] });
  if (!completed) return incomplete('gate invocation did not complete normally');
  let data;
  try { data = JSON.parse(readFileSync(artifactPath, 'utf8')); }
  catch (error) { return incomplete(error.code === 'ENOENT' ? 'artifact missing' : 'artifact unreadable or corrupt'); }
  if (!Array.isArray(data.testResults) || typeof data.success !== 'boolean' || !['numFailedTestSuites','numFailedTests','numTotalTestSuites','numTotalTests'].every(k => Number.isInteger(data[k]) && data[k] >= 0)) return incomplete('artifact has incomplete runner totals');
  const failures = [];
  const fileOutcomes = [];
  const seenFiles = new Set();
  for (const suite of data.testResults) {
    if (!suite || typeof suite.name !== 'string' || !suite.name.trim() || suite.name.includes('\0') || !Array.isArray(suite.assertionResults)) return incomplete('artifact has incomplete suite details or invalid file path');
    const failed = suite.assertionResults.filter(a => a.status === 'failed');
    const normalizedName = suite.name.replace(/\\/g, '/');
    const file = path.posix.normalize(repoRoot && path.isAbsolute(normalizedName) ? path.relative(repoRoot, normalizedName).replace(/\\/g, '/') : normalizedName);
    if (file === '.' || file === '/' || file === '..' || file.startsWith('../')) return incomplete('artifact has invalid suite file path');
    if (seenFiles.has(file)) return incomplete('artifact has duplicate suite file entries');
    seenFiles.add(file);
    fileOutcomes.push({ file, totalTests: suite.assertionResults.length });
    if (suite.status === 'failed' || failed.length) {
      failures.push({ file, checks: failed.length, firstCheck: failed[0]?.fullName || failed[0]?.title || suite.message || 'test suite failed', tests: failed.map(a => ({ title: a.fullName || a.title || '', errors: a.failureMessages || [] })), error: suite.message || '' });
    }
  }
  const failedTests = failures.reduce((n, f) => n + f.checks, 0);
  const cleanLogText = String(logText || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
  if (!/^\s*Test Files\s+/mi.test(cleanLogText) || !/^\s*Tests\s+/mi.test(cleanLogText)) return incomplete('runner summary missing');
  const summary = parseVitestGateLog(cleanLogText)?.summary;
  if (!summary?.files || !summary?.tests) return incomplete('runner summary missing');
  const totalTests = fileOutcomes.reduce((n, f) => n + f.totalTests, 0);
  if (data.numTotalTestSuites < data.testResults.length || data.numFailedTestSuites < failures.length || data.numFailedTestSuites > data.numTotalTestSuites || failedTests !== data.numFailedTests || totalTests !== data.numTotalTests || summary.files.failed !== failures.length || summary.tests.failed !== data.numFailedTests || summary.files.total !== data.testResults.length || summary.tests.total !== data.numTotalTests || data.success !== (failures.length === 0 && data.numFailedTestSuites === 0 && data.numFailedTests === 0)) return incomplete('artifact and runner failure counts disagree');
  return { artifactPath, command, inventoryComplete: true, inventoryReason: null, failures, fileOutcomes, totals: { failedFiles: failures.length, failedTests: data.numFailedTests, totalFiles: data.testResults.length, totalTests: data.numTotalTests, success: data.success } };
}

// Reconcile per-file outcomes; a later execution replaces an earlier one.
export function mergeResumedGateInventory({ prior, resumed, priorFailedFiles = [], expectedFiles = [] }) {
  const failures = new Map();
  for (const f of [...(prior?.failures || []), ...(resumed?.failures || [])]) if (f?.file) failures.set(f.file, f);
  for (const file of priorFailedFiles) if (!failures.has(file)) failures.set(file, { file, checks: 0, firstCheck: 'prior failure (details unavailable)' });
  const outcomes = new Map();
  for (const f of [...(prior?.fileOutcomes || []), ...(resumed?.fileOutcomes || [])]) outcomes.set(f.file, f);
  const reasons = [];
  for (const [label, inv] of [['prior', prior], ['resumed', resumed]]) {
    if (!inv?.inventoryComplete) reasons.push(`${label} chunk: ${inv?.inventoryReason || 'verified artifact missing'}`);
    else if (!Array.isArray(inv.fileOutcomes) || inv.fileOutcomes.length !== inv.totals?.totalFiles || inv.fileOutcomes.reduce((n, f) => n + f.totalTests, 0) !== inv.totals?.totalTests || new Set(inv.fileOutcomes.map(f => f.file)).size !== inv.fileOutcomes.length) reasons.push(`${label} chunk: artifact lacks reconciled per-file outcomes`);
  }
  if (expectedFiles.length && (outcomes.size !== new Set(expectedFiles).size || expectedFiles.some(f => !outcomes.has(f)))) reasons.push('executed files do not match expected union');
  if ([...failures.keys()].some(f => !outcomes.has(f) || !(prior?.failures || []).some(x => x.file === f) && !(resumed?.failures || []).some(x => x.file === f))) reasons.push('prior failure lacks verified detail');
  // An earlier failure superseded by a later pass remains visible but cannot be
  // counted as a verified outcome for the current run.
  const resumedFiles = new Set((resumed?.fileOutcomes || []).map(f => f.file));
  if ((prior?.failures || []).some(f => resumedFiles.has(f.file) && !(resumed?.failures || []).some(x => x.file === f.file))) reasons.push('prior failure was re-executed without a matching failure');
  const list = [...failures.values()];
  const totals = { failedFiles: list.length, failedTests: list.reduce((n, f) => n + f.checks, 0), totalFiles: outcomes.size, totalTests: [...outcomes.values()].reduce((n, f) => n + f.totalTests, 0), success: list.length === 0 };
  return { artifactPath: resumed?.artifactPath || prior?.artifactPath, artifactPaths: [...new Set([...(prior?.artifactPaths || [prior?.artifactPath]), ...(resumed?.artifactPaths || [resumed?.artifactPath])].filter(Boolean))], command: resumed?.command || prior?.command, inventoryComplete: reasons.length === 0, inventoryReason: reasons.join('; ') || null, failures: list, fileOutcomes: [...outcomes.values()], totals };
}
