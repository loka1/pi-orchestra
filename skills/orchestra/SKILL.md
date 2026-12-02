---
name: orchestra
description: Coordinate pi worker agents from the current session — runs, tasks, dispatches, wake-ups, questions and gates — with the orchestra extension. Use when the user asks to orchestrate, parallelize or fan out work across agents, to have another agent implement/review something in parallel, or when a task is too large for one context window.
---

# Orchestrating pi workers

You are the **coordinator**. The user's session stays small; workers get their own context windows.

A worker is a separate `pi` process started by the `orchestra` tool. It has its own tools, model and session, shares the filesystem with you, and cannot talk to you except through `orchestra_ask` (blocking question) and its final report.

## The loop

1. `orchestra action=run_create` once per body of work (name + goal). Everything else lives in that run.
2. `orchestra action=task_create` for each unit, with `deps` when one needs another's output.
3. `orchestra action=worker_start taskId=…` (or `spec="…"` for a one-off). Start independent workers in **one** assistant turn, then **end your turn** — a settle or a question wakes you. Only call `orchestra_wait` when the next step cannot proceed without the result.
4. When a worker settles you get a message with its report and usage. Read the evidence; rerun a check only for a gap or a contradiction.
5. Use `orchestra_send` to steer a running worker or to give a settled one follow-up work. Use `orchestra_answer` when a worker is blocked on a question.
6. Report to the user per task: outcome, evidence, open blockers.

## Write a spec a stranger could execute

Each spec must contain: the target (paths), the change, constraints, what the worker may edit, and the evidence that proves it is done. Say whether a non-zero exit means failure or is the deliverable. Never write "as discussed" — the worker cannot see this conversation.

## Rules

- **Never poll** with `sleep` loops or repeated `worker_list` calls. Workers run in the background: you get woken with the report, and a question wakes you immediately. `orchestra_wait` is the explicit block, not the default.
- Keep **at most 4** workers running unless the user asks for more (`maxConcurrency`).
- Do not delegate the *decision* to a worker. Workers implement and report; you decide.
- The user can join a worker themselves with `/orchestra join <id>` (or `j` in the browser) and type into it; that is a view, so it never changes the dispatch. Your own equivalent for reading one is `action=chat dispatch=<id>`.
- Watch the run with `/orchestra browse` (tasks/workers/runs, search, detail, message/stop/follow) and keep the widget small with `widgetMaxLines`. For your own view use `task_list`/`worker_list` with `filter`, `limit` and `offset` instead of dumping every row.
- A worker owns its task while it runs. Do not edit the same files it is editing.
- `worker_stop` is for abandoned work. A stopped task returns to `pending` and can be dispatched again.
- Prefer `worker_resume` over a new dispatch when a worker ended with context worth keeping (`sessionMode: "session"`), and `worker_start retryOf=<id>` when it failed — the retry prompt carries the failure evidence, so say what to do differently, not what the task was.
- Budget your run rather than discovering the bill: `run_create budgetUsd=…`, `worker_start budgetUsd=/budgetMs=` for the expensive ones. A `⏱` timeout is a kill; `budgetMs` is a wrap-up request first.
- One decision for many workers: `orchestra_send dispatch="*"` instead of repeating the message.
- When a worker ends silently for minutes, `worker_show` shows its last event; `⚠ stalled` in the widget means it produced nothing, which usually means a blocking command — steer it or stop it.
- Use `action=search filter=…` to find what a worker actually did instead of re-reading whole transcripts; `action=metrics` / `action=export` / `action=report` when the user asks what a run cost or wants something to paste into a PR.
- After `worker_start`, **end your turn** instead of calling `orchestra_wait`: you are woken when the worker settles or asks a question, so the user can keep working. Reserve `wait` for when nothing else can proceed.
- `action=chat dispatch=<id>` returns a worker's conversation (brief, replies, tool calls) as text when you need to see what it actually said instead of its summary.
- `worker_start timeoutMs=` / `timeoutMode=` set the wall-clock limit per dispatch: `timeoutMode: "idle"` restarts the clock on every event (safe for jobs that run for hours), `timeoutMs=0` removes it and leaves `stallMs` as the safety net. Never let a worker die mid-file because of a short total limit.
- `action=diff dispatch=<id>` is the fastest way to check an implementer before accepting its report: it shows the base commit, stat, untracked files and the patch.
- Lists and the browser accept field filters (`status:failed`, `agent:reviewer`, `cost:>0.1`, `turns:>=8`), so `task_list filter="status:blocked"` beats reading everything.
- Set `retries` on a task that is expected to be flaky instead of retrying by hand; the repair keeps the failure in its brief. Never set `retries` on something that fails for a real reason — fix the cause first.
- With `budgetAction: "ask"` the run pauses at the ceiling rather than dying: raise it with `action=budget budgetUsd=<n>` once the user agrees.
- A dependency loop is refused with the path; if a run shows `⊘ blocked` with `dependency cycle: …`, fix it with `task_update deps=` rather than recreating tasks.
- Do not mark a reported failure as done. `task_update status=failed` and report the blocker.
- If a worker asks something only the user can answer, ask the user first; answer the worker only once you know.

## Configuration

`~/.pi/agent/orchestra.json` (global) and `.pi/orchestra.json` (project wins):

```json
{
  "maxConcurrency": 4,
  "defaultAgent": "worker",
  "inheritModel": true,
  "timeoutMs": 900000,
  "keepOpen": true,
  "notifyOnSettle": true,
  "widgetMaxLines": 8,
  "widgetShowSettled": false,
  "widget": "auto",
  "staleRunHours": 12,
  "providerExtensions": [],
  "sessionMode": "session",
  "budgetUsdPerWorker": 2,
  "budgetUsdPerRun": 10,
  "budgetMsPerWorker": 1200000,
  "stallMs": 600000,
  "stallAction": "notify",
  "budgetAction": "stop",
  "retries": 0,
  "retryBackoffMs": 2000,
  "agents": { "reviewer": { "provider": "anthropic", "model": "claude-sonnet-4-5", "thinking": "high", "tools": "read,grep,ls,bash" } }
}
```

Agents are markdown files with frontmatter in `~/.pi/agent/agents/` and `.pi/agents/` (same format as pi's subagent example). A worker inherits your model when the agent names none and `inheritModel` is true.

State, logs and prompts live in `.pi/orchestra/` (git-ignored by the extension itself); exports land in `exports/`, archived runs in `archive/`. The state is per directory and outlives sessions, so a run that finished more than `staleRunHours` ago is no longer treated as current — new work creates a new run. `/orchestra reset` archives the whole store and starts clean, `/orchestra hide` / `/orchestra show` toggle the widget for this project.

Run templates (`/orchestra templates`) can create a whole run from a markdown plan instead of eight `task_create` calls.

Status comes from the dispatch whenever one exists: a settled worker means the task is `done`, a timed-out worker keeps `⏱` with its age. Trust the dispatch, not a stale task row.
