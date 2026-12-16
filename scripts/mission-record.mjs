import fs from "node:fs";
import path from "node:path";
import { redactBrowserOutput, resolveAppServerSecrets } from "./verifier-browser.mjs";

export const DEFAULT_MISSION_RECORD_DIR = "autopilot-missions";

export const STANDALONE_RECORD_FILES = Object.freeze([
  "SPEC.md",
  "CODEMAP.md",
  "PLAN.md",
  "TASKS.md",
  "REPORT.md",
]);

export const SPECKIT_RECORD_FILES = Object.freeze([
  "REPORT.md",
]);

const ROLE_ORDER = Object.freeze([
  "planner",
  "plan_reviewer",
  "implementer",
  "code_reviewer",
  "verifier",
]);

/**
 * Resolve the configured tracked mission record folder (relative to repo root),
 * or null when the feature is turned off ("" or false).
 */
export function resolveMissionRecordDir(config) {
  const wf = config?.workflow;
  const raw = wf && typeof wf === "object"
    ? (wf.mission_record_dir !== undefined ? wf.mission_record_dir : wf.missionRecordDir)
    : undefined;
  if (raw === undefined) return DEFAULT_MISSION_RECORD_DIR;
  if (raw === false) return null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!trimmed) return null;
  if (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) return null;
  const parts = trimmed.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return null;
  return parts.join("/");
}

/**
 * Pure allowlist of files to copy from `.autopilot/missions/<NNN>-<slug>/`
 * for each planning framework. Never includes runs/, gates/, logs, briefs,
 * phase-briefs, WATCH-REPORT, or handoff/.
 */
export function recordFilesForFramework(framework) {
  const fw = normalizeFramework(framework);
  if (fw === "speckit") return [...SPECKIT_RECORD_FILES];
  return [...STANDALONE_RECORD_FILES];
}

export function normalizeFramework(framework, state = null, config = null) {
  const raw = String(framework || state?.framework || "").trim().toLowerCase();
  if (raw === "speckit" || raw === "standalone" || raw === "gsd") return raw;
  if (state?.speckitFeatureDir) return "speckit";
  const cfgFw = String(config?.project?.planning_framework || "").trim().toLowerCase();
  if (cfgFw === "speckit" || cfgFw === "standalone" || cfgFw === "gsd") return cfgFw;
  return "standalone";
}

/**
 * Redact configured secrets, credential-named env vars, JWTs, HTTP auth/cookie
 * headers, and inline `SECRET_NAME=value` assignments from mission record text.
 */
export function redactMissionRecordText(text, secrets = {}, credentialVars = null) {
  const raw = String(text ?? "");
  const merged = { ...(secrets && typeof secrets === "object" ? secrets : {}) };
  const inlineRe = /\b([A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASS|COOKIE|AUTH)[A-Z0-9_]*)\s*=\s*(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s"'`<>\r\n]{4,}))/gi;
  for (const m of raw.matchAll(inlineRe)) {
    const name = m[1];
    const val = m[2] || m[3] || m[4];
    if (name && val && val.length >= 8 && !merged[name]) {
      merged[name] = val;
    }
  }
  let out = redactBrowserOutput(raw, merged, credentialVars);
  out = out.replace(
    /\b([A-Z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASS|COOKIE|AUTH)[A-Z0-9_]*)(=)(?:"([^"\r\n]{4,7})"|'([^'\r\n]{4,7})'|([^\s"'`<>\r\n]{4,7}))/gi,
    (full, name, eq, v1, v2, v3) => {
      const v = v1 || v2 || v3 || "";
      if (v.startsWith("<") && v.endsWith(">")) return full;
      return `${name}${eq}<${name}>`;
    }
  );
  return out;
}

/**
 * Short one-line planner brief note mentioning the tracked mission record
 * folder so a new mission may read earlier missions' SPEC/CODEMAP/DECISIONS
 * as reference when the request builds on them.
 */
