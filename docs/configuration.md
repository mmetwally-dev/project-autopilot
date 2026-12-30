# Configuration reference

For browser-checked phases (`tests.app_server` running + Playwright and Chromium installed), the verifier uses the approved `ap-browser-check <script.mjs>` wrapper, which saves the script, screenshots (`.png`), a Playwright trace (`trace.zip`, viewable afterwards with `npx playwright show-trace <trace.zip>`) and a video (`.webm`) into `<runDir>/browser-check/`. When `tests.app_server.allow_hosts` is configured, it also opens those host names (port 443 only) to the verifier's browser inside the closed namespace through an allowlisting HTTP CONNECT proxy on the host (`--proxy-server`, with `--proxy-bypass-list=127.0.0.1;localhost` so `APP_BASE_URL` stays direct); with no `allow_hosts`, no proxy is started and the browser stays fully closed. Screenshots are always kept; videos and traces are kept for the last verifier run of each phase and for failed runs, and deleted automatically 3 days after recording.

The fast-gate settings (`tests.full_confirmation_cadence` and the `tests.fast_gate_*`
settings) are live. The default, `"per_phase"`, keeps one FULL confirmation per phase.
With `"risk_or_final"`, a phase needs a FULL confirmation only when it changed a path
that matches `tests.fast_gate_risk_paths`, when `tests.fast_gate_full_every_n_phases`
phases have passed since the last green FULL, or on the final phase; the other phases
finish on their focused (related) checks, so use it together with
`tests.retry_gate: "related"`. After the last phase the final FULL suite runs once, and
a FULL that already passed on the same tree and the same gate settings is reused.

`risk_or_final` requires at least one repository-relative POSIX glob in
`tests.fast_gate_risk_paths`, and every gate test command must be a plain
`vitest run` / `vitest related` command (no `&&`, `;` or pipes, no `--outputFile`, no
reporter other than `default`, `verbose`, `dot` or `basic`); Autopilot checks both when the
mission starts. A positive `tests.fast_gate_full_every_n_phases` adds a safety net counted
from the last green FULL (it may be postponed when the final phase or a risk phase is
close); zero disables it. If the final FULL fails, the failure is traced to the phases
that probably caused it and repaired in up to `tests.fast_gate_final_fix_rounds` rounds,
a limit that is independent of `retries.final_review_fix_rounds`; a fix that touches a
non-test file is reviewed and verified again. Each phase leaves a record in
`checkpoints/phase-<N>.json` in the mission folder, and WATCH-REPORT lists the planned
FULL runs and which phases skipped one.

<!-- config-reference:start -->
## Configuration reference

Generated from `config.schema.json` by `node scripts/gen-config-schema.mjs`; do not edit by hand.

### $schema

Path to the JSON schema that gives editor help for this file.

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `$schema` | `"./config.schema.json"` | — | Path to the JSON schema that gives editor help for this file. |

### schema_version

On-disk config format version; always 4.0 for this layout.

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `schema_version` | `"4.0"` | `"4.0"` | On-disk config format version; always 4.0 for this layout. |

### project

Project identity and how its work is planned.

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `project.repo` | `"."` | — | Intended repository root the mission runs in. Fixed in this version; changing it has no effect. Autopilot uses the folder you run it in, or --repo. |
| `project.planning_framework` | `"standalone"` | `"auto"`, `"standalone"`, `"speckit"`, `"gsd"` | How work is planned: standalone, speckit or gsd; auto detects the framework from the repository. |

### roles

