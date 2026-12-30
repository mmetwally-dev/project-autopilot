---
name: project-autopilot
description: "Multi-agent delivery orchestrator: give a request and it plans, codes, reviews and tests it with your coding-agent CLIs (Planning -> Plan Review -> Implementation -> Code Review -> Gate -> Verification -> Final Review), then leaves the change for a human to commit. Works with standalone and SpecKit projects, checks browser tasks with Playwright, and uses the Claude Code, opencode, Codex and Antigravity CLIs. Runs directly with Node; no installer or certification."
---
# Project Autopilot

Project Autopilot (`ap`) carries one request — a **mission** — from plan to
tested code. Each step is done by a separate role, each role can be a different
agent CLI and model, and every result is checked before the next step:

**Planning → Plan Review → Implementation → Code Review → Gate (tests) → Verification → Final Review → Human Review/Commit**

**Works with SpecKit** (drives an existing SpecKit project's tasks) **and Playwright**
(built in; the verifier checks browser tasks in a real browser). Without SpecKit
it writes its own plan. It is standalone: no other skill is required. The human-facing guide with all
details is `README.md`; this file is the operating summary for an agent.

## Rules for an agent using this skill

1. **Never commit or push for the mission.** Autopilot never runs `git commit`
   or `git push`; the finished change waits in the working tree for the human.
2. **Never edit `.autopilot/state.json` by hand.** Use `ap reset`, `ap rebase`,
   `ap finding drop` or `ap cancel`; they keep the state consistent and record
   what changed.
3. **Long-running.** A mission takes tens of minutes to hours. Use
   `ap run --detach` on Linux/WSL2 to keep it running in the background, and read
   `.autopilot/missions/<mission>/WATCH-REPORT.md` for status.
4. **`ap stop` and `ap cancel` belong to the user.** Do not start them on your
   own; `/ap.stop` and `/ap.cancel` are user-only slash commands.
5. When a mission stops with `STOP — human intervention required`, report the
   reason and the resume command it prints; do not work around the guard.

## Getting started

Requires Node.js 18+, Git, one signed-in agent CLI, and `bubblewrap` on
Linux/WSL2 for the read-only reviewers.

```bash
npm install -g project-autopilot                        # once; or: node <skill>/bin/ap.cjs …
ap setup                                                # once per project (wizard)
ap run "Add a dark-mode toggle to the settings page"    # a full mission
```

`node bin/ap.cjs <command>` is the authoritative entry point and always works
by path; `bin/ap.cmd` (Native Windows) and `bin/ap` (Linux/WSL2) are thin
launchers that only forward the arguments and exit code. If Node.js is missing,
they exit `127`. Nothing is installed globally, no PATH or profile is changed,
and there is no certification step: each `ap run` does a quick, non-authoritative
**preflight** (CLI present, `--version`/`--help` works, configured flags exist,
paths usable).

## Command reference

All commands take `--repo <path>` (default: current folder). Exit codes: `0`
success, dry-run or nothing to do; `1` refusal or failure; `2` usage error
(`Unknown command`); `127` launcher without Node.js 18+.

| Command | Effect | Confirmation |
|---|---|---|
| `setup` | first-time wizard: roles, CLIs, models, gate commands, runtime mode; installs slash commands; adds `.autopilot/` to `.gitignore` | interactive |
| `run ["<request>"] [--stage <planning\|implement\|review\|verify>] [--detach]` | full mission; no request = resume the open mission; a different request abandons the open mission and starts a new one (loud takeover block, no prompt) | none |
| `run --accept-baseline` | after a red baseline check: continue with the old failures recorded as known (fresh result only; never environment failures) | none |
| `stop [--yes] [--dry-run]` | stop the live run, keep the mission (`ap run` resumes) | y/N |
| `cancel ["<reason>"] [--yes] [--dry-run]` | end the mission; stops a live run first | one y/N for both |
| `reset [--scope <key>]` | clear spent retry counters (all, or one key) | none |
| `rebase [--note "<why>"] [--yes]` | accept operator edits made during a pause | y/N |
| `note "<decision>" [--yes]` / `note --clear` | record / clear binding operator decisions carried in every later role brief | y/N for add |
| `finding list` / `finding drop <n> [--note "<why>"] [--yes]` | list / drop a current review finding | y/N for drop |
| `config [--role <role>]` | edit settings interactively | interactive |
| `config show [--path <key.path>] [--explain]` | print effective settings, marked `[default]` / `[from config.json]`; `--explain` adds a one-line explanation under each setting | none |
| `config fill [--dry-run]` | add missing settings at their defaults, repair `$schema` | none |
| `commands` | re-install the `/ap.*` slash-command files | none |
| `plan-review`, `code-review`, `verify-file` | adhoc reviews outside any mission (below) | none |
| `uninstall [--dry-run] [--yes] [--keep-missions]` | remove this project's `.autopilot/` and its `.gitignore` line only | y/N |
| `adapter certify <adapter>` / `adapter status <adapter>` | compatibility no-ops (certification is not required) | none |
| `help` | command list | none |

`--yes` is required when there is no terminal; without it a state-changing
command refuses instead of acting silently. With a saved `wsl2-strong` mode,
`run`, `stop` and `cancel` typed on Native Windows hand over to WSL. `ap status`
and `ap watch` do not exist; the WATCH-REPORT is the status view.

## How a mission runs

- **Baseline check (before the mission).** Before planning (after `ap plan`: before the first implementation run) Autopilot runs, on the untouched project without starting `tests.app_server` and with the gate's runner, `tests.gate_commands` + `tests.final_gate_commands` + `tests.baseline_extra_commands` + `tsc --noEmit -p <file>` for each `tsconfig*.json` the gate's type-check does not cover (auto-detected every time; settings-only configs and build/fixture folders skipped; `tests.baseline_skip` excludes configs). Flaky tests that pass on re-run are green; crashes (`SIGKILL` / exit 137, reported as `out of memory (killed)`), timeouts and missing commands are environment problems, not failing code. Green → planning. Red → `ESCALATED`, step `baseline_red`, with the failing list, `BASELINE-FIX.md` (a ready-to-paste fix prompt, secrets redacted) and two choices: fix, commit the fixes, then `ap run` (Recommended; reuses checks that passed, runs targeted failing + related tests for failed vitest/jest commands, and re-runs failed non-test checks unless `package.json`/lockfiles/configs changed or `tests.baseline_reuse_on_resume: false`), or `ap run --accept-baseline` (old tests join the known-failures list; tsc/lint/build errors are saved one by one, so new or changed errors still block and unparsable output is never accepted; the mission ends `COMPLETED WITH ACCEPTED BASELINE FAILURES`). An interrupted `baseline_check` resumes on `ap run` while nothing changed (and WATCH-REPORT shows `INTERRUPTED` when the owner died, with live progress under `CURRENT RUN`). Missions started before this check skip it; it never runs once implementation started; `tests.baseline_check: false` turns it off. Autopilot never fixes old failures itself.
- **Planning.** The spec stage is opt-in (`workflow.standalone_spec: true`); without it standalone writes `PLAN.md` + `TASKS.md` only. With the spec stage on, the planner first writes `SPEC.md` (FR-### requirements) and
  `CODEMAP.md` (code map), reviewed until they pass (with spec-stage continuation budgets resetting between review rounds); then `PLAN.md` and `TASKS.md` in
  `.autopilot/missions/<NNN>-<slug>/`; tasks cite the FRs they implement. Each task is one concrete action on about
  one file, with exact paths, an `accept:` line and a double-quoted `verify:` command; more than
  3 changes or 2 files means split it. Deterministic checks reject `verify:` commands with `bash -n` syntax errors or unquoted `( ) [ ] * ?` path tokens, and standalone checks flag out-of-order or duplicate phase numbers, before the read-only plan reviewer runs. The plan reviewer APPROVES or
  DENIES with findings (repeated findings — even reworded, matching the same non-planning file or same `TASKS`/`SPEC` ID with overlapping words — are tagged `not_fixed`); the planner revises up to `retries.plan_revisions` times
  (a capped revision goes to review only when its hand-off note says every
  finding is done, otherwise the planner continues; a capped `plan_reviewer`
  session that made progress does not count toward the two-in-a-row stop, and
  if it leaves no note, Autopilot carries the previous findings and remaining
  checklist forward; the spec review: `retries.spec_revisions`, default 5, then the open findings pass
  to the plan stage only when there are at most 2 and their count fell round over round — the SpecKit
  carry-forward rule; otherwise the mission escalates and `ap run` resumes with one more spec revision). With convergence on, a fix-only PASS gets one full
  confirmation review, and after a failed confirmation every later round is a
  full review that also re-checks the findings (its PASS needs no second
  confirmation). With the spec on, full plan-review rounds also cross-check
  SPEC/PLAN/TASKS (coverage, naming, ambiguity, duplicates, conflicts).
  Plan Review FAIL returns to Planning. External tools a task needs (docker,
  supabase, psql, ...) must exist in the sandbox, else a blocking finding unless
  the task is `[manual]`; `[manual]` tasks are skipped and listed in REPORT.md and
  the WATCH-REPORT. Setup/config offer type-check and lint scripts as gate commands.
- **Implementation, per phase.** One implementer session per task. At a turn,
  token, or time cap the same session is resumed for one short turn that only writes the
  hand-off note (`handoff/<task>.md`; skipped if the note is fresh, and Autopilot
  writes a fallback note if that turn fails or is cut by its time limit), then a fresh session continues it, up to `caps.implementer.extra_sessions`.
  Large finding lists from review or verification are fixed in batches (`retries.max_findings_per_fix_run`, default 4) before review resumes; each task's findings stay in one batch (split only if that group alone exceeds the cap), packing skips oversized groups to fit smaller later ones, brace/comma paths (`a.{x,y}.test.ts`) expand to every owning task, a task's own `verify:` file is never shown as already handled by another task, unowned findings reach one task (file owner or first phase task), and re-run notes use full task refs (`T2.3`).
- **Pre-check (optional).** `tests.precheck_commands` runs fast commands (for example type-check or `vitest run {changed_tests}`) once per phase after implementation and before code review; failures go straight back to the implementer and have their own budget, `retries.precheck` (default 3 per phase; 0 stops on the first failure).
- **Code review, per phase.** Read-only. Code Review FAIL returns to
  Implementation for the tasks the findings name; the re-review covers its own
  findings plus the fix. A finding in a file that an earlier phase's task wrote
  gets one targeted repair of that task (also when several earlier tasks wrote
  it) instead of re-running the current phase's tasks; reviewers list every
  location of a defect pattern and the implementer fixes it everywhere;
  manual-check notes (browser, network) are kept as notes, not
  findings. A large diff goes to a file the reviewer reads, not into the brief;
  a role whose first turn alone exceeds its cap stops with a clear message
  instead of restarting sessions.
- **Gate.** Autopilot runs `tests.gate_commands` itself (naming each command in order: `PASS`, `FAIL (exit code)`, `NOT RUN`). With `tests.docs_only_skip` (default true), when only docs changed since the last green full-suite run, the gate skips the full suite and runs just the changed doc tests and the phase's `verify:` commands. Timeout-only failing test files are rerun once alone (`tests.timeout_rerun_command`, derived automatically for plain `vitest run`, `""` disables it). Other failing tests are re-run
  on the phase's starting code; failures that existed before are not blamed on
  the phase. New gate failures are classified: **blocking** failures (type-check, lint, build, or widespread/unparseable failures) skip the verifier and return to the implementer; **isolated** test failures get one full verifier review. The first red gate records the mission's known old failing tests (one list per mission); later gates compare against it (not blamed unless the error changed; mission-changed test files are never old), and reviewer/verifier briefs list them. Unlinked gate failures get one normal implementer run (if it makes no file changes, Autopilot re-runs the failed non-test commands once per phase and continues without spending budget when they pass; a failing test command with no change stops as no progress), then a quick re-check of only the failed checks (long lists split into short commands; shown as `RECHECK (orchestrator)` in WATCH-REPORT) before the full gate; an interrupted vitest gate resumes with failed + unfinished files (a related gate keeps its related subset). For plain `vitest run` / `vitest related` gate commands Autopilot adds a JSON reporter and reads the failed files from `logs/gate-result-*.json` in the mission folder instead of parsing console text; gate failures are matched to the task that wrote the file (or the source the test imports) and sent in bounded batches, not to every task. A worker killed for memory with no failed test re-runs only the unrun files with fewer workers. A gate that finished as you stopped is reused on resume when the changes and commands are unchanged. Opt-in `tests.retry_gate: "related"`: gates run all non-test gate commands plus only tests related to code changed since the last passing full gate (a later phase starts from the previous phase's passing full gate, the first from the green baseline) and still-failing new tests; after a related run whose test commands all passed, later related gates in the phase select only files changed since that point (`tests.retry_related_since_green`, default true). Data/docs files (`json`, `md`, `mdx`, `sql`, `yaml`, `yml`, `txt`, `csv`) go through vitest's import graph plus code that reads them by path instead of forcing a full gate (`tests.retry_max_reader_tests` caps those reader tests separately; default null counts them in `tests.retry_max_files`); deletions/renames, migrations, shared config/fixture files (`tests.retry_full_gate_paths`), more than `tests.retry_max_files` files, a new commit or an empty selection force a full gate; files Autopilot itself wrote are not changes; optional `tests.retry_full_selected_ratio` (default null = off) with `tests.retry_selected_ratio_paths` promotes a related gate to FULL when it would select that share of the suite;  a verifier approval on a related gate is provisional until one full confirmation gate passes (tasks are ticked only then; a red confirmation returns to the implementer, then review + verify again; after a test-only confirmation fix the earlier verifier approval is reused). Opt-in fast gate `tests.full_confirmation_cadence: "risk_or_final"` (default `"per_phase"`; use with `tests.retry_gate: "related"`): a phase's FULL confirmation runs only for changes matching `tests.fast_gate_risk_paths` (required, non-empty), after `tests.fast_gate_full_every_n_phases` phases without one (default 0 = off; may be postponed near the end), and on the final phase; one final FULL runs after the last phase unless the same tree and gate settings already passed one; a final failure is traced to likely phases and repaired in up to `tests.fast_gate_final_fix_rounds` rounds (default 3; non-test fixes are reviewed and verified again); `checkpoints/phase-<N>.json` records each phase. Gate test commands must be plain `vitest run`/`vitest related` (checked at mission start). With `tests.app_server`
  configured (setup/config suggest a command from `package.json`), the gate
  starts that server only for commands that need it (tests, `e2e`/Playwright/Cypress, or `APP_BASE_URL`/`PORT`) on a free port, waits for `ready_url`, requests the
  `warmup_urls` and `verifier_warmup_urls`, runs the commands with `APP_BASE_URL`/`PORT` set, stops it and cleans its generated artifact dirs before static checks (`type-check`, `lint`, `build`), and always stops
  the server afterwards; `env_file` values reach the server only. The server and
  the gate commands share one closed network namespace (loopback only); a passing
  gate leaves the server up for the phase's verifier run (brief: `APP_BASE_URL`
  plus "already running"), stopped when the verifier ends. `start_for` controls which
  stages start it: `"both"` (default), `"verifier"` (gate skips starting it; only
  the verifier starts it for browser checks), or `"gate"` (gate only; stopped before
  the verifier). `allow_hosts` runs the
  server on the host network, gate commands and browser still closed in the namespace
  (with an allowlisting HTTP CONNECT proxy on port 443 opening only `allow_hosts` to the verifier's browser).
- **Verification.** Read-only. The verifier checks each task's acceptance line
  with the gate evidence and ticks the task in `TASKS.md` (when `tests.gate_commands` is set, its brief drops task `verify:` commands, tells it not to run `vitest`/unit tests and to judge them from the gate log, and treats environment limits as notes, never `FAIL` findings). Round 1 is exhaustive
  (and on phases whose tasks update docs, includes an FR checklist for every FR
  those tasks name). Offline-unfixable findings (e.g. real concurrent sessions on
  PGlite) are non-blocking and may be marked `accepted_offline_limit` (shown as
  `accepted (offline limit)`). Verification never
  runs before Code Review has passed; a FAIL returns to Implementation, then Code
  Review and Verification repeat. A multi-finding status enumerates each finding
  against its own evidence, never a group summary. When the phase's app server is
  running and Playwright + Chromium are installed (`ap setup` / `ap config` check
  both; no download during missions), the verifier checks changed pages at
  `APP_BASE_URL` through the approved `ap-browser-check <script.mjs>` command
  (headless Chromium with `--no-sandbox` inside the read-only envelope and the
  server's network namespace; supports `import { chromium } from 'playwright'`,
  waits for `load` after `domcontentloaded`, defaults to 90 s navigation / 60 s
  action timeouts; credential variable names from `env_file` in the
  brief, values only in the wrapper's env, secrets redacted in logs and
  `evidence.json`; retry a failing browser assertion
  once). `ap-browser-check` saves the script, screenshots (`.png`), `evidence.json`, trace
  (`trace.zip`), video (`.webm`), exit code and output in `<runDir>/browser-check/`
  (watch afterwards via `npx playwright show-trace <trace.zip>`, video or
  screenshots). Proof rule: a browser PASS is accepted only when `ap-browser-check`
  ran (exit 0 + output, script + screenshot present, and `evidence.json` shows
  non-blank content with no pending requests); without evidence it counts
  as a manual check (`MANUAL-CHECKS.md`). Screenshots are always kept; videos and
  traces are kept for the last verifier run of each phase and for failed runs,
  and deleted automatically after 3 days.
- **Final gate and final review.** When `tests.final_gate_commands` is set (e.g. a production build), it runs once after the last phase before the final review (failures return to the implementer; passes are reused while the mission delta is unchanged). Then the code reviewer reads the whole mission change (including a cross-phase security check) and, when a
  spec exists (`SPEC.md` / SpecKit `spec.md`), checks every FR against the code; up to
  `retries.final_review_fix_rounds` fix rounds. A final-review session that hits
  its cap continues like a phase review (hand-off note, same continuation
  allowance) and only stops the mission when the allowance runs out; it never
  sends "not checked" items to the fix rounds. Fix-round implementer sessions
  run with the same per-session caps and continuation as phase tasks. Resuming
  after every phase passed goes straight back to the final review. Success prints
  `ALL WORK COMPLETE — HUMAN COMMIT REQUIRED`.
- **Mission record in git.** On mission completion and `ap cancel` (marked cancelled), Autopilot copies small decision files (secrets redacted; never `runs/`, `gates/`, logs, briefs or `handoff/`) into `autopilot-missions/<NNN>-<slug>/` (`workflow.mission_record_dir`, default `"autopilot-missions"`; `""` or `false` turns it off): standalone copies `SPEC.md`, `CODEMAP.md`, `PLAN.md`, `TASKS.md`, `REPORT.md`, and assembled `DECISIONS.md`; SpecKit copies `REPORT.md` and `DECISIONS.md` with a link to `specs/<feature>/`. A flat newest-first `autopilot-missions/README.md` index tracks all missions across frameworks. The human commits these files with the mission's changes; planner briefs reference the folder so later missions can read earlier specs/decisions.
- **Escalation.** When a budget is spent, a task stops progressing, or a guard
  trips, the mission saves state and stops with `STOP — human intervention
  required` (report status `ESCALATED`). Fix the cause, then `ap run`; use
  `ap reset` first when a budget ran out. Messages print the exact resume command,
  e.g. `Resume: ap reset --scope <key> then ap run`.
- **Smarter retries.** Planner/implementer may have an `escalation_model`, used
  for one fix round after a reviewer reports the same finding not fixed
  `retries.escalate_after_not_fixed` times (default 3). Continuation sessions
  that change no file stop after `retries.no_progress_sessions` (default 2),
  after one session on the implementer's `escalation_model` (once per fix
  round), if set. When a phase's implementation or verification budget
  (`retries.implementation` / `retries.verification`, default 5) has 2 attempts
  left, the implementer switches to its `escalation_model` and stays on it until
  the phase passes or the budget runs out (no counter reset). If the escalation
  model fails on infrastructure/adapter errors, the mission does not stop; that
  fix round runs on the role's normal model/fallbacks instead (`escalation model unavailable → back to <model>`). Network tests the task itself env-gates are reviewed
  statically and listed in MANUAL-CHECKS.md, not failed for needing the network;
  verifier network/browser checks it could not run go there too. A mission-scoped `.autopilot/.ignore` keeps searches out of `.autopilot/`, and on Linux a silent run with a long-running `rg`/`grep`/`find` child (default 10 min; `AUTOPILOT_SEARCH_SILENCE_MS` / `AUTOPILOT_SEARCH_CHILD_MS`) kills only that search child. Antigravity (`agy`) provider errors (`NOT_FOUND`/404, 5xx/`UNAVAILABLE`/`INTERNAL`) with no file changes wait 30 s and retry the same model once before falling back (or escalating as `provider_error_escalation` naming status, code, adapter, model and role); sticky fallbacks stay until the provider's reported reset time (or `advanced.fallback_retry_primary_minutes`, default 60). A
  session silent for `time_limits.silent_run_minutes` (default 10) is stopped as
  `IDLE_HANG`; an opencode rate-limit storm as `RATE_LIMITED`; both consume
  `infrastructureRetryBudget` like a timeout (identical infrastructure retries
  with an unchanged hand-off stop after 3). Exhausted review/verifier FAIL (and
  blocking red-gate stops) leaves the phase checkpoint at the implementer before
  escalating; repeated `not_fixed` findings stop after
  `retries.escalate_after_not_fixed + 2` rounds, and repeated verifier findings
  at the same file/lines or task stop after `retries.verifier_widening_rounds`
  (default 3) rounds for `ap note` / `ap finding drop`.
  Quota wait: when a role's primary and every fallback are rate-limited, Autopilot waits for the earliest reported reset (else probes after 5, 15, 30 min) and continues instead of escalating (`WAITING FOR QUOTA RESET`; `advanced.max_quota_wait_minutes`, default 0 = no limit); capped or wrap-up runs are never treated as rate limits. A Claude account/organization refusal (HTTP 403) is not retried: an escalation model falls back to the normal model, otherwise a fallback on another CLI is used, else the mission stops asking you to check subscription or billing. With the internet itself down, Autopilot waits with cheap checks, no model switch and no budget, up to `advanced.network_down_max_hours` (default 12). Antigravity: sign-in files are available inside the sandbox, AGY's inner sandbox is not nested, a zero-token empty run counts as rate-limited/provider error, a first implementer session that claims edits with no tree change is rejected, and `claude-*` models on `antigravity` are refused for the implementer. Codex model lists are paged and include hidden models; a model missing from the list is probed once (answering = accepted with a warning). Claude model names are checked at config save and mission start (an unrecognized model stops at once). `ap run --detach` with no request after the last mission ended asks for a request or `--mission`.
  Verifier stack: when a phase's changes and checks are positively stack-independent, the verifier database and app server are not started; otherwise a healthy stack is reused across retries and cap continuations of the same verifier while the process, URL, code, settings, env file and migration digest are unchanged (optional `tests.app_server.health_command`); hook logs go to `logs/verifier-db/`. `tests.app_server.start_for` (`gate`/`verifier`/`both`) picks the stages.
  WATCH-REPORT also shows `FULL (<reason>)` on full gates, `since green checkpoint`, `REUSED`, `RECHECK (orchestrator)`, a failed Vitest gate's summary with a link to its JSON report, running pre-checks, a `Fast gate:` line and per-phase FULL skipped/confirmed status, shortened gate commands, an `Events:` line with the latest 8 plus `(+N earlier)`, repeated warnings once with `(×N)`, a reset `next:` line after a failed gate, a time split that includes waiting/stopped time, and continuation sessions grouped under one `Round`. Passing gates reached through a flaky re-run or known old failures show `PASS` with the reason in NOTE.
  WATCH-REPORT labels out-of-order `TASKS.md` phases by heading and run position (`Phase 9 (6/9)`), shows wall-clock phase time (`agents · precheck · gate`), counts carried-over `not_fixed` findings, labels `spec/codemap` / `plan/tasks`, and shows `INTERRUPTED` when the owner died (with `--detach` setting `OOMPolicy=continue` and lower OOM score than child processes).