export function missionRecordPlannerNote(config) {
  const dir = resolveMissionRecordDir(config);
  if (!dir) return "";
  return `Prior mission records (if any) are in ${dir}/ (index: ${dir}/README.md): you may read earlier missions' SPEC.md, CODEMAP.md, and DECISIONS.md there as reference when this request builds on them.`;
}

function formatRoleEntry(roleCfg) {
  if (!roleCfg || typeof roleCfg !== "object") return "(unset)";
  const adapter = roleCfg.adapter || roleCfg.cli || "(unset)";
  const model = roleCfg.model || "default";
  const extras = [];
  if (roleCfg.reasoning) extras.push(`effort=${roleCfg.reasoning}`);
  if (roleCfg.variant) extras.push(`variant=${roleCfg.variant}`);
  return `${adapter} / ${model}${extras.length ? ` (${extras.join(", ")})` : ""}`;
}

function normalizeStatusLabel(status, state) {
  const s = String(status || "").toLowerCase();
  if (s === "cancelled" || state?.phase === "cancelled") return "cancelled";
  if (s === "completed_accepted_baseline" || state?.baselineCheck?.status === "accepted") {
    return "completed (accepted baseline failures)";
  }
  return "completed";
}

function normalizeIndexResult(status, state) {
  const s = String(status || "").toLowerCase();
  if (s === "cancelled" || state?.phase === "cancelled") return "cancelled";
  if (s === "completed_accepted_baseline" || state?.baselineCheck?.status === "accepted") {
    return "completed (accepted baseline)";
  }
  return "completed";
}

function collectOperatorNotes(state, watchEvents = []) {
  const notes = [];
  const seen = new Set();
  const push = (kind, at, text) => {
    const clean = String(text || "").trim();
    if (!clean) return;
    const key = `${kind}|${at || ""}|${clean}`;
    if (seen.has(key)) return;
    seen.add(key);
    notes.push({ kind, at: at || null, text: clean });
  };

  if (Array.isArray(state?.operatorDecisions)) {
    for (const d of state.operatorDecisions) {
      if (d && typeof d.text === "string") push("ap note", d.at, d.text);
    }
  }
  if (state?.operatorPhaseNote && typeof state.operatorPhaseNote.text === "string") {
    push("rebase note", state.operatorPhaseNote.at, state.operatorPhaseNote.text);
  }
  if (Array.isArray(state?.operatorPhaseEdits)) {
    for (const edit of state.operatorPhaseEdits) {
      if (edit && typeof edit.note === "string") push("rebase note", edit.at, edit.note);
    }
  }
  for (const ev of Array.isArray(watchEvents) ? watchEvents : []) {
    if (!ev || ev.type !== "operator") continue;
    if ((ev.reason === "rebase" || ev.reason === "rebase-note") && typeof ev.note === "string" && ev.note.trim()) {
      push("rebase note", ev.at, ev.note);
    }
  }
  return notes;
}

