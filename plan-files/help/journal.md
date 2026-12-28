# The journal

`log.jsonl` is the plan's journal. Koda records what happens there itself: subtasks added, removed, renamed or moved on (with the `--why` of a removal), steps and their commits, PRs added and numbered, specs, memories and now lines written, arrows, areas and series, messages, tidies, and what GitHub did to the PRs (opened, approved, changes requested, merged, closed). Each entry says who: the user, the planner, a task Claude, GitHub, Koda, or a Claude outside Koda.

## Reading it

Never whole. `koda log` prints the last 30 entries; narrow it:

- `--since 1d|12h|30m|2026-12-01|<ISO time>`, `--subtask <id>`
- `--kind step,pr` (a family matches its dotted kinds: `step` is `step.added`, `step.status`…; `github`, `subtask`, `memory`, `spec`, `now`, `message`)
- `--by user|plan|task|github|koda|outside|<subtask id>`
- `--unhandled` (open entries for the planner), `--all`

`koda changes` is the same journal from your last look (`koda help lookups`).

## Writing for the planner

Progress isn't logged: statuses, steps, commits and PRs are recorded already (`--kind progress` is refused). A Claude writes only what the planner must act on:

- `koda log --kind decision|gotcha|question|note "…"`: a decision the plan should know, a gotcha for later subtasks, a question. Something true of a repo in any plan is a gotcha written "owner/repo: …": the planner moves it into the repo's knowledge.
- It stays open until the planner puts it into memory.md (or acts on it) and marks it: `koda log --handled <id>…`. `koda tidy` lists the open ones; the briefing shows them first.