- **Resume.** `.autopilot/state.json` holds checkpoints; `ap run` re-runs only
  unfinished work.

### Agent slash commands (`/ap.…`)

`ap setup` / `ap commands` install one command set, with the same SpecKit-style
dot names in every supported agent, for agents found on PATH: Claude Code
`.claude/commands/ap.<cmd>.md`, opencode `.opencode/command/ap.<cmd>.md`,
Antigravity `.agents/skills/ap.<cmd>/SKILL.md` (a marked, generated dir per
command). Type them in the agent's chat; arguments are passed through.

- `/ap.run` — Do the whole job: plan, code, review, test until done. All phases, with fix rounds. Terminal: `ap run`
- `/ap.plan` — Step 1 only: write a reviewed spec, plan + task list, then stop. Includes the plan review. Terminal: `ap run --stage planning`
- `/ap.implement` — Step 2 only: code the next part of the plan, then stop (no review). Current phase only; standalone missions only. Terminal: `ap run --stage implement`
- `/ap.review` — Step 3 only: review the code just written, then stop. Current phase only; standalone missions only. Terminal: `ap run --stage review`
- `/ap.verify` — Step 4 only: test the code just reviewed and tick its tasks done. Current phase only; standalone missions only. Terminal: `ap run --stage verify`
- `/ap.stop` — Pause the running mission (continue later with `/ap.run`). User-only. Terminal: `ap stop --yes`
- `/ap.cancel` — End the current mission for good; stops a live run first. User-only. Terminal: `ap cancel --yes`