The agent CLI, model and session settings for each role.

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `roles.planner.cli` | `""` | `""`, `"claude"`, `"codex"`, `"opencode"`, `"cursor"`, `"antigravity"` | Agent CLI adapter that runs this role (for example claude, opencode or codex); empty leaves it unset. |
| `roles.planner.model` | `""` | — | Model id this role uses (for example provider/model); empty means the adapter default. |
| `roles.planner.reasoning` | `""` | `""`, `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | Reasoning effort sent to the model (low, medium, high, ...); empty means the adapter default. |
| `roles.planner.variant` | `""` | — | Extra model variant for adapters that support it; empty means no variant. |
| `roles.planner.resume_session` | `true` | — | Start from this role's previous session (true) or fresh (false); the implementer defaults to false so a capped run continues fresh with the hand-off note. |
| `roles.planner.fallbacks[].cli` | — | `""`, `"claude"`, `"codex"`, `"opencode"`, `"cursor"`, `"antigravity"` | CLI adapter for this fallback entry. |
| `roles.planner.fallbacks[].model` | — | — | Model id for this fallback entry. |
| `roles.planner.fallbacks[].reasoning` | — | `""`, `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | Reasoning effort for this fallback entry; empty uses the role's value. |
| `roles.planner.fallbacks[].variant` | — | — | Model variant for this fallback entry; empty uses the role's value. |
| `roles.planner.escalation_model.cli` | — | `""`, `"claude"`, `"codex"`, `"opencode"`, `"cursor"`, `"antigravity"` | CLI adapter for the escalation model; required for escalation. |
| `roles.planner.escalation_model.model` | — | — | Model id for the escalation model; required for escalation. |
| `roles.planner.escalation_model.reasoning` | — | `""`, `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | Reasoning effort for the escalation model; empty uses no explicit effort. |
| `roles.planner.escalation_model.variant` | — | — | Model variant for the escalation model; empty means no variant. |
| `roles.plan_reviewer.cli` | `""` | `""`, `"claude"`, `"codex"`, `"opencode"`, `"cursor"`, `"antigravity"` | Agent CLI adapter that runs this role (for example claude, opencode or codex); empty leaves it unset. |
| `roles.plan_reviewer.model` | `""` | — | Model id this role uses (for example provider/model); empty means the adapter default. |
| `roles.plan_reviewer.reasoning` | `""` | `""`, `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | Reasoning effort sent to the model (low, medium, high, ...); empty means the adapter default. |
| `roles.plan_reviewer.variant` | `""` | — | Extra model variant for adapters that support it; empty means no variant. |
| `roles.plan_reviewer.resume_session` | `true` | — | Start from this role's previous session (true) or fresh (false); the implementer defaults to false so a capped run continues fresh with the hand-off note. |
| `roles.plan_reviewer.fallbacks[].cli` | — | `""`, `"claude"`, `"codex"`, `"opencode"`, `"cursor"`, `"antigravity"` | CLI adapter for this fallback entry. |
| `roles.plan_reviewer.fallbacks[].model` | — | — | Model id for this fallback entry. |
| `roles.plan_reviewer.fallbacks[].reasoning` | — | `""`, `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | Reasoning effort for this fallback entry; empty uses the role's value. |
| `roles.plan_reviewer.fallbacks[].variant` | — | — | Model variant for this fallback entry; empty uses the role's value. |
| `roles.implementer.cli` | `""` | `""`, `"claude"`, `"codex"`, `"opencode"`, `"cursor"`, `"antigravity"` | Agent CLI adapter that runs this role (for example claude, opencode or codex); empty leaves it unset. |
| `roles.implementer.model` | `""` | — | Model id this role uses (for example provider/model); empty means the adapter default. |
| `roles.implementer.reasoning` | `""` | `""`, `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | Reasoning effort sent to the model (low, medium, high, ...); empty means the adapter default. |
| `roles.implementer.variant` | `""` | — | Extra model variant for adapters that support it; empty means no variant. |
| `roles.implementer.resume_session` | `false` | — | Start from this role's previous session (true) or fresh (false); the implementer defaults to false so a capped run continues fresh with the hand-off note. |
| `roles.implementer.fallbacks[].cli` | — | `""`, `"claude"`, `"codex"`, `"opencode"`, `"cursor"`, `"antigravity"` | CLI adapter for this fallback entry. |
| `roles.implementer.fallbacks[].model` | — | — | Model id for this fallback entry. |
| `roles.implementer.fallbacks[].reasoning` | — | `""`, `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | Reasoning effort for this fallback entry; empty uses the role's value. |
| `roles.implementer.fallbacks[].variant` | — | — | Model variant for this fallback entry; empty uses the role's value. |
| `roles.implementer.escalation_model.cli` | — | `""`, `"claude"`, `"codex"`, `"opencode"`, `"cursor"`, `"antigravity"` | CLI adapter for the escalation model; required for escalation. |
| `roles.implementer.escalation_model.model` | — | — | Model id for the escalation model; required for escalation. |
| `roles.implementer.escalation_model.reasoning` | — | `""`, `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | Reasoning effort for the escalation model; empty uses no explicit effort. |
| `roles.implementer.escalation_model.variant` | — | — | Model variant for the escalation model; empty means no variant. |
| `roles.code_reviewer.cli` | `""` | `""`, `"claude"`, `"codex"`, `"opencode"`, `"cursor"`, `"antigravity"` | Agent CLI adapter that runs this role (for example claude, opencode or codex); empty leaves it unset. |
| `roles.code_reviewer.model` | `""` | — | Model id this role uses (for example provider/model); empty means the adapter default. |
| `roles.code_reviewer.reasoning` | `""` | `""`, `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | Reasoning effort sent to the model (low, medium, high, ...); empty means the adapter default. |
| `roles.code_reviewer.variant` | `""` | — | Extra model variant for adapters that support it; empty means no variant. |
| `roles.code_reviewer.resume_session` | `true` | — | Start from this role's previous session (true) or fresh (false); the implementer defaults to false so a capped run continues fresh with the hand-off note. |
| `roles.code_reviewer.fallbacks[].cli` | — | `""`, `"claude"`, `"codex"`, `"opencode"`, `"cursor"`, `"antigravity"` | CLI adapter for this fallback entry. |
| `roles.code_reviewer.fallbacks[].model` | — | — | Model id for this fallback entry. |
| `roles.code_reviewer.fallbacks[].reasoning` | — | `""`, `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | Reasoning effort for this fallback entry; empty uses the role's value. |
| `roles.code_reviewer.fallbacks[].variant` | — | — | Model variant for this fallback entry; empty uses the role's value. |
| `roles.verifier.cli` | `""` | `""`, `"claude"`, `"codex"`, `"opencode"`, `"cursor"`, `"antigravity"` | Agent CLI adapter that runs this role (for example claude, opencode or codex); empty leaves it unset. |
| `roles.verifier.model` | `""` | — | Model id this role uses (for example provider/model); empty means the adapter default. |
| `roles.verifier.reasoning` | `""` | `""`, `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | Reasoning effort sent to the model (low, medium, high, ...); empty means the adapter default. |
| `roles.verifier.variant` | `""` | — | Extra model variant for adapters that support it; empty means no variant. |
| `roles.verifier.resume_session` | `true` | — | Start from this role's previous session (true) or fresh (false); the implementer defaults to false so a capped run continues fresh with the hand-off note. |
| `roles.verifier.fallbacks[].cli` | — | `""`, `"claude"`, `"codex"`, `"opencode"`, `"cursor"`, `"antigravity"` | CLI adapter for this fallback entry. |
| `roles.verifier.fallbacks[].model` | — | — | Model id for this fallback entry. |
| `roles.verifier.fallbacks[].reasoning` | — | `""`, `"none"`, `"minimal"`, `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"` | Reasoning effort for this fallback entry; empty uses the role's value. |
| `roles.verifier.fallbacks[].variant` | — | — | Model variant for this fallback entry; empty uses the role's value. |
| `roles.free_models.auto_fallback` | `true` | — | When the effective model is free and the configured fallbacks are used up, try another free model from the same CLI (true) or not (false). |
| `roles.free_models.max_turns` | `45` | >= 0 | Most turns a role running a free model may use; 0 turns this extra cap off, and at the limit the run is cut and may continue in a new session. |
| `roles.free_models.exclude` | `[]` | — | Free models the automatic fallback must never use, as "adapter/model" strings with "*" wildcards (for example "opencode/beam-free"); empty means none excluded. |

