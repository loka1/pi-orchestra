# Browsing

`/orchestra` in a TUI session opens a full-screen browser. The widget above the
editor is not focusable, so this is the surface for scrolling and searching when
a run has more rows than fit on screen.

```
orchestra — value-millions (run_64219)
tasks · workers · runs    / search
→ ? question 12s   W4 — Report pages (awards, market, spend, budget…)
  ● running 3m     W2 — Complex project surfaces
  ⏱ timeout 15m    W1 — Lite product surfaces
  ✗ failed         T1 — Lite tag manager matches the handoff
  ◌ ready          W5 — Compare page
  ✓ 9 settled · 3 timed out — /orchestra browse
↑↓ move · enter open · tab scope · m message · x stop · f follow · o use run · q quit
```

## Keys

| Key | Action |
| --- | --- |
| `↑` `↓` / `j` `k` | move the cursor |
| `PgUp` `PgDn` | page |
| `home` `end` | first / last row |
| `/` or `s` | search: typing filters live |
| `esc` | in search: clear it; otherwise close |
| `tab` | cycle scope: tasks → workers → runs |
| `enter` | open the detail view |
| `m` | message the worker (editor prefilled empty) |
| `x` | stop the worker (asks for confirmation) |
| `f` | follow the worker's transcript in the widget |
| `o` | make the highlighted run active |
| `q` | close |

## Ordering

Rows sort by urgency, not creation time:

1. `?` question — blocked, waiting on you
2. `●` running / `◌` starting
3. `⏱` timeout / `✗` failed / `☠` lost
4. `◌` ready — startable now
5. `·` pending, `⊘` blocked
6. `✓` done / settled

A task's status comes from its dispatch whenever one exists. If a worker
settled, the task is `done` even if the task row was written as failed first; if
the worker timed out, the row keeps `⏱` and the widget reports how many timed
out.

## Detail view

`enter` shows metadata (status, agent, model, pid, usage, timestamps), the
worker's report, and the tail of its transcript. `↑` `↓` `PgUp` `PgDn`
`home` `end` scroll; `esc`, `q` or `h` go back to the list with the search and
cursor preserved.

## Scope

| Scope | Rows |
| --- | --- |
| tasks | The active run's tasks, with their worker when one exists. |
| workers | Dispatches, including free-form ones with no task. |
| runs | All runs, `●` marking the active one; `o` switches. |

## Outside the TUI

`pi -p`, RPC and JSON modes print the same data as text:

```text
/orchestra browse            → task table (40 rows)
/orchestra find <query>      → matching tasks
/orchestra open <id>         → detail text for one item
```

The model-facing equivalents are `orchestra action=task_list` and
`action=worker_list` with `filter`, `limit` and `offset`.

## Widget vs browser

| | Widget | Browser |
| --- | --- | --- |
| Focusable | no | yes |
| Rows | `widgetMaxLines` (8) + `+N more` | all, scrollable |
| Search | no | yes |
| Actions | no | message, stop, follow, switch run |
| Always visible | yes | only while open |

The widget stays the glanceable map; the browser is where you act.