`/ap.plan` and `/ap.run` can start a mission or resume the open one; the three
single-step commands need an already-planned standalone mission. User-only
means the model cannot invoke them (Claude Code `disable-model-invocation: true`;
opencode commands are user-typed); typing them is the confirmation, so they pass
`--yes`. They are not generated for Antigravity (its skills are model-invocable
with no opt-out) — use a terminal there. `ap stop` targets only the mission's
owner process, never the chat session. `reset`, `rebase`, `uninstall`, `setup`
and `config` are terminal-only. Codex (no custom-prompt loader) and Cursor (not
yet reviewed) get no slash commands. Antigravity commands are verified in the
`agy` CLI only, not in the Antigravity IDE over WSL. Older generated names
(`.claude/commands/ap/*.md`, `.opencode/command/ap-*.md`) are removed by setup,
commands and uninstall.

### Adhoc reviews (`plan-review`, `code-review`, `verify-file`)

One-shot reviews outside any mission: no mission state changes, never commit.

- `ap plan-review <plan-file>` — review a plan file (role `plan_reviewer`).
- `ap code-review (<range> | <commit> | <diff-file> | <path>) [--range <a..b> | --commit <sha> | --diff-file <file>]` — review a diff, commit, range or path (role `code_reviewer`).
- `ap verify-file <criteria-file> [--cmd "<test command>"]` — verify a criteria file, optionally running `--cmd` first and giving its output to the verifier as evidence (role `verifier`; `--cmd` runs outside role containment, never in the repo write path).

