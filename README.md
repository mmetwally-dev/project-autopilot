<div align="center">
  <h1>Project Autopilot</h1>
  <h3><em>Give it a request. It plans, codes, reviews and tests the work with your coding agents, until it passes.</em></h3>
</div>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"/></a>
  <a href="https://www.npmjs.com/package/project-autopilot"><img src="https://img.shields.io/npm/v/project-autopilot" alt="npm version"/></a>
  <img src="https://img.shields.io/badge/node-%3E%3D18-brightgreen" alt="Node 18 or newer"/>
</p>

<p align="center">
  <img src="docs/media/install.gif" alt="npm install -g project-autopilot, then ap setup in a project: it finds the agent CLIs and saves the settings" width="900"/>
  <br/><sub>Install and set up a project in about a minute (Enter takes the default answers). Then run <code>ap run "your request"</code>.</sub>
</p>

<p align="center">
  <img src="docs/media/demo.gif" alt="ap run on a small Node project: the planner, coder, reviewers and tests run in turn until the change passes" width="900"/>
  <br/><sub>A real 14-minute run, sped up. Left: <code>ap run</code>; right: the live watch report.</sub>
</p>

Project Autopilot (`ap`) runs a team of AI coding agents on your repository.
You write what you want in one sentence. Autopilot gives each step to a
different agent and checks every result before it moves on:

```text
Planning → Plan Review → Implementation → Code Review → Gate (your tests) → Verification → Final Review → you commit
```

- A **planner** reads the related code and writes a spec (numbered requirements), then the plan and a task list.
- A **plan reviewer** checks the spec, then the plan. The planner fixes them until the reviewer approves.
- An **implementer** codes the tasks, one task per session.
- A **code reviewer** checks each phase. The implementer fixes what it finds.
- Your **test suite** (the gate) runs after each phase.
- A **verifier** checks the phase against the plan and the test results.
- A **final review** checks the whole change once at the end, including every requirement in the spec.

Each role can be a different CLI and model, for example Claude Code for
planning and review and a free opencode model for coding. The reviewers run
read-only, and **Autopilot never commits or pushes**: when the mission is done,
the changes wait in your working tree for you to review and commit.

**Works with:**

