# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.1] - 2026-11-30

### Fixed

- **Workers no longer change model behind your back.** With `workerIsolation`, a
  provider contributed by an extension package (e.g. `commandcode`) was not
  registered in the worker, and the bare `--model deepseek/deepseek-v4.1-flash`
  was read as `provider/id`, silently running `(deepseek) deepseek-v4-pro`.

### Fixed (CI)

- The **Sync wiki** workflow no longer fails when the wiki has not been initialised
  or `WIKI_TOKEN` is missing. It validates every page first (H1 title, linked from
  `Home`, `[[links]]` resolve), then warns and skips the push. GitHub only creates
  `<repo>.wiki.git` after the first page is saved in the web UI, so the old job
  failed with `repository not found` until then.

### Changed

- Workers are started with an explicit `--provider <name> --model <id>` pair,
  resolved from `worker_start` params → agent frontmatter/`agents` override →
  the coordinator's model. The provider is looked up in the coordinator's
  catalogue, preferring its own provider when an id exists on several.
- Isolated workers load the extension that registers their provider, found
  among the packages already installed in pi (`settings.json` → `packages`).
  Nothing new to install; `providerExtensions` covers what discovery cannot see.
- Before spawning, the worker's own model list is probed
  (`pi … --list-models <provider>/<id>`, one spawn per model, cached). When the
  model is missing the worker falls back to the **coordinator's** model and
  records `modelNote` instead of running a fuzzy match.
- `worker_start` accepts `provider`; agent frontmatter accepts `provider`;
  `agents.<name>` overrides accept `provider`. The start banner, `worker_show`,
  transcripts, reports and the browser print `(provider) model`.

## [0.2.0] - 2026-11-30

### Added

- **`/orchestra browse`** — an interactive list of tasks, workers and runs:
  fuzzy search, `tab` to switch scope, `enter` for a detail view with the
  worker report and transcript tail, `m` to message, `x` to stop, `f` to
  follow, `o` to switch the active run. `/orchestra` opens it in TUI mode;
  print and RPC modes print the same data as text.
- **`/orchestra open <id>`** and **`/orchestra find <query>`** for scripted use.
- `task_list` and `worker_list` take `filter`, `limit` (default 20) and
  `offset`, and end with `showing 1–20 of 24 — offset=20` instead of dumping
  every row into the model's context.
- `widgetMaxLines` (default 8) and `widgetShowSettled` (default false) config
  keys.

### Changed

- **The widget is a component now**, so it knows the viewport width: rows are
  truncated with `…` instead of being clipped by pi, they are ordered by
  urgency (`question` → `running` → `timeout`/`failed` → `ready` → settled)
  and capped with `+N more · /orchestra browse`. Settled rows collapse into a
  counter.
- Timeouts render as `⏱ timeout 15m` with their age instead of looking like a
  generic failure, and the widget reports how many workers timed out.
- Task status now defers to its dispatch, on write and again when state is
  reloaded. A task whose worker settled can no longer keep a `✗` glyph, and a
  stopped worker returns its task to `pending` deterministically.

### Fixed

- Widget rows were emitted in creation order with no width awareness, so long
  titles were cut mid-word and pi printed `... (widget truncated)`.
- `statusLine`/widget counters disagreed with the worker rows after a restart
  (e.g. `0 running` while two tasks showed `◌` ready).

## [0.1.1] - 2026-11-29

### Changed

- **Docs and examples now configure the reviewer agent with
  `deepseek/deepseek-v4.1-flash` at `thinking: high`** (provider `commandcode`),
  read-only tools (`read`, `grep`, `find`, `ls`, `bash`), in line with the
  recommended review setup.
- Documented that model ids should use pi's `defaultModel` form, and that under
  `workerIsolation` the bare id is the right choice because workers do not load
  provider extensions.

### Fixed

- The release workflow no longer references `secrets` in a step `if`, which made
  GitHub reject the workflow file before running any job.

## [0.1.0] - 2026-11-29

### Added

- **Orchestration without an external runtime.** One pi session coordinates
  other pi sessions. No daemon, no socket, no database file to manage.
- **Runs, tasks and dispatches.** Tasks carry `deps`; readiness (`pending` →
  `ready` → `blocked`) is recomputed when a worker finishes, so a fan-out graph
  can be drained task by task.
- **Worker processes over RPC.** Each dispatch is a real `pi --mode rpc` process
  with its own context window, tools, model, thinking level and JSONL event log.
  Events are parsed strictly by LF and correlated by request id.
- **Wake-ups instead of polling.** `agent_settled` in a worker turns into a
  coordinator message with the final report and usage. `orchestra_wait` blocks,
  and returns early when a worker is blocked on a question.
- **Questions and gates.** `orchestra_ask` in a worker blocks on a file in
  `.pi/orchestra/mail/<dispatch>/`; `orchestra_answer` writes the reply and the
  worker resumes. Pending questions are tracked as gates in state.
- **Steering and follow-up work.** `orchestra_send` steers a running worker or
  continues a settled one, reopening its task.
- **Live UI.** Footer status line, task/worker widget, `/orchestra` subcommands
  (`status`, `tasks`, `workers`, `read`, `watch`, `unwatch`, `stop`,
  `questions`, `config`), and message renderers for worker reports and questions.
- **Isolated workers by default** (`workerIsolation`): `--no-extensions` plus
  this extension only, so no MCP servers, no interactive gates and no recursive
  dispatch. Interactive dialogs are auto-cancelled when isolation is off.
- **Agent definitions** shared with pi's subagent convention
  (`~/.pi/agent/agents/*.md`, `.pi/agents/*.md`) and per-agent overrides in
  config.
- **Durable state** in `.pi/orchestra/state.json` (atomic writes, git-ignored
  automatically), one transcript log per dispatch, and a `reset` action that
  archives the previous state instead of deleting it.
