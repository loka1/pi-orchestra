# pi-orchestra

[![loka1 pi packages](https://img.shields.io/badge/loka1-pi%20packages-6e40c9)](https://github.com/loka1?tab=repositories&q=pi-&type=source)
[![npm](https://img.shields.io/badge/npm-%40loka1%2Fpi--orchestra-cb3837)](https://www.npmjs.com/package/@loka1/pi-orchestra)
[![release](https://img.shields.io/github/v/release/loka1/pi-orchestra?label=release)](https://github.com/loka1/pi-orchestra/releases)

A [pi](https://github.com/earendil-works/pi-mono) extension that **lets one pi session orchestrate other pi sessions** — runs, tasks, worker dispatches, wake-ups, questions and gates — with **no external runtime, no daemon and no socket**. Every worker is a real `pi` process with its own context window, tools and model.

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
- **Wake-ups instead of polling.** When a worker settles, the coordinator is woken with its report and usage. `orchestra_wait` blocks and returns early if a worker needs an answer.
- **Questions and gates.** A worker calls `orchestra_ask`; the coordinator answers with `orchestra_answer`. The question shows up as a message, and a gate is recorded in state.
- **Steering and follow-ups.** `orchestra_send` steers a running worker mid-task or hands a settled one new work.
- **Live status.** A compact, width-aware widget ordered by what needs you (questions → running → failed/timeout → ready → settled), plus `/orchestra browse`: a scrollable, searchable list of tasks, workers and runs with detail, message, stop and follow actions.
- **Durable, local, private.** One JSON state file, one JSONL log per worker, all under `.pi/orchestra/` (git-ignored by the extension itself). Nothing leaves the machine except the model calls you already make.
- **Isolated by default.** Workers start with `--no-extensions` plus this extension only: no MCP servers, no interactive permission gates, no recursion into more workers.

## Install

As a package (npm or git):

```bash
pi install git:github.com/loka1/pi-orchestra
# or
pi install npm:@loka1/pi-orchestra
```

Try it without installing:

```bash
pi -e git:github.com/loka1/pi-orchestra
```

Reload an open session with `/reload` after installing.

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

## Concepts

| Concept | What it is |
|---|---|
| **Run** | A named body of work with an optional goal. State and reports are grouped per run. |
| **Task** | A unit of work inside a run. `deps` make it `ready` only after its dependencies are `done`. |
| **Dispatch** | One worker process working on a task (or on a free-form spec). |
| **Gate** | A question a worker is blocked on, answered with `orchestra_answer`. |

## Tools

| Tool | Purpose |
|---|---|
| `orchestra` | Control plane: `status`, `run_create`, `run_list`, `run_use`, `task_create`, `task_list`, `task_update`, `worker_start`, `worker_list`, `worker_show`, `worker_read`, `worker_stop`, `worker_keep_open`, `worker_send`, `wait`, `answer`, `gate_list`, `reset`. |
| `orchestra_wait` | Block until one dispatch (or every live worker) settles, a question arrives, or the timeout fires. |
| `orchestra_send` | Steer a running worker, or give a settled worker follow-up work. |
| `orchestra_answer` | Answer a blocking question (`questionId` comes from a question message or `gate_list`). |
| `orchestra_ask` | *Worker side only.* Ask the coordinator a question and block until it answers. |

## Commands

```text
/orchestra                     browse (interactive, TUI); status text elsewhere
/orchestra browse [query]      browser pre-filtered with `query`
/orchestra open <id>           detail of one task/worker/run (task + transcript)
/orchestra find <query>        text search across tasks
/orchestra status              summary of the active run (tasks + workers + usage)
/orchestra tasks               task list with readiness and dispatch ids
/orchestra workers             worker table: status, turns, tools, cost
/orchestra read <id>           compact transcript of a worker (tool calls + replies)
/orchestra watch <id>          live transcript in the widget (tail)
/orchestra unwatch             stop watching
/orchestra stop <id>           abort and stop a worker
/orchestra questions           pending questions/gates
/orchestra config              state dir, config sources, effective config
```

## Browsing

A widget cannot take keyboard focus, so the interactive surface is `/orchestra`
(or `/orchestra browse`), which opens a full-screen list in TUI mode. Print and
RPC modes get the same content as text.

| Key | Action |
| --- | --- |
| `↑` `↓` / `j` `k` | move |
| `PgUp` `PgDn`, `home` `end` | page / jump |
| `/` or `s`, then type | fuzzy search over title, id, agent, meta and status |
| `esc` | clear the search, then close |
| `tab` | switch scope: tasks → workers → runs |
| `enter` | detail: metadata, report and transcript tail (scrollable) |
| `m` | message the worker (opens the editor, prefilled empty) |
| `x` | stop the worker (asks first) |
| `f` | follow the worker in the widget |
| `o` | make the highlighted run active |
| `q` | close |

Rows are sorted by urgency, so a worker waiting on a question is always the
first thing on screen. Status comes from the dispatch whenever one exists: a
task whose worker settled never shows a failure glyph, and a timeout keeps its
`⏱ n m` marker.

The always-on widget is deliberately small: it renders the top
`widgetMaxLines` rows plus `+N more · /orchestra browse`, and collapses settled
tasks into a counter unless `widgetShowSettled` is on.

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
| `timeoutMs` | `900000` | Hard limit per worker; it is stopped (and marked `timeout`) after this. |
| `keepOpen` | `true` | Keep a settled worker's process alive so `orchestra_send` can talk to it. Set `false` to reap on settle. |
| `notifyOnSettle` | `true` | Wake the coordinator when a worker settles or asks a question. |
| `workerIsolation` | `true` | Start workers with `--no-extensions -e <this extension>` (no MCP, no interactive gates). |
| `sessionMode` | `"no-session"` | `"session"` keeps worker sessions on disk so they can be resumed with `pi --resume`. |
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

## How it works

1. `worker_start` creates a dispatch in `.pi/orchestra/state.json`, writes the agent prompt to `.pi/orchestra/prompts/<id>.md`, and spawns
   `pi --mode rpc --no-session --no-extensions -e orchestra.ts [--model …] [--thinking …] [--tools …]`.
2. The worker gets a preamble with its task and the `orchestra_ask` tool. It works autonomously.
3. Its stdout events are appended to `.pi/orchestra/logs/<id>.jsonl`; the coordinator tracks turns, tool calls, tokens and cost from them.
4. On `agent_settled` the coordinator records the final text, closes the task, refreshes dependents and wakes you with a report.
5. Questions travel as files under `.pi/orchestra/mail/<dispatch>/`: the worker blocks on `orchestra_ask`, the coordinator polls once a second, surfaces the question, and `orchestra_answer` writes the answer file that unblocks it.
6. On session shutdown every worker is aborted and stopped (SIGTERM, then SIGKILL after five seconds).

No ports, no daemon, no external state store. The only requirement is a working `pi` on `PATH` (or `workerCommand`).

## Safety

- Workers share your working directory and filesystem. They can edit what you let their tools edit; use agent `tools` to restrict them.
- Project agents (`.pi/agents/`) are repo-controlled prompts. Only use them in repositories you trust.
- `workerIsolation` starts workers with only built-in tools and this extension, which also means provider plugins loaded as extensions are not available inside workers. Set `"workerIsolation": false` if a worker needs your full extension stack.
- A worker dialog (confirm/select) is auto-cancelled because workers are headless; prefer isolated workers or non-interactive extensions.

## Limitations

- One coordinator per state directory. Two pi sessions sharing `.pi/orchestra/` would fight over `state.json`.
- Workers started before a coordinator restart are marked `lost`; they cannot be reattached.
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
