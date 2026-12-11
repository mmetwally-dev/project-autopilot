#!/usr/bin/env node
// Backlog #4: app_server readiness failures must lead with the readiness
// verdict and last request lines, not a harmless start-up warning line.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gateCommandLines } from "./gate-command-report.mjs";
import { formatRedGateReportLine } from "./red-gate-classifier.mjs";
import { gateRow } from "./watch-report.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpRoot = path.join(__dirname, ".tmp-app-server-fail-summary");

let failures = 0;
const check = (name, ok, extra) => {
  if (ok) console.log(`PASS ${name}`);
  else {
    failures++;
    console.error(`FAIL ${name}${extra !== undefined ? ` :: ${JSON.stringify(extra)}` : ""}`);
  }
};

// Fixture copied from a real Next.js app_server readiness timeout log.
const REAL_APP_SERVER_FAIL_LOG = [
  "app_server: not ready after 240s (/ar/login never answered with a status below 500).",
  "--- last server output ---",
  "▲ Next.js 16.2.4 (webpack)",
  "- Local:         http://127.0.0.1:44545",
  "- Network:       http://127.0.0.1:44545",
  "- Environments: .env.<NODE_ENV>.local, .env.local",
  "✓ Ready in 5.6s",
  "○ (serwist) Serwist is disabled.",
  "○ (serwist) Serwist is disabled.",
  '[instrumentation] Auth redirect declaration check failed: Redirect URL "http://127.0.0.1:44545/auth/callback?next=%2Far%2Fset-password" is not permitted by AUTH_REDIRECT_ALLOWLIST',
  "- Experiments (use with caution):",
  "  · staleTimes",
  "",
  "○ Compiling /[locale]/login ...",
  " GET /ar/login 200 in 4.4s (proxy.ts: 2.8s)",
  " GET /ar/login 200 in 3.0min (proxy.ts: 43ms)",
].join("\n");

try {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  fs.mkdirSync(tmpRoot, { recursive: true });
  const logFile = path.join(tmpRoot, "phase-2-app-server.log");
  fs.writeFileSync(logFile, REAL_APP_SERVER_FAIL_LOG + "\n", "utf8");

  const commands = ["app_server.start_command", "npx vitest run"];
  const results = [
    {
      command: "app_server.start_command",
      ok: false,
      exitCode: 1,
      durationMs: 240123,
      logFile,
      tail: REAL_APP_SERVER_FAIL_LOG,
      shellBlocked: false,
    },
  ];

  // 1. gateCommandLines (used by console [gate] line)
  const lines = gateCommandLines(commands, results);
  const first = lines[0] || "";
  check("console line starts with FAIL (exit 1) app_server.start_command", first.startsWith("FAIL (exit 1) app_server.start_command · "), first);
  check("console line leads with readiness verdict", first.includes("app_server.start_command · app_server: not ready after 240s (/ar/login never answered with a status below 500)."), first);
  check("console line includes first request timing", first.includes("GET /ar/login 200 in 4.4s (proxy.ts: 2.8s)"), first);
  check("console line includes hung request timing", first.includes("GET /ar/login 200 in 3.0min (proxy.ts: 43ms)"), first);
  check("console line does NOT quote harmless startup warning", !first.includes("[instrumentation] Auth redirect declaration check failed"), first);
  check("console line marks second command NOT RUN", lines[1] === "NOT RUN npx vitest run", lines[1]);

  // 2. WATCH-REPORT gateRow note
  const row = gateRow(
    {
      phase: 2,
      task: "T001",
      ok: false,
      durationMs: 240123,
      commands,
      results,
      redGate: { classification: "BLOCKING", reason: "app-server-start" },
    },
    null,
  );
  check("WATCH-REPORT note includes blocking header", row.note.includes("GATE FAIL — verification skipped (blocking: app-server-start)"), row.note);
  check("WATCH-REPORT note leads app_server detail with readiness verdict", row.note.includes("app_server.start_command · app_server: not ready after 240s"), row.note);
  check("WATCH-REPORT note includes request lines", row.note.includes("GET /ar/login 200 in 4.4s") && row.note.includes("GET /ar/login 200 in 3.0min"), row.note);
  check("WATCH-REPORT note omits harmless startup warning", !row.note.includes("[instrumentation] Auth redirect declaration check failed"), row.note);

  // 3. Red-gate report line
  const redLine = formatRedGateReportLine({
    classification: "BLOCKING",
    reason: "app-server-start",
    commands,
    results,
  });
  check("red-gate report line leads with readiness verdict and omits startup warning",
    redLine.includes("app_server: not ready after 240s") &&
    redLine.includes("GET /ar/login 200 in 3.0min") &&
    !redLine.includes("[instrumentation] Auth redirect declaration check failed"),
    redLine,
  );

  // 4. Real crash/exit error IS quoted alongside exit verdict
  const crashTail = [
    "app_server: the start command exited before it was ready (code 1).",
    "--- last server output ---",
    "[instrumentation] Auth redirect declaration check failed: harmless",
    "Error: listen EADDRINUSE: address already in use :::3000",
  ].join("\n");
  const crashLine = gateCommandLines(
    ["app_server.start_command"],
    [{ command: "app_server.start_command", ok: false, exitCode: 1, tail: crashTail }],
  )[0];
  check("crash line leads with exit verdict", crashLine.includes("app_server: the start command exited before it was ready (code 1)."), crashLine);
  check("crash line quotes real crash error", crashLine.includes("Error: listen EADDRINUSE: address already in use :::3000"), crashLine);
  check("crash line skips harmless startup warning", !crashLine.includes("[instrumentation] Auth redirect declaration check failed"), crashLine);

  // 5. Readiness timeout with NO request lines does not quote startup warning
  const noReqTail = [
    "app_server: not ready after 120s (/health never answered with a status below 500).",
    "--- last server output ---",
    "[instrumentation] Auth redirect declaration check failed: harmless",
    "✓ Ready in 2.1s",
  ].join("\n");
  const noReqLine = gateCommandLines(
    ["app_server.start_command"],
    [{ command: "app_server.start_command", ok: false, exitCode: 1, tail: noReqTail }],
  )[0];
  check("no-request readiness timeout leads with verdict and omits startup warning",
    noReqLine.includes("app_server: not ready after 120s (/health never answered with a status below 500).") &&
    !noReqLine.includes("[instrumentation] Auth redirect declaration check failed"),
    noReqLine,
  );
} finally {
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

if (failures) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log("All app-server failure summary checks passed.");