- **[SpecKit](https://github.com/github/spec-kit)** — if your project uses
  SpecKit (`.specify/`, `specs/*/tasks.md`), Autopilot picks up its tasks and
  implements, reviews and tests them. Without SpecKit it writes its own plan
  (`SPEC.md` + `PLAN.md` + `TASKS.md`) — nothing else to install.
- **[Playwright](https://playwright.dev)** — built in: the verifier checks
  browser tasks in a real browser (install the browser once with
  `npm run playwright:install`).
- **Agent CLIs** — Claude Code, opencode, Codex and Antigravity, mixed freely
  across the roles.

## Install

Needs Node.js 18+, Git and at least one signed-in agent CLI
([details](#get-started)).

```bash
npm install -g project-autopilot
cd your-project && ap setup
ap run "your request"
```

`ap` is installed **once per machine**; each project is set up **once with
`ap setup`** (its own settings, slash commands and missions in `.autopilot/`).
If you forget, the first `ap run` in a project starts the setup by itself.
To update to a new version, run the same `npm install -g` command again; your
projects keep their settings. (Version 12 is the first public release; earlier
versions were private development.)

## Contents

- [Install](#install)
- [Choose how to use it](#choose-how-to-use-it)
- [Get started](#get-started)
- [How a mission works](#how-a-mission-works)
- [What runs where: support status](#what-runs-where-support-status)
- [Commands](#commands)
- [Slash commands in your agent](#slash-commands-in-your-agent)
- [Adhoc reviews (plan-review, code-review, verify-file)](#adhoc-reviews-plan-review-code-review-verify-file)
- [Mission control: stop, cancel, reset, rebase, finding](#mission-control-stop-cancel-reset-rebase-finding)
- [Watching a mission: the WATCH-REPORT](#watching-a-mission-the-watch-report)
- [Roles, models and fallbacks](#roles-models-and-fallbacks)
- [Limits: caps, retries and timeouts](#limits-caps-retries-and-timeouts)
- [Safety model](docs/safety.md)
- [Platforms and runtime modes](#platforms-and-runtime-modes)
- [Planning frameworks: standalone, SpecKit, GSD](#planning-frameworks-standalone-speckit-gsd)
- [Configuration](#configuration)
- [Files Autopilot creates](#files-autopilot-creates)
- [Troubleshooting and FAQ](docs/troubleshooting.md)
- [Known limitations](#known-limitations)
- [Development and tests](#development-and-tests)
- [Configuration reference](docs/configuration.md)

## Choose how to use it

| What you need | Run | Outcome |
| --- | --- | --- |
| Build a feature or fix a bug from start to finish | `ap run "<request>"` | A reviewed plan, coded and tested phase by phase, waiting in your working tree |
| Only a reviewed plan, to read before any code is written | `ap run --stage planning "<request>"` | `SPEC.md` + `CODEMAP.md`, then `PLAN.md` + `TASKS.md`, each approved by the plan reviewer |
| Run one step of an open mission yourself | `ap run --stage implement \| review \| verify` | That one step for the current phase, then it stops |
| A second opinion on a plan you already have | `ap plan-review <plan-file>` | A verdict and findings; nothing is changed |
| A review of a commit, a range, a diff or a folder | `ap code-review <target>` | A verdict and findings; nothing is changed |
| Check code against a list of requirements | `ap verify-file <criteria-file> [--cmd "<tests>"]` | A verdict per requirement, with the test output as evidence |

The same commands are available as `/ap.*` slash commands inside Claude Code,
opencode and Antigravity (see [Slash commands](#slash-commands-in-your-agent)).

## Get started

**You need:** Node.js 18 or newer, Git, and at least one supported coding-agent
CLI that is installed and signed in (Claude Code, opencode, Codex or Antigravity).
On Linux and WSL2 you also need `bubblewrap` for the read-only reviewers
(`sudo apt install bubblewrap` on Debian/Ubuntu).

**1. Install** — one command, then `ap` works in every terminal:

```bash
npm install -g project-autopilot
```

**2. Set up a project** — from the project folder (a Git repository):

```bash
cd my-project
ap setup
```

The setup wizard finds the installed CLIs and planning frameworks, asks which
CLI and model each role uses, suggests a test command for the gate, saves
`.autopilot/config.json`, adds `.autopilot/` to `.gitignore`, and installs the
`/ap.*` slash commands for the agents it found. If you skip this step,
`ap run` starts the wizard by itself the first time.

**3. Run a mission:**

```bash
ap run "Add a dark-mode toggle to the settings page"
```

**4. Watch it** — open `.autopilot/missions/<NNN-name>/WATCH-REPORT.md`. It
refreshes as the mission runs (see [WATCH-REPORT](#watching-a-mission-the-watch-report)).

**5. Review and commit** — the mission ends with
`ALL WORK COMPLETE — HUMAN COMMIT REQUIRED`. Read the diff (`git diff`) and
commit it yourself.

A mission can take a long time (tens of minutes to hours). To keep it running
after you close the terminal, use `ap run --detach "<request>"` on Linux/WSL2;
it runs under `systemd-run` when available (with `OOMPolicy=continue` and a lower
OOM score than gate/app-server/agent children so memory pressure targets a
child rather than the orchestrator; otherwise `setsid`) and writes its output to
the mission's `orchestrator.log`.

### Other ways to install

- **Update:** run the same `npm install -g …` command again. `ap` checks npm for a newer version at most once a day in the background and prints a one-line notice; set `AP_NO_UPDATE_CHECK=1` to turn it off (also off in CI and when output is not a terminal).
- **Remove the CLI:** `npm uninstall -g project-autopilot`. To remove Autopilot from
  one project instead, run `ap uninstall` there (see [Commands](#commands)).
- **Latest code from GitHub:** `npm install -g github:mmetwally-dev/project-autopilot`.
- **From a local folder:** `npm install -g <path-to-project-autopilot>`.
- **Developing the skill itself:** run `npm link` once inside the checkout; `ap`
  then runs that folder, so every edit is live. `npm unlink -g project-autopilot` undoes it.
- **No global install:** `node <path>/bin/ap.cjs <command>` always works.
  Two thin launchers ship beside it: `bin/ap.cmd` for Native Windows (uses the
  Windows `node`) and `bin/ap` for Linux/WSL2 (uses the distro's `node`). They
  only forward the arguments and the exit code. On WSL2, `bin/ap` refuses a
  Windows `node.exe` reached through interop instead of running the wrong runtime.
- **WSL2:** a Windows `ap` hands WSL2 missions over to WSL by itself. To type
  `ap` inside a WSL shell too, run the same `npm install -g` there with the Linux `npm`.
- **Coding-agent skill discovery (optional):** to let an agent find the skill
  through its `SKILL.md`, place the folder in your agent's skills directory
  (for example `npx skills add mmetwally-dev/project-autopilot`). Typing `ap`
  yourself does not need this.
- **Browser checks:** the verifier can use Playwright when a task needs a
  browser. Install the browser once with `npm run playwright:install` from the
  package folder.

If Node.js is missing, the launchers say that Node.js 18 or newer is required
and exit with code `127`; nothing is downloaded or changed.

There is no signing, certification or admin install. Each `ap run` does a quick
**preflight** instead: it checks that each configured CLI exists and answers
`--version`/`--help`, that the configured model/effort/variant flags exist for
that CLI, and that the repository and scratch paths are usable. A failed
preflight is a plain error message. (`ap adapter certify` and `ap adapter status`
still exist for old scripts; they only print that certification is no longer needed.)

## How a mission works

A **mission** is one request carried from plan to finished code. Each mission
has its own folder, `.autopilot/missions/<NNN>-<slug>/`, which keeps the plan,
the task list, the logs and the report after the mission ends.

### 0. Baseline check (before the mission starts)

Before planning (or, after `ap plan`, before the first implementation run),
Autopilot runs your checks once on the untouched project without starting
`tests.app_server`: `tests.gate_commands`,
`tests.final_gate_commands`, your `tests.baseline_extra_commands`, and
`tsc --noEmit -p <file>` for every `tsconfig*.json` the gate's type-check does
not already cover (found automatically each time; settings-only configs and
`node_modules`, `.next`, `dist`, `build`, `coverage` and fixture folders are
skipped; exclude one with `tests.baseline_skip`). It uses the gate's runner, so a
flaky test that passes on its re-run is green, and a crash (`SIGKILL` / exit
137, reported as `out of memory (killed)`), a
timeout or a missing command is reported as an environment problem, not as
failing code. An interrupted `baseline_check` continues where it stopped on
`ap run` while nothing has changed.

- **Green** → planning starts.
- **Red** → the mission stops before planning (`ESCALATED`, step `baseline_red`):

  ```text
  BASELINE CHECK: 2 checks already fail before the mission starts (list below).
  Choose one:
    1) Fix them, commit the fixes, then run: ap run   (Recommended)
    2) Continue with the old failures: ap run --accept-baseline
  Ready-to-paste fix prompt: .autopilot/missions/<mission>/BASELINE-FIX.md
  ```

  `BASELINE-FIX.md` lists each failing command with its errors (secrets
  redacted, capped at 200 lines) and the rules for fixing them; paste it into any
  model. Autopilot does not fix old failures itself. After your fix, `ap run`
  reuses checks that already passed, runs a targeted re-run (`failing files` +
  `vitest related` / Jest `--findRelatedTests`) for failed test commands, and
  re-runs failed non-test commands — unless `package.json`, a lockfile or a tool
  config changed (or `tests.baseline_reuse_on_resume: false`), which triggers a
  full re-run.
- **`ap run --accept-baseline`** continues with the old failures. It accepts only
  a fresh result for the current code and never an environment problem. Old
  failing tests join the mission's known-failures list; type-check, lint and
  build errors are saved one by one (file + error code + message), so a new
  error later — even in the same file — still blocks, and output that cannot be
  parsed is never accepted. The mission then ends as
  `COMPLETED WITH ACCEPTED BASELINE FAILURES`, with the list (and what got
  fixed along the way) in the report.

Missions started before this check existed skip it, and it never runs once
implementation has started. Turn it off with `tests.baseline_check: false`.

### 1. Planning and plan review

The spec stage is opt-in (`workflow.standalone_spec: true`); without it standalone writes `PLAN.md` + `TASKS.md` only. With the spec stage on, the planner first reads the related code and writes `SPEC.md` (user stories,
numbered FR-### requirements, success criteria — every rule in the request
becomes an FR) and `CODEMAP.md` (the files and functions the feature touches,
with file:line). The plan reviewer reviews them until they pass. Then the
planner writes `PLAN.md` (goal, scope, design) and `TASKS.md` (phases of small
tasks); each task cites the FRs it implements, and the plan fails review while
any FR has no task. Every task is one concrete action on
about one file, names the exact paths, and says how it is accepted and how to
verify it (with double-quoted paths so special characters like `[id]` or `(app)`
never trigger bash globbing or syntax errors), for example:

```text
- [ ] **1.2** Add `fillConfigFile()` to `scripts/config-fill.mjs` with a timestamped backup
      — accept: the file gains the defaults and the backup matches the original
      ; verify: node scripts/test-config-fill-file.mjs
```

Before the LLM plan reviewer runs, deterministic checks reject `verify:`
commands with bash syntax errors (`bash -n`) or unquoted path tokens containing
`( ) [ ] * ?`, and standalone checks flag out-of-order or duplicate phase
numbers (phases are numbered in run order). The read-only plan reviewer then reads the plan against the request and the
code. If it finds problems (verdict **DENIED**), the planner revises and the
reviewer looks again, up to `retries.plan_revisions` rounds (default 10). Findings
repeated from the previous round (even when reworded, matching the same
non-planning file or same `TASKS`/`SPEC` ID with overlapping problem words) are
tagged `not_fixed` for the escalation counter. With
convergence on (`workflow.plan_review_rounds_converge`, default true), a PASS
that only re-checked the fixes gets one fresh full confirmation review; if that
confirmation fails, every later round is a full review that also re-checks the
previous findings, so its PASS is accepted without another confirmation. A
revision cut off by its cap goes back to the reviewer only when its own hand-off
note says every finding is done; otherwise a new planner session continues it.
A capped `plan_reviewer` session that made progress (checked ranges, findings,
or observed reads) does not count toward the two-in-a-row no-progress stop, and
if it leaves no note, Autopilot carries the previous findings and remaining
checklist forward.
Untracked git-ignored files that tools write during planning (for example
`playwright-report/`) are logged, not treated as a write outside the plan. The
spec has its own review first, up to `retries.spec_revisions` revisions (default
5), with spec-stage continuation budgets resetting between review rounds; if they run out, the open findings go to the plan stage only when there are at most 2 and their count is falling (as in SpecKit); otherwise the mission escalates
for you to fix `SPEC.md` and `ap run` again. With the spec on, the full plan-review rounds also cross-check
`SPEC.md`, `PLAN.md` and `TASKS.md` together (coverage, naming, vague wording,
duplicates, conflicts with the request). An
**APPROVED** plan moves on to coding. With `ap run --stage planning` the mission
stops here so you can read the plan first. Planners can also read earlier
missions' records in `workflow.mission_record_dir` (`autopilot-missions/`).

The plan reviewer also checks that every external tool a task needs (`docker`,
`supabase`, `psql`, `pg_dump`, ...) is available inside the agent sandbox; a
missing tool is a blocking finding unless the task is marked `[manual]`.
`[manual]` tasks are skipped by the mission and listed in `REPORT.md` and the
WATCH-REPORT for you to do by hand (`safety.allow_docker` makes docker
available, see [Configuration](docs/configuration.md)). `ap setup` and
`ap config` offer the project's type-check and lint scripts as gate commands,
and the plan review flags a plan that claims a lint/type-check gate the config
does not run.

### 2. Implementation, phase by phase

For each phase:

1. **Implementer** — each task runs in its own fresh session. If a task hits
   its turn, token, or time cap, the same CLI session is resumed for one short turn that
   only writes a hand-off note (`handoff/<task>.md`: what is done, what is next);
   the turn is skipped if the note is fresh, and if the session cannot be
   resumed or the turn fails (or is cut by its time limit), Autopilot writes a fallback note itself. A new
   session then continues from the note, up to `caps.implementer.extra_sessions` more sessions (default 4).
   If a role's first turn alone is over its token cap (the brief is too big),
   Autopilot stops with a clear message instead of starting new sessions that
   would be cut off the same way.
   When a review or verification returns a large list of findings, they are
   sent to the implementer in batches (`retries.max_findings_per_fix_run`,
   default 4) until all batches are fixed before review resumes. Each task's
   findings stay in one batch (split only if that task alone exceeds the cap),
   and packing skips oversized groups to fit smaller later ones; findings citing
   multiple files with brace/comma syntax (e.g. `a.{x,y}.test.ts`) expand to
   every owning task, a task's own `verify:` file is never shown as already
   handled by another task, unowned findings reach one task (the file owner or
   the first phase task), and re-run notes use full task refs (`T2.3`).
2. **Pre-check (optional)** — `tests.precheck_commands` runs fast checks
   (for example type-check or `vitest run {changed_tests}`) once per phase
   after implementation and before code review. `{changed_tests}` expands to
   phase-changed test files plus test files matching changed source basenames
   (empty skips that command). Failures go straight back to the implementer
   without spending a review round. They have their own budget,
   `retries.precheck` (default 3 per phase; `0` stops on the first failure), so they do not use up
   the implementation or verification attempts; when it runs out the mission escalates
   with the findings kept, and `ap reset` gives fresh attempts. A running pre-check shows in WATCH-REPORT right away.
3. **Code review** — the read-only code reviewer checks the phase's changes. On
   DENIED, only the tasks named by the findings are re-run with the findings
   attached, and the reviewer then checks just its earlier findings plus the fix.
   A finding in a file that a task from an earlier phase wrote gets one targeted
   repair of that task, not a re-run of every task in the current phase (also
   when several earlier tasks wrote that file). Reviewers list every place the
   same defect occurs, and the implementer fixes the pattern everywhere.
   Manual-check notes (browser, network) are kept as notes, not findings.
   A large diff is not pasted into the reviewer's or verifier's brief: the brief
   lists the changed files with line counts and the full diff is saved to a file
   the reviewer reads as needed. Missions started on an older version get their
   earlier phases' task-to-file records rebuilt from the saved runs.
4. **Gate** — Autopilot itself runs your test commands (`tests.gate_commands`,
   for example `npm test`). With `tests.docs_only_skip` (default true), when
   only docs (`*.md`, `docs/**`, `CHANGELOG*`, the phase's doc tests) changed
   since the last green full-suite run, the gate skips the full suite and runs
   just the changed doc tests and the phase's `verify:` commands (noted in the
   gate log and WATCH-REPORT). Gate reports name each command in order (`PASS`,
   `FAIL (exit code)`, `NOT RUN`). If tests fail, Autopilot reruns
   timeout-only failing test files once alone (`tests.timeout_rerun_command`,
   derived automatically for plain `vitest run` including spaced options and
   bare project labels; `""` disables it) and reports passing reruns as slow
   under load. Otherwise, failing tests are re-run against the code as it
   was before the phase: tests that also failed before are not blamed on this
   phase. New gate failures are classified: **blocking** failures (such as
   type-check, lint, build, or widespread/unparseable failures) skip the
   verifier and go straight back to the implementer; **isolated** test failures
   get one full verifier review.
   **Known old failures.** The first red gate of a mission records the tests that
   already failed before the mission (one list per mission). Later gates compare
   against it: a test on the list is not blamed on the phase unless its error
   changed, and test files the mission itself changed are never "old". Reviewer
   and verifier briefs list these tests, and findings about them are dropped.
   **After a red gate,** failures not linked to a task get one normal implementer
   run (if that run makes no file changes, Autopilot re-runs the failed non-test
   commands (type-check, lint, build) once per phase and continues without spending budget
   when they pass; a failing test command with no change stops the phase as no progress);
   before the next full gate, a quick re-check runs only the checks that
   failed (long file lists are split into several short commands), and WATCH-REPORT shows it as
   `RECHECK (orchestrator)`. An interrupted gate on a vitest project resumes with the failed and
   unfinished test files only.
   **Related retry gates (opt-in).** With `tests.retry_gate: "related"`, gates run
   every non-test gate command plus only the tests related to the code changed since
   the last passing full gate and the tests still failing from it (never known old
   failures). The starting point is the last full gate that passed; a phase that follows
   one starts from that gate's tree (and the first phase from the green baseline check),
   so even its first attempt can be a related gate. A gate that failed is never carried over.
   Anything that cannot be judged safely runs the full gate. After a related gate
   whose test commands all ran and passed (a "tests-green checkpoint"), later related
   gates in the same phase select only the files changed since that point; set
   `tests.retry_related_since_green: false` to always select from the last full gate.
   A related run that finished with failures also moves the checkpoint forward and
   carries the failed test files as still unresolved.
   Data and docs files (`json`, `md`, `mdx`, `sql`, `yaml`, `yml`, `txt`, `csv`) no
   longer force a full gate when the related command is `vitest`: they go through
   vitest's import graph, plus any code or test file that reads the file by path
   (a real `readFileSync`, `readdir`, `glob` and similar call naming the file or its
   folder). `tests.retry_max_reader_tests` (default `null`) counts those reader
   test files separately from `tests.retry_max_files`; above the cap the gate runs
   full. Translation files such as `messages/` and `i18n/` no longer force a full gate by
   themselves. A deleted or renamed file, a migration, a shared config/setup/fixture
   file (`tests.retry_full_gate_paths`), more than `tests.retry_max_files` files, a new
   commit, or an empty selection still runs the full gate, and files Autopilot itself wrote
   (for example a CLI cache a project hook refreshed) do not count as changes.
   A verifier approval on a related gate is provisional: one full confirmation gate
   runs before any task is ticked; if it fails, its failures go back to the implementer
   and code review and verification run again (when the fix touched only test
   files, the earlier verifier approval is reused). Default `"full"` keeps every retry
   gate full. WATCH-REPORT names the reason on every full gate (`FULL (<reason>)`) and
   where a related gate's starting point came from.
   Optional early FULL (`tests.retry_full_selected_ratio`, default `null` = off, e.g. `0.5`):
   when a related gate has at least 20 inputs (or a data file with readers), one bounded
   vitest listing child (no test is executed; needs a direct vitest command and 2 GiB of
   free memory, 90 s timeout) counts the test files the related run would select; at or
   above the ratio the attempt runs the FULL gate instead, so a passing result needs no
   separate full confirmation. Any probe problem keeps the related gate.
   `tests.retry_selected_ratio_paths` (globs, default empty) also probes small changes (even 1 file)
   that touch a widely imported path, e.g. `["packages/core/src/**"]`; the probe always runs afresh.
   An interrupted related gate resumes with the same related test subset, not the whole suite.
   **Fast gate (opt-in).** `tests.full_confirmation_cadence: "risk_or_final"` runs the
   full suite less often: instead of one full confirmation per phase, a phase's full
   confirmation is required only when it changed a path in `tests.fast_gate_risk_paths`
   (repository-relative globs such as `["db/migrations/**", "package.json"]`, required and
   non-empty for this mode), when `tests.fast_gate_full_every_n_phases` phases have passed since the
   last green full run (default `0` = off; Autopilot may postpone it when the final phase or a risk
   phase is close), or on the final phase. Other phases finish on their focused checks, so use it together
   with `tests.retry_gate: "related"`. After the last phase, the final full suite runs once, and a full
   suite that already passed on the exact same tree and the same gate settings is reused. If the final
   suite finds a failure, Autopilot names the earlier phases that probably caused it and repairs it
   in up to `tests.fast_gate_final_fix_rounds` rounds (default 3, separate from
   `retries.final_review_fix_rounds`); a fix that touches any non-test file is reviewed and
   verified again. Each phase writes a small record to `checkpoints/phase-<N>.json` in the mission
   folder, and WATCH-REPORT shows the planned full runs and which phases skipped one. The default
   `"per_phase"` keeps the existing behavior. This mode needs gate test commands that are plain
   `vitest run` / `vitest related` (no `&&`, `;` or pipes, and no reporter other than
   `default`, `verbose`, `dot` or `basic`, and no `--outputFile`); Autopilot checks that when a mission
   starts and stops with a message naming the command that does not qualify (for example `npm test`).
   **Which tests failed.** For plain `vitest run` / `vitest related` gate commands (in any mode), Autopilot adds a JSON reporter
   next to your own reporter and saves the report under the mission's `logs/` folder. The failed
   test files come from that report instead of from parsing the console output, and WATCH-REPORT links
   it. Colored console summaries are read correctly, and a single failing file is no longer mistaken
   for an incomplete run. A large or truncated failure list is no longer sent back to every task of
   the phase: failures are matched to the task that wrote the file (or the source file the test imports),
   shared files go to one task, and findings are delivered across several bounded prompts
   until all are handled. Long failure lists in briefs are trimmed (each finding about 1,100
   characters, the block about 12,000); the full output stays in `gates/`.
   If a test worker is killed by the system (out of memory) with no failed test, Autopilot re-runs only
   the files that had not run, with fewer workers, and `ap run` continues the remaining files if it
   happens again. A gate that finished just as you stopped the mission is kept and reused
   when you resume, as long as the changes and the gate commands are the same.
   If your tests need a running app, set `tests.app_server` (`ap setup` / `ap config`
   suggest a start command from your `package.json` `dev` / `start` script): the gate
   starts it only for commands that need it (tests, `e2e`/Playwright/Cypress, or
   commands referencing `APP_BASE_URL`/`PORT`) on a free port, waits until it answers, opens `warmup_urls` and
   `verifier_warmup_urls` once,
   runs the test commands with `APP_BASE_URL` and `PORT` set, and stops it and
   cleans its generated artifact directories before static checks
   (`type-check`, `lint`, `build`) and always afterwards (also on `ap stop`). Values from its `env_file` go to the server only,
   never to briefs, logs or reports. The server starts inside its own closed network
   namespace (loopback only); the gate commands join that same namespace, so they
   reach `APP_BASE_URL` while the network stays closed to everything else. After a
   passing gate the server stays up for the verifier run of the same phase (the brief
   gets `APP_BASE_URL` and a line that the server is running) and is stopped when
   the verifier ends, however it ends. Set `tests.app_server.start_for` to `"verifier"` when
   gate commands do not call the server (only the verifier starts it for browser checks, saving
   memory during the gate), `"gate"` for gate-only, or `"both"` (default). Optional `tests.app_server.allow_hosts`
   (for example your Supabase and PowerSync domains) runs the server on the host network instead,
   with the gate commands and browser still closed in the namespace behind a socket bridge
   (and an allowlisting HTTP CONNECT proxy that opens only `allow_hosts` on port 443 to the verifier's browser; email-inbox flows stay manual checks).
   **Database-backed browser checks (optional project hooks).** The skill never creates, resets or deletes a
   database. When the mission's changes touch `tests.app_server.migration_paths` (default `**/migrations/**`)
   and `prepare_command` is set, the orchestrator (never the read-only verifier) runs it in the repo root with the
   `env_file`/`env` values plus `AP_MIGRATIONS_DIGEST` (sha256 over the migration files' paths and contents)
   before EVERY app-server start for a verifier check; the hook decides whether to reset and re-bootstrap (digest
   changed) or only start. `cleanup_command` runs after the app-server stops, also when the verifier fails.
   Example: `"prepare_command": "npm run verifier:prepare"` (start a verifier-only database
   stack; reset + bootstrap it only when the digest changed), `"cleanup_command": "npm run verifier:cleanup"` (stop it),
   `"env_file": "apps/web/.env.verifier-local"`. A missing/failed/timed-out (`prepare_timeout_ms`, default 10 min)
   prepare, or a missing `env_file`, only shows a WATCH-REPORT `Browser: ⚠ ...` warning and the verifier continues
   as a manual check; it never blocks a phase. Hook output goes to `verifier-db-prepare-*.log` in the mission
   folder with connection strings, JWTs and `*_KEY=`/`*_SECRET=` values redacted.
   **Less waiting on the verifier stack.** When a phase only changes files and checks that Autopilot can
   positively tell do not need a browser or a database (docs, plain unit tests and similar; anything
   unknown counts as needing it), it does not start the verifier database or the app server for that
   phase, and the report says so instead of showing a database warning. When the verifier is retried
   or continues in a new session after hitting a cap, a healthy stack from the same phase is
   reused instead of rebuilt, as long as the app process and its URL still answer and the code, the
   settings, the env file and the migration digest are unchanged; otherwise it is stopped and started fresh.
   An optional `tests.app_server.health_command` (run in the repo root; 30 s at most) lets your project confirm
   the retained database is still the right one before it is reused; a non-zero exit rebuilds it. The stack
   is always stopped when the mission ends or stops. Prepare/cleanup logs are kept in `logs/verifier-db/`
   in the mission folder.
5. **Verifier** — the read-only verifier checks every task of the phase against
   its acceptance line, using the gate's results as evidence, and only then
   ticks the tasks done in `TASKS.md`. When `tests.gate_commands` is configured,
   its brief drops task `verify:` commands, tells it not to run `vitest` or
   unit-test commands and to judge unit tests from the recorded gate log, and
   treats environment limitations as notes rather than `FAIL` findings. Round 1 is exhaustive ("report every gap
   now"), and on phases whose tasks update docs it includes an FR checklist for
   every FR those tasks name; later rounds focus on verifying fixes and
   regressions. Findings that cannot be fixed offline (for example real
   concurrent sessions on an in-process fake like PGlite) are not blocking and
   may be marked `accepted_offline_limit` (shown as `accepted (offline limit)`).
   When `tests.app_server` is up and
   Playwright + Chromium are installed (checked by `ap setup` / `ap config`, no
   download during missions), the verifier runs its Playwright check script
   through the approved `ap-browser-check <script.mjs>` command inside the
   read-only sandbox and the server's isolated network namespace (`--no-sandbox`,
   headless; supports `import { chromium } from 'playwright'`, waits for `load`
   after `domcontentloaded`, and defaults to 90 s navigation / 60 s action
   timeouts). Test credential variable names from `tests.app_server.env_file` are
   listed in the brief while their values exist only in the wrapper's environment
   (never echoed; JWTs, auth headers, and secret-named variables of 8+ chars are
   redacted from `browser-check/` logs and `evidence.json`). The wrapper records
   the exit code and output and saves the
   script, one screenshot per checked page (`.png`), `evidence.json` (page text
   length, title, URL, console errors, failed/pending requests), a Playwright trace
   (`trace.zip`) and a video (`.webm`) into `<runDir>/browser-check/`. A browser
   PASS is accepted only when `ap-browser-check` actually ran, left the saved
   script and at least one screenshot, and `evidence.json` shows non-blank
   content with no pending requests; otherwise the browser check
   counts as not done and is recorded in `MANUAL-CHECKS.md`. Watch the run
   afterwards with `npx playwright show-trace <runDir>/browser-check/trace.zip`,
   the saved `.webm` video or the `.png` screenshots. Screenshots are always
   kept; videos and traces are kept for the last verifier run of each phase and
   for failed runs, and are deleted automatically 3 days after recording.

A failed review or verification sends the work back to the implementer. Each
kind of failure has its own budget (`retries.implementation`,
`retries.verification`, default 5; `retries.precheck`, default 3). When a budget runs out the mission
**escalates** (see below) instead of looping forever.

### 3. Final gate and final review

When every phase has passed, if `tests.final_gate_commands` is set (for example
a production build), Autopilot runs those commands once through the gate runner
(shown as `final gate` in the gate report and WATCH-REPORT). A failure returns
to the implementer and reruns the final gate; a pass is reused while the mission
delta is unchanged.

Next, the code reviewer reads the whole mission's
change once more, including a cross-phase security check. With a spec (standalone `SPEC.md` or SpecKit `spec.md`) it
also checks every FR against the code and says where it is implemented; a
missing or half-built FR is a finding. Findings get up to `retries.final_review_fix_rounds` fix
rounds (default 5). If the final reviewer runs out of turns or context before
it decides, it continues in a new session from its hand-off note, like a phase
review, instead of failing; only items it really found wrong go to the fix
rounds, and each fix-round session has the same limits as a phase task. If you
resume a mission whose phases have all passed, it goes straight back to the
final review. When it approves, the mission is **COMPLETED** and prints
`ALL WORK COMPLETE — HUMAN COMMIT REQUIRED` (`COMPLETED WITH ACCEPTED BASELINE
FAILURES` when it was started with `ap run --accept-baseline`).

### When a mission stops: escalation

If Autopilot cannot finish safely — a budget is spent, a task stops making
progress, a CLI keeps failing, or something unexpected touched the repository —
it **escalates**: it saves its state, prints the reason and
`STOP — human intervention required`, and the report shows `ESCALATED`. Nothing
is reverted. Read the reason (the last lines of the run, or the WATCH-REPORT),
fix the cause, then:

- `ap run` (no request) resumes the same mission where it stopped;
- `ap reset` first, if the stop was a spent budget, gives it fresh attempts;
- `ap cancel` ends the mission if you want to give up on it.

The messages name the exact command when one is needed, for example
`Resume: ap reset --scope <key> then ap run`.

### Resuming and starting over

- `ap run` with **no request** resumes the open mission from its last checkpoint
  and re-runs only unfinished work. The same happens with the **same** request.
- `ap run "<a different request>"` while a mission is open **abandons** that
  mission and starts a new one. It does not ask (a question would break
  unattended runs); it prints a clear takeover block instead: which mission is
  abandoned, at which step, what survives (the mission folder, your files, your
  Git tree — nothing is reverted) and which spent failure counters are cleared
  for the new mission. Use `ap cancel` to end a mission without starting another.
- `ap run --detach` with no request after the last mission finished or was cancelled does not start
  anything: it says there is no open task and asks for a request or `--mission <name>`.

### Smarter retries

- **Escalation model.** The planner and implementer can have a stronger
  `escalation_model`. If a reviewer reports the same finding as *not fixed*
  `retries.escalate_after_not_fixed` times in a row (default 3), the next fix
  round runs on the escalation model, once per scope, then the role returns to
  its normal model.
- **Last attempts on the escalation model.** When a phase has 2 attempts left
  in its implementation or verification budget (`retries.implementation` /
  `retries.verification`, default 5), the implementer switches to its
  `escalation_model` and stays on it until the phase passes or the budget runs
  out. The counter is not reset. This catches fixes that keep closing one
  finding and opening another, which never trip the "not fixed 3 times" rule.
- **Escalation model unavailable.** If the escalation model's adapter fails on
  infrastructure or adapter errors (e.g. CLI down or service outage), the
  mission does not stop; that fix round falls back to the role's normal model
  (or its active fallbacks) with a logged switch (`escalation model unavailable → back to <model>`)
  displayed in the WATCH-REPORT NOTE column.
- **No-progress stop.** A continuation session that changes no project file is
  "no progress". After `retries.no_progress_sessions` of them in a row
  (default 2) the task stops early instead of using up all its sessions. If the
  implementer has an `escalation_model`, the task first gets one more session
  on it (once per fix round: a new review round may escalate again; a restart
  inside the same round does not); if that session also changes nothing, the
  task stops. The next task is back on the normal model. `ap reset` also clears
  a used escalation. The next session's brief quotes the code lines the
  hand-off note points at, so it can edit right away.
- **Network tests the task asks for.** The test gate runs offline. When a task
  itself asks for a network or env-gated test (for example behind
  `RUN_INTEGRATION=1`, against a dev database or a real auth provider), the
  code reviewer and verifier review that test's code without running it and do
  not fail it for needing the network; the command to run it goes to
  `MANUAL-CHECKS.md` for you. Network use the task did not ask for is still a
  finding.
- **Quota wait.** When every model a role can use (its primary and its fallbacks) is
  rate-limited, Autopilot no longer escalates at once: it waits for the earliest reset
  time any of them reports (or, when none is given, probes again after 5, 15 and 30 minutes)
  and then continues with that model; WATCH-REPORT shows `WAITING FOR QUOTA RESET`. By default
  it waits as long as needed; `advanced.max_quota_wait_minutes` (default `0` = no limit) makes it escalate
  immediately when the earliest reset is further away than that. A run that hit a turn/token cap
  or a wrap-up turn is never treated as a rate limit.
- **Claude account refusals.** When Claude Code answers with an account-level refusal (an HTTP 403
  saying the organization or account may not use the model), retrying cannot help, so Autopilot does
  not retry. If the refused model was an `escalation_model`, that fix round continues on the role's normal
  model; otherwise it moves to a fallback on a different CLI (a fallback on the same account is
  skipped). With none left, the mission stops and asks you to check your subscription or billing.
- **Network outage.** A run that fails because the provider cannot be reached
  (DNS failure, connection refused/reset, "Can't reach the API server", ...)
  uses no retry budget and does not switch models: the same role re-runs after
  a 30 s / 60 s / 2 min / 5 min backoff, up to `advanced.network_wait_minutes`
  (default 60), then escalates with "network unavailable for <n> min". When the internet
  itself is down (not just the provider), Autopilot keeps waiting with cheap checks, without
  switching models or spending any budget, up to `advanced.network_down_max_hours` (default 12).
- **Rate-limit reset & provider errors.** A `RATE_LIMITED` run whose provider reports a reset time
  within `advanced.rate_limit_wait_max_minutes` (default 60) waits for the reset
  and re-runs the same session instead of escalating. An Antigravity (`agy`)
  provider error (`NOT_FOUND`/404 or 5xx/`UNAVAILABLE`/`INTERNAL`/`DEADLINE_EXCEEDED`
  with no file changes) waits 30 s and retries the same model once, then falls
  back to the role's configured fallbacks; if all options are exhausted, the
  mission escalates as `provider_error_escalation` naming the provider status,
  code, adapter, model and role.
- **Capped runs.** A writing role that hits its turn or token cap counts as one retryable
  implementation failure and continues from its hand-off note, not as an internal error. A retried plan
  reviewer that hits a cap, comes back incomplete or is interrupted is continued the same way instead of
  stopping the planning stage. When a planning budget runs out, the stop reason shown is the
  planning failure itself, not an older infrastructure error that had already recovered.
- **Logged-out CLI.** A CLI that is logged out (claude, opencode, agy, codex)
  stops the mission as `AUTH_REQUIRED` with the fix in the message, for example
  "agy is logged out — run `agy` and log in" or "run `codex login`". An
  `AUTH_REQUIRED` fallback re-probes the primary model at the next role start
  (`ap reset --scope fallback:<role>` queues while a run is live).
- **Repeated / widening findings & checkpoint.** Exhausted review/verifier
  `FAIL` (and blocking red-gate stops) leaves the phase checkpoint at the
  implementer before escalating, so resuming after `ap reset` re-enters at
  implementation. A finding reported `not_fixed` for
  `retries.escalate_after_not_fixed + 2` consecutive rounds, or a verifier
  finding repeated at the same file and nearby lines (or task) for
  `retries.verifier_widening_rounds` (default 3) consecutive rounds, stops the
  mission for the operator (`ap note` / `ap finding drop`). Identical
  infrastructure retries with an unchanged hand-off stop after 3.
- **Hung sessions & stuck searches.** Autopilot writes a mission-scoped
  `.autopilot/.ignore` so agent searches skip `.autopilot/`. On Linux, if a
  silent run has a long-running `rg`/`grep`/`find` child process (10 minutes by
  default; `AUTOPILOT_SEARCH_SILENCE_MS` / `AUTOPILOT_SEARCH_CHILD_MS`), only
  that search child is killed so the session can continue. A session that prints
  nothing, runs nothing and writes nothing for `time_limits.silent_run_minutes`
  (default 10) is stopped as `IDLE_HANG`; a provider rate-limit storm is caught
  as `RATE_LIMITED`. Both count as retryable infrastructure failures, not as
  the agent's fault.

## What runs where: support status

**Fully supported and tested in this version** — standalone and SpecKit
projects; the Claude Code, opencode, Codex and Antigravity CLIs as roles; Linux,
WSL2 and Native Windows.

**Not yet reviewed in this version — coming in a future version:**

- **GSD** projects. The GSD adapter is in the code (phase PLANs, waves,
  planning-review stages), but it has not been reviewed and tested end to end
  for this release. Its documentation and support will be completed in a future
  version; use standalone or SpecKit for now.
- **Cursor** (`cursor-agent`). It is accepted as a role CLI and appears in the
  setup list, but it has not been reviewed or tested yet. Full support and
  documentation are planned for a future version.

| | Role CLI (runs planner/implementer/reviewers) | `/ap.*` slash commands | Model list in `ap config` |
| --- | --- | --- | --- |
| Claude Code (`claude`) | Yes | Yes — `.claude/commands/ap.<cmd>.md` | Documented aliases (no live list command) |
| opencode (`opencode`) | Yes, incl. free `*-free` models | Yes — `.opencode/command/ap.<cmd>.md` | Live (`opencode models`) |
| Codex (`codex`) | Yes | No (see below) | Live (app-server `model/list`) |
| Antigravity (`agy`) | Yes | Yes, in the `agy` CLI — `.agents/skills/ap.<cmd>/SKILL.md` | Manual entry |
| Cursor (`cursor-agent`) | Not yet reviewed — future version | No (see below) | Not yet reviewed |

| Framework | Status |
| --- | --- |
| Standalone (no framework) | Supported — the default; plans live in the mission folder |
| SpecKit | Supported |
| GSD | Not yet reviewed — future version (needs Strong mode) |

| Platform | Mode | Read-only reviewers |
| --- | --- | --- |
| Linux | `linux-strong` | OS-enforced with bubblewrap |
| WSL2 (Windows) | `wsl2-strong` (recommended on Windows) | OS-enforced with bubblewrap |
| Native Windows | `windows-compatibility` | Disposable-copy isolation (not OS-enforced) |
| macOS | not tested — [help wanted (#1)](https://github.com/mmetwally-dev/project-autopilot/issues/1) | — |

## Commands

Every command takes `--repo <path>`; the default is the current folder.

| Command | What it does |
| --- | --- |
| `ap setup` | First-time setup wizard for this project (roles, models, gate, runtime mode); also installs the slash commands |
| `ap run ["<request>"]` | Run a mission from start to finish; with no request, resume the open one |
| `ap run --stage <planning\|implement\|review\|verify>` | Run one stage only, then stop |
| `ap run --detach ["<request>"]` | Run in the background (Linux/WSL2) |
| `ap run --accept-baseline` | After a red baseline check: continue with the old failures recorded as known (see [Baseline check](#0-baseline-check-before-the-mission-starts)) |
| `ap stop [--yes] [--dry-run]` | Stop the running mission but keep it; `ap run` continues it |
| `ap cancel ["<reason>"] [--yes] [--dry-run]` | End the mission for good (stops a live run first) |
| `ap reset [--scope <key>]` | Give spent retry counters a fresh start |
| `ap rebase [--note "<why>"] [--yes]` | Accept your own edits made while a mission was paused |
| `ap note "<decision>" [--yes]` / `ap note --clear` | Give the mission a binding decision (planner and reviewers included); works while it runs |
| `ap finding list` / `ap finding drop <n> [--note "<why>"] [--yes]` | List the current review findings / drop one you disagree with |
| `ap config [--role <role>]` | Change roles, models, the test command and other options interactively |
| `ap config show [--path <key.path>] [--explain]` | Print the effective settings, each marked `[default]` or `[from config.json]`; `--explain` adds a one-line explanation under each setting |
| `ap config fill [--dry-run]` | Add every missing setting at its default (after an upgrade) |
| `ap commands` | Re-install the `/ap.*` slash-command files |
| `ap plan-review <plan-file>` | Review a plan file, outside any mission |
| `ap code-review <target>` | Review a commit, range, diff file or folder, outside any mission |
| `ap verify-file <criteria-file> [--cmd "<tests>"]` | Check the code against a list of requirements, outside any mission |
| `ap uninstall [--dry-run] [--yes] [--keep-missions]` | Remove Autopilot from this project only |
| `ap adapter certify <adapter>` / `ap adapter status <adapter>` | Compatibility no-ops; adapter certification is no longer required |
| `ap help` | Print the command list |

**Exit codes:** `0` success, a dry-run preview, or nothing to do; `1` a refusal or
failure (prompt answered `N`, `--yes` missing without a terminal, kill failed,
several live runs, reset with nothing to clear); `2` usage errors such as
`Unknown command`; `127` a launcher found no Node.js 18+.

**Confirmations.** `stop`, `cancel`, `rebase`, `finding drop` and `uninstall`
print exactly what they will do and ask `y/N`. `--dry-run` shows the plan and
changes nothing; `--yes` skips the question and is required when there is no
terminal (a script never changes state silently). `run` and `reset` never ask.

**Windows + WSL2.** With a saved `wsl2-strong` mode, `run`, `stop` and `cancel`
typed on Windows hand over to WSL, so they act where the mission really runs.

**From a batch file,** call any `.cmd` shim as `call ap ...`, otherwise CMD does
not return to your script.

`ap status` and `ap watch` are not commands; the WATCH-REPORT is the status view.

## Slash commands in your agent

`ap setup` (or `ap commands`) installs one set of `/ap.*` commands, with the
same SpecKit-style dot names in every supported agent, for the agents it finds
on your PATH. Open a new session in that agent afterwards. Type them in the
agent's **chat**; each one runs the matching terminal command, and anything you
type after the command is passed on as its arguments.

| Slash command | Does | Same as |
| --- | --- | --- |
| `/ap.run` | The whole job: plan, code, review, test until done. All phases, with fix rounds | `ap run` |
| `/ap.plan` | Step 1 only: write a reviewed spec, plan + task list, then stop (includes the plan review) | `ap run --stage planning` |
| `/ap.implement` | Step 2 only: code the current phase, then stop (no review) | `ap run --stage implement` |
| `/ap.review` | Step 3 only: review the code just written, then stop | `ap run --stage review` |
| `/ap.verify` | Step 4 only: test the code just reviewed and tick its tasks done | `ap run --stage verify` |
| `/ap.plan-review` | Review a plan file you give (outside any mission) | `ap plan-review <plan-file>` |
| `/ap.code-review` | Review a commit, range, diff or folder (outside any mission) | `ap code-review <target>` |
| `/ap.verify-file` | Check the code against your requirements list (outside any mission) | `ap verify-file <criteria-file> [--cmd "..."]` |
| `/ap.stop` | Pause the running mission (continue later with `/ap.run`) — user-only | `ap stop --yes` |
| `/ap.cancel` | End the current mission for good — user-only | `ap cancel --yes` |

- `/ap.plan` and `/ap.run` can start a new mission from a request or resume the
  open one. `/ap.implement`, `/ap.review` and `/ap.verify` need an already-planned
  mission, act on its current phase only, and work with standalone missions only.
- **User-only:** `/ap.stop` and `/ap.cancel` can only be typed by you, never
  started by the model (Claude Code: `disable-model-invocation: true`; opencode
  commands are user-typed by design). Typing them is the confirmation, so they
  pass `--yes`. `ap stop` stops only the mission's own process, never your chat session.
- `reset`, `rebase`, `uninstall`, `setup` and `config` are terminal-only.

Where the files go: Claude Code `.claude/commands/ap.<cmd>.md`, opencode
`.opencode/command/ap.<cmd>.md`, Antigravity `.agents/skills/ap.<cmd>/SKILL.md`.
Generated files carry a marker; your own files are never touched, and older
generated names (`.claude/commands/ap/*.md`, `.opencode/command/ap-*.md`) are
cleaned up by `ap setup`, `ap commands` and `ap uninstall`.

**Agents without slash commands:**

- **Codex** — no verifiable custom-prompt loader in codex 0.150.1 (no
  `~/.codex/prompts` support found in the binary). Codex still works as a role
  CLI; use the terminal commands.
- **Cursor** — the `.cursor/commands` format is not verifiable offline (no Cursor
  CLI installed when this was built). Planned for a future version together with
  Cursor role support.

**Antigravity notes.** `/ap.*` commands are verified in the `agy` CLI (1.3.4+).
The Antigravity IDE (2.5.x) shows no slash commands at all when the workspace
is in WSL, so IDE-over-WSL is not supported yet. `/ap.stop` and `/ap.cancel` are
not generated for Antigravity, because its skills can be started by the model
with no way to turn that off; use `ap stop --yes` / `ap cancel --yes` in a terminal.
Headless `agy` runs use `--mode accept-edits` for writing roles and
`--mode plan` for read-only roles, never `--dangerously-skip-permissions`; a
write run that needs a command permission fails clearly with `PERMISSION_DENIED`.
Read-only AGY runs (`plan_reviewer`, `code_reviewer`, `verifier`) receive a
temporary per-run `--settings` file allowing `command(*)` and `/workspace/scratch/`
writes while `bubblewrap` enforces repository read-only containment; the user's
global AGY permissions are unchanged. Inside the sandbox, `agy` can use your existing
sign-in (its OAuth token and settings file are made available read-only), so read-only roles no longer
fail with `AUTH_REQUIRED`; `agy`'s own inner sandbox is not nested inside Autopilot's, so the
verifier's `ap-browser-check` can reach the browser broker. An `agy` run that returns zero tokens and
no output counts as a rate limit or provider error (never as completed). A first implementer session that
says it edited files while the working tree is unchanged is rejected and retried, and an `agy` run that
hits a turn or token cap is resumed for the one-turn wrap-up note like other CLIs. Using an
Antigravity `claude-*` model for the `implementer` (primary or fallback) is refused at config time,
because those runs report success without applying edits; use a Gemini model there, or another CLI.

## Adhoc reviews (plan-review, code-review, verify-file)

One-shot reviews that run **outside any mission**: they change no mission
state and never commit. They use the same role configuration as missions.

```bash
ap plan-review docs/PLAN.md                     # role plan_reviewer
ap code-review HEAD~3..HEAD                     # a range
ap code-review --commit 1a2b3c4                 # one commit
ap code-review --diff-file my-change.diff       # a diff file
ap code-review src/payments                     # a folder
ap verify-file requirements.md --cmd "npm test" # role verifier, with test evidence
```

- `ap code-review` takes `<range> | <commit> | <diff-file> | <path>`, or the
  explicit `--range <a..b>`, `--commit <sha>`, `--diff-file <file>`.
- `ap verify-file` reads a criteria file (one requirement per line or bullet).
  With `--cmd`, Autopilot runs that command first, outside the reviewer's
  sandbox and never in a way that can write to your repository, and gives its
  output to the verifier as evidence.

**Refusals** (exit 2, nothing runs): missing or unreadable input, `verify-file`
with no checkable criteria, `code-review` with an invalid range/commit or a diff
it cannot resolve, and `--cmd` on anything but `verify-file`. Agent/runtime
failures exit 1.

**Output** goes to `.autopilot/adhoc/<timestamp>-<role>/summary.md` (verdict,
findings and the `--cmd` evidence), plus `cmd-evidence.txt` when `--cmd` was used.
The agent run's own files are in a `NN-<role>-<id8>/` subfolder named in the summary.

## Mission control: stop, cancel, reset, rebase, note, finding

Six operator-only commands act on the **active** mission. Every one records
what it did in `state.json` and in the WATCH-REPORT, so the history stays readable.

| You want to… | Use |
| --- | --- |
| pause now and continue later | `ap stop` |
| give up on this mission | `ap cancel` |
| retry after a budget ran out | `ap reset`, then `ap run` |
| keep your own edits made during a pause | `ap rebase --note "<why>"`, then `ap run` |
| settle a design question for the planner and reviewers | `ap note "<decision>"` |
| reject a review finding you disagree with | `ap finding list`, `ap finding drop <n>` |

```bash
ap stop --dry-run                          # show the live process; kill nothing
ap stop --yes                              # stop now, keep the mission
ap cancel "superseded by a new request"    # shows the plan, asks y/N
ap cancel --dry-run
ap reset                                   # clear every spent counter
ap reset --scope infrastructureRetryBudget:mission
ap reset --scope standalone:P2:T1:7d1f10325a73   # one task's session allowance (bare task id)
ap rebase --note "fixed the import path by hand" --yes
ap finding list
ap finding drop 4 --note "operator code, not phase work" --yes
```

### `ap stop` — pause, keep the mission

Stops the live run and keeps everything: state, checkpoints, counters. It sends
SIGTERM, waits 10 seconds so the run can save its state, and only then SIGKILL
(`taskkill /T`, then `/T /F` on Windows). The runs it stopped are marked
`INTERRUPTED`. `ap run` with no request resumes. With nothing running it says
`No mission is running.` (or names the idle mission and points at `ap cancel`)
and changes nothing.

### `ap cancel [reason]` — end the mission

Prints the plan first — the mission, its phase/step, the fields it will clear,
what it keeps — then asks `y/N`. If a run is alive, the same single prompt covers
stopping it, and the process is confirmed dead before any state is cleared (a
failed kill leaves the mission untouched). Answering `N` prints
`aborted — nothing was changed.` and exits 1.

After `y`: the mission's phase/step become `cancelled`, its mission-scoped state
is cleared (checkpoints, current phase/task, feedback, last failure and the like),
and the reason is saved in `lastCancelled`. It does **not** revert any file or
Git change and does **not** delete the mission folder, which stays as the record.
Failure counters are left alone and cleared when the next mission starts.
The next `ap run "<request>"` starts a new mission.

### `ap reset [--scope <key>]` — fresh attempts

When a retry budget runs out, the mission escalates. `ap reset` gives it one
more chance without starting over:

- **No `--scope`:** clears every spent counter — all failure budgets, all task
  session allowances and their dead-ends, and the plan revision counter. Review
  feedback, the stage position and hand-off notes are kept.
- **`--scope <key>`:** clears one thing only:
  - a failure budget, e.g. `infrastructureRetryBudget:mission`;
  - a task's session allowance — the full key, the scope
    (`task:standalone:phase-1:<taskId>`) or just the task id. It keeps the task's
    hand-off note, which is the useful context for the next session. After a
    "did not converge" stop, a bare `ap reset` targets that task automatically;
  - `standalone-plan-revision`, the plan review round counter;
  - `speckit-stage:<stage>`, one SpecKit gate's revision counter (spec, plan or tasks);
  - `fallback:<role>`, to drop a role's sticky fallback model and go back to its primary.

While a mission is **stopped**, the reset applies at once. While a mission is
**running**, it is queued (`.autopilot/reset-request.json`) and the running
mission applies it at its next failure decision, so it continues instead of
escalating — no stop or restart. A reset buys more attempts; it does not fix the
cause, so a revoked login, a denied path or a real test failure will come back.
With nothing to clear it exits 1 and lists the kinds of target it accepts.

### `ap rebase [--note "<why>"] [--yes]` — accept your own edits

Autopilot fingerprints the files of the current phase. If you edit or commit
something while the mission is paused, the next `ap run` stops with a
checkpoint drift (`PHASE_CHECKPOINT_DRIFT`) instead of mixing your change into
the agents' work unnoticed. `ap rebase` accepts your change: it re-points the
checkpoint at the current files, moves the phase's baseline onto `HEAD` (so your
commits stop showing up as phase work), and records your edit. The `--note` text
is shown to the next implementer and reviewer as
`Operator note: … (from ap rebase)`. The stage position does not change. It
refuses while a run is live; with no drift it still re-bases the baseline, or
prints `nothing to rebase`.

### `ap note "<decision>"` — decide for the planner and reviewers

Use it when a spec or plan review keeps circling on a design you have already
decided against. The decision is added to every later planner, reviewer,
implementer and verifier brief as `Operator decisions (binding — …)`, with the
date, and is listed in the WATCH-REPORT. Reviewers judge the work against it,
never against the alternatives it rules out. It works while a run is live (it is
queued and applied at the run's next brief). `ap note --clear` removes all
decisions; `ap cancel` or a new mission drops them too. Confirms `y/N` unless
`--yes`.

### `ap finding list` / `ap finding drop <n>` — reject a finding

`ap finding list` numbers the open review findings of the current phase.
`ap finding drop <n>` removes finding *n* from the saved feedback and the
review history, so the next fix round no longer asks the implementer to change
it. The dropped finding, your note and the time are recorded. `--scope <key>`
targets another feedback scope. Refuses while a run is live.

## Watching a mission: the WATCH-REPORT

`.autopilot/missions/<mission>/WATCH-REPORT.md` is the live status page. It
opens with the pipeline state:

```text
=== PIPELINE STATE ===
Mission: 097-implement-backlog-item
Status:  COMPLETED
Stage:   done
Budgets: implementation=0/4 (2 in earlier phases)  verification=0/4  adapter=0/3  infrastructure=0/3
Total:   9.27M · elapsed 04:57:30 wall (planning 1.32M · phase 1 2.17M · …)
```

**Status** is one of `RUNNING`, `STOPPED`, `INTERRUPTED` (with the systemd unit
`Result`, e.g. `oom-kill`, when the orchestrator owner died), `ESCALATED`, `COMPLETED`,
`COMPLETED WITH ACCEPTED BASELINE FAILURES`, `CANCELLED`.
Then one section per stage (the baseline check, planning, each phase with its
attempts, final review), and one row per agent run. The
`=== BASELINE CHECK STAGE ===` shows one live row per command (kind
`gate`/`final`/`extra`/`auto`, status including `REUSED` / `TARGETED` /
`RE-RUN` on `baseline_red` resume, live elapsed duration, test or error counts),
and `=== CURRENT RUN ===` shows a `BASELINE` block (`check N of M`, command,
pid, elapsed, test-file progress) while running, then
`✓ PASSED`, `✗ FAILED` with the failing list and the two choices, `⚠ INTERRUPTED`,
or `– SKIPPED` with the reason. Planning rows and round headers label
standalone `spec/codemap` and `plan/tasks` runs and show `N repeated` when
plan-review findings repeat. Out-of-order `TASKS.md` phases are labelled by
both heading number and run position (e.g. `Phase 9 (6/9)`). Phase and attempt
headers show wall-clock time split by stage (`agents · precheck · gate`),
review rows and findings lists count carried-over `not_fixed` findings
(`N findings (X new + Y not fixed)`), and carried-forward tasks are named by
file ownership. The **Retries** line counts the current phase's
implementation and verification attempts (SpecKit phases included), and
`(reset by operator)` appears only for a reset made during the current phase.
Gate rows say `RELATED GATE (N files) — full confirmation pending`, then
`FULL CONFIRMATION PASS` / `FAIL`, when related retry gates are on; a full gate says why it ran
(`FULL (<reason>)`), and a related gate shows where its starting point came from and, when it uses the
tests-green checkpoint, `since green checkpoint`. A gate that passed through a flaky re-run or because
only known old failures remained shows `PASS` with the reason in NOTE, a gate reused on resume is marked
`REUSED`, and the quick re-check between implementer batches appears as `RECHECK (orchestrator)`. When a
Vitest gate fails, the report gives a short summary with a link to the saved JSON report. `=== CURRENT RUN ===`
names the kind of the running gate (full, related, confirmation, reused) and its reason, shows a running
pre-check and the running command of the final gate, and keeps the phase and attempt marked `IN PROGRESS` while a
gate runs or a full confirmation is pending. While every model of a role is rate-limited it shows
`WAITING FOR QUOTA RESET`. Long gate commands (for example a related run listing 150 files) are
shortened, the `Events:` line shows the latest 8 events plus `(+N earlier)` and also lists crashes, resumes
and config reloads, and a warning that repeats shows once with `(×N)`. The `next:` line is reset after a
failed gate returns to the implementer, so it always shows the real next step. Time spent waiting or stopped
has its own entry in the time split, so the parts add up, and `session 1 of 6` is shown only when it adds
information. Continuation sessions of a capped planning or final-review run stay under the same `Round` header,
and a final-review fix round names what triggered it and no longer shows an empty round. With
`tests.full_confirmation_cadence: "risk_or_final"`, a `Fast gate:` line lists the planned full runs and each phase
shows whether its full confirmation ran or was skipped (and why). The `Browser:` header line says whether the
browser check could run, was not required for the phase, or fell back to a manual check.

```text
ROLE                       MODEL                     TASK         STATUS     DURATION  PRICE   CONTEXT  TURNS  NOTE
07-implementer-eac2b56a    deepseek-v4.1-flash-free  T1.1         COMPLETED  00:01:04  92.1K   31.2K    15     session 1 of 6
14-code_reviewer-f0061b9e  opus-5.5                  T1.1 > T1.7  DENIED     00:01:53  182.2K  66.4K    15     phase review · 3 findings
GATE (orchestrator)        -                         T1.1 > T1.7  PASS       00:27:07  -       -        -      full test suite
```

- **TASK** — fixed at 18 characters (longer values are truncated, with the full
  text shown in **NOTE**). Review and verify rows show the task range (such as
  `T1.1 > T1.7`) without a role suffix.
- **STATUS** — `COMPLETED` (a writing role finished), `APPROVED`/`DENIED` (a
  reviewer's verdict), `PASS`/`FAIL` (the gate), `INTERRUPTED` (stopped by `ap stop`,
  or a gate that never got a result because a later gate started, the mission
  ended or its process died).
- **PRICE** — tokens used; it starts with `~` while the run is still going.
  **CONTEXT** — the largest context the session reached. **TURNS** — model turns.
  `-` means the CLI reports no usage.
- **NOTE** — the session number, the number of findings, per-command gate
  results (`PASS`/`FAIL`/`NOT RUN`, `final gate`, docs-only skips), and warnings such as
  `⚠ high usage` (over the role's cap). A run on the escalation model says why,
  e.g. `escalated: <model> → sonnet (verification budget 2/4, last 2 fix rounds)`.

The same folder has `orchestrator.log` (the full log), `gates/` (each gate's
output), `handoff/` (hand-off notes), `phase-briefs/` and `runs/` (each agent
run's brief, output and result).

## Roles, models and fallbacks

| Role | Writes to the repo? | Job |
| --- | --- | --- |
| `planner` | Yes (the plan files) | Writes `SPEC.md` + `CODEMAP.md`, then `PLAN.md` and `TASKS.md`; revises them after review |
| `plan_reviewer` | No — read-only | Approves or denies the plan with findings |
| `implementer` | Yes | Codes one task per session; fixes findings |
| `code_reviewer` | No — read-only | Reviews each phase, and the whole change in the final review |
| `verifier` | No — read-only | Checks each task's acceptance line with the gate results; ticks tasks done |

Each role has a `cli`, `model`, `reasoning` (effort), `variant`, and optional
`fallbacks`; the planner and implementer can also have an `escalation_model`.
Set them with `ap setup`, or later with `ap config` (all roles, or one with
`ap config --role implementer`).

**Keep the reviewers independent.** Never use the same model for
`code_reviewer` as for `implementer`, or for `plan_reviewer` as for `planner` —
not as primary and not as fallback. A model reviewing its own work misses its
own mistakes. `ap setup` and `ap config` warn about it.

**Fallbacks.** Each role can list fallback models, tried in order when
the current model is rate-limited or out of quota (or after the 30 s retry on
an Antigravity provider error) — never for other failures.
The chosen fallback stays in use (sticky) until the provider's reported reset
time (e.g. `"Resets in …"`, `"try again at …"`, or an ISO timestamp), or else
`advanced.fallback_retry_primary_minutes` (default 60). A model that one
role found rate-limited is skipped by the other roles for the same window.
`ap reset --scope fallback:<role>` returns a role to its primary at once.
When the primary and every fallback are rate-limited at once, Autopilot waits for the earliest reset
instead of stopping (see "Quota wait" under Smarter retries).

**Free models (opencode `*-free`).** When a free model has used up its
configured fallbacks on a rate limit, Autopilot tries the other free models it
discovers — never paid ones (turn this off with
`roles.free_models.auto_fallback: false`). Roles on a free model get at least
`roles.free_models.max_turns` turns (default 45), because free models often need
more turns; token caps and paid models are unchanged.

**How `ap config` finds models.** It asks the installed CLI first: opencode
`opencode models`, Codex its app-server `model/list`. These are your real,
live lists. When a CLI has no machine-readable list, Autopilot does not invent
one: it offers a dated, sourced list of documented options where one ships (for
Claude Code, its published aliases such as `opus`, `sonnet`, `haiku`, `fable`,
`opusplan`; see [anthropics/claude-code#12612](https://github.com/anthropics/claude-code/issues/12612)),
marked as **non-live**, and always lets you type a model name or leave it blank
for the CLI default. Effort levels come from the same sources (Codex has a
documented fallback list). Before saving, each role is checked: a live model must
be in the live list and unsupported flags are refused. Codex lists are read page by page and include
hidden models; a Codex model missing from the list is probed once, and a model that answers is
accepted with a warning that your Codex CLI looks outdated (an inconclusive probe keeps the choice
unverified). A Claude model name the Claude CLI does not recognize is refused when you save it and at
mission start (aliases and documented ids pass; a full id such as `claude-sonnet-5-5` gets one tiny live
check, and a display name like "Opus 5.5" is refused with a suggested id), and a run that still hits an
unrecognized model stops at once instead of retrying. `node scripts/doctor.mjs`
flags a documented list older than 180 days.

**What really ran.** For every run Autopilot records the exact CLI command and
checks before launch that the configured model, effort and variant are really in
it. Each run writes a result file (`autopilot-relay.result.v3`) with the
requested model, the final arguments, the exit, the session id, the touched files
and the policy status. Autopilot does not claim the provider used the model
unless the provider reports it. No separate API key is needed; Autopilot uses
each CLI's own sign-in.

## Limits: caps, retries and timeouts

Every limit is a setting; see the [Configuration reference](docs/configuration.md)
for all of them with their defaults.

- **Caps (per session):** `caps.<role>.max_turns`, `max_tokens` and
  `wrap_up_at_tokens`. When a role hits its turn cap or `wrap_up_at_tokens`, the
  session is stopped and the same CLI session is resumed for one short turn
  that only writes the hand-off note (skipped if the note is already fresh; if
  the session cannot be resumed or the turn fails, Autopilot writes a fallback
  note itself). `extra_sessions` then decides whether a fresh session
  continues from that note. `caps.mission_token_backstop` (default 6M tokens)
  stops a runaway mission. `caps.task_size_target_turns` (default 30) tells the
  planner how big one task may be.
- **Retries:** plan revisions (10), spec revisions (5), implementation failures (5), precheck failures (3), verification
  failures (5), final-review fix rounds (5), CLI errors (3), infrastructure
  failures (3), no-progress sessions (2).
- **Timeouts:** `time_limits.role_timeout_minutes` (60 per session, 180 for the
  verifier, which waits for the full test suite), `time_limits.call_backstop_minutes`
  (200, a hard stop for one call; the old name `mission_timeout_minutes` is still
  read and renamed by `ap config fill`), `silent_run_minutes` (10),
  `no_first_output_minutes` (3), `read_only_max_silence_minutes` (15) and
  `retry_wait_seconds` (60). Per-phase review and verifier sessions are sized
  from earlier measured runs, but the final (whole-mission) review always gets
  `call_backstop_minutes` (not measured from per-phase reviews) unless a
  `code_reviewer` entry is set in `role_timeout_minutes`.

## Safety model

Autopilot never commits or pushes, and the read-only reviewers cannot change
your repository: on Linux and WSL2 bubblewrap mounts it read-only, while Native
Windows uses a throwaway copy. Every role is snapshotted, touched files are
recorded, and a read-only violation stops the mission.

See [docs/safety.md](docs/safety.md) for the full safety model.

## Platforms and runtime modes

`runtime.mode` decides how the read-only roles are contained. `ap setup`
detects what the machine can do: on Native Windows it asks only when both WSL2
and Windows Compatibility are usable (WSL2 Strong needs node, bubblewrap and your
agent CLIs signed in inside WSL); with one usable mode it picks that mode and
says so.

| Mode | Where | Reviewers |
| --- | --- | --- |
| `linux-strong` | Native Linux | bubblewrap, OS-enforced |
| `wsl2-strong` | Windows with WSL2 (recommended) | bubblewrap inside the WSL distro (`runtime.wsl_distro`) |
| `windows-compatibility` | Native Windows, SpecKit and standalone only | disposable-copy isolation, not OS-enforced |

With `wsl2-strong`, you can type `ap` in Windows (PowerShell or CMD); `run`,
`stop` and `cancel` are handed to WSL automatically, and the mission runs there.
The planner and implementer write to the repository in every mode.

## Planning frameworks: standalone, SpecKit, GSD

`project.planning_framework` is `standalone`, `speckit`, `gsd` or `auto`
(detect). `ap setup` detects what the project uses.

**Standalone** (the default — nothing else to install). Each mission keeps its
spec and plan in `.autopilot/missions/<NNN>-<slug>/` (`SPEC.md`, `CODEMAP.md`,
`PLAN.md`, `TASKS.md`). All
features, including `--stage`, work here.

**SpecKit.** `.specify/workflows/speckit/workflow.yml` is the source of truth.
Its command steps (`specify`, `plan`, `tasks`) go to the planner, its gate
steps (`review-spec`, `review-plan`) to the plan reviewer, and implementation
is run by Autopilot's own engine, with the same code review, gate and
verification as standalone. Task files are found with
`frameworks.speckit.task_files` (default `specs/*/tasks.md` and friends).

When the spec or plan gate spends its revision budget with at most 2 open
findings and the finding count going down, the gate passes and carries those
findings to the next stage: its planner may fix them in the earlier files
(a plan round carrying spec findings may repair the spec-stage checklists they
cite, and a tasks round carrying plan findings may repair the spec-stage files
they cite) and
its reviewer fails while any carried finding is still there. The tasks gate
never carries. Otherwise the gate escalates with the open count and
`Resume: ap reset --scope speckit-stage:<stage> then ap run`. Resuming after a
planning write-boundary escalation re-enters the failed stage's command step
instead of the one-shot existing-planning review. A gate review
with no usable verdict gets one verdict-only retry before the gate stops.

**Entering a project that is already planned.** `ap run` first looks at the
existing SpecKit, GSD or Autopilot state and decides where to start:

- **missing** — no plan yet: start planning from the beginning;
- **partial** — some planning done: check it, then continue from the first
  unfinished planning step;
- **complete** — spec/plan/tasks are there: run an independent read-only check of
  the plan, then go straight to coding;
- **ambiguous** — conflicting evidence: stop and ask rather than guess.

Existing planning files are kept. Autopilot's own checkpoints take precedence
for work it started itself.

**GSD — not yet reviewed in this version, coming in a future version.** The
code contains a GSD adapter: it reads `.planning/` (PLAN frontmatter for
phase/plan/wave/dependencies), runs PLAN tasks through the same engine, can review
each planning stage (`frameworks.gsd.planning_review`), and can run independent
PLANs of one wave in separate worktrees. It requires Strong mode. It has not been
reviewed and tested end to end for this release, so it is not documented as
supported yet, and `ap setup` / `ap config` do not offer it; full documentation
will follow in a future version.

## Configuration

Settings live in `.autopilot/config.json`, in the v4 layout
(`schema_version: "4.0"`) with these sections: `project`, `roles`, `caps`,
`retries`, `time_limits`, `workflow`, `tests`, `safety`, `runtime`,
`frameworks`, `advanced`. Every setting, its default and its allowed values are
listed in the [Configuration reference](docs/configuration.md) at the end
of this page, generated from `config.schema.json`.

Editing `config.json` while a mission runs is fine: the change is picked up
before the next role run (`config reloaded:` lists what changed; an invalid
edit is skipped with a warning and the running config is kept). A run already
in progress is not affected, and gate/test command changes apply from the next
gate run.

- **`ap config`** edits the file interactively: it shows the current roles,
  then lets you change all of them or one (`ap config --role <role>`). It edits
  the existing file and never reinstalls anything.
- **`ap config show [--path <key.path>] [--explain]`** prints the effective configuration:
  your values plus the code defaults, each marked `[default]` or `[from config.json]`.
  `--explain` adds a one-line explanation under each setting.
- **`ap config fill [--dry-run]`** adds every missing setting at its default
  (useful after an upgrade or a hand edit). It moves old shipped cap defaults to
  the current ones, keeps every existing value (including `null` and empty lists),
  renames old setting names in place (for example `mission_timeout_minutes` →
  `call_backstop_minutes`, value kept), and repairs the `$schema` path so editors
  find `config.schema.json`. `--dry-run` only prints what would change. A timestamped `config.json.bak-<time>` backup is
  written before any change. It never invents a `runtime` mode you did not choose.
- **Editor help.** The `$schema` line points at the installed
  `config.schema.json`, so editors such as VS Code show descriptions,
  defaults and allowed values while you edit, and flag typos. Keys starting with
  `_` are allowed for your own comments.
- **Upgrades.** Older 2.x/3.x configs are migrated automatically on first use,
  with one timestamped backup. Removed fields (for example the old certification
  settings) are dropped; this never blocks the migration.
- **Full example:** [`config.example.json`](config.example.json) shows every setting.

Most-changed settings:

| Setting | Why you would change it |
| --- | --- |
| `roles.<role>.cli` / `.model` / `.reasoning` | Which agent and model does each job |
| `tests.gate_commands` | The test commands the gate runs, e.g. `["npm test"]` |
| `tests.app_server` | An app/dev server Autopilot starts for the gate, verifier, or both (`start_command`, `start_for`, `ready_url`, `warmup_urls`, `env_file`, `allow_hosts`, ...); off by default |
| `tests.baseline_check`, `tests.baseline_reuse_on_resume`, `tests.baseline_extra_commands`, `tests.baseline_skip` | The check before a mission starts: on/off (on by default), reuse passed checks on resume (on by default), extra project checks, tsconfigs to leave out |
| `tests.retry_gate` | `"related"` makes retry gates run only related tests, with a full confirmation before a phase closes (default `"full"`); tune it with `tests.retry_max_files`, `retry_max_reader_tests`, `retry_related_since_green`, `retry_full_selected_ratio` |
| `tests.full_confirmation_cadence` | `"risk_or_final"` runs the full suite only for risk paths, on a periodic safety net and at the end (default `"per_phase"`); see `tests.fast_gate_risk_paths`, `fast_gate_full_every_n_phases`, `fast_gate_final_fix_rounds` |
| `workflow.plan_review`, `workflow.code_review_per_phase`, `workflow.final_review` | Turn a review stage off (all on by default) |
| `workflow.mission_record_dir` | Tracked folder at the repo root where completed/cancelled missions copy small decision files + `README.md` index (default `"autopilot-missions"`; `""` or `false` turns it off) |
| `retries.*` | More or fewer attempts before a mission escalates (including `retries.precheck`) |
| `advanced.max_quota_wait_minutes`, `advanced.network_down_max_hours` | How long to wait for a model's quota reset, or for the internet to come back, before escalating |
| `time_limits.role_timeout_minutes` | Longer sessions for a slow test suite |
| `tests.require_browser`, `tests.browser` | When and how the verifier uses a browser |

## Files Autopilot creates

Everything lives in `.autopilot/` (git-ignored by setup):

```text
.autopilot/
  config.json                 your settings
  state.json                  mission state and checkpoints (do not edit by hand)
  missions/<NNN>-<slug>/      one folder per mission, kept after it ends
    SPEC.md, CODEMAP.md       the feature spec (FR-### requirements) and the code map
    PLAN.md, TASKS.md         the plan and the task list (ticked as tasks pass)
    WATCH-REPORT.md           live status
    orchestrator.log          full log
    gates/  handoff/  phase-briefs/  runs/
    logs/                     gate JSON reports; logs/verifier-db/ holds database hook logs
    checkpoints/              one phase-<N>.json per phase when the fast gate is on
  adhoc/<time>-<role>/        adhoc review results
  runs/                       shared run records
```

Outside `.autopilot/` it writes:
- `autopilot-missions/` (tracked in git; configurable via `workflow.mission_record_dir`, or `""` / `false` to turn off): on mission completion and `ap cancel`, copies small decision files into `autopilot-missions/<NNN>-<slug>/` (standalone: `SPEC.md`, `CODEMAP.md`, `PLAN.md`, `TASKS.md`, `REPORT.md`, `DECISIONS.md`; SpecKit: `REPORT.md`, `DECISIONS.md` with a link to `specs/<feature>/`) plus a newest-first `autopilot-missions/README.md` index. Secrets are redacted; `runs/`, `gates/`, logs, briefs and `handoff/` are never copied; the human commits them with the mission's other changes.
- the slash-command files and one `.autopilot/` line in `.gitignore`. **`ap uninstall`** removes exactly those:
the `.autopilot/` folder and that one `.gitignore` line (matched exactly; a
similar line of yours is kept). Your code and Git tree are untouched.
`--keep-missions` first copies `missions/` to `autopilot-missions-archive-<date>`
at the repository root. It refuses while a run is live, and on a project that is
not set up it prints `Autopilot is not set up here.` and exits 0.

## Troubleshooting and FAQ

Short answers for the common stops: STOP human intervention required,
READ_ONLY_CONTAINMENT_UNAVAILABLE, PHASE_CHECKPOINT_DRIFT, rate limits, idle
hangs and gate failures. Autopilot never commits and needs no API key.

See [docs/troubleshooting.md](docs/troubleshooting.md) for the full troubleshooting guide and FAQ.

## Known limitations

- **OS-enforced read-only containment is Linux/WSL2 only.** Native Windows uses
  disposable-copy isolation, which is not OS-enforced; GSD needs Strong mode.
- **Containment covers the filesystem, not the network.** Agents keep their
  normal network access. For network-restricted unattended runs, run the whole
  process in a container or VM.
- **The preflight is a quick check, not a security boundary.** It confirms that
  each CLI runs and that the flags exist; it proves nothing about containment.
- **GSD and Cursor** are not yet reviewed — planned for a future version.
- **Antigravity IDE over WSL** shows no slash commands; use the `agy` CLI.
- **macOS** has not been tested yet. If you use a Mac, a short test run helps a
  lot: see [Help wanted: macOS testing (#1)](https://github.com/mmetwally-dev/project-autopilot/issues/1).

## Development and tests

```bash
npm test                        # the full deterministic suite (scripts/test-all.mjs)
node scripts/doctor.mjs         # check Node, Git, CLIs, bubblewrap, network isolation
node scripts/gen-config-schema.mjs   # regenerate config.schema.json and the reference in docs/configuration.md
```

The suite covers the shell guard, planning, configuration and migration,
static safety checks, the capability schema, the failure taxonomy and more.
It includes `scripts/test-no-unguarded-shell.mjs`, a structural check that no
code runs `spawn`/`exec`/`execFile` (or `shell: true`) outside the guarded executor.

Project Autopilot is MIT licensed. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

## Configuration reference

Every setting, its default and its allowed values are generated from
config.schema.json into a per-section reference. Each group (project, roles,
caps, retries, time_limits, workflow, tests, safety, runtime, frameworks,
advanced) has its own table.

See [docs/configuration.md](docs/configuration.md) for the full configuration reference.
