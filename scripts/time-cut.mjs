// Helpers shared by relay timeout handling and its focused regression tests.
export function agyTimeoutArgs(args, timeoutMs) {
  const result = [...args];
  const index = result.indexOf('--print-timeout');
  const seconds = Math.max(1, Math.ceil(Number(timeoutMs) / 1000));
  if (!Number.isFinite(seconds)) return result;
  const value = `${Math.floor(seconds / 60)}m${seconds % 60}s`;
  if (index < 0) result.push('--print-timeout', value);
  else if (index + 1 < result.length) result[index + 1] = value;
  else result.push(value);
  return result;
}

export function timeBudgetReminder(timeoutMs) {
  const minutes = Math.max(1, Math.floor(Number(timeoutMs) / 60000));
  return `You have ${minutes} minutes; write the hand-off note before minute ${Math.max(0, minutes - 5)}.`;
}

export function lastTimeCutCommand(events) {
  let command = null;
  for (const event of events || []) {
    const step = event?.step_update;
    const params = step?.tool_info?.parameters;
    const candidate = params?.CommandLine ?? params?.command ?? params?.cmd
      ?? event?.part?.state?.input?.command
      ?? (event?.item?.type === 'command_execution' ? event.item.command : null)
      ?? (event?.type === 'tool_use' && /bash|shell/i.test(event.name || '') ? event.input?.command : null);
    if (typeof candidate === 'string' && candidate.trim()) command = candidate.trim().replace(/[\r\n]+/g, ' ').slice(0, 2000);
  }
  return command;
}

export function timeCutSection({elapsedMs, command, files}) {
  const name = command || 'an unknown command';
  return `## Cut by time limit\n\nMinutes run: ${(Math.max(0, elapsedMs) / 60000).toFixed(1)}\nLast command: ${name}\nChanged files: ${files?.length ? files.join(', ') : '(none known)'}\n\nThe previous session was cut by the time limit while running ${name}. Do not re-run that command whole; split it or run a focused part, and keep each command well under the time limit. This instruction overrides the hand-off note's Next section.\n`;
}

export function timeCutInstruction(note) {
  const matches = [...String(note || '').matchAll(/^The previous session was cut by the time limit while running .+$/gm)];
  return matches.at(-1)?.[0] || '';
}

const GENERIC_TIME_CUT_FAILURE_CLASSES = new Set([
  "TIMEOUT",
  "PROCESS_EXIT_NONZERO",
  "STRUCTURED_OUTPUT_MISSING",
]);

export function isTimeCut({timedOut, adapter, elapsedMs, limitMs, failed, failureClass, hasResult, idle, policyViolation}) {
  if (!Number.isFinite(Number(limitMs)) || Number(limitMs) <= 0 || hasResult || idle || policyViolation) return false;
  if (!timedOut && failureClass && !GENERIC_TIME_CUT_FAILURE_CLASSES.has(failureClass)) return false;
  return Boolean(timedOut || (adapter === 'antigravity' && failed && elapsedMs >= limitMs - 1000));
}

export function classifyTimeCutContinuation(result, facts) {
  const failureClass = facts?.failureClass ?? result?.failure?.class ?? null;
  const policyViolation = facts?.policyViolation ?? result?.policyViolation;
  if (!isTimeCut({...facts, failureClass, policyViolation})) return null;
  const elapsedMs = Math.max(0, Number(facts?.elapsedMs) || 0);
  const limitMs = Math.max(1, Number(facts?.limitMs) || 1);
  result.failure = null;
  result.processStatus = "capped";
  result.capped = {
    type: "time",
    used: Math.round(elapsedMs / 60000),
    limit: Math.round(limitMs / 60000),
    wrapUp: true,
    trigger: "time",
  };
  return result.capped;
}
