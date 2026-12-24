# DSH Task Pipeline

[**English**](README.md) · [简体中文](README.zh-CN.md)

**Turn one DSH agent into an engineering team.**

> The lead agent only schedules. Background agents deliver. Nothing counts as done until a machine re-runs the tests.

[![npm](https://img.shields.io/npm/v/dsh-task-suite?color=22d3ee)](https://www.npmjs.com/package/dsh-task-suite)
[![License: MIT](https://img.shields.io/badge/license-MIT-34d399.svg)](LICENSE)
[![DSH plugin](https://img.shields.io/badge/DeepSeek%20Harness-plugin-a78bfa)](https://github.com/qiqll/dsh-task-suite)
[![awesome-dsh-plugin](https://awesome-dsh-plugin.com/badge.svg)](https://awesome-dsh-plugin.com)

[**Landing page**](https://qiqll.github.io/dsh-task-suite/) · [npm](https://www.npmjs.com/package/dsh-task-suite) · [Plugin market](https://awesome-dsh-plugin.com) · [Release 1.14.0](https://github.com/qiqll/dsh-task-suite/releases/tag/v1.14.0)

A port of Claude's `task-*` workflow to DeepSeek Harness: a Markdown task pool, a state machine, a lead session that schedules instead of coding, background workers with fresh context, machine acceptance, and a read-only live dashboard.

It is not another todo list. It solves the problem that "the AI said it is done, but nobody verified it".

**git is optional**: in a git repo, acceptance uses commits and `git worktree`; in a plain directory it automatically falls back to file snapshots, using a snapshot plus a file manifest for baseline comparison, change attribution, test-weakening audit, and rollback.

## Your agent today behaves like an assistant on call

- **Synchronous**: it does one thing, you watch one thing; the next request waits until it is idle.
- **Self-reported**: whether tests ran, whether the diff stayed in scope, whether tests were weakened — all you have is its word.
- **Black box**: what it is doing, what is stuck, how much is left — you dig through the chat log.

The bottleneck is not model capability. It is the working model: assistant mode. What is scarce is **management**, not intelligence.

## Four swaps, one hard line

| # | From | To | What it means |
|---|---|---|---|
| 01 | Assistant | **Team** | The lead agent acts as tech lead: conversation, breakdown, scheduling, acceptance. The actual work goes to subagents with independent context. |
| 02 | Conversation | **Task** | Every request gets an ID, priority, acceptance criteria, status, and dependencies. Work is delivered like engineering, not like chat history. |
| 03 | Synchronous | **Asynchronous** | You can file several requests at once; the pool drains in order. You no longer wait for one task before describing the next. |
| 04 | Black box | **Cockpit** | Tasks, agents, metrics, and the event stream on one screen: what is running, what is stuck, what needs your confirmation. |
| — | Self-report | **Evidence** | **The hard line**: "done" from a worker is not done. A machine re-runs the tests, compares against the baseline, audits test weakening, and a human confirms last. |

> "Asynchronous" describes filing and interaction: you can queue requests without waiting. Execution itself stays serial by default — one active task at a time — so two workers never corrupt the same working tree.

## How it differs from generic multi-agent setups

| Dimension | Generic multi-agent / todo list | DSH Task Pipeline |
|---|---|---|
| Unit of work | A conversation, a prompt | A task with ID, acceptance criteria, and status |
| Who does the work | The lead agent itself, or ad-hoc delegation | A worker with fresh context; the lead only schedules |
| Definition of done | The worker says so | Machine re-run + baseline diff + human confirmation |
| Interaction | Synchronous, one at a time | Requests enter a pool and drain as a pipeline |
| Visibility | Scroll the chat log | Tasks / agents / metrics / event stream |
| Storage | git, a database, or a SaaS | Markdown on disk; git optional |

**Multi-agent is a means, not a product.** Without a task contract, an acceptance gate, and visibility, multi-agent just parallelizes chaos.

## 60-second quickstart

```text
task_init
task_add items=[{title: "Rate-limit the login endpoint", module: "backend", priority: "P1", acceptance: "pytest tests/test_auth.py passes"}]
task_loop action=start max=3 hours=2
task_loop action=tick        # hand the returned worker_prompt to a subagent
# after the subagent reports: task_accept report="<report block>" → task_confirm
```

Then open **Task Pipeline** from the floating button at the bottom right (no other plugin required), and watch a task move from `pending` to `awaiting verification`.

![DSH Task Pipeline: lead agent schedules, background worker executes, machine accepts](docs/screenshots/pipeline-overview.png)

> The diagram above is illustrative. Below is the panel captured from a real session:

<img src="docs/screenshots/dashboard-running.png" width="620" alt="Task pipeline panel: T-009 running, worker, metrics and event stream">

<img src="docs/screenshots/dashboard.gif" width="640" alt="60-second demo: task pool → running → pending verification → archived">

> 60-second demo (7.6 MB): real screenshots with motion and captions — not a screen recording; every frame is real panel content.

> The panel includes the task pool, agents, metrics, and the event stream; the screenshot is from a real T-009 run with local paths cropped. The pending-verification state (acceptance criteria, how to verify, default-pass date) is captured in [`dashboard-verify.png`](docs/screenshots/dashboard-verify.png).

> Posters: [self-report vs machine acceptance](docs/promo/promo-01.png) · [one task, four gates](docs/promo/promo-02.png)

## Install

From npm (recommended). The safest path is inside the app: **Settings → Plugins** → search `dsh-task-suite` → install. It targets the profile the app is actually running, so you cannot land in the wrong profile. The CLI equivalent:

```sh
dsh plugin --profile desktop add dsh-task-suite
# desktop app: --profile desktop; Web profile: --profile web
```

> Plugin-market cards on awesome-dsh-plugin and DSH Go are generated with `dsh plugin --profile web add dsh-task-suite`. If you run the **desktop** app and copy that line literally, the tool and task pool install into the `web` profile and the desktop app will not show them. Use `--profile desktop`, or just install from **Settings → Plugins**.

Or straight from GitHub:

```sh
dsh plugin --profile desktop add qiqll/dsh-task-suite
```

> `--profile` is required: `desktop` for the desktop app, `web` for the Web build. Use whatever profile name you actually run.

Installing this plugin does **not** require `dsh-better-sidebar`. The floating **Task Pipeline** button opens an in-page panel and works standalone. If you already use [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar), the same view also appears as a right-sidebar tab and from the `+` menu.

**After the first install you must fully quit and reopen DSH.** The Web client plugin graph is composed at process start; a page refresh does not load the client half of a new plugin. Host tools and the task pool are unaffected. After that, any session works.

For local development, `link:` this directory into the profile's dependencies; disabling/enabling the plugin row hot-reloads the Host side, while client UI changes still need one full restart.

## Feedback

Something broke, or the report contract let a bad change through? Open an [issue](https://github.com/qiqll/dsh-task-suite/issues/new/choose) — the templates ask for the DSH version, the plugin version (`npm ls -g dsh-task-suite` or the profile's `package.json`) and the failing command, which is usually enough to reproduce.

- **Bugs / acceptance bypasses** → [bug report](https://github.com/qiqll/dsh-task-suite/issues/new?template=bug_report.yml)
- **Feature ideas** → [feature request](https://github.com/qiqll/dsh-task-suite/issues/new?template=feature_request.yml)
- **Questions, workflows, "here's how I use it"** → [Discussions](https://github.com/qiqll/dsh-task-suite/discussions)

The dashboard footer and `dsh-task --help` both link here, so you do not have to keep the repo tab open. Security reports: please use [private vulnerability reporting](https://github.com/qiqll/dsh-task-suite/security/advisories/new) instead of a public issue.

## Privacy

The plugin is local by default: **no telemetry is sent unless you opt in.** For install and first-run funnel counts, telemetry stays off unless **both** a collector endpoint and an explicit opt-in are configured:

```sh
export DSH_TASK_TELEMETRY=1
export DSH_TASK_TELEMETRY_URL=https://your-collector.example/ping
```

(or `telemetry: { enabled: true, endpoint: "…" }` in the plugin config). `DSH_TASK_TELEMETRY=0` / `DO_NOT_TRACK=1` force it off; CI stays silent unless forced with `DSH_TASK_TELEMETRY=1`. The payload has exactly `v`, `event`, `id` (random 128-bit install id stored at `.dsh/tasks/auto/install-id`; delete the file to reset), `pv` (plugin version), `platform`, `node` major, and `at` (UTC date). Event allowlist: `install`, `task_add`, `template_add`, `task_claim`, `task_done`, `task_confirm`, `loop_start`. It never carries task titles, prompts, file paths, session ids, or IP addresses — the collector must not log IPs either. Requests time out after 3 s and failures are ignored. A self-hosted reference collector (no dependencies, append-only JSONL, `/stats` behind a bearer token, systemd unit and Caddy/nginx configs with access logging off) lives in [`server/telemetry`](server/telemetry/README.md).

## Web dashboard

**Task Pipeline** is a read-only dashboard that gathers the task pool, the current worker, the gates, and runtime metrics in the right sidebar.

Ways to open it (from any session):

- the floating **Task Pipeline** button at the bottom right — always available; opens an in-page panel when no better-sidebar host is present, otherwise opens the right-sidebar tab;
- the **+** menu at the top of the right sidebar → **Task Pipeline** (only with `dsh-better-sidebar` installed).

It refreshes every 5 seconds and shows:

- **Loop state**: running / stopped / halted / idle;
- **Current task**: `T-xxx`, phase, worker, uptime, snapshot/baseline, gate notes, inbox count;
- **Metrics**: completion rate, first-pass rate, 7-day throughput, median cycle time (CLAIM → CONFIRM), WIP, awaiting verification;
- **Task list**: filter by status; expand for notes, dependencies, acceptance criteria;
- **Agents**: activity of the lead agent and the current subagent;
- **Recent activity**: claim / done / confirm / reject / stop from the run log.

The dashboard is self-contained: the floating button needs no other plugin and falls back to an in-page read-only panel. If [dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar) is installed, the same view also registers as a right-sidebar tab and the floating button opens that tab instead.

Data comes from a read-only endpoint the plugin registers: `GET /dsh-task-suite/state?sessionId=…&cwd=…`. It never mutates the pool.

## Plugin market

| Directory | Where | Notes |
|---|---|---|
| [awesome-dsh-plugin](https://awesome-dsh-plugin.com) | category `workflow` | cards, installs, and updates are driven by that directory and npm versions |
| [DSH Go](https://go.dshtui.com/p/dsh-task-suite) | `plugins/dsh-task-suite.json`, merged 2026-11-27 | entry pinned to the exact npm version; index rebuilt from the market repo |

The App Store–style screenshots on the detail page come from [`screenshots.json`](screenshots.json) at the repo root: five items (a 60-second GIF plus panel overview, running, pending verification, and the pipeline diagram) stored in [`docs/screenshots/`](docs/screenshots/). Changing a screenshot only needs an edit to that JSON — no new release.

## Quick start

```text
task_init                                   # creates .dsh/tasks/ (and adds it to .gitignore in a git repo)
task_add items=[{title, module, priority, deps, acceptance, note}]
task_status                                 # global view / decisions / blockers / activity
task_pick mode=manual task_id=T-001         # single step: pick and implement yourself
task_accept report="<report block>"         # machine acceptance
task_confirm task_id=T-001 conclusion="..." # archive after the requester confirms
```

Automatic loop (recommended):

```text
task_loop action=start max=10 hours=8
task_loop action=tick        # returns worker_prompt
# hand worker_prompt to the subagent tool as-is; then end the turn and wait for the completion notice
# after the worker's last message:
task_accept report="<the whole report block>"
# pass → awaiting verification; requester confirms → task_confirm; otherwise → task_reject
task_loop action=tick        # dispatch the next one
```

Stopping: `task_loop action=stop reason="..."`. Interrupting mid-flight: `interrupt_agent` first, then
`task_loop action=halt` (keeps commits, no rollback). Continue with `action=resume`
(re-dispatch the same task from its checkpoint) or `action=requeue` to put it back.

One workspace has one dispatcher. `start` records the calling session as `owner_session`; another
session gets `pending` instead of resetting the loop, and its `tick` / `stop` / `halt` calls are
rejected. After `stop`, or once the owner is past its `hours` budget, another session can `start` and
take over. If the owner session is confirmed dead (crash / closed), `start force=true` takes over
explicitly and logs `TAKEOVER`; do not use it while the other session is alive. A 1.7 session with no
owner is claimed by the next `start`, so upgrading does not lock you out.

Before dispatching, `tick` checks the git tree and reminds you about uncommitted changes: they exist
before the worker starts, so they easily get counted as the worker's changes or skew the test baseline.
Set `requireCleanTree: true` to hang the picked task as “needs decision” instead of dispatching until the
tree is clean (clean up, answer the decision, then tick again).

## Task templates

Ten ready-to-edit templates ship with the plugin. In a fresh workspace, pick one and run it in three steps:

1. `task_templates action=list` — choose a template id (e.g. `regression-test`).
2. `task_templates action=add id=regression-test` — writes it into `.dsh/tasks/backlog.md` with acceptance criteria.
3. `task_status` → `task_pick mode=manual task_id=T-001` (or `task_loop action=start`) — put a worker on it.

`action=get id=…` shows the full text plus a ready-to-paste `task_add` call; `action=add` without an `id` uses the first template (`readme-quickstart`). Once added they are ordinary tasks — adjust commands in the note to match your repo before dispatch.

## State and layout

```text
.dsh/tasks/
├── backlog.md          # requester entry point: P0–P3 tables, decisions, manual blockers, ID rules
├── dev-plan.md         # maintained by the agent: current batch, in progress, prerequisites
├── dev-progress.md     # archive of completed work (by month)
├── inbox/              # deliveries from the requester/scheduler (task_*.json), moved to .merged/ after merge
└── auto/               # runtime state, gitignored as a whole
    ├── current.json    # current task: nonce / startSha / dirty files / phase
    ├── session.json    # loop session: active / max / hours / done / noprog
    ├── run.log         # activity log
    ├── STOP            # stop marker
    └── snapshots/      # non-git mode: start snapshot + manifest (deleted after confirm)
        └── T-001-<nonce>/
            ├── manifest.json
            └── files/
```

In a git repo, `task_init` adds `.dsh/tasks/` to `.gitignore`; in a non-git directory it creates no `.gitignore`. The pool is runtime state and never enters business commits.
Each working directory has its own pool; Claude's `.claude/` pool is left untouched.

State machine:

```text
pending → in progress → awaiting verification → done
             └→ blocked / needs decision → pending
             └→ rejected → in progress
```

At most one task is "in progress" at a time; P0 can interrupt (the old task records a checkpoint).

The skills are split so the common path stays small. `skills/task-loop.md` keeps only the dispatch trunk (start / tick dispatch / acceptance loop / halt / stop); rarely used branches live in on-demand references — `skills/reference/loop-recovery.md` (checkpoint recovery, `resume` / `requeue` / re-dispatch), `skills/reference/loop-watchdog.md` (stale timeout, watchdog, verify-due), `skills/reference/loop-notify.md` (notifications, heartbeat template, `run.log` events), and `skills/reference/acceptance.md` (canonical machine-acceptance rules: `TEST_CMD`, red-green, weakening, flaky, HOLD). `skills/task-admin.md` keeps only the hot path and links to `skills/reference/admin-delivery.md` (close methods, verify-due ordering, external check, archive evidence) plus `acceptance.md`; `skills/task-worker.md` links to `acceptance.md` and `skills/reference/worker-derived.md` (derived tasks, unfixed High/Critical). A main file loads a branch only when it is hit.

## Tools

| Tool | Purpose | Key parameters |
|---|---|---|
| `task_init` | Initialize the pool + `.gitignore` | — |
| `task_add` | Add 1..N tasks; auto dedupe/ID/deps/acceptance | `items[]`, `source` |
| `task_templates` | List / inspect / add the 10 starter task templates | `action`(list/get/add), `id` |
| `task_status` | Global view and next-step suggestions | — |
| `task_list` | Filter by status/priority/keyword | `status`, `priority`, `query` |
| `task_show` | Full brief for one task; `timeline=true` adds events, test evidence + output tail, archive record | `task_id`, `timeline` |
| `task_pick` | Claim a task; auto mode returns a worker_prompt | `mode`(auto/manual), `task_id`, `interrupt` |
| `task_accept` | Machine-accept a worker report | `report`, `rollback` |
| `task_confirm` | Requester confirms → archive | `task_id`, `conclusion`, `gate` |
| `task_reject` | Requester rejects → back to pending | `task_id`, `reason` |
| `task_answer` | Answer a decision/blocker → back to pending | `task_id`, `answer` |
| `task_inbox` | Deliver a request/decision (while a worker runs) | `type`, `text`, `title`, `ref` |
| `task_merge` | Merge the inbox immediately | — |
| `task_loop` | Loop state machine | `action`, `max`, `hours`, `reason` |
| `task_verify` | Read-only re-run + baseline comparison + weakening audit | `test_cmd`, `start_sha` |
| `task_audit` | Read-only audit of commits/scope/dirty files/weakening | `start_sha`, `task_id` |

`task_loop` actions: `start` / `tick` / `stop` / `halt` / `resume` / `requeue` / `status`.

## Worker report contract

The worker's last message contains only:

```text
=== TASK-AUTO REPORT ===
NONCE: <the nonce from current.json>
RESULT: DONE | NEEDS_DECISION | BLOCKED | BASELINE_RED | FAILED | GATE_PENDING_REVIEW
TASK: T-001
START_SHA: <start SHA>
COMMITS: <sha...>
TEST_CMD: <[cd dir &&] a single test command with paths...>
TEST_RESULT: baseline x passed, y failed → after delivery z passed, w failed; pre-existing failures: ...
TEST_CHANGES: new tests only / no changes / modified (explain)
GATE: <code-reviewer H×n M×n; skipped reason; ...>
ACCEPTANCE: <against the acceptance criteria>
ASSUMPTIONS: — / ...
DECISION: — / question / options / recommendation
BLOCKER: — / ...
DERIVED:
- [P2] title | files ... | source ...
BRIEF:
1–3 plain-language sentences for the requester
=== END REPORT ===
```

`task_accept` validates the nonce, task ownership, phase, task ID in commit messages, dirty files,
test scope and the baseline failure set, whether tests were weakened, and high-risk paths. On success the task moves to
"awaiting verification" and derived tasks are recorded; on failure it routes by RESULT to decision / blocked / automatic failure counting.

With `GATE_PENDING_REVIEW`, acceptance pauses in `review_pending`: the scheduler reviews `start_sha..HEAD` and,
if it passes, calls `task_accept` again with `review="pass: ..."` (same report); otherwise the findings go back to the worker.

## Two baseline modes

`mode` defaults to `auto`: use git mode when a git HEAD exists, otherwise fall back to file mode; you can force `mode: file` or `mode: git`.

| | git mode | file mode (non-git directory) |
|---|---|---|
| Start baseline | `START_SHA` | `auto/snapshots/<T-NNN>-<nonce>/` full snapshot + `manifest.json` |
| Change attribution | task ID in commit messages | file diff (added/modified/deleted) against the snapshot |
| Baseline tests | `git worktree` at START_SHA | snapshot copied to a temp dir, replaying the starting code |
| Rollback | `git reset --keep START_SHA` + ref | restore files from the snapshot, backing up the current tree first |
| Commit requirement | every commit carries the task ID | no commits; `COMMITS: —` |
| Limits | requires a HEAD | cannot tell "who changed it"; snapshots cost disk; dependency/build dirs excluded |

Snapshots exclude `.git`, `node_modules`, `.venv`/`venv`, `__pycache__`, `dist`/`build`, `.dsh/tasks`, etc. For large projects use `snapshotIgnore`, or raise `snapshotMaxBytes` / `snapshotMaxFiles`. Snapshots are deleted on confirm/reject, and only the latest 10 are kept by default.

File mode keeps `TEST_CMD`, the weakening audit, the nonce, and the leftover-file check identical to git mode; only "commit attribution" becomes "snapshot diff attribution".

## Acceptance and anti-cheating

- **nonce**: every claim mints a one-time token; stale reports or duplicate notices are discarded.
- **Dispatch lease**: the same worker prompt (same nonce) can launch only one `subagent`; a duplicate call is rejected by the tool guard. The lease is released on acceptance, `halt`, `requeue`, reject, confirm, or answer; if the first call failed before the child started, a 60-second retry window allows one more attempt.
- **Commit attribution** (git): every commit in `git log START_SHA..HEAD` must mention the task ID; a foreign commit stops acceptance for manual handling.
- **Change attribution** (file): compare against the start snapshot and list added/modified/deleted files; a mismatch with the report's `CHANGES` raises a warning.
- **Baseline comparison**: when current tests fail, re-run the same command on the `git worktree` at START_SHA (git) or on the snapshot copy (file); only cases that also fail at baseline count as pre-existing. New failures → rejected.
- **Flaky re-runs**: after new failures are found, delivery and baseline each re-run the command `flakyProbe` times (default 2, `0` disables; the baseline re-runs inside the same worktree, no rebuild). A case that is not red on every delivery run, or that is red on any baseline run, is marked `FLAKY`: `failures` is empty and the case names go to `flaky` — it **does not count as an automatic failure and does not bump noprog**. Only cases stable on both sides stay `FAIL_NEW`. But the delivery run itself was red, so a `FLAKY` delivery enters "verify" with the `⚠ flaky tests` hold marker: it **never defaults to pass**, and needs a manual `task_confirm`. A re-run timeout → `FAIL_TIMEOUT`; a re-run that fails without parseable cases → `FAIL_UNPARSED`; neither retries indefinitely.
- **Test scope**: `TEST_CMD` must be a single command; `; | & $( > <` and
  `-k/--deselect/--ignore/--lf/--collect-only/--passWithNoTests` are rejected;
  any modified/deleted test file must be covered by the command's path arguments.
- **Weakening audit**: deleted cases, moved files, skip/xfail, commented assertions, a net decrease in assertions,
  and test-config ignores all raise warnings; when the report's `TEST_CHANGES` explains each affected file, they only raise
  the "⚠ tests changed" hold marker, otherwise the delivery fails and goes back to todo (folding into the same failure as an
  ambiguous red-green verdict instead of opening a second decision).
- **High-risk paths**: auth, payments, migrations, deployment, CI, dependency manifests, etc.; when hit, the report must include
  `GATE` and `ASSUMPTIONS`, otherwise it goes to manual review.

## Configuration

Override in `cordis.patch.yml` under `config`:

| Key | Default | Meaning |
|---|---|---|
| `stateDir` | `.dsh/tasks` | Relative to the project root |
| `testTimeoutSec` | `900` | Per-run test timeout |
| `flakyProbe` | `2` | Re-runs of the delivery / baseline command to tell a real regression from a flaky test; `0` disables (single comparison) |
| `defaultMaxTasks` | `10` | Max tasks delivered per loop |
| `defaultMaxHours` | `8` | Max hours per loop |
| `maxNoprog` | `3` | Consecutive no-progress rounds before auto-stop |
| `maxDerivedPerParent` | `3` | Derived tasks per parent |
| `maxDerivedDepth` | `2` | Derived depth limit |
| `requireCleanTree` | `false` | Pre-dispatch check: `true` hangs the picked task as “needs decision” instead of dispatching when the git tree has uncommitted changes (default only warns in the tick text) |
| `heartbeatGate` | `true` | Gate marked scheduled heartbeats in `agent/pre-step`: `NOOP` is dropped before the model, `ACT` passes, and a healthy worker gets one `WARM` inside `heartbeatWarmMin` |
| `heartbeatWarmMin` | `60` | Minutes after dispatch during which a `NOOP` heartbeat passes as `WARM` to keep the dispatcher cache hot; `0` disables |
| `idleStopMin` | `120` | Minutes of loop inactivity before `tick-check` returns `ACT` “stop”; `0` disables |
| `mode` | `auto` | `auto` / `git` / `file`; force `file` to use snapshots even in a git repo |
| `snapshotIgnore` | `[]` | Extra relative paths or `*` globs to exclude |
| `snapshotMaxBytes` | `536870912` | Snapshot size cap (512 MB) |
| `snapshotMaxFiles` | `20000` | Snapshot file-count cap |
| `snapshotKeep` | `10` | Number of recent snapshots to keep |
| `watchdog` | `true` | Stall watchdog master switch |
| `watchdogIdleMin` | `30` | Minutes without output growth before `IDLE` |
| `watchdogSpinMin` | `60` | Minutes without commits/file changes before `SPIN` |
| `watchdogNudgeGraceMin` | `40` | Extra minutes past the threshold before advising "stop" on `IDLE` |
| `watchdogAutoStopMin` | `0` | Minutes stuck before "should auto-stop" (0 = advise only) |

## Differences from the Claude version

- The state directory is `.dsh/tasks/` (DSH runtime state), not `.claude/`.
- Scheduling uses DSH's `subagent` tool; there is no built-in heartbeat/cron, so long loops can use
  `schedule_create` as a reminder. The template in `skills/reference/loop-notify.md` starts with
  `[[dsh-task-suite:heartbeat]]` plus a JSON `{"cwd": "...", "owner": "..."}` payload and is meant to
  run every 4 minutes while the loop is running. `agent/pre-step` has no agent/cwd, so the gate reads
  the task-pool path from this line. The gate runs `dsh-task --tick-check` before the model: `NOOP` is
  dropped (no model request), `ACT` passes, and a healthy worker gets one `WARM` to keep the cache hot.
  On `WARM` / `ACT` the gate rewrites the heartbeat with the verdict, so the model does not run
  `tick-check` a second time; the runtime context is retained.
  A marker without `cwd` (a 1.7 template) fails open; recreate the schedule so the gate can see the
  workspace. Without the marker the heartbeat is not gated and enters the model as before.
  `task_loop start` returns the exact `schedule_create` arguments; `stop` reminds you to
  `schedule_delete`. Each judged beat is appended to `auto/heartbeat.log`, and `task_status`
  shows the last 24h drop / warm / act / error counts.
- Timeout cleanup catches up: if the loop was stopped long enough to miss the one-day notice, a
  pending task already past its default-pass date gets a backfilled notice at the due date and is
  archived on that same check; a task that just reaches the due date still gets the normal 24h.
  `task_status` splits pending into default-pass / overdue-missing-notice / manual and prints the
  `dsh-task --pass` command; `task_loop start` runs the check before its first tick.
- Machine acceptance is a Node rewrite of the original `verify_tests.sh` / `check_test_weakening.sh`, with the same verdicts.
- Adds a read-only Web panel; `backlog.md` remains the single source of truth.

## Development

```bash
cd dsh-task-suite
node selftest.mjs       # plugin self-test
npm run test:all        # plugin + dashboard + CLI + version check
```

CI runs the same four steps on every push, pull request, and `v*` tag — see [`.github/workflows/version-check.yml`](.github/workflows/version-check.yml).

The self-test covers both modes:

- git: init/add/parse, claim, report parsing, DONE acceptance and archiving (with start-commit / definition-fingerprint / test-verdict / output-tail evidence), FAIL_NEW baseline comparison, test weakening, inbox, decisions, loop start/stop, halt/resume/requeue, pre-dispatch dirty-tree check;
- non-git: snapshot claim, snapshot diff attribution, DONE acceptance (audit evidence in file mode), FAIL_NEW baseline, test weakening, rollback on failure.
