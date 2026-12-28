# A plan's files

A plan is a folder in Koda's data folder (`stories/<id>`; the code says "story" where the app says "plan"). The app shows it as a tab: a graph of the subtasks, drawn from `graph.json`, and their PRs' live state from GitHub. It follows these files, so what's saved shows up straight away. Change them with `koda` where it can (it checks each change and keeps what the app or the user wrote meanwhile); read them directly whenever it helps, and edit by hand only what `koda` can't do yet, such as series groups.

| File                             | What it is                                                 | Who writes it                        |
| -------------------------------- | ---------------------------------------------------------- | ------------------------------------ |
| `story.json`                     | `title`, `ticket` (optional), `repos`, `workspace`         | The planner (the user can rename it) |
| `plan.md`                        | The plan in prose: the approach and why                    | The planner, with the user           |
| `graph.json`                     | Subtasks, their PRs and steps, arrows, series, areas       | `koda`, the app (`koda help graph`)  |
| `subtasks/<id>/spec.md`          | A subtask's spec                                           | The planner, with the user           |
| `subtasks/<id>/memory.md`        | A subtask's memory                                         | Its task Claude (`koda help memory`) |
| `subtasks/_removed/<id>/`        | A removed subtask's folder, with `removed.json` saying why | `koda subtask remove --why`          |
| `memory.md`, `archive.md`        | The plan's memory, and what tidying moved out of it        | The planner                          |
| `log.jsonl`                      | The journal (`koda help journal`)                          | Koda; `koda log` for the planner     |
| `messages.jsonl`                 | Messages between the plan's Claudes                        | `koda send`. Don't edit it.          |
| `auto-memory/`                   | Claude Code's own memory, shared by the plan's Claudes     | Any Claude                           |
| `layout.json`, `sessions.json`   | Where cards sit, and the plan's conversations              | The app. Don't edit them.            |
| `status/`, `.claude/`            | Running Claudes, looks, PR state, backups                  | Koda. Don't edit them.               |
| `CLAUDE.md`, `graph.schema.json` | A pointer to this help, and the graph's schema             | The app, which rewrites them         |

## story.json

- `title`: a few words, like "Invoice drawer". Set it (`koda story --title "…"`) as soon as the work is known.
- `ticket`: the Jira key, when the user says which ticket this is (`--ticket PAY-1234`). A plan doesn't need one.
- `repos`: the repositories the work touches, as `owner/repo` (`--repo`, repeated). New conversations get those repos to read.
- `workspace`: the folder that holds the repos' clones.

By hand: keep the fields you don't change, and write valid JSON.