Slash forms: `/ap.plan-review`, `/ap.code-review`, `/ap.verify-file`.

Refusals (exit 2, nothing runs): missing or unreadable input, `verify-file` with
no checkable criteria, `code-review` with an invalid range/commit or an
unresolvable diff, and `--cmd` on anything but `verify-file`. Runtime failures
exit 1. Output: `.autopilot/adhoc/<timestamp>-<role>/summary.md` (verdict,
findings, `--cmd` evidence), plus `cmd-evidence.txt` with `--cmd`; the run's own
files sit in a nested `NN-<role>-<id8>/` folder named in the summary.

## Mission control

Six operator-only commands act on the active mission — `ap stop`, `ap cancel`,
`ap reset`, `ap rebase`, `ap note` and `ap finding`. All six record what they did in
`state.json` and the mission's WATCH-REPORT.

### `ap stop`

Kill + keep, never terminal: SIGTERM, 10 s grace so the run saves state, then
SIGKILL (`taskkill /T`, then `/T /F` on Windows); runs it stopped are marked
`INTERRUPTED`. State, checkpoints and counters are untouched; `ap run` resumes.
With no live run it says `No mission is running.` (or names the idle mission and
points at `ap cancel`) and changes nothing.

### `ap cancel [reason]`

Prints the plan (mission, phase/step, fields to clear, what is kept) and asks
one `y/N` that covers stopping a live run too; the process is confirmed dead
before any state is cleared. On `y`: phase/step become `cancelled`, every
mission-scoped field is cleared, and `lastCancelled{at, reason, previousPhase,
previousStep, mission}` is stamped. Files, the Git tree and the mission folder
are kept; failure counters are cleared when the next mission starts.