function collectDroppedFindings(state, watchEvents = []) {
  const out = [];
  const seen = new Set();
  const push = (entry) => {
    const finding = String(entry?.finding || "").trim();
    if (!finding) return;
    const scope = entry?.scope ? String(entry.scope) : null;
    const note = entry?.note ? String(entry.note).trim() : null;
    const at = entry?.at || null;
    const key = `${scope || ""}|${finding.slice(0, 120)}|${note || ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ finding, scope, note, at });
  };

  if (Array.isArray(state?.operatorDroppedFindings)) {
    for (const d of state.operatorDroppedFindings) push(d);
  }
  for (const ev of Array.isArray(watchEvents) ? watchEvents : []) {
    if (ev && ev.type === "operator" && ev.reason === "finding-drop") {
      push({ finding: ev.finding, scope: ev.scope, note: ev.note, at: ev.at });
    }
  }
  return out;
}

function collectAcceptedBaselineFailures(state) {
  const bc = state?.baselineCheck;
  if (!bc || typeof bc !== "object") return null;
  const acceptedTests = Array.isArray(bc.acceptedTests) ? bc.acceptedTests.filter(Boolean) : [];
  const acceptedErrors = Array.isArray(bc.acceptedErrors) ? bc.acceptedErrors.filter(Boolean) : [];
  if (bc.status !== "accepted" && acceptedTests.length === 0 && acceptedErrors.length === 0) return null;
  return {
    acceptedAt: bc.acceptedAt || null,
    acceptedTests,
    acceptedErrors,
  };
}

function collectEscalations(state, watchEvents = [], finalStatus = "completed", cancelReason = null) {
  const items = [];
  const seen = new Set();
  const add = (label, resolution, at = null) => {
    const cleanLabel = String(label || "").trim();
    if (!cleanLabel) return;
    const key = `${cleanLabel}|${resolution || ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ label: cleanLabel, resolution: resolution || "resolved", at });
  };

  const switches = state?.escalationSwitches;
  if (switches && typeof switches === "object") {
    for (const [scope, entry] of Object.entries(switches)) {
      if (!entry || typeof entry !== "object") continue;
      const to = entry.to ? `${entry.to.adapter || entry.to.cli || "?"}/${entry.to.model || "default"}` : "escalation model";
      add(
        `Model escalation (${scope}${entry.role ? `, ${entry.role}` : ""}${entry.reason ? `: ${entry.reason}` : ""})`,
        `switched to ${to}`,
        entry.at || null
      );
    }
  }

  const noProg = state?.noProgressEscalations;
  if (noProg && typeof noProg === "object") {
    for (const [scope, entry] of Object.entries(noProg)) {
      if (!entry || typeof entry !== "object") continue;
      add(
        `No-progress escalation (${scope})`,
        entry.model ? `switched to ${entry.model}` : "escalated model",
        entry.at || null
      );
    }
  }

  const budgetEsc = state?.budgetEscalations;
  if (budgetEsc && typeof budgetEsc === "object") {
    for (const [scope, entry] of Object.entries(budgetEsc)) {
      if (!entry || typeof entry !== "object") continue;
      add(
        `Budget escalation (${scope})`,
        entry.unavailable ? "escalation model unavailable" : (entry.model ? `switched to ${entry.model}` : "escalated model"),
        entry.at || null
      );
    }
  }

  const fallbacks = state?.primaryModelFallbacks;
  if (fallbacks && typeof fallbacks === "object") {
    for (const [role, entry] of Object.entries(fallbacks)) {
      if (!entry || typeof entry !== "object") continue;
      const from = entry.from || entry.primary || "primary";
      const to = entry.to || entry.fallback || "fallback";
      add(
        `Primary model fallback (${role}: ${from} unavailable)`,
        `switched to ${to}`,
        entry.at || null
      );
    }
  }

  const events = Array.isArray(watchEvents) ? watchEvents : [];
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev || typeof ev !== "object") continue;
    const isEsc = ev.type === "escalation"
      || (ev.type === "operator" && ev.reason === "escalation")
      || (ev.type === "baseline_result" && ev.ok === false);
    if (!isEsc) continue;
    let resolution = finalStatus === "cancelled"
      ? `cancelled${cancelReason ? ` (${cancelReason})` : ""}`
      : "mission resumed and completed";
    for (let j = i + 1; j < events.length; j++) {
      const next = events[j];
      if (!next || typeof next !== "object") continue;
      if (next.type === "operator" && next.reason && next.reason !== "escalation") {
        resolution = `operator ${next.reason}${next.scope ? ` (${next.scope})` : ""}${next.note ? `: ${next.note}` : ""}`;
        break;
      }
      if (ev.type === "baseline_result" && next.type === "baseline_accepted") {
        resolution = "accepted baseline failures (--accept-baseline)";
        break;
      }
    }
    const label = ev.type === "baseline_result"
      ? `Baseline check failed${ev.failureSummary ? ` (${ev.failureSummary})` : ""}`
      : `${ev.reason || ev.type}${ev.scope ? ` (${ev.scope})` : ""}${ev.contScope ? ` (${ev.contScope})` : ""}`;
    add(label, resolution, ev.at || null);
  }

  if (state?.lastCancelled?.previousPhase === "escalated") {
    const step = state.lastCancelled.previousStep || "unknown";
    const why = state.lastCancelled.reason || cancelReason;
    add(
      `Escalated at ${step}`,
      `cancelled by operator${why ? `: ${why}` : ""}`,
      state.lastCancelled.at || null
    );
  }

  return items;
}

