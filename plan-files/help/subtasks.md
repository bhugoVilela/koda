# Subtasks

Each subtask has a folder, `subtasks/<id>/`:

- **`spec.md`**: what the subtask does, its scope in and out, acceptance, what's decided, and the context a fresh Claude needs. The planner's, written with the user: `koda write spec.md --subtask <id>` (stdin), `koda read spec.md --subtask <id>`, or `--plan-md -` on `koda subtask add|update`. A task Claude asks the planner to change its spec rather than editing it, except to record what it agreed with the planner.
- **`memory.md`**: the subtask's memory, kept by its task Claude, in four sections: Outcome, Decisions, Gotchas, Next (`koda help memory`).

Commands:

- `koda subtask add "Title" --summary "…" [--after <id>] [--area <id>] [--status …] [--ticket …]` prints the new id.
- `koda subtask update <id> [--status …] [--now "…"] [--title …] [--summary …]`.
- `koda subtask remove <id> --why "…"`: its folder moves to `subtasks/_removed/<id>/`, the journal records why, and `koda show <id>` still finds it.
- `koda show <id>`: its dossier (`koda help lookups`).

**Outcome at done.** `koda subtask update <id> --status done` refuses until the memory's Outcome is written: what was built, where it lives, its known limits (`koda write memory.md --subtask <id> --section outcome`, with the text only: Koda writes the heading). `--no-outcome` for a trivial subtask.

**Task Claudes.** Each subtask can have its own Claude, started from its card ("Work on this") or by `koda send <subtask> "…"`. It works in its own folder, `<Koda's data>/tasks/<plan>/<subtask>`, and makes its worktrees there, so two never share a checkout. Where subtasks should share one (a stack split across subtasks), the planner tells their Claudes which worktree to use. A repo whose knowledge says to work in its checkout is worked on there (`koda help repos`).
