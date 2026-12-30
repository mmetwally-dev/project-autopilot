## Troubleshooting and FAQ

**The mission stopped with `STOP — human intervention required`.** Read the
reason above that line, or the end of `WATCH-REPORT.md`. Fix the cause, then
`ap run`. If a budget ran out, `ap reset` first. The message names the exact
command when one is needed.

**`READ_ONLY_CONTAINMENT_UNAVAILABLE`.** bubblewrap is missing or blocked.
Install it (`sudo apt install bubblewrap`). On Native Windows, choose
`windows-compatibility` in `ap setup`, or use WSL2.

**`PHASE_CHECKPOINT_DRIFT`.** Files of the current phase changed while the
mission was paused (usually your own edit). Keep them with
`ap rebase --note "<why>"`, then `ap run`.

**A reviewer keeps raising a finding you disagree with.** `ap finding list`,
then `ap finding drop <n> --note "<why>"`. Repeated `not_fixed` findings
(`retries.escalate_after_not_fixed + 2` rounds) and repeated verifier findings
on the same file/lines or task (`retries.verifier_widening_rounds`, default 3)
stop for the operator so you can use `ap note` or `ap finding drop`. Offline-unfixable
findings (for example real concurrent sessions on PGlite) are non-blocking and
may be marked `accepted_offline_limit`.

**A spec or plan review circles on a design you already rejected.**
`ap note "<your decision>"` (works while the run is live). Planner and
reviewers then treat it as binding; `ap note --clear` removes it.

**A role is rate-limited or hits a provider error.** Add fallbacks with
`ap config --role <role>`. With opencode free models, other free models are
tried by themselves. Sticky fallbacks stay active until the provider's reported
reset time (or `advanced.fallback_retry_primary_minutes`, default 60).
Antigravity (`agy`) `NOT_FOUND`/404 and 5xx/`UNAVAILABLE`/`INTERNAL` provider
errors with no file changes wait 30 s and retry the same model once, then fall
back; if no fallback succeeds, the run escalates with `provider_error_escalation`
naming the status, code, adapter, model and role.

**Every model of a role is rate-limited.** Autopilot waits for the earliest reset
reported by the primary model or any fallback (or probes again after 5, 15 and 30 minutes when
no reset time is given), then continues; WATCH-REPORT shows `WAITING FOR QUOTA RESET`. Set
`advanced.max_quota_wait_minutes` to escalate instead when the wait would be longer than you want
(default `0` = no limit).

**Claude answers with a 403 or an account/organization refusal.** Retrying cannot help.
Autopilot moves to a fallback on a different CLI, or back to the role's normal model if the refused
model was an escalation model. If none is left it stops; check your subscription or billing, or add a fallback
on another CLI with `ap config --role <role>`.

**The network went down during a run.** Autopilot waits with backoff up to
`advanced.network_wait_minutes` (default 60) without spending retries, then
escalates; run `ap run` once the network is back. If the whole internet is down it keeps
waiting with cheap checks, up to `advanced.network_down_max_hours` (default 12), without
switching models.

**A run stopped with `AUTH_REQUIRED`.** The CLI is logged out. Log in as the
message says (for example run `agy` and sign in, or `codex login`), then `ap run`.

**A session was stopped as `IDLE_HANG`.** It was silent for
`time_limits.silent_run_minutes`. It is retried automatically; raise the
setting if your tools are slow to print. On Linux, long-running `rg`/`grep`/`find`
children of a silent run are killed after 10 minutes (`AUTOPILOT_SEARCH_SILENCE_MS`
/ `AUTOPILOT_SEARCH_CHILD_MS`) so the session can recover without tripping `IDLE_HANG`.

**A baseline check or gate was killed (`out of memory (killed)`) or shows `INTERRUPTED`.**
`SIGKILL` / exit 137 is classified as `out of memory (killed)`. `ap run --detach`
runs under `systemd-run` with `OOMPolicy=continue` and keeps the orchestrator
at a lower OOM score than child processes; run `ap run` to resume an interrupted
`baseline_check` from saved progress.

**The spec review ran out of revisions (`standalone-spec-review-failed`).** With
`workflow.standalone_spec` on, the open spec findings go on to the plan stage only when there are at most 2 and
their count fell over the review rounds; otherwise the mission stops. Fix `SPEC.md` (or leave an `ap note`), then
`ap run`: one more spec revision runs and the rule is checked again. `retries.spec_revisions: 0` always stops
after the first failed review.

**Fast gate refuses to start (`risk_or_final artifact preflight failed`).** With
`tests.full_confirmation_cadence: "risk_or_final"`, every gate test command must be a plain
`vitest run` or `vitest related` command, with no `&&`, `;` or pipes, no `--outputFile`, and no reporter other than
`default`, `verbose`, `dot` or `basic`. Change the command (for example `npm test` to `npx vitest run`) or go back to
`"per_phase"`.

**Where did the time go?** `node scripts/step-times.mjs <mission folder>` (read-only) sums the timed steps of a
mission and lists the gaps that no recorded step covers.

**Planning rejected a `verify:` command.** Deterministic checks require valid
`bash -n` syntax and double-quoted paths whenever a token contains `( ) [ ] * ?`
or spaces (e.g. `npx vitest run "apps/web/src/app/[locale]/(app)/page.test.tsx"`).

**The gate fails on tests the mission did not touch.** Tests that also fail
on the code before the phase are not blamed on the phase. Fix them separately,
or change the test command with `ap config` (Enter keeps it, type a new command,
or `-` for no tests).

**I edited `state.json` and now it is confused.** Do not edit it by hand. Use
`ap reset`, `ap rebase`, `ap note`, `ap finding drop` or `ap cancel`; they keep the state
consistent and record what changed.

**Does it commit for me?** No, never. The finished work waits in your working tree.

**Does it need an API key?** No. Each CLI uses its own sign-in.

**Can I use only one CLI?** Yes, but use a different model for each reviewer
than for the role it reviews.