/**
 * Pure builder for `<dir>/<NNN>-<slug>/DECISIONS.md`.
 */
export function buildDecisionsMarkdown({
  mission,
  request,
  framework,
  config = {},
  state = {},
  watchEvents = [],
  status = "completed",
  cancelReason = null,
  recordDir = DEFAULT_MISSION_RECORD_DIR,
  date = null,
} = {}) {
  const fw = normalizeFramework(framework, state, config);
  const statusLabel = normalizeStatusLabel(status, state);
  const resolvedDate = date || new Date().toISOString().slice(0, 10);
  const reqText = String(request || state?.request || state?.planningRequest || "").trim() || "(none recorded)";
  const lines = [];

  lines.push(`# Mission Decisions: ${mission || state?.mission || "unknown"}`);
  lines.push("");
  lines.push(`- **Status:** ${statusLabel}`);
  lines.push(`- **Date:** ${resolvedDate}`);
  lines.push(`- **Framework:** ${fw}`);
  if (fw === "speckit" && state?.speckitFeatureDir) {
    const relDir = String(recordDir || DEFAULT_MISSION_RECORD_DIR).replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const fromPosix = `${relDir}/${mission || state?.mission || ""}`;
    const toPosix = `specs/${state.speckitFeatureDir}`;
    const relLink = path.posix.relative(fromPosix, toPosix);
    lines.push(`- **SpecKit folder:** [${toPosix}/](${relLink}/)`);
  }
  lines.push("");

  lines.push("## Request");
  lines.push("");
  lines.push(reqText);
  lines.push("");

  lines.push("## Role Models");
  lines.push("");
  const roles = config?.roles && typeof config.roles === "object" ? config.roles : {};
  const activeModels = state?.activeRoleModels && typeof state.activeRoleModels === "object" ? state.activeRoleModels : {};
  const roleNames = ROLE_ORDER.filter((r) => roles[r] || activeModels[r]);
  if (roleNames.length === 0) {
    lines.push("_Not recorded._");
  } else {
    for (const role of roleNames) {
      const configured = formatRoleEntry(roles[role]);
      const active = activeModels[role];
      const activeDesc = active ? formatRoleEntry(active) : null;
      const suffix = activeDesc && activeDesc !== configured ? ` (active fallback: ${activeDesc})` : "";
      lines.push(`- **${role}:** ${configured}${suffix}`);
    }
  }
  lines.push("");

  lines.push("## Operator Notes");
  lines.push("");
  const notes = collectOperatorNotes(state, watchEvents);
  if (notes.length === 0) {
    lines.push("_None._");
  } else {
    for (const n of notes) {
      lines.push(`- ${n.at ? `[${n.at}] ` : ""}(${n.kind}) ${n.text}`);
    }
  }
  lines.push("");

  lines.push("## Dropped Findings");
  lines.push("");
  const dropped = collectDroppedFindings(state, watchEvents);
  if (dropped.length === 0) {
    lines.push("_None._");
  } else {
    for (const d of dropped) {
      const parts = [];
      if (d.at) parts.push(`[${d.at}]`);
      if (d.scope) parts.push(`(${d.scope})`);
      parts.push(d.finding);
      parts.push(`— reason: ${d.note || "(no reason given)"}`);
      lines.push(`- ${parts.join(" ")}`);
    }
  }
  lines.push("");

  lines.push("## Accepted Baseline Failures");
  lines.push("");
  const baseline = collectAcceptedBaselineFailures(state);
  if (!baseline) {
    lines.push("_None._");
  } else {
    if (baseline.acceptedAt) lines.push(`Accepted at: ${baseline.acceptedAt}`);
    for (const t of baseline.acceptedTests) {
      lines.push(`- Test: ${typeof t === "string" ? t : JSON.stringify(t)}`);
    }
    for (const e of baseline.acceptedErrors) {
      if (typeof e === "string") {
        lines.push(`- Error: ${e}`);
      } else {
        const loc = e.file ? `${e.file}${e.line ? `:${e.line}` : ""}` : (e.command || "error");
        const code = e.code ? ` ${e.code}` : "";
        const msg = e.message || e.summary || "";
        lines.push(`- Error (${loc}${code}): ${msg}`);
      }
    }
    if (baseline.acceptedTests.length === 0 && baseline.acceptedErrors.length === 0) {
      lines.push("- Baseline failures accepted by operator.");
    }
  }
  lines.push("");

  lines.push("## Escalations");
  lines.push("");
  const escalations = collectEscalations(state, watchEvents, status, cancelReason);
  if (escalations.length === 0) {
    lines.push("_None._");
  } else {
    for (const e of escalations) {
      lines.push(`- ${e.at ? `[${e.at}] ` : ""}${e.label} — resolution: ${e.resolution}`);
    }
  }
  lines.push("");

  lines.push("## Final Status");
  lines.push("");
  const finalDetail = statusLabel === "cancelled" && (cancelReason || state?.lastCancelled?.reason)
    ? ` — reason: ${cancelReason || state.lastCancelled.reason}`
    : "";
  lines.push(`${statusLabel.toUpperCase()}${finalDetail}`);
  lines.push("");

  return lines.join("\n");
}

