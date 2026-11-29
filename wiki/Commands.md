# Commands

The `/orchestra` command is for humans; the model uses the tools.

```text
/orchestra                     status of the active run (summary, tasks, workers)
/orchestra tasks               task list with readiness and dispatch ids
/orchestra workers             worker table: status, turns, tools, cost
/orchestra read <id>           compact transcript of a worker
/orchestra watch <id>          live transcript in the widget (tail, updates ~2x/s)
/orchestra unwatch             stop watching
/orchestra stop <id>           abort and stop a worker
/orchestra questions           pending questions/gates
/orchestra config              state dir, config sources, effective config
```

`<id>` may be a full dispatch id (`dispatch_ab12cd34ef`) or a unique suffix.

## Tools

| Tool | Purpose |
|---|---|
| `orchestra` | Control plane with an `action` parameter (see below). |
| `orchestra_wait` | Block until dispatch(es) settle, a question arrives, or timeout. |
| `orchestra_send` | Steer a running worker, or follow-up a settled one. |
| `orchestra_answer` | Answer a blocking question. |
| `orchestra_ask` | Worker side: ask the coordinator and block. |

### `orchestra` actions

| Action | Key parameters | Result |
|---|---|---|
| `status` | — | Run summary, tasks table, workers table. |
| `run_create` | `name`, `goal` | New run, becomes active. |
| `run_list` / `run_use` | `runId` | List runs / switch the active one. |
| `task_create` | `title`, `description?`, `agent?`, `deps?` | New task (`ready` when deps are done). |
| `task_list` / `task_update` | `taskId`, `status` | Inspect / force a task status. |
| `worker_start` | `taskId` or `spec`, `agent?`, `model?`, `thinking?`, `tools?` | Spawns a worker, returns its dispatch id. |
| `worker_list` / `worker_show` | `dispatch?`, `tailLines?` | Worker table / detailed view. |
| `worker_read` | `dispatch`, `tailLines?` | Compact transcript from the log. |
| `worker_send` | `dispatch`, `spec` | Same as `orchestra_send`. |
| `worker_stop` | `dispatch` | Abort + stop; its task returns to `pending`. |
| `worker_keep_open` | `dispatch` | Keep it alive after settling. |
| `wait` | `dispatch?`, `timeoutMs?` | Same as `orchestra_wait`. |
| `answer` | `questionId`, `answer` | Same as `orchestra_answer`. |
| `gate_list` | — | Pending questions. |
| `reset` | — | Stop everything, archive `state.json`, start clean. |

## Example session

```text
> Split this refactor across three workers and report back.

orchestra action=run_create name="session-refactor" goal="split session store"
orchestra action=task_create title="Extract storage interface"
orchestra action=task_create title="Port the JSONL backend" deps=["<task 1>"]
orchestra action=task_create title="Add migration tests" deps=["<task 2>"]
orchestra action=worker_start taskId="<task 1>"
orchestra_wait timeoutMs=600000
... wake-up: worker settled, report + usage ...
orchestra action=worker_start taskId="<task 2>"
```

## Reading output

`worker_read` renders the JSONL event stream as a compact transcript:

```text
▶ started
→ bash npm test
  42 passing
All green.
■ settled
```

The raw log is always at `.pi/orchestra/logs/<dispatch>.jsonl`.