### `ap reset [--scope <scope-or-key>]`

- Bare: clears every spent failure budget, every task continuation allowance and
  its dead-ends, and the plan revision counter (review feedback, stage position
  and hand-off notes are kept). Nothing spent → exit 1.
- `--scope` clears one key: a failure budget (e.g.
  `infrastructureRetryBudget:mission`); a task continuation (full key
  `continuationAllowance:task:standalone:phase-1:<taskId>`, the scope, or the
  bare task id — the hand-off note is kept); `standalone-plan-revision`; `speckit-stage:<stage>` (one SpecKit gate's
  revision counter); or `fallback:<role>` (drop the sticky fallback, return to the primary model).
- Stopped mission: applies at once. Running mission: queued in
  `.autopilot/reset-request.json` and applied at the next failure or
  continuation decision, so the mission continues instead of escalating. It buys
  one more attempt; it does not fix the cause. It stamps `lastReset`.

### `ap rebase [--note "<why>"] [--yes]`

Accepts a phase-checkpoint drift (`PHASE_CHECKPOINT_DRIFT`, reason `delta
drift`) caused by operator edits during a pause: re-points the checkpoint digest
at the observed files and records `operatorPhaseEdits` (files, note, time, old
and new digests). It always also re-bases the current phase baseline onto
`HEAD`, so operator commits stop appearing as phase work. `--note` is shown in
the next implementer/reviewer briefs (`Operator note: … (from ap rebase)`).
Keeps the phase/step/task cursor; refuses while a run is live; prints `nothing
to rebase` when the baseline is already at `HEAD`.