function escapeTableCell(text) {
  return String(text ?? "")
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\|/g, "\\|");
}

export function shortenRequest(request, maxLen = 80) {
  const clean = escapeTableCell(request || "(no request)");
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function missionNumberFrom(mission, state = null) {
  const m = String(mission || "").match(/^(\d+)/);
  if (m) return m[1];
  if (state?.missionSeq) return String(state.missionSeq);
  return String(mission || "-");
}

const INDEX_HEADER = [
  "# Autopilot Missions",
  "",
  "Tracked mission records written by Project Autopilot.",
  "",
  "| # | Request | Date | Framework | Result | Link |",
  "| --- | --- | --- | --- | --- | --- |",
].join("\n");

/**
 * Pure upsert for `<dir>/README.md`: one row per mission, newest first.
 * Columns: `# | Request | Date | Framework | Result | Link`
 */
export function upsertMissionIndex(existingMarkdown, entry) {
  const num = escapeTableCell(entry.number || missionNumberFrom(entry.mission));
  const req = shortenRequest(entry.request);
  const date = escapeTableCell(entry.date || new Date().toISOString().slice(0, 10));
  const framework = escapeTableCell(entry.framework || "standalone");
  const result = escapeTableCell(entry.result || "completed");
  const mission = String(entry.mission || "").trim();
  const link = entry.link || `[${mission}](${mission}/DECISIONS.md)`;
  const newRow = `| ${num} | ${req} | ${date} | ${framework} | ${result} | ${link} |`;

  const existingRows = [];
  if (typeof existingMarkdown === "string" && existingMarkdown.trim()) {
    const lines = existingMarkdown.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) continue;
      if (/^\|\s*#\s*\|/i.test(trimmed)) continue;
      if (/^\|\s*-+/.test(trimmed)) continue;
      const cells = trimmed.slice(1, -1).split("|").map((c) => c.trim());
      const rowNum = cells[0] || "";
      const rowLink = cells[5] || "";
      if ((mission && rowLink.includes(`(${mission}/`)) || (num && rowNum === num)) {
        continue;
      }
      existingRows.push(trimmed);
    }
  }

  return `${INDEX_HEADER}\n${[newRow, ...existingRows].join("\n")}\n`;
}