### caps

Per-role turn, token and session caps plus the mission token backstop.

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `caps.task_size_target_turns` | `30` | >= 1 | Implementer turns the planner should aim for per task when splitting work; this is guidance, not a hard limit. |
| `caps.max_phase_tasks` | `15` | >= 1 | Most tasks one phase may hold; the plan review fails a larger phase and asks to split it. |
| `caps.min_phase_tasks` | `6` | >= 1 | Phases with fewer tasks are merged into a neighbouring related phase when possible; guidance only, never a review failure. |
| `caps.planner.max_turns` | `40` | >= 1 | Most model turns this role may use in one session; at the limit the role stops and hands off, then extra_sessions decides whether a new session may continue. |
| `caps.planner.max_tokens` | `200000` | >= 1 | Largest single-turn context (input plus cached input) this role may use; at the limit the role stops and hands off, then extra_sessions decides whether a new session may continue. |
| `caps.planner.extra_sessions` | `4` | >= 0 | Extra sessions this role may start after hitting its turn or token cap; at the limit no further session starts and the mission stops or reports the cap. |
| `caps.planner.wrap_up_at_tokens` | `180000` | >= 1 | Token count at which this role must wrap up: at the limit the session is stopped and resumed for one short turn that writes the hand-off note (skipped when the note is fresh; Autopilot writes a fallback note if the session cannot be resumed or the turn fails). |
| `caps.plan_reviewer.max_turns` | `40` | >= 1 | Most model turns this role may use in one session; at the limit the role stops and hands off, then extra_sessions decides whether a new session may continue. |
| `caps.plan_reviewer.max_tokens` | `250000` | >= 1 | Largest single-turn context (input plus cached input) this role may use; at the limit the role stops and hands off, then extra_sessions decides whether a new session may continue. |
| `caps.plan_reviewer.extra_sessions` | `4` | >= 0 | Extra sessions this role may start after hitting its turn or token cap; at the limit no further session starts and the mission stops or reports the cap. |
| `caps.plan_reviewer.wrap_up_at_tokens` | `225000` | >= 1 | Token count at which this role must wrap up: at the limit the session is stopped and resumed for one short turn that writes the hand-off note (skipped when the note is fresh; Autopilot writes a fallback note if the session cannot be resumed or the turn fails). |
| `caps.plan_reviewer.first_round_reasoning` | `null` | — | Optional reasoning/effort level for the plan_reviewer on the first full review round of a gate (e.g. "high"); null or unset uses the role's normal reasoning. |
| `caps.implementer.max_turns` | `40` | >= 1 | Most model turns this role may use in one session; at the limit the role stops and hands off, then extra_sessions decides whether a new session may continue. |
| `caps.implementer.max_tokens` | `200000` | >= 1 | Largest single-turn context (input plus cached input) this role may use; at the limit the role stops and hands off, then extra_sessions decides whether a new session may continue. |
| `caps.implementer.extra_sessions` | `4` | >= 0 | Extra sessions this role may start after hitting its turn or token cap; at the limit no further session starts and the mission stops or reports the cap. |
| `caps.implementer.wrap_up_at_tokens` | `180000` | >= 1 | Token count at which this role must wrap up: at the limit the session is stopped and resumed for one short turn that writes the hand-off note (skipped when the note is fresh; Autopilot writes a fallback note if the session cannot be resumed or the turn fails). |
| `caps.code_reviewer.max_turns` | `40` | >= 1 | Most model turns this role may use in one session; at the limit the role stops and hands off, then extra_sessions decides whether a new session may continue. |
| `caps.code_reviewer.max_tokens` | `250000` | >= 1 | Largest single-turn context (input plus cached input) this role may use; at the limit the role stops and hands off, then extra_sessions decides whether a new session may continue. |
| `caps.code_reviewer.extra_sessions` | `4` | >= 0 | Extra sessions this role may start after hitting its turn or token cap; at the limit no further session starts and the mission stops or reports the cap. |
| `caps.code_reviewer.wrap_up_at_tokens` | `225000` | >= 1 | Token count at which this role must wrap up: at the limit the session is stopped and resumed for one short turn that writes the hand-off note (skipped when the note is fresh; Autopilot writes a fallback note if the session cannot be resumed or the turn fails). |
| `caps.verifier.max_turns` | `40` | >= 1 | Most model turns this role may use in one session; at the limit the role stops and hands off, then extra_sessions decides whether a new session may continue. |
| `caps.verifier.max_tokens` | `250000` | >= 1 | Largest single-turn context (input plus cached input) this role may use; at the limit the role stops and hands off, then extra_sessions decides whether a new session may continue. |
| `caps.verifier.extra_sessions` | `4` | >= 0 | Extra sessions this role may start after hitting its turn or token cap; at the limit no further session starts and the mission stops or reports the cap. |
| `caps.verifier.wrap_up_at_tokens` | `225000` | >= 1 | Token count at which this role must wrap up: at the limit the session is stopped and resumed for one short turn that writes the hand-off note (skipped when the note is fresh; Autopilot writes a fallback note if the session cannot be resumed or the turn fails). |
| `caps.mission_token_backstop` | `6000000` | >= 1 | Cumulative raw tokens (input, cached input and output) allowed across one task; when exceeded the role wraps up and continues in a new backstop session, and two firings in a row stop the task with BACKSTOP_CONSECUTIVE_FIRINGS. |
| `caps.final_review_max_turns` | `50` | >= 1 | Most model turns the final (whole-mission) code review may use in one session; defaults to 50; null also uses 50. |

### retries

