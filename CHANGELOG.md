# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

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