function readWatchEventsSafe(missionDir) {
  try {
    const eventsPath = path.join(missionDir, "watch-events.jsonl");
    if (!fs.existsSync(eventsPath)) return [];
    const raw = fs.readFileSync(eventsPath, "utf8");
    const out = [];
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      try { out.push(JSON.parse(t)); } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Write the tracked mission record for a completed or cancelled mission.
 * Never throws; returns `{ written, dir, files, indexPath, reason, error }`.
 */
export function writeMissionRecord({
  repo,
  config = {},
  state = {},
  status = "completed",
  cancelReason = null,
  date = null,
  env = process.env,
} = {}) {
  try {
    const recordDir = resolveMissionRecordDir(config);
    if (!recordDir) return { written: false, reason: "disabled" };

    const mission = String(state?.mission || "").trim();
    if (!mission) return { written: false, reason: "no_mission" };

    const framework = normalizeFramework(state?.framework, state, config);
    const appCfg = config?.tests?.app_server || config?.gates?.app_server || null;
    const appSecrets = resolveAppServerSecrets(appCfg, repo);
    const secrets = { ...(env && typeof env === "object" ? env : {}), ...appSecrets };
    const credentialVars = appCfg?.credential_vars || null;

    const srcMissionDir = path.join(repo, ".autopilot", "missions", mission);
    const destRoot = path.join(repo, recordDir);
    const destDir = path.join(destRoot, mission);
    fs.mkdirSync(destDir, { recursive: true });

    const writtenFiles = [];
    for (const filename of recordFilesForFramework(framework)) {
      const srcFile = path.join(srcMissionDir, filename);
      if (!fs.existsSync(srcFile)) continue;
      let st;
      try { st = fs.statSync(srcFile); } catch { continue; }
      if (!st.isFile()) continue;
      const content = fs.readFileSync(srcFile, "utf8");
      const redacted = redactMissionRecordText(content, secrets, credentialVars);
      fs.writeFileSync(path.join(destDir, filename), redacted, "utf8");
      writtenFiles.push(filename);
    }

    const watchEvents = readWatchEventsSafe(srcMissionDir);
    const resolvedDate = date || new Date().toISOString().slice(0, 10);
    const decisionsRaw = buildDecisionsMarkdown({
      mission,
      request: state?.request || state?.planningRequest,
      framework,
      config,
      state,
      watchEvents,
      status,
      cancelReason,
      recordDir,
      date: resolvedDate,
    });
    const decisionsRedacted = redactMissionRecordText(decisionsRaw, secrets, credentialVars);
    fs.writeFileSync(path.join(destDir, "DECISIONS.md"), decisionsRedacted, "utf8");
    writtenFiles.push("DECISIONS.md");

    const indexPath = path.join(destRoot, "README.md");
    const existingIndex = fs.existsSync(indexPath) ? fs.readFileSync(indexPath, "utf8") : "";
    const redactedRequest = redactMissionRecordText(
      state?.request || state?.planningRequest || "(no request)",
      secrets,
      credentialVars
    );
    const nextIndex = upsertMissionIndex(existingIndex, {
      number: missionNumberFrom(mission, state),
      mission,
      request: redactedRequest,
      date: resolvedDate,
      framework,
      result: normalizeIndexResult(status, state),
    });
    fs.writeFileSync(indexPath, nextIndex, "utf8");

    return {
      written: true,
      recordDir,
      dir: destDir,
      mission,
      framework,
      files: writtenFiles,
      indexPath,
    };
  } catch (err) {
    return {
      written: false,
      reason: "error",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