How many times each stage may retry or revise before it stops and asks you.

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `retries.plan_revisions` | `10` | >= 0 | Plan-review escalation point, not a revision count. In standalone, 0 escalates at the first plan-review FAIL without a Planner revision and it runs one fewer revision than the number (the number is one higher than the revisions run), so 1 behaves like 0; SpecKit runs at most one revision per gate for any value above 0; GSD planning still treats 0 or an absent value as 8; an absent value uses the built-in default of 10. |
| `retries.spec_revisions` | `5` | >= 0 | Standalone with workflow.standalone_spec set to true: the most spec-stage planner revisions after a SPEC.md review FAIL. When they run out, the open findings are handed to the plan stage only if there are at most 2 of them and the count fell over the review rounds (the SpecKit carry-forward rule); otherwise the mission escalates. 0 = review once, never revise (then it escalates). |
| `retries.implementation` | `5` | >= 0 | Implementer fix rounds per phase before the phase stops; 0 stops the phase on the first fix-requiring review with no fix round, at the limit the mission stops and asks you, and an absent value uses the built-in default of 5. |
| `retries.precheck` | `3` | >= 0 | Precheck failures per phase before it stops; 0 stops on the first failure, the limit stops the mission, and an absent value defaults to 3. |
| `retries.verification` | `5` | >= 0 | Verifier FAIL rounds per phase before the phase stops; 0 stops the phase on the first verifier FAIL with no retry, at the limit the mission stops and asks you, and an absent value uses the built-in default of 5. |
| `retries.final_review_fix_rounds` | `5` | >= 1 | Final-review fix rounds per mission before it stops; 1 allows one round, and at the limit the mission stops. |
| `retries.cli_errors` | `3` | >= 0 | Same-model retries after a CLI error before the run gives up; 0 skips same-model retries and fails over or stops on the first CLI error, at the limit the run fails over or stops, and an absent value uses the built-in default of 3. |
| `retries.infrastructure` | `3` | >= 0 | Retries after an infrastructure error such as a snapshot, sandbox or gate failure; 0 stops on the first infrastructure error, at the limit the mission stops, and an absent value uses the built-in default of 3. |
| `retries.no_progress_sessions` | `2` | >= 1 | Sessions in a row that change no file before the task stops; 1 stops on the first session that changes nothing. |
| `retries.escalate_after_not_fixed` | `3` | >= 1 | Reviews in a row that must report the same finding not fixed before the stronger escalation model is used; 1 escalates on the first not-fixed report. |
| `retries.verifier_widening_rounds` | `3` | >= 2 | Verification rounds in a row that report a finding at the same file/lines or task before the mission stops for the operator; min 2, default 3. |
| `retries.max_findings_per_fix_run` | `4` | >= 1 | Maximum review or verification findings given to one implementer fix run. Remaining findings stay queued for later fix runs before review resumes. |
| `retries.extra_sessions_per_task` | — | >= 0 | Deprecated; use caps.implementer.extra_sessions. Extra sessions the implementer may start per task after a cap; 0 starts no extra session. |

### time_limits

Wall-clock limits and waits, with the unit in each name.

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `time_limits.role_timeout_minutes.default` | `60` | >= 0 | Time limit in minutes for one implementer task; past the limit the implementer call is stopped. |
| `time_limits.role_timeout_minutes.verifier` | `180` | >= 0 | Session time limit for the verifier role, in minutes; past the limit the verifier call is stopped. |
| `time_limits.call_backstop_minutes` | `200` | >= 0 | Hard wall-clock backstop for one role call, in minutes (not a mission limit); a call that runs past it is stopped. The final (whole-mission) review always gets this limit; it is not measured from per-phase reviews. The old name mission_timeout_minutes is still read and migrated. |
| `time_limits.role_timeout_floor_minutes` | `null` | >= 0 | Lowest session limit that measured run times may produce for per-phase reviews and verifiers, in minutes; null or 0 uses the built-in 10-minute floor. |
| `time_limits.silent_run_minutes` | `10` | >= 0 | Minutes without any output before an active run is treated as hung and stopped; 0 turns this watchdog off. |
| `time_limits.no_first_output_minutes` | `3` | >= 0 | Minutes a new session may run without producing any output before it is stopped; 0 turns this check off. |
| `time_limits.read_only_max_silence_minutes` | `15` | >= 0 | Maximum minutes a read-only role may stay silent even while a tool runs before it is stopped; 0 turns this cap off. |
| `time_limits.retry_wait_seconds` | `60` | >= 0 | Seconds to wait before retrying after a provider or network error; 0 retries immediately. |

### workflow

