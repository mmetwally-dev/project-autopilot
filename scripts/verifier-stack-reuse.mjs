import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseEnvFile } from "./app-server.mjs";
import { parseIncompleteSignal } from "./standalone-handoff.mjs";

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}

// Hash the whole configuration: extra server options can also affect the process.
export function verifierConfigDigest(config) {
  if (!config) return null;
  return createHash("sha256").update(JSON.stringify(canonical(config))).digest("hex");
}

// Hash the effective env passed to the app server (baseEnv + env_file + cfg.env,
// excluding only the ephemeral per-start PORT assigned dynamically at start)
// without storing or exposing secret values. APP_BASE_URL IS inherited by the
// app server child process, so it is included in the digest.
export function computeEffectiveEnvDigest(cfg, targetRepo, baseEnv = process.env) {
  const fileEnv = {};
  if (cfg?.env_file) {
    try {
      Object.assign(fileEnv, parseEnvFile(fs.readFileSync(path.resolve(targetRepo, cfg.env_file), "utf8")));
    } catch {
      return null;
    }
  }
  const extraEnv = {};
  for (const [k, v] of Object.entries(cfg?.env || {})) extraEnv[k] = String(v);
  const merged = { ...(baseEnv || {}), ...fileEnv, ...extraEnv };
  delete merged.PORT;
  const entries = Object.keys(merged).sort().map((k) => [k, String(merged[k] ?? "")]);
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

// Explicit continuation contract note injected into the verifier brief when the
// app server (and prepared verifier DB, if any) was retained from the previous session.
export function retainedStackContinuationNote(session, { dbPrepared = false } = {}) {
  const where = session?.baseUrl ? ` (${session.baseUrl})` : "";
  if (dbPrepared) {
    return `Retained verifier stack: the running app server${where} and prepared verifier database/fixture state were REUSED from the previous verifier continuation session (not freshly reset). Prior session mutations, created records, or browser state may still persist — use idempotent or attempt-scoped setup/names and do not assume a blank or freshly seeded database.`;
  }
  return `Retained verifier stack: the running app server${where} was REUSED from the previous verifier continuation session (not restarted). In-memory or session state from the prior session may still persist — use idempotent or attempt-scoped checks.`;
}

export function isRetainableVerifierOutcome(result, { hasContinuationRemaining } = {}) {
  if (!result || hasContinuationRemaining !== true || result.policyViolation) return false;
  const decisions = [result.review?.decision, result.verdict?.decision, result.decision];
  if (decisions.some((d) => d === "PASS" || d === "FAIL")) return false;
  if (result.capped || parseIncompleteSignal(result.review ?? result)) return true;
  return result.failure?.retryable === true && result.failure?.domain === "infrastructure";
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function isNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function isPositiveInt(value) {
  return Number.isInteger(value) && value > 0;
}

function isMissionId(value) {
  return (typeof value === "string" && value.length > 0) || (Number.isInteger(value) && value >= 0);
}

// Static authorization and identity binding check. MUST run BEFORE any
// readiness probe or health_command DB hook executes against a retained stack.
export function checkRetainedStackStaticIdentity({
  retained,
  current,
  envFileConfigured,
  requireAuthorized = false,
  strictBinding = true,
}) {
  if (!retained || !current) return { reuse: false, reason: "no retained stack fingerprint" };
  if (requireAuthorized && retained.authorized !== true) return { reuse: false, reason: "continuation not authorized by loop" };
  if (!isNonEmptyString(retained.scope) || retained.scope !== current.scope) return { reuse: false, reason: "scope changed" };

  if (strictBinding || retained.orchestratorPid !== undefined || current.orchestratorPid !== undefined) {
    if (!isPositiveInt(retained.orchestratorPid) || !isPositiveInt(current.orchestratorPid) || retained.orchestratorPid !== current.orchestratorPid) {
      return { reuse: false, reason: "orchestrator process changed" };
    }
  }
  if (strictBinding || retained.repoPath !== undefined || current.repoPath !== undefined) {
    if (!isNonEmptyString(retained.repoPath) || !isNonEmptyString(current.repoPath) || retained.repoPath !== current.repoPath) {
      return { reuse: false, reason: "repository/worktree changed" };
    }
  }
  if (strictBinding || retained.mission !== undefined || current.mission !== undefined) {
    if (!isMissionId(retained.mission) || !isMissionId(current.mission) || retained.mission !== current.mission) {
      return { reuse: false, reason: "mission changed" };
    }
  }
  if (strictBinding || retained.phaseIndex !== undefined || current.phaseIndex !== undefined) {
    if (!isNonNegativeInt(retained.phaseIndex) || !isNonNegativeInt(current.phaseIndex) || retained.phaseIndex !== current.phaseIndex) {
      return { reuse: false, reason: "phase changed" };
    }
  }
  if (strictBinding || retained.attempt !== undefined || current.attempt !== undefined) {
    if (!isNonNegativeInt(retained.attempt) || !isNonNegativeInt(current.attempt) || retained.attempt !== current.attempt) {
      return { reuse: false, reason: "verifier attempt changed" };
    }
  }

  if (!isNonEmptyString(retained.treeDigest) || retained.treeDigest !== current.treeDigest) return { reuse: false, reason: "working tree changed" };
  if (!isNonEmptyString(retained.configDigest) || retained.configDigest !== current.configDigest) return { reuse: false, reason: "app server config changed" };
  if ((envFileConfigured && (!isNonEmptyString(retained.envFileDigest) || !isNonEmptyString(current.envFileDigest))) || retained.envFileDigest !== current.envFileDigest) {
    return { reuse: false, reason: "env file changed or unreadable" };
  }
  if (strictBinding || retained.effectiveEnvDigest !== undefined || current.effectiveEnvDigest !== undefined) {
    if (!isNonEmptyString(retained.effectiveEnvDigest) || !isNonEmptyString(current.effectiveEnvDigest) || retained.effectiveEnvDigest !== current.effectiveEnvDigest) {
      return { reuse: false, reason: "effective env changed" };
    }
  }
  if (!isNonEmptyString(retained.migrationsDigest) || retained.migrationsDigest !== current.migrationsDigest) return { reuse: false, reason: "migrations changed" };
  return { reuse: true };
}

export function canReuseRetainedStack({
  retained,
  current,
  appAlive,
  appAliveReason = null,
  readyOk,
  readyReason = null,
  dbPrepared,
  dbHealthOk = true,
  dbHealthReason = null,
  envFileConfigured,
  requireAuthorized = false,
  strictBinding = true,
}) {
  const staticCheck = checkRetainedStackStaticIdentity({
    retained,
    current,
    envFileConfigured,
    requireAuthorized,
    strictBinding,
  });
  if (!staticCheck.reuse) return staticCheck;
  if (appAlive !== true) return { reuse: false, reason: appAliveReason || "app server is not alive" };
  if (readyOk !== true) return { reuse: false, reason: readyReason || "readiness probe failed" };
  if (dbPrepared !== true) return { reuse: false, reason: "database preparation missing" };
  if (dbHealthOk !== true) return { reuse: false, reason: dbHealthReason || "verifier database health check failed" };
  return { reuse: true };
}