### `ap note "<decision>" [--yes]` / `ap note --clear`

Records a binding operator decision for the whole mission, planning included
(`ap rebase --note` only reaches implementer/reviewer briefs of one phase).
Every later planner, plan/spec/tasks reviewer, implementer, code reviewer and
verifier brief carries `Operator decisions (binding — reviewers judge the work
against them, never against alternatives they rule out):` with one
`- <text> (<date>)` line per decision, so a review loop over an alternative you
already ruled out ends. Decisions are appended (state key `operatorDecisions`),
listed in the WATCH-REPORT, and dropped by `--clear`, `ap cancel` or a new
mission. Works while a run is live: the decision is queued in
`.autopilot/operator-decisions-queue.json` and the run applies it at its next
brief. Asks `y/N` unless `--yes`.

### `ap finding list` / `ap finding drop <n>`

`list` numbers the current phase's open review findings. `drop <n>` removes
finding `n` from the saved feedback, the review round history and the
last-failure evidence, so the next fix round no longer asks for it; it is
recorded in `operatorDroppedFindings`. `--scope <key>` picks another feedback
scope. Refuses while a run is live.

### `ap uninstall [--dry-run] [--yes] [--keep-missions]`

Removes only this project's `.autopilot/` folder and the exact `.autopilot/`
line setup added to `.gitignore` (a similar line of the user's is kept; EOL style
kept; an emptied `.gitignore` stays as an empty file). `--keep-missions` first
archives `missions/` to `autopilot-missions-archive-<date>` at the repository
root. Refuses while a run is live. Not set up → prints `Autopilot is not set up
here.` and exits 0, without starting the setup wizard.

