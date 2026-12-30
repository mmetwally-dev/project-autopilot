import fs from "node:fs";
import path from "node:path";

// Mechanical fail-closed proof for Backlog #4 Part 1:
// Skip starting verifier-db + app_server ONLY when phase paths, phase-local
// tasks/context, phase Verify commands, and relevant gate commands are
// positively classified as stack-independent. Any unknown command, script,
// config, setup file, or live dependency fails closed (starts the stack).

const RISKY_PATH = /(?:^|\/)(?:pages?|components?|views?|public|frontend|client|ui|styles?|i18n|locales?|e2e|integration|migrations?|prisma|supabase)(?:\/|\.|$)|\.(?:tsx|jsx|css|scss|sass|less|html?|vue|svelte|sql)$/i;
const ALLOWED_DELTA_EXT = /\.(?:md|txt|[cm]?[jt]s|json|py)$/i;
const PHASE_LIVE_SIGNAL = /\b(?:browser|chromium|firefox|webkit|playwright|puppeteer|cypress|frontend|ui|visual|screenshots?|e2e|end[- ]to[- ]end|integration|live[ -]?(?:server|api|database|db)|seed(?:ing)?|migrations?|migrate|dev[ -]?server|app[ -]?server)\b|localhost|127\.0\.0\.1|::1/i;
const LIVE_CODE_SIGNAL = /\b(?:playwright|puppeteer|cypress|DATABASE_URL|APP_ORIGIN|APP_BASE_URL|pg\.Client|new\s+Client|createClient|PrismaClient|\$connect|\$queryRaw|localhost|127\.0\.0\.1)\b|\bfetch\s*\(/i;
const UNSAFE_RUNTIME_SIGNAL = /\b(?:eval|Function)\s*\(|\b(?:child_process|https?|net|tls|dgram|socket|worker_threads)\b/;
const SAFE_BARE_IMPORTS = /^(?:vitest|@jest\/globals|zod|node:(?:assert(?:\/strict)?|test|path|url|crypto|util|os|fs|fs\/promises|stream|events|buffer))$/;
const SAFE_VITEST_FLAGS = new Set(["--run", "--no-cache", "--silent", "--bail", "--passWithNoTests"]);
const SAFE_VITEST_VALUE_FLAGS = new Set(["--exclude", "--configLoader", "--config", "--reporter", "--maxWorkers", "--pool", "--project", "--testTimeout"]);

function pathExistsContained(root, target) {
  if (!target || target.startsWith("-") || path.isAbsolute(target) || !/^[\w./]+$/.test(target)) return false;
  if (target.split("/").includes("..")) return false;
  try {
    const base = fs.realpathSync(root);
    const resolved = fs.realpathSync(path.resolve(base, target));
    const relative = path.relative(base, resolved);
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return false;
    const stat = fs.statSync(resolved);
    return stat.isFile() || stat.isDirectory();
  } catch {
    return false;
  }
}

function readContained(root, name) {
  if (typeof name !== "string" || !name || path.isAbsolute(name) || name.includes("\\")) return null;
  if (name.split("/").some((seg) => seg === ".." || seg === "")) return null;
  try {
    const base = fs.realpathSync(root);
    const file = fs.realpathSync(path.resolve(base, name));
    if (!file.startsWith(base + path.sep) || !fs.statSync(file).isFile()) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function tokenizeCommand(command) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ""; }
      continue;
    }
    if (/[|;`$<>()\\]/.test(ch)) return null;
    cur += ch;
  }
  if (quote) return null;
  if (cur) tokens.push(cur);
  return tokens;
}

function collectMockedSpecifiers(source) {
  const mocked = new Set();
  for (const m of source.matchAll(/\b(?:vi|jest)\.mock\(\s*["']([^"']+)["']/g)) {
    mocked.add(m[1]);
  }
  return mocked;
}

function stripMockBlocks(source) {
  return source.replace(/\b(?:vi|jest)\.mock\(\s*["'][^"']+["']\s*(?:,\s*(?:async\s*)?\([^)]*\)\s*=>\s*(?:\(\s*\{[\s\S]*?\}\s*\)|\{[\s\S]*?\}))?\s*\)/g, "");
}

function sourceSafe(root, name, seen = new Set(), depth = 0, extraMocked = new Set()) {
  if (depth > 5 || RISKY_PATH.test(name)) return false;
  if (seen.has(name)) return true;
  seen.add(name);
  const source = readContained(root, name);
  if (source === null) return false;
  const mocked = new Set([...extraMocked, ...collectMockedSpecifiers(source)]);
  let stripped = stripMockBlocks(source);
  for (const spec of mocked) {
    const escaped = spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    stripped = stripped.replace(new RegExp(`^\\s*import\\b[^\\n]*from\\s*["']${escaped}["']\\s*;?\\s*$`, "gm"), "");
  }
  if (LIVE_CODE_SIGNAL.test(stripped) || UNSAFE_RUNTIME_SIGNAL.test(stripped)) return false;
  if (/\b(?:require|import)\s*\(/.test(stripped)) return false;
  if (name.endsWith(".py")) {
    return !/^(?:\s*)(?:import|from)\s+(?!(?:pytest|unittest|math|json|re|datetime|typing|collections|itertools|functools|dataclasses|decimal|enum|pathlib)\b)/m.test(stripped);
  }
  const imports = [...stripped.matchAll(/(?:\bfrom\s*|\bimport\s*)["']([^"']+)["']/g)];
  for (const [, spec] of imports) {
    if (mocked.has(spec)) continue;
    if (!spec.startsWith(".")) {
      if (!SAFE_BARE_IMPORTS.test(spec)) return false;
      continue;
    }
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(name), spec));
    const candidates = [base, ...[".ts", ".tsx", ".js", ".mjs", ".cjs", "/index.ts", "/index.js"].map((ext) => base + ext)];
    const found = candidates.find((cand) => readContained(root, cand) !== null);
    if (!found || !sourceSafe(root, found, seen, depth + 1, mocked)) return false;
  }
  return true;
}

function configSafe(root, runner, explicitConfig = null) {
  if (explicitConfig !== null) {
    const clean = String(explicitConfig).replace(/^\.\//, "");
    const raw = readContained(root, clean);
    if (raw === null) return false;
    return checkConfigTextSafe(root, raw);
  }
  const names = runner === "vitest"
    ? ["vitest.config.ts", "vitest.config.js", "vitest.config.mjs", "vitest.config.mts", "vitest.config.cjs", "vite.config.ts", "vite.config.js", "vite.config.mjs", "vite.config.mts", "vite.config.cjs"]
    : ["jest.config.js", "jest.config.cjs", "jest.config.mjs", "jest.config.ts", "jest.config.json"];
  const existing = names.filter((n) => fs.existsSync(path.join(root, n)));
  if (existing.length > 1) return false;
  const pkgText = readContained(root, "package.json");
  if (pkgText !== null) {
    try {
      if (runner === "jest" && JSON.parse(pkgText).jest) return false;
    } catch {
      return false;
    }
  }
  if (!existing.length) return true;
  const raw = readContained(root, existing[0]);
  if (raw === null) return false;
  return checkConfigTextSafe(root, raw);
}

function checkConfigTextSafe(root, raw) {
  const text = raw.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");
  if (LIVE_CODE_SIGNAL.test(text) || /\b(?:globalSetup|globalTeardown|browser\s*:|webServer\s*:|child_process)\b/.test(text)) {
    return false;
  }
  const setupMatches = text.match(/\bsetupFiles(?:AfterEnv)?\s*:\s*(\[[^\]]*\]|["'][^"']+["'])/g) || [];
  for (const entry of setupMatches) {
    const value = entry.slice(entry.indexOf(":") + 1);
    const files = [...value.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
    if (!files.length || value.replace(/["'][^"']+["']/g, "").replace(/[\s,\[\]]/g, "")) return false;
    for (const f of files) {
      if (!sourceSafe(root, f.replace(/^\.\//, ""))) return false;
    }
  }
  return true;
}

function parseVitestTargets(args) {
  const files = [];
  const excludes = [];
  let explicitConfig = null;
  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (SAFE_VITEST_FLAGS.has(tok)) continue;
    if (tok.startsWith("--")) {
      const eq = tok.indexOf("=");
      if (eq !== -1) {
        const flag = tok.slice(0, eq);
        const val = tok.slice(eq + 1);
        if (!SAFE_VITEST_VALUE_FLAGS.has(flag) || !val) return null;
        if (flag === "--config") explicitConfig = val;
        if (flag === "--exclude") excludes.push(val);
        continue;
      }
      if (!SAFE_VITEST_VALUE_FLAGS.has(tok)) return null;
      i += 1;
      if (i >= args.length) return null;
      if (tok === "--config") explicitConfig = args[i];
      if (tok === "--exclude") excludes.push(args[i]);
      continue;
    }
    if (tok.startsWith("-")) return null;
    if (!/^\.?[\w./-]+\.(?:[cm]?[jt]sx?)$/.test(tok)) return null;
    files.push(tok.replace(/^\.\//, ""));
  }
  return { files, excludes, explicitConfig };
}

function commandSafe(root, command, { depth = 0, allowBroadUnitGate = false } = {}) {
  if (depth > 4 || typeof command !== "string" || !command.trim()) return false;
  const segments = command.split(/\s*&&\s*/);
  if (segments.length > 1) return segments.every((seg) => commandSafe(root, seg, { depth: depth + 1, allowBroadUnitGate }));
  const tokens = tokenizeCommand(command.trim());
  if (!tokens || !tokens.length) return false;
  const args = [...tokens];

  if (args[0] === "npm" && (args[1] === "run" || args[1] === "test")) {
    const script = args[1] === "test" ? "test" : args[2];
    const rest = args.slice(args[1] === "test" ? 2 : 3);
    if (rest.length && rest.shift() !== "--") return false;
    let pkg;
    try { pkg = JSON.parse(readContained(root, "package.json")); } catch { return false; }
    if (!pkg?.scripts || typeof pkg.scripts[script] !== "string" || pkg.scripts[`pre${script}`] || pkg.scripts[`post${script}`]) return false;
    const expanded = pkg.scripts[script] + (rest.length ? ` ${rest.join(" ")}` : "");
    return commandSafe(root, expanded, { depth: depth + 1, allowBroadUnitGate });
  }

  if (args[0] === "npx") {
    args.shift();
    if (args[0] === "--no-install") args.shift();
  }
  if (!args.length) return false;

  if (args[0] === "tsc") {
    const rest = args.slice(1);
    return rest.includes("--noEmit") && rest.every((t) => t === "--noEmit" || t === "-p" || t === "--project" || /^[\w./-]+\.json$/.test(t));
  }
  if (args[0] === "eslint") {
    const rest = args.slice(1);
    return rest.length > 0 && rest.every((x) => pathExistsContained(root, x));
  }
  if (args[0] === "node" && args[1] === "--check") {
    return args.length === 3 && readContained(root, args[2]) !== null;
  }

  if (args[0] === "node" && args[1] === "--test") {
    const files = args.slice(2);
    return files.length > 0
      && files.every((f) => /^\.?[\w./-]+\.(?:[cm]?js)$/.test(f) && sourceSafe(root, f.replace(/^\.\//, "")));
  }

  if (args[0] === "vitest") {
    if (args[1] !== "run") return false;
    const parsed = parseVitestTargets(args.slice(2));
    if (parsed === null) return false;
    if (!configSafe(root, "vitest", parsed.explicitConfig)) return false;
    if (parsed.files.length === 0) {
      // A broad `vitest run` without explicit files is only allowed for a
      // repo-level gate command when app_server is verifier-only AND the
      // command explicitly excludes integration tests (proving it is a unit
      // gate, not an integration/e2e suite).
      const excludesIntegration = parsed.excludes.some((pat) => /integration/i.test(pat));
      return allowBroadUnitGate
        && excludesIntegration
        && !PHASE_LIVE_SIGNAL.test(command.replace(/--exclude(?:=|\s+)(?:["'][^"']+["']|\S+)/g, ""));
    }
    return parsed.files.every((f) => sourceSafe(root, f));
  }

  if (args[0] === "jest") {
    if (!configSafe(root, "jest")) return false;
    const files = args.slice(1).filter((t) => t !== "--runInBand" && t !== "--no-cache");
    return files.length > 0 && files.every((f) => /^\.?[\w./-]+\.(?:[cm]?[jt]sx?)$/.test(f) && sourceSafe(root, f.replace(/^\.\//, "")));
  }

  if (args[0] === "pytest") {
    const files = args.slice(1).filter((t) => t !== "-q" && t !== "-v");
    return files.length > 0 && files.every((f) => /^\.?[\w./-]+\.py$/.test(f) && sourceSafe(root, f.replace(/^\.\//, "")));
  }

  return false;
}

export function verifierStackDecision({
  repo,
  deltaPaths,
  phaseTasks,
  phaseName = "",
  extraContext = [],
  gateCommands = [],
  appServerStartFor = "both",
} = {}) {
  const start = (reason) => ({ skip: false, reason });
  if (!repo || !Array.isArray(deltaPaths) || !deltaPaths.length || !Array.isArray(phaseTasks) || !phaseTasks.length || !Array.isArray(gateCommands)) {
    return start("missing phase metadata or delta");
  }
  if (deltaPaths.some((p) => typeof p !== "string" || !ALLOWED_DELTA_EXT.test(p) || RISKY_PATH.test(p) || readContained(repo, p) === null)) {
    return start("unclassified or risky phase path");
  }
  let context;
  try {
    context = JSON.stringify({ phaseName, phaseTasks, extraContext });
  } catch {
    return start("unreadable phase metadata");
  }
  if (PHASE_LIVE_SIGNAL.test(context)) {
    return start("phase requirements may need the app or database");
  }
  const verifyCommands = [];
  for (const task of phaseTasks) {
    if (!task || typeof task.text !== "string") return start("incomplete phase metadata");
    const m = task.text.match(/(?:;|\.)\s*verify:\s*(.+?)(?:\s*<!--|$)/i);
    if (!m) return start("missing explicit verification command");
    verifyCommands.push(m[1].trim().replace(/^`([^`]+)`$/, "$1"));
  }
  if (!verifyCommands.every((cmd) => commandSafe(repo, cmd, { allowBroadUnitGate: false }))) {
    return start("verification command is not proven independent");
  }
  const allowBroadUnitGate = appServerStartFor === "verifier";
  if (!gateCommands.every((cmd) => commandSafe(repo, cmd, { allowBroadUnitGate }))) {
    return start("gate command is not proven independent");
  }
  return { skip: true, reason: "phase verification is self-contained" };
}