Which review and approval stages run, and how work is committed.

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `workflow.plan_review` | `true` | — | Run the GSD plan-review stage before implementation (true) or skip it (false); only GSD reads this setting. (GSD is not yet reviewed in this version). |
| `workflow.plan_review_rounds_converge` | `true` | — | Make the first plan-review round review the whole plan and later rounds check only the requested fixes (true), or re-review the whole plan every round (false); default true. When true, a PASS from a fix-only round gets one fresh full confirmation review; if that fails, later rounds run as full reviews that also re-check previous findings, so their PASS is accepted without another confirmation. Applies to standalone and SpecKit planning; GSD uses its own plan-review settings. The legacy name plan_review_convergence is still read and migrated. |
| `workflow.standalone_spec` | `false` | — | Standalone only, off by default: set true to add a spec stage for big features — the planner first reads the related code and writes SPEC.md (user stories, numbered FR-### requirements, success criteria) and CODEMAP.md (code map), reviewed until they pass; then PLAN.md and TASKS.md, where every task cites the FRs it covers and the plan fails review while any FR has no task; the mission-final code review checks every FR. Costs more planning tokens; set false for small requests to keep the cheaper plan-only path. Default false. |
| `workflow.spec_review` | `true` | — | Intended to run a spec review stage before planning. Controlled by your SpecKit workflow.yml — add or remove the step there; this setting has no effect. |
| `workflow.code_review_per_phase` | `true` | — | Run a code review after each implementation phase (true), or skip the per-phase review and rely on the end-of-mission review (false); default true. The legacy name implementationReview is still read and migrated. |
| `workflow.final_review` | `true` | — | Run a final review over the whole mission at the end, including its fix rounds (true), or skip it and complete the mission after implementation (false); default true. The legacy name finalReview is still read and migrated. |
| `workflow.analysis_after_tasks` | `true` | — | Intended to run an analysis pass after all tasks complete. Controlled by your SpecKit workflow.yml — add or remove the step there; this setting has no effect. |
| `workflow.approve_spec_myself` | `false` | — | Intended to approve the spec automatically without asking you. Controlled by your SpecKit workflow.yml — add or remove the step there; this setting has no effect. |
| `workflow.pause_for_plan_approval` | `false` | — | Approve the plan automatically without asking you (true) or pause after planning and wait for you to approve it (false); default false. Applies to standalone and SpecKit planning. When paused, a following `ap run` continues as the approval. |
| `workflow.parallel_independent_tasks` | `false` | — | Intended to run independent tasks in parallel. Not used by this version; changing it has no effect. |
| `workflow.use_worktrees` | `true` | — | Intended to run parallel tasks in separate git worktrees. Not used by this version; changing it has no effect. |
| `workflow.commit_by_human` | `true` | — | Stop at "ready to commit" and let you commit; false is not supported because Autopilot never commits. |
| `workflow.mission_record_dir` | `"autopilot-missions"` | — | Tracked folder at the repository root where completed and cancelled missions copy small decision files (DECISIONS.md, REPORT.md, and for standalone SPEC/CODEMAP/PLAN/TASKS) plus a README.md index; "" or false turns it off. Default "autopilot-missions". |
| `workflow.gsd_planning_review` | — | — | Deprecated; use frameworks.gsd.planning_review.enabled. |

### tests

Gate commands, reviewer requirement and verification policy.

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `tests.gate_commands` | `[]` | — | Commands run after each phase and at the end as the gate; a failing command fails the phase, and an empty list runs no gate. |
| `tests.final_gate_commands` | `[]` | — | Commands run once after the last phase and before the final review as the final gate; a failing command returns to the implementer, and an empty list runs no final gate. |
| `tests.baseline_check` | `true` | — | Run the mission-start baseline check before planning or implementation (true); false skips it. |
| `tests.baseline_reuse_on_resume` | `true` | — | On `ap run` resume after `baseline_red`, reuse checks that passed previously and run targeted tests for failed vitest/jest checks (true, default) when no package/lockfile/config files changed; false always re-runs the whole baseline. |
| `tests.baseline_extra_commands` | `[]` | — | Extra project-wide checks run during the mission-start baseline check in addition to gate_commands and final_gate_commands (any language). |
| `tests.baseline_skip` | `[]` | — | Repository-relative tsconfig paths or globs excluded from auto-detected baseline type-check commands. |
| `tests.full_confirmation_cadence` | `"per_phase"` | `"per_phase"`, `"risk_or_final"` | FULL confirmation cadence: per_phase preserves the existing behavior; risk_or_final confirms risk paths and the final phase. |
| `tests.fast_gate_risk_paths` | `[]` | — | Repository-relative POSIX globs that trigger FULL confirmation; required and non-empty for risk_or_final. |
| `tests.fast_gate_full_every_n_phases` | `0` | >= 0 | Periodic FULL safety net measured since the last green FULL; 0 disables it. |
| `tests.fast_gate_final_fix_rounds` | `3` | >= 1 | Maximum late FULL fix rounds; separate from retries.final_review_fix_rounds. |
| `tests.retry_gate` | `"full"` | `"full"`, `"related"` | Gate scope on phase retry attempts after a full-gate anchor: "full" (default, always runs the full gate) or "related" (opt-in, runs non-test checks plus tests related to changed code files and unresolved failures). |
| `tests.retry_test_command` | `null` | — | Optional command template containing {files} used for related retry gates; null derives `vitest related --run` from a direct vitest gate command (keeping `--exclude` flags). |
| `tests.retry_max_files` | `40` | >= 1 | Maximum number of changed/unresolved files allowed before a related retry gate falls back to a full gate. |
| `tests.retry_max_reader_tests` | `null` | >= 1 | Separate cap on reader TEST files (test files that read a changed data file such as i18n JSON) selected for a related retry gate; null (default) counts them inside tests.retry_max_files. When set, tests.retry_max_files counts only changed/unresolved files and reader source files, and exceeding either limit falls back to a full gate. |
| `tests.retry_full_selected_ratio` | `null` | — | Opt-in early FULL promotion (null = off, default; otherwise a number in (0, 1], e.g. 0.5): when a related retry gate has >= 20 effective inputs or a data file with readers, one bounded vitest listing child counts the test files the related run would select vs. the files a full run would run; if selected/eligible >= this ratio (e.g. 0.5) the attempt runs the FULL gate instead, which can then be reused as the final result with no separate full confirmation. Needs a direct vitest gate command and >= 2 GiB free memory; any probe failure keeps the related gate. |
| `tests.retry_selected_ratio_paths` | `[]` | — | Repository-relative globs of widely imported paths (e.g. "packages/core/src/**"). Only with tests.retry_full_selected_ratio set: a related retry gate whose inputs touch one of these paths runs the selected-ratio probe even with fewer than 20 inputs (even 1 file); the probe is always run afresh and never reuses an earlier ratio. Empty (default) = probe only for >= 20 inputs or a data file with readers. |
| `tests.retry_related_since_green` | `true` | — | On a related retry gate after an earlier related gate whose test commands all ran and passed, select tests from changes since that tests-green checkpoint instead of cumulatively from the phase's full-gate anchor (true, default); false always selects from the full-gate anchor. |
| `tests.retry_full_gate_paths` | `["package.json","package-lock.json","pnpm-lock.yaml","yarn.lock","bun.lock","bun.lockb","**/package.json","**/tsconfig*.json","**/vitest.config.*","**/vite.config.*","**/jest.config.*","**/eslint.config.*","**/.eslintrc*","**/next.config.*","**/migrations/**","**/__mocks__/**","**/fixtures/**","**/test-setup*","**/setupTests*","**/test/setup*","**/tests/setup*"]` | — | Repository-relative paths or globs (shared config, setup, mocks, fixtures, migrations) that force a full gate even when tests.retry_gate is "related". |
| `tests.timeout_rerun_command` | `null` | — | Optional command containing {files} used to rerun timeout-only failing test files once after the gate; null derives it for plain `vitest run`, and "" disables it. |
| `tests.docs_only_skip` | `true` | — | Skip the full gate suite when only docs (`*.md`, `docs/**`, `CHANGELOG*`, the phase's doc tests) changed since the last green full-suite run, and run just the changed doc tests and the phase's `verify:` commands (true); false always runs the full suite. |
| `tests.precheck_commands` | `[]` | — | Optional fast commands run once per phase after implementation and before code review (supports {changed_tests}, which expands to phase-changed test files plus test files matching a changed source file's basename; empty skips that command). Empty = disabled. |
| `tests.gate_network` | `false` | — | Allow the gate commands to use the network (true); false keeps them network-isolated. |
| `tests.gate_env_allowlist` | `[]` | — | Environment variable names allowed through to gate commands; empty passes no extra variables. |
| `tests.offline_test_tools` | `""` | — | In-process test fakes the project has (e.g. PGlite for PostgreSQL); named in agent briefs because the gate runs offline. Empty = none detected. |
| `tests.not_run_in_missions[].files` | — | — | Repository-relative test files that are not run in mission gates. |
| `tests.not_run_in_missions[].reason` | — | — | Plain reason the files were excluded, for example server not reachable on 127.0.0.1:3000 or missing environment variable DATABASE_URL. |
| `tests.not_run_in_missions[].command` | — | — | Exact command that runs these files by hand after the mission. |
| `tests.not_run_in_missions_original_command` | `""` | — | The full test command setup ran before excluding not_run_in_missions files; empty when no files were excluded. |
| `tests.app_server.start_command` | `""` | — | Command that starts the server, run through sh in its own process group; {port} is replaced by the chosen port, for example npx next dev --webpack -p {port} -H 127.0.0.1. Empty = no server. |
| `tests.app_server.start_for` | `"both"` | `"gate"`, `"verifier"`, `"both"` | Which stages start the app server: both (default — gate starts it for commands that need it and verifier uses it for browser checks), gate (only the gate starts it; stopped before the verifier), or verifier (gate runs without starting it; only the verifier starts it for browser checks). |
| `tests.app_server.cwd` | `""` | — | Repository-relative folder the start command runs in; empty = the repository root. |
| `tests.app_server.port` | `"auto"` | >= 1 | auto picks a free port for every gate run; or a fixed port number. |
| `tests.app_server.ready_url` | `"/"` | — | Path requested until the server answers with an HTTP status below 500, for example /login. |
| `tests.app_server.warmup_urls` | `[]` | — | Paths requested once after the server is ready (dev servers compile each page on first request, which can take a minute). |
| `tests.app_server.verifier_warmup_urls` | `[]` | — | Extra paths requested once after warmup_urls so dev servers pre-compile pages opened by verifier browser checks. |
| `tests.app_server.ready_timeout_ms` | `180000` | >= 1000 | How long to wait for the server to become ready, in milliseconds; on timeout the gate fails with the server output. |
| `tests.app_server.env_file` | `""` | — | Repository-relative env file (for example apps/web/.env.local) whose values go to the server process and the verifier's ap-browser-check wrapper only (the verifier brief lists only variable names); its values never reach briefs, logs, state or reports. |
| `tests.app_server.env` | `{}` | — | Extra fixed environment variables for the server process only (name: value); use test values, never production secrets. |
| `tests.app_server.allow_hosts` | `[]` | — | Host names the server and the verifier's browser need on the outside network (for example the project's Supabase and PowerSync domains). Empty = no outside network at all. When set, the server runs on the host network (per-host filtering is not possible without root) while gate commands and the verifier's browser stay in the closed namespace: they reach the server through a unix-socket bridge, and the browser reaches only allow_hosts on port 443 through an allowlisting HTTP CONNECT proxy on the host (every other host or port is refused with 403 and logged). |
| `tests.app_server.credential_vars` | `[]` | — | Environment variable names from env_file/env exposed to the verifier's ap-browser-check script and listed in the verifier brief. Empty = names starting with E2E_ or TEST_ and ending with EMAIL, USER, USERNAME or PASSWORD. Only these credential values are injected into the browser script env; other secrets remain server-only and are never exposed (all secrets are still masked in output). |
| `tests.app_server.prepare_command` | `""` | — | Optional project hook the ORCHESTRATOR runs (repo root, with the env_file/env values and AP_MIGRATIONS_DIGEST) before every app-server start for a verifier check, when the mission's changes touched migration_paths. The project decides what it does (for example start a verifier-only database stack and reset + bootstrap it only when the digest changed); the skill never resets or deletes anything. Empty = none: a mission with database changes then shows a WATCH-REPORT warning and the verifier continues as a manual check. A failed or timed-out hook also only warns (never blocks); its output goes to a log file in the mission folder, never to briefs or reports. |
| `tests.app_server.health_command` | `""` | — | Optional project hook run before reusing a retained verifier stack across continuation sessions (repo root, with env_file/env, AP_MIGRATIONS_DIGEST, and AP_EXPECTED_MIGRATIONS_DIGEST) to confirm the verifier database/fixture identity and readiness. Uses prepare_timeout_ms capped at 30 seconds (30000 ms). Non-zero exit or timeout tears down the retained stack cleanly and triggers one fresh prepare/start. Empty = skip the extra DB health command. |
| `tests.app_server.cleanup_command` | `""` | — | Optional project hook run after the verifier's app-server stops (also when the verifier failed or timed out), only when prepare_command ran. Best-effort; failures are ignored. Empty = none. |
| `tests.app_server.migration_paths` | `[]` | — | Repository-relative glob patterns that count as database migrations (for example **/migrations/**). Empty = **/migrations/**. Drives the database warning and prepare_command; AP_MIGRATIONS_DIGEST is a sha256 over these files' paths and contents. |
| `tests.app_server.prepare_timeout_ms` | `600000` | >= 1000 | Time limit for prepare_command and cleanup_command in milliseconds (health_command uses this value capped at 30 seconds / 30000 ms); on timeout the hook is killed and the verifier continues as a manual check. |
| `tests.require_reviewer` | `true` | — | Intended to require a reviewer verdict before a phase passes. Fixed in this version; changing it has no effect. |
| `tests.browser` | `"native"` | `"native"`, `"playwright"`, `"both"` | Browser capability used for verification: native (the agent's own browser), playwright or both. |
| `tests.require_browser` | `"when-task-requires"` | `"always"`, `"when-task-requires"`, `"never"` | How browser capabilities are required for the verifier: always adds them to every call; when-task-requires and never add them only when the task itself needs a browser. |
| `tests.verify_denylist` | `[]` | — | Commands or paths that a task or verification step may never run; empty adds no bans beyond the built-in full-suite ban. |
| `tests.e2e` | `null` | `"playwright"`, `"cypress"`, `"none"`, `null` | End-to-end test tool for UI projects: playwright, cypress or none. Unset (null) = setup asks once; treated as none until answered. |
| `tests.e2e_setup_pending` | `false` | — | True while an end-to-end tool setup is still pending for the project; unset or false means nothing is pending. |

### safety

What roles may do and which safety checks are enforced.

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `safety.allow_git_commit` | `false` | — | Setting this true is rejected; Autopilot never commits, so keep it false. |
| `safety.allow_git_push` | `false` | — | Setting this true is rejected; Autopilot never pushes, so keep it false. |
| `safety.allow_destructive_operations` | `false` | — | Setting this true is rejected; destructive operations stay blocked, so keep it false. |
| `safety.allow_docker` | `false` | — | Opt-in: mount /var/run/docker.sock and the docker/supabase CLI binaries into the agent sandbox. WARNING: access to the Docker socket is root-equivalent access to this machine; enable only for projects that need a local database stack. |
| `safety.stop_on_sandbox_violation` | `true` | — | Setting this false is rejected; a sandbox or relay violation always stops the mission, so keep it true. |
| `safety.block_git_in_roles` | `true` | — | Blocks git commit and push inside role sessions. Always on — cannot be turned off; changing it has no effect. |
| `safety.check_read_only_roles` | `true` | — | Checks that read-only roles changed no file by comparing before and after snapshots. Always on — cannot be turned off; changing it has no effect. |
| `safety.record_touched_files` | `true` | — | Records the files each role touches. Always on — cannot be turned off; changing it has no effect. |
| `safety.keep_role_sessions` | `true` | — | Keeps role sessions on disk so a later run can resume them. Always on — cannot be turned off; changing it has no effect. |

### runtime

Containment mode and, for WSL2, the distribution to use.

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `runtime.mode` | `"linux-strong"` | `"auto"`, `"linux-strong"`, `"wsl2-strong"`, `"windows-compatibility"` | How roles are contained: auto, linux-strong, wsl2-strong or windows-compatibility. |
| `runtime.wsl_distro` | `null` | — | WSL2 distribution used for wsl2-strong mode; null detects it automatically. |

### frameworks

Per-framework planning settings for SpecKit and GSD.

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `frameworks.speckit.workflow_file` | `".specify/workflows/speckit/workflow.yml"` | — | Intended path to the SpecKit workflow definition. Fixed in this version; changing it has no effect. Autopilot always reads .specify/workflows/speckit/workflow.yml. |
| `frameworks.speckit.task_files` | `[".specify/tasks.md","specs/*/tasks.md","specs/*/tasks/*.md"]` | — | Glob patterns that identify SpecKit task files; empty means no task files are found. |
| `frameworks.gsd.phase_root` | `".planning/phases"` | — | Directory holding GSD phase folders. (GSD is not yet reviewed in this version). |
| `frameworks.gsd.run_plan_verify` | `true` | — | Run the gsd-tools plan check (references and state validation) after planning (true) or skip it (false). (GSD is not yet reviewed in this version). |
| `frameworks.gsd.run_state_validate` | `true` | — | Intended to run GSD state validation. Not used by this version; changing it has no effect. (GSD is not yet reviewed in this version). |
| `frameworks.gsd.write_summary_artifacts` | `true` | — | Intended to write GSD summary artifacts. Not used by this version; changing it has no effect. (GSD is not yet reviewed in this version). |
| `frameworks.gsd.write_verification_artifacts` | `true` | — | Intended to write GSD verification artifacts. Not used by this version; changing it has no effect. (GSD is not yet reviewed in this version). |
| `frameworks.gsd.write_uat_artifact` | `true` | — | Intended to write the GSD UAT artifact. Not used by this version; changing it has no effect. (GSD is not yet reviewed in this version). |
| `frameworks.gsd.use_gsd_tools_when_available` | `true` | — | Use GSD helper tools when they are available (true) or skip them (false). (GSD is not yet reviewed in this version). |
| `frameworks.gsd.planning_review.enabled` | `false` | — | Enable the GSD planning-review stages (true) or skip them (false). (GSD is not yet reviewed in this version). |
| `frameworks.gsd.planning_review.review_after_each_stage` | `true` | — | Intended to review after every GSD planning stage. Not used by this version; changing it has no effect. (GSD is not yet reviewed in this version). |
| `frameworks.gsd.planning_review.stages` | `["discuss","research","plan","plan-check"]` | — | GSD planning stages to review: discuss, research and plan. (GSD is not yet reviewed in this version). |
| `frameworks.gsd.planning_review.max_revisions` | `3` | >= 0 | Revisions allowed per GSD planning stage; at the limit the stage fails and the mission stops. (GSD is not yet reviewed in this version). |
| `frameworks.gsd.planning_review.read_only_reviewer` | `true` | — | Intended to use a read-only reviewer for GSD planning review. Not used by this version; changing it has no effect. (GSD is not yet reviewed in this version). |
| `frameworks.gsd.parallel.enabled` | `false` | — | Allow GSD work to run in parallel (true) or one at a time (false). (GSD is not yet reviewed in this version). |
| `frameworks.gsd.parallel.plan_level` | `false` | — | Allow different GSD plans to run in parallel (true) or one plan at a time (false). (GSD is not yet reviewed in this version). |
| `frameworks.gsd.parallel.task_level` | `false` | — | Tasks inside one GSD plan always run one at a time; this setting has no effect. (GSD is not yet reviewed in this version). |
| `frameworks.gsd.parallel.max_concurrent_agents` | `3` | >= 1 | Most GSD agents that may run at once; at the limit new work waits for a free slot. (GSD is not yet reviewed in this version). |
| `frameworks.gsd.parallel.min_plans_for_parallel` | `2` | >= 1 | Smallest number of plans that starts GSD parallel execution; below it plans run one at a time. (GSD is not yet reviewed in this version). |

### advanced

Paths, hand-off limits and capability defaults.

| Setting | Default | Allowed values | Description |
| --- | --- | --- | --- |
| `advanced.state_file` | `".autopilot/state.json"` | — | Intended path to the mission state file. Fixed in this version; changing it has no effect. |
| `advanced.runs_dir` | `".autopilot/runs"` | — | Intended directory holding run records. Fixed in this version; changing it has no effect. |
| `advanced.handoff_max_chars` | `2000` | >= 500 | Maximum characters in a role hand-off document; longer text is cut, and values below 500 are rejected. |
| `advanced.handoff_note_max_chars` | `4000` | >= 1000 | Maximum characters in a hand-off note; longer text is cut, and values below 1000 are rejected. |
| `advanced.fallback_retry_primary_minutes` | `60` | >= 0 | Minutes to wait before retrying the primary model after a fallback took over; 0 uses the built-in 60-minute wait. |
| `advanced.rate_limit_wait_max_minutes` | `60` | >= 0 | Maximum minutes to wait for a provider rate-limit reset before escalating; 0 disables waiting and escalates immediately; defaults to 60. |
| `advanced.max_quota_wait_minutes` | `0` | >= 0 | Optional maximum minutes to wait for the earliest quota reset across primary and fallback models when all candidates are rate-limited; 0 (default) waits without a cap, and a positive number escalates immediately when the earliest reset exceeds it. |
| `advanced.network_wait_minutes` | `60` | >= 0 | Maximum minutes to wait with backoff when the network is unavailable before escalating; 0 disables waiting and escalates immediately; defaults to 60. |
| `advanced.network_down_max_hours` | `12` | >= 1 | Safety cap in hours for waiting while the internet itself is down (cheap checks only, no fallback, no budget spent) before escalating; defaults to 12. |
| `advanced.daily_reset_time` | `"03:00"` | — | Local time of day (HH:MM) when providers reset daily free quota limits; defaults to '03:00'. |
| `advanced.checkpoint_after_task` | `true` | — | Intended to write a checkpoint after each task. Fixed in this version; changing it has no effect. |
| `advanced.checkpoint_after_phase` | `true` | — | Intended to write a checkpoint after each phase. Fixed in this version; changing it has no effect. |
| `advanced.capabilities.project_defaults` | `[]` | — | Capabilities assumed present for every role in this project; empty adds none. |
| `advanced.capabilities.role_requirements` | `{}` | — | Extra capabilities required per role, keyed by role name; empty adds none. |
| `advanced.capabilities.safety_denied` | `[]` | — | Intended to deny capabilities for safety. Fixed in this version; changing it has no effect. |
| `advanced.capabilities.legacy_text_inference` | `false` | — | Infer browser capabilities from task text for the verifier (legacy); false keeps inference off. |
| `advanced.handoff_wrapup_tokens` | — | >= 1 | Deprecated; use caps.<role>.wrap_up_at_tokens. |
<!-- config-reference:end -->

#### Security scanners in the gate

Autopilot does not install or run a security scanner by default. To add one, put it in `tests.gate_commands` like any other command: a non-zero exit fails the phase and the findings go back to the implementer. Choose the severity with the tool's own flags; Autopilot does not read severity itself.

| Ecosystem | Example command | Needs network |
|---|---|---|
| Any (static analysis) | `semgrep scan --config <local rules dir> --error --severity ERROR` | No, with local rules (`--config auto` downloads rules) |
| Any (leaked secrets) | `gitleaks detect --no-banner` | No |
| Python | `bandit -r src -lll` | No |
| Python | `pip-audit` | Yes |
| Node | `npm audit --audit-level=high` | Yes |
| Go | `gosec -severity high ./...` | No |
| Go | `govulncheck ./...` | Yes |
| Rust | `cargo audit` | Yes |

- Gate commands run without network unless `tests.gate_network` is `true`. A scanner that needs network fails inside an offline gate, so either enable `gate_network` for the project or run that scanner by hand outside missions.
- Install the scanner on the machine first; a missing executable fails the gate.
- Start with high severity only. A noisy scanner makes every phase go back to the implementer for findings that may be false positives.