## Roles and containment

- **Planner** and **Implementer** write to the repository.
- **Plan Reviewer**, **Code Reviewer** and **Verifier** are read-only:
  - Strong mode (`linux-strong` / `wsl2-strong`): `bubblewrap` binds the
    repository read-only and a separate scratch folder writable; network access
    is normal. OS-enforced, and a hard requirement: without bubblewrap the role
    fails with `READ_ONLY_CONTAINMENT_UNAVAILABLE`.
  - `windows-compatibility` (Native Windows, SpecKit and standalone): the role
    works on a throwaway copy — disposable-copy isolation, not OS-enforced.
- A before/after Git snapshot and touched-files list are recorded for every
  role, whatever the containment. Read-only roles write temporary files in their
  `scratch/` folder under `.autopilot/`; a write anywhere else, or in the
  fingerprinted agent folders (`.agent/`, `.claude/`, `.opencode/`,
  `.commandcode/`, `.mimocode/`), stops the run with `Relay policy violation:
  read_only_violation`.
- Git commit/push and clearly destructive commands are blocked in every role
  (see `scripts/relay-guards.mjs`, `scripts/shell-guard.mjs`); harmless blocked
  Git calls only warn.
- Gate commands run without network (`unshare --net`) on Linux unless
  `tests.gate_network` is true (also while a configured `tests.app_server` is
  up: the gate commands join the server's own closed namespace, so isolation stays on).
- Keep reviewers independent: never the same model for `code_reviewer` as
  `implementer`, or for `plan_reviewer` as `planner`, as primary or fallback.

### Known Git-guard limitation

The Git guard is defense in depth for normal PATH-resolved Git, not a hard
boundary: a child that runs an absolute Git path and overrides `GIT_CONFIG_*`
can bypass the hook layer. Read-only mounts and disposable copies protect the
local repository but cannot stop a remote push — do not expose push-capable
credentials. Writable roles are checked after the run (detection, not prevention).

## Models and fallbacks

Each role has `cli`, `model`, `reasoning`, `variant`, `resume_session` and
ordered `fallbacks`. Fallbacks trigger on rate-limit/quota failures (and
`AUTH_REQUIRED`, which re-probes the primary at the next role start); the
chosen fallback stays sticky and the primary is retried after
`advanced.fallback_retry_primary_minutes` (default 60). When an opencode
`*-free` model has used its fallbacks on a rate limit, other discovered free
models are tried — never paid ones (`roles.free_models.auto_fallback: false`
turns this off); free-model roles get at least `roles.free_models.max_turns`
turns (default 45). Model lists come from the CLI itself where possible
(`opencode models`, Codex `model/list`), else a dated documented list (Claude
aliases) marked non-live, else manual entry.

## Setup and configuration

`ap setup` detects installed CLIs (`claude`, `codex`, `opencode`, `agy`,
`cursor-agent`), SpecKit, Playwright and bubblewrap, then configures each
role, fallbacks, escalation models, gate commands (it suggests `npm test`,
`pytest`, `go test ./...`, `cargo test` or `make test` when found) and the
runtime mode. `ap config` can later keep, change or clear the saved test
command. On Native Windows the only question is WSL2 Strong vs Windows
Compatibility, asked when both are usable; the gate network setting follows the
mode (isolated in WSL, network allowed in Compatibility).

`.autopilot/config.json` uses schema 4.0 (`schema_version: "4.0"`) with the
sections `project`, `roles`, `caps`, `retries`, `time_limits`, `workflow`,
`tests`, `safety`, `runtime`, `frameworks` and `advanced`. Its `$schema` points
at the skill's `config.schema.json`, so editors show descriptions and allowed
values; keys starting with `_` are allowed as comments. Older 2.x/3.x configs
migrate automatically with one timestamped backup.

- `ap config [--role <role>]` — interactive edit (roles: `planner`,
  `plan_reviewer`, `implementer`, `code_reviewer`, `verifier`).
- `ap config show [--path <key.path>] [--explain]` — effective values, marked `[default]` or
  `[from config.json]`; `--explain` adds a one-line explanation under each setting.
- `ap config fill [--dry-run]` — add every missing setting at its default, move
  old shipped cap defaults to the current ones, keep every existing value
  (including `null` and empty lists), rename old names in place
  (`time_limits.mission_timeout_minutes` → `call_backstop_minutes`), repair
  `$schema`; writes a `.bak-<timestamp>` backup first; never invents a `runtime`
  mode.

Every setting with its default is in [docs/configuration.md](docs/configuration.md)
→ Configuration reference (generated from `config.schema.json`).

## SpecKit, standalone and not-yet-reviewed integrations

- **Standalone** (default): each mission keeps `SPEC.md`, `CODEMAP.md`, `PLAN.md` and `TASKS.md` in
  `.autopilot/missions/<NNN>-<slug>/`. All features, including `--stage`, work here.
- **SpecKit**: `.specify/workflows/speckit/workflow.yml` is authoritative; command
  steps map to the planner, gate steps to the plan reviewer, and implementation is
  owned by Autopilot (same review, gate and verification). A spec/plan gate whose
  budget runs out with at most 2 open, decreasing findings carries them to the
  next stage (a plan round carrying spec findings may repair cited spec-stage
  checklists, a tasks round carrying plan findings may repair cited spec-stage
  files, and the reviewer fails while they remain); the tasks gate never carries;
  otherwise it escalates with `ap reset --scope speckit-stage:<stage>`. Resuming
  after a planning write-boundary escalation re-enters the failed stage's
  command step instead of the one-shot existing-planning review.
- **Existing plans:** `ap run` classifies planning as missing, partial, complete or
  ambiguous, resumes from the right step, validates complete plans read-only
  before coding, and stops on ambiguous state instead of guessing.
- **GSD — not yet reviewed in this version; coming in a future version.** The
  adapter exists (`.planning/` phases, PLAN frontmatter for phase/plan/wave,
  planning-review stages, worktree waves; Strong mode only) but is not reviewed
  or tested end to end for this release; `ap setup` / `ap config` do not offer
  it.
- **Cursor — not yet reviewed in this version; coming in a future version.**
  `cursor-agent` is accepted as a role CLI but has not been reviewed or tested.

## Verification

Run `npm test` for the deterministic test suite (`scripts/test-all.mjs`), and
`node scripts/doctor.mjs` to check the environment. Successful completion ends
with a human-commit-required message; Project Autopilot itself never commits or
pushes.
