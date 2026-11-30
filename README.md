# pi-orchestra

[![loka1 pi packages](https://img.shields.io/badge/loka1-pi%20packages-6e40c9)](https://github.com/loka1?tab=repositories&q=pi-&type=source)
[![npm](https://img.shields.io/npm/v/@loka1/pi-orchestra?label=npm&color=cb3837)](https://www.npmjs.com/package/@loka1/pi-orchestra)
[![npm downloads](https://img.shields.io/npm/dm/@loka1/pi-orchestra?label=downloads)](https://www.npmjs.com/package/@loka1/pi-orchestra)
[![release](https://img.shields.io/github/v/release/loka1/pi-orchestra?label=release)](https://github.com/loka1/pi-orchestra/releases)
[![docs](https://img.shields.io/badge/docs-loka1.github.io%2Fpi--orchestra-6e40c9)](https://loka1.github.io/pi-orchestra/)

A [pi](https://github.com/earendil-works/pi-mono) extension that **lets one pi session orchestrate other pi sessions** — runs, tasks, worker dispatches, wake-ups, questions and gates — with **no external runtime, no daemon and no socket**. Every worker is a real `pi` process with its own context window, tools and model.

**Docs:** [docs site](https://loka1.github.io/pi-orchestra/) · [wiki](https://github.com/loka1/pi-orchestra/wiki) · every section below links to its full page.

<img src="assets/preview.png" alt="pi-orchestra: the worker widget above the editor and the /orchestra browse list" width="100%">

*The always-on widget stays small; `/orchestra browse` is where you search, tail a transcript, stop or retry a worker — and now mark several at once.*

```
you (coordinator)                    worker (pi --mode rpc)
   │  orchestra action=worker_start  ─────────────►  fresh session, own context
   │                                                  │
   │  ◄────────── orchestra_ask (blocking question) ──┤
   │  orchestra_answer  ─────────────────────────────►│
   │  ◄────────── settle wake-up + report + usage ────┤
   │  orchestra_send  ──────────────────────────────► │ follow-up work
```

## Features

- **Runs, tasks, dispatches.** Group work into a run, split it into tasks with `deps`, start one worker per task. Task readiness follows its dependencies automatically.
- **Real isolated workers.** Each worker is `pi --mode rpc` in its own process: own context window, own session log, own tools, own model and thinking level.
- **Wake-ups instead of polling.** When a worker settles or asks a question, the coordinator is woken with its report and usage — you can end the turn and keep working; `orchestra_wait` blocks instead when nothing else can proceed.
- **Questions and gates.** A worker calls `orchestra_ask`; the coordinator answers with `orchestra_answer`. The question shows up as a message, and a gate is recorded in state.
- **Steering and follow-ups.** `orchestra_send` steers a running worker mid-task, hands a settled one new work, or broadcasts one decision to every live worker at once.
- **Resume and repair.** `worker_resume` reopens a worker's own session (no context lost); `worker_start retryOf=<id>` starts a fresh worker with the failed attempt and its evidence in the brief.
- **Budgets and a stall watchdog.** Cost and wall-clock ceilings per worker and per run, plus detection of a worker that stopped emitting events — distinct from the hard timeout that kills a long task.
- **Transcript search and metrics.** `action=search` greps every worker log, `/orchestra grep` does the same from the prompt, and `action=export` writes the run's cost/turn timeline as JSONL.
- **Joinable.** `/orchestra join <id>` (or `j` in the browser) opens one worker's conversation full-screen: what you asked, what it replied, thinking and tool calls, with a composer that steers a live worker or hands a settled one follow-up work. `esc` returns to the browser, `ctrl+g` to your own session.
- **Reviewable.** Every dispatch records the git commit it started from, so `D` in the browser (or `action=diff`) shows exactly what that worker changed, and `action=report` writes a markdown run report for a PR.
- **Self-correcting.** Dependency cycles are refused instead of deadlocking a run, `retries` re-dispatches a failed worker with the failure in the brief, and a coordinator restart tells orphaned processes (still alive) apart from lost ones — and can stop them.
- **Live status.** A compact, width-aware widget ordered by what needs you (questions → running → failed/timeout → ready → settled), plus `/orchestra browse`: a scrollable, searchable list of tasks, workers and runs with detail, message, stop and follow actions.
- **Durable, local, private.** One JSON state file, one JSONL log per worker, all under `.pi/orchestra/` (git-ignored by the extension itself). Nothing leaves the machine except the model calls you already make.
- **Isolated by default.** Workers start with `--no-extensions` plus this extension only: no MCP servers, no interactive permission gates, no recursion into more workers.

## Install

From npm (or from git, which tracks `main` before a version is released):

```bash
pi install npm:@loka1/pi-orchestra
# or
pi install git:github.com/loka1/pi-orchestra
```

The npm package carries the `repository`, `homepage` and `bugs` links, so its page
points back here and at the [docs site](https://loka1.github.io/pi-orchestra/).

Every release also ships a tarball asset, if you would rather pin a file:

```bash
gh release download v0.5.0 --pattern '*.tgz'
pi install ./loka1-pi-orchestra-0.5.0.tgz
```

Try it without installing:

```bash
pi -e git:github.com/loka1/pi-orchestra
```

Reload an open session with `/reload` after installing.

→ [Installation](https://loka1.github.io/pi-orchestra/Installation.html): install and upgrade.

## Quick start

Give pi one instruction:

```
Create the run goal "add input validation", then three tasks: audit the API handlers,
write the validators, and update the tests (depending on the audit). Start a worker for
each ready task, wait for them, and report per task with the evidence.
```

Or drive it tool by tool:

```text
orchestra action=run_create name="api-validation" goal="validate every endpoint"
orchestra action=task_create title="Audit handlers"
orchestra action=task_create title="Write validators" deps=["<audit task id>"]
orchestra action=worker_start taskId="<audit task id>"
orchestra action=worker_start spec="Review src/api for missing validation and report a list."
orchestra_wait timeoutMs=300000
cat .pi/orchestra/logs/<dispatch id>.jsonl      # or: /orchestra watch <id>
```

→ [Commands](https://loka1.github.io/pi-orchestra/Commands.html): every command.

## Concepts

| Concept | What it is |
|---|---|
| **Run** | A named body of work with an optional goal. State and reports are grouped per run. |
| **Task** | A unit of work inside a run. `deps` make it `ready` only after its dependencies are `done`. |
| **Dispatch** | One worker process working on a task (or on a free-form spec). |
| **Gate** | A question a worker is blocked on, answered with `orchestra_answer`. |

→ [Workers](https://loka1.github.io/pi-orchestra/Workers.html): worker lifecycle.

## Commands

Tab completes after `/orchestra`: the subcommand first, then the live argument
(dispatch, task, run or template ids, matched on id, status and title).

```text
/orchestra                     browse (interactive, TUI); status text elsewhere
/orchestra browse [query]      browser pre-filtered with `query`
/orchestra resume <id> [msg]   reopen a worker's own session (needs sessionMode: session)
/orchestra retry <id> [note]   repair a failed worker: same spec, failure prepended
/orchestra broadcast <msg>     send one message to every live worker
/orchestra grep <text>         search every worker transcript
/orchestra metrics             cost/turn table, spend timeline and delta vs the previous run
/orchestra export [json]       write the run's metrics to .pi/orchestra/exports/
/orchestra report              markdown run report written to .pi/orchestra/exports/<run>.md
/orchestra diff <id>           what that worker changed since it started (git diff)
/orchestra budget [usd]        show spend / raise the run's cost ceiling
/orchestra prune [days]        delete archived runs and orphaned logs older than N days
/orchestra archive [keep]      move finished runs to .pi/orchestra/archive/
/orchestra open <id>           detail of one task/worker/run (task + transcript)
/orchestra join <id>           joined chat with a worker (type into it; esc back)
/orchestra chat <id>           the same conversation as text (print/RPC modes)
/orchestra find <query>        text search across tasks
/orchestra status              summary of the active run (tasks + workers + usage)
/orchestra tasks               task list with readiness and dispatch ids
/orchestra workers             worker table: status, turns, tools, cost
/orchestra read <id>           compact transcript of a worker (tool calls + replies)
/orchestra watch <id>          live transcript in the widget (tail)
/orchestra unwatch             stop watching
/orchestra stop <id>           abort and stop a worker
/orchestra runs                runs, newest first (→ = active)
/orchestra use <id>            make a run the active one
/orchestra templates           run templates (/orchestra template <name> to start one)
/orchestra questions           pending questions/gates
/orchestra config              state dir, config sources, effective config
/orchestra back                leave a joined chat (inside the composer: /back, /exit)
```

→ [Commands](https://loka1.github.io/pi-orchestra/Commands.html): complete command and action reference.

## Tools

| Tool | Purpose |
|---|---|
| `orchestra` | Control plane: `status`, `run_create`, `run_list`, `run_use`, `task_create`, `task_list`, `task_update`, `worker_start`, `worker_resume`, `worker_list`, `worker_show`, `worker_read`, `worker_stop`, `worker_keep_open`, `worker_send`, `wait`, `answer`, `gate_list`, `search`, `chat`, `diff`, `metrics`, `report`, `export`, `budget`, `prune`, `archive`, `templates`, `reset`. |
| `orchestra_wait` | Block until one dispatch (or every live worker) settles, a question arrives, or the timeout fires. |
| `orchestra_send` | Steer a running worker, or give a settled worker follow-up work. |
| `orchestra_answer` | Answer a blocking question (`questionId` comes from a question message or `gate_list`). |
| `orchestra_ask` | *Worker side only.* Ask the coordinator a question and block until it answers. |

→ [Commands](https://loka1.github.io/pi-orchestra/Commands.html): complete command and action reference.

## Browsing

A widget cannot take keyboard focus, so the interactive surface is `/orchestra`
(or `/orchestra browse`), which opens a full-screen list in TUI mode. Print and
RPC modes get the same content as text.

| Key | Action |
| --- | --- |
| `↑` `↓` | move |
| `PgUp` `PgDn`, `home` `end`, `g` `G` | page, first/last row (`ctrl+d`/`ctrl+u` = half page) |
| `/`, then type | fuzzy search over title, id, agent, meta and status |
| `space` | mark the row (▣) for bulk actions |
| `D` | diff of what that worker changed since it started |
| `s` / `t` | sort by cost / by time (default: urgency) |
| `esc` | clear the search, then close |
| `tab` | switch scope: tasks → workers → runs |
| `enter` | detail: metadata, report and transcript tail (scrollable) |
| `m` | message the worker (opens the editor, prefilled empty) |
| `x` | stop the worker, or every marked one (asks first) |
| `r` | retry the worker, or every marked one (`retryOf`) |
| `c` | put the marked (or current) dispatch ids in the editor |
| `j` | join the worker's chat (see below) |
| `d` | full transcript of the worker, tail-following |
| `f` | follow the worker in the widget |
| `o` | make the highlighted run active |
| `q` | close |

Search understands fields, not just words: `status:failed`, `agent:reviewer`,
`kind:worker`, `run:ab12`, `cost:>0.1`, `turns:>=8`, combined with free text
(`status:failed port backend`). The same syntax works in `task_list`/`worker_list`
`filter` and in the non-TUI `/orchestra find`.

The detail pane scrolls, and its transcript tails live: opening a log pager
starts at the end and keeps following (`f` toggles, scrolling pins it). Rows are
sorted by urgency by default, so a worker waiting on a question is always the
first thing on screen; `s` and `t` re-sort by spend and recency. Status comes from the dispatch whenever one exists: a
task whose worker settled never shows a failure glyph, and a timeout keeps its
`⏱ n m` marker.

The always-on widget is deliberately small: it renders the top
`widgetMaxLines` rows plus `+N more · /orchestra browse`, and collapses settled
tasks into a counter unless `widgetShowSettled` is on.

→ [Browsing](https://loka1.github.io/pi-orchestra/Browsing.html): keys, detail view, bulk actions.

## Joining a worker

`/orchestra join <dispatch>` (or `j` in the browser) replaces the screen with
that worker's conversation:

```text
⤷ joined 9c4e7a10bd · worker · running
● running 3m · 4 turns · 12 tools · $0.07 of $2.00
commandcode/deepseek-v4.1-flash · live

▶ you
  Port the JSONL backend, keep the header format.
◆ worker
  Reading the store first, then the header codec.
  → read src/store.ts
      export interface Store { … }
  → bash npm test -- jsonl
      42 passing
────────────────────────────────────────────────────────────
message this worker — /help for commands
enter send · ctrl+e editor · ctrl+t think · ctrl+o tools · ctrl+g main · esc orchestra
```

Typing sends to that worker, not to the coordinator: a running worker gets a
steer (delivered after its current tool call), a settled one with `keepOpen`
gets a follow-up turn in its own context. Composer commands: `/stop`, `/retry`,
`/resume`, `/diff`, `/open` and `/back` (return to the list), `/exit` (your own
session), `/help`; `ctrl+e` opens the full editor for a long message.

`esc` clears a draft, then goes back to the browser; `ctrl+g` returns to your own
session. Joining is a view: it changes nothing about the worker, its task or the
run, and the budget and stall watchdog keep running.

→ [Browsing](https://loka1.github.io/pi-orchestra/Browsing.html): joining, keys, leaving.

## Working while workers run

Workers are background processes, so the coordinator does not have to sit and wait:

```text
you ▸ port the storage layer with two workers, then review their diffs

pi  ▸ orchestra action=worker_start spec="…storage interface…"
    ▸ orchestra action=worker_start spec="…jsonl backend…"
      Started dispatch_9c4e7a10bd and dispatch_ab12cd34ef.
      End your turn — you will be woken when they settle.
```

After starting, ending the turn is the normal move: the extension wakes the
coordinator (as a follow-up turn) when a worker settles, and immediately when one
asks a question. You can chat about something else in the meantime, or work in a
different session — the run lives in `.pi/orchestra/`, not in the conversation.

Use `orchestra_wait timeoutMs=…` only when nothing else can proceed, e.g. before
a step that needs the result. `wait` also returns when a worker asks a question,
so one call covers both.

For jobs that outlive a normal working session, raise the ceiling instead of the
model being killed mid-file:

```json
{ "timeoutMs": 21600000, "timeoutMode": "idle", "stallMs": 1800000, "stallAction": "abort" }
```

`timeoutMode: "idle"` restarts the clock on every event: a worker that is reading,
editing and running commands is never stopped, while silence for `timeoutMs`
(e.g. 6 h) is. `timeoutMs: 0` removes the wall-clock limit entirely and leaves the
stall watchdog (`stallMs`) as the only safety net. Both can be set for one
dispatch: `worker_start spec="…" timeoutMs=0`.

### Running overnight

The settings that matter when nobody is watching, in `~/.pi/agent/orchestra.json`:

```json
{
  "timeoutMs": 0,
  "timeoutMode": "idle",
  "stallMs": 3600000,
  "stallAction": "notify",
  "budgetUsdPerWorker": 5,
  "budgetUsdPerRun": 40,
  "budgetAction": "ask",
  "retries": 1,
  "keepOpen": true,
  "sessionMode": "session"
}
```

- `timeoutMs: 0` (or a large idle value) means a long task is never cut in half.
- `stallMs` is then the safety net: an hour with no event is reported in the
  widget and in `/orchestra status`; `stallAction: "abort"` also stops it.
- Cost ceilings still apply — `budgetAction: "ask"` pauses new dispatches at the
  run ceiling instead of killing the ones that are running.
- `sessionMode: "session"` records each worker's pi session, so a crash or a
  killed coordinator can be recovered with `/orchestra resume <id>` instead of
  redoing the task. A live process that outlived the coordinator shows as
  `⚡ orphaned` and can still be stopped or resumed.
- `retries: 1` repairs a failure automatically before you wake up; the retry
  prompt carries the old error.

→ [Workers](https://loka1.github.io/pi-orchestra/Workers.html): background work and long jobs.

## Budgets, stalls and repair

A worker can be expensive or quiet without being stuck, and neither is caught by
`timeoutMs` alone.

```json
{
  "budgetUsdPerWorker": 2,
  "budgetUsdPerRun": 10,
  "budgetMsPerWorker": 1200000,
  "budgetGraceMs": 60000,
  "stallMs": 600000,
  "stallAction": "notify"
}
```

- **Cost budget** is checked on every event a worker emits. Crossing it (or the
  run ceiling) stops the worker, marks it `failed` with a `stopNote`, and refuses
  new workers until the run is archived or the ceiling raised. `run_create
  budgetUsd=` and `worker_start budgetUsd=/budgetMs=` override the defaults.
- **Wall-clock budget** is not a kill switch: at `budgetMsPerWorker` the worker is
  told to wrap up, and only after `budgetGraceMs` is it stopped.
- **Stall watchdog** flags any live worker with no events for `stallMs`, shows it
  as `⚠ stalled 12m` in the widget, and sends a message. `stallAction: "abort"`
  stops it instead.

`budgetAction: "ask"` turns the ceiling into a checkpoint rather than a kill
switch: live workers finish their step, nothing new starts, the run shows
`⏸ budget paused`, and `orchestra action=budget usd=<n>` (or `/orchestra budget`)
raises it and reopens the gate.

`retries` (and `worker_start retries=`) re-dispatch a failed worker on its own,
with exponential backoff; a repair dispatch keeps `attempt`, so the policy stops
after the budget and never retries a deliberate kill (`stopped`, budget, stall).
Processes that survive a coordinator restart become `⚡ orphaned` instead of
`lost`: their pid can still be stopped with `worker_stop`, and `worker_resume`
continues from the stored session.

When a worker fails, `worker_start retryOf=<dispatch>` starts a repair attempt:
it reuses the spec, agent, tools and model, and leads the prompt with the
previous status, error, last tool and report so the new worker checks the tree
before redoing anything. With `sessionMode: "session"`,
`worker_resume dispatch=<id>` goes further and reopens the *same* session, so
nothing the worker learned is lost.

→ [Configuration](https://loka1.github.io/pi-orchestra/Configuration.html): every setting and default.

## Cycles, retention and limits

`task_create deps=` and `task_update deps=` refuse a dependency loop and print
the path (`A -> C -> B -> A`), so a typo cannot silently deadlock a run; a cycle
that is already on disk is shown as `⊘ blocked` with that note until the graph is
fixed. `orchestra action=prune days=<n> dryRun=<bool>` (or `/orchestra prune 30`)
deletes archived run directories and orphaned logs/prompts/mail/exports older
than the window — live state is never touched.

→ [Configuration](https://loka1.github.io/pi-orchestra/Configuration.html): every setting and default.

## Split decisions and search

`orchestra_send dispatch="*"` (or `/orchestra broadcast <msg>`) delivers one
message to every live worker and reports per-worker success — the cheap way to
land a decision that affects three parallel workers.

`orchestra action=search filter=…` greps every `.pi/orchestra/logs/*.jsonl`
(tokens are ANDed), returning dispatch, line number and redacted text;
`/orchestra grep <text>` prints the same. Secrets never reach the logs in the
first place: API keys, tokens, JWTs and `password=`-style assignments are
redacted before a line is appended.

→ [Commands](https://loka1.github.io/pi-orchestra/Commands.html): actions and filters.

## Metrics and export

`orchestra action=metrics` prints the per-worker table, totals, a spend
sparkline and — when a run with the same template or name exists — a delta line
(`vs previous squad: +$0.15 cost · +3 turns …`); the run detail pane in the browser shows the same
under **Cost & turns**. `orchestra action=export` (or `/orchestra export [json]`)
writes `.pi/orchestra/exports/<runId>.jsonl`: one `run` header line, one `worker`
line per dispatch (turns, tools, tokens, cost, duration) and one `point` per
timeline event with cumulative cost and turns.

`orchestra action=report` turns the same numbers into a markdown report —
goal, task table, each worker's report, failures, diff stats and the cost
regression — and writes it to `.pi/orchestra/exports/<runId>.md`. That is the
file to paste into a PR.

→ [Commands](https://loka1.github.io/pi-orchestra/Commands.html): metrics, export, report.

## Templates

A run usually starts with the same shape: implement, then review; or split a
migration across three workers. Put that shape in
`.pi/orchestra/templates/<name>.md` (or `~/.pi/agent/orchestra/templates/`) and
create the whole run in one call.

```markdown
# Review squad
goal: Land a change, then have an independent reviewer check it.
agent: worker

## Implement the change
spec: Implement the task, run the project's checks, report files and evidence.

## Review the change
deps: Implement the change
agent: reviewer
```

```text
/orchestra template review-squad          # or: orchestra action=run_create template=review-squad
```

A `## Heading` is a task title; `spec:`, `agent:`, `model:`, `thinking:` and
`deps:` come from its first lines (deps name earlier task titles), everything
else becomes the spec. A template with no tasks is ignored, and a missing
dependency fails with the task that asked for it. `config/templates/` ships a
ready-made `review-squad.md`.

→ [Configuration](https://loka1.github.io/pi-orchestra/Configuration.html): templates and config.

## Configuration

Merged from JSON files (project wins over global):

| File | Scope |
| --- | --- |
| `~/.pi/agent/orchestra.json` | Global |
| `.pi/orchestra.json` | Project-local |

```json
{
  "maxConcurrency": 4,
  "defaultAgent": "worker",
  "inheritModel": true,
  "timeoutMs": 900000,
  "keepOpen": true,
  "notifyOnSettle": true,
  "workerIsolation": true,
  "widgetMaxLines": 8,
  "widgetShowSettled": false,
  "providerExtensions": [],
  "sessionMode": "no-session",
  "budgetUsdPerWorker": 0,
  "budgetUsdPerRun": 0,
  "budgetMsPerWorker": 0,
  "budgetGraceMs": 60000,
  "budgetAction": "stop",
  "stallMs": 600000,
  "stallAction": "notify",
  "retries": 0,
  "retryBackoffMs": 2000,
  "agents": {
    "reviewer": { "model": "deepseek/deepseek-v4.1-flash", "thinking": "high", "tools": ["read", "grep", "ls"] }
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `maxConcurrency` | `4` | Maximum simultaneously running workers. |
| `defaultAgent` | `"worker"` | Agent used when a dispatch names none. |
| `inheritModel` | `true` | Workers inherit the coordinator's model when the agent names none. |
| `providerExtensions` | `[]` | Extra extension files (or `npm:`/`git:` specs) an isolated worker should load, typically a provider package. Usually discovered automatically. |
| `timeoutMs` | `900000` | Hard limit per worker; it is stopped (and marked `timeout`) after this. `0` disables it; overridable per dispatch with `worker_start timeoutMs=`. |
| `timeoutMode` | `"total"` | How `timeoutMs` is measured. `"idle"` restarts the clock on every worker event, so only silence that long stops it — use it for multi-hour jobs. |
| `keepOpen` | `true` | Keep a settled worker's process alive so `orchestra_send` can talk to it. Set `false` to reap on settle. |
| `notifyOnSettle` | `true` | Wake the coordinator when a worker settles or asks a question. |
| `workerIsolation` | `true` | Start workers with `--no-extensions -e <this extension>` (no MCP, no interactive gates). |
| `sessionMode` | `"no-session"` | `"session"` keeps worker sessions on disk so `worker_resume` can reopen one. |
| `budgetUsdPerWorker` | `0` | Cost ceiling per worker in USD (0 = off). Overridable per dispatch. |
| `budgetUsdPerRun` | `0` | Cost ceiling per run (0 = off). Overridable with `run_create budgetUsd=`. |
| `budgetMsPerWorker` | `0` | Wall-clock budget per worker; wrap-up first, then stop after `budgetGraceMs`. |
| `budgetGraceMs` | `60000` | Grace period between "wrap up" and the hard stop. |
| `stallMs` | `600000` | No-event interval that counts as stalled (0 = off). |
| `stallAction` | `"notify"` | `"abort"` stops a stalled worker instead of only reporting it. |
| `budgetAction` | `"stop"` | `"ask"` pauses the run at the ceiling instead of stopping workers; raise it with `action=budget`. |
| `retries` | `0` | Extra attempts after a failed worker (each one gets the failure in its brief). |
| `retryBackoffMs` | `2000` | Wait before the first retry; doubles per attempt, capped at 5 minutes. |
| `workerCommand` | *(auto)* | Override the pi executable used for workers. |
| `stateDir` | `.pi/orchestra` | Where state, logs and prompts live. |
| `widgetMaxLines` | `8` | Rows in the always-on widget before `+N more` (hint row excluded). |
| `widgetShowSettled` | `false` | Show settled rows instead of collapsing them into a counter. |
| `agents` | `{}` | Per-agent overrides of model/thinking/tools. |

### Which model does a worker run?

A worker gets an explicit `{provider, id}` pair, never a bare slash id: pi reads
`provider/id` from `--model`, so `--model deepseek/deepseek-v4.1-flash` looks for
`deepseek-v4.1-flash` *on the `deepseek` provider* and quietly lands on a different
model.

1. `provider`/`model` given to `worker_start`, else
2. the agent's frontmatter (`provider:`, `model:`) or its `agents.<name>` override, else
3. the coordinator's model (`inheritModel`).

The provider is resolved from the model id against the coordinator's catalogue
(preferring the coordinator's own provider when an id exists on several). Because
`workerIsolation` starts the worker with `--no-extensions`, provider *extensions* have to
be loaded explicitly: orchestration finds the installed package that registers that
provider (from your pi `packages`) and passes it with `-e`. Nothing extra needs to be
installed or configured — `providerExtensions` exists for the cases discovery cannot see.

Before spawning, a throwaway `pi … --list-models <provider>/<id>` confirms the worker
really has that model. If it does not, the worker falls back to the **coordinator's**
model and `modelNote` says so; if that is unavailable too, the dispatch is marked with a
warning instead of silently running something else. `worker_start`, `worker_show`,
`worker_read` and the browser all print `(provider) model`.

→ [Configuration](https://loka1.github.io/pi-orchestra/Configuration.html): every setting and default.

## Agents

Workers use the same agent definitions as pi's bundled subagent example — markdown with YAML frontmatter:

```markdown
---
name: reviewer
description: Read-only code review
tools: read, grep, find, ls, bash
model: deepseek/deepseek-v4.1-flash
provider: commandcode
thinking: high
---
You review code and report findings ordered by severity. You do not edit files.
```

Locations: `~/.pi/agent/agents/*.md` (user) and `.pi/agents/*.md` (project, overrides by name). The system prompt is appended to the worker's prompt with `--append-system-prompt`, so workers keep pi's full tool behaviour.

→ [Configuration](https://loka1.github.io/pi-orchestra/Configuration.html): agent files and overrides.

## How it works

1. `worker_start` creates a dispatch in `.pi/orchestra/state.json`, writes the agent prompt to `.pi/orchestra/prompts/<id>.md`, and spawns
   `pi --mode rpc --no-session --no-extensions -e orchestra.ts [--model …] [--thinking …] [--tools …]`.
2. The worker gets a preamble with its task and the `orchestra_ask` tool. It works autonomously.
3. Its stdout events are appended to `.pi/orchestra/logs/<id>.jsonl`; the coordinator tracks turns, tool calls, tokens and cost from them.
4. On `agent_settled` the coordinator records the final text, closes the task, refreshes dependents and wakes you with a report.
5. Questions travel as files under `.pi/orchestra/mail/<dispatch>/`: the worker blocks on `orchestra_ask`, the coordinator polls once a second, surfaces the question, and `orchestra_answer` writes the answer file that unblocks it.
6. On session shutdown every worker is aborted and stopped (SIGTERM, then SIGKILL after five seconds).

No ports, no daemon, no external state store. The only requirement is a working `pi` on `PATH` (or `workerCommand`).

→ [Workers](https://loka1.github.io/pi-orchestra/Workers.html): processes, state and logs.

## Safety

- Workers share your working directory and filesystem. They can edit what you let their tools edit; use agent `tools` to restrict them.
- Project agents (`.pi/agents/`) are repo-controlled prompts. Only use them in repositories you trust.
- `workerIsolation` starts workers with only built-in tools and this extension, which also means provider plugins loaded as extensions are not available inside workers. Set `"workerIsolation": false` if a worker needs your full extension stack.
- A worker dialog (confirm/select) is auto-cancelled because workers are headless; prefer isolated workers or non-interactive extensions.

→ [Workers](https://loka1.github.io/pi-orchestra/Workers.html): isolation and prompts.

## Documentation

- **Docs site:** <https://loka1.github.io/pi-orchestra/> — every page in `wiki/` is built and deployed on each change (Installation, Configuration, Commands, Browsing, Workers).
- **GitHub wiki:** the same pages are mirrored there once the wiki exists. GitHub only creates `<repo>.wiki.git` when a page is first saved in the web UI — no API call and no push can do it — so the `Sync wiki` workflow validates the pages and warns until that one-time step is done. The docs site does not have that prerequisite.

## Limitations

- One coordinator per state directory. Two pi sessions sharing `.pi/orchestra/` would fight over `state.json`.
- A worker whose process died while the coordinator was down is marked `lost`; a process that outlived the coordinator is `orphaned` — still alive, stoppable and resumable.
- No git-worktree isolation yet: workers run in the coordinator's cwd.
- Worker usage is reported in its dispatch, but is not added to the coordinator's own cost totals.

## More pi packages

Focused, single-purpose extensions from the same author. Each installs on its own:

| Package | What it does |
| --- | --- |
| **[pi-orchestra](https://github.com/loka1/pi-orchestra)** — this package | Orchestrate worker agents from one session: runs, tasks, dispatches, questions and gates.<br>`pi install npm:@loka1/pi-orchestra` |
| **[pi-auto-compact](https://github.com/loka1/pi-auto-compact)** | Auto-compact the context at a configurable % used, globally or per model, with a status-bar indicator.<br>`pi install npm:@loka1/pi-auto-compact` |

Browse all pi packages: <https://github.com/loka1?tab=repositories&q=pi-&type=source>

## License

MIT
