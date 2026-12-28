# PRs and steps

A subtask's work is its **PRs**, its **steps**, or both. Which one a plan uses is the user's call; the planner writes it under Decisions in memory.md, so every later Claude knows. `koda show <subtask>` numbers them; the numbers are what `koda pr update` and `koda step update` take.

## PRs

- `koda pr add <subtask> owner/repo "Title" [--number 123] [--worktree <path>]`. Leave the number out while a PR is only planned; add it once it's opened: `koda pr update <subtask> <n> --number 123`.
- In stack order, from the bottom, within each repo. A branch per PR, made from the right base: the default branch for the bottom of a stack, otherwise the branch of the PR below.
- **Worktree**: the folder a PR's branch is checked out in, as an absolute path; the user opens it in their editor from the app. Record it whenever a branch is checked out in one: `koda pr update <subtask> <n> --worktree <path>` (`.` for the current folder). PRs of a stack that share a worktree each record it.
- **Don't write a PR's state** (approved, merged, CI, comments) or a ticket's Jira status: the app gets those from GitHub and Jira, and `koda show` says the state it last fetched, with its age.
- Replying to review comments, once the user said go: `koda pr reply owner/repo#123 --thread <id> [--resolve]` with the reply on stdin (Koda posts it, so it must be running), then `koda pr refresh owner/repo#123` so Koda gets the new state.
- Ask the user before pushing or opening a PR.

## Steps

Units of work that aren't PRs: where a repo commits straight to its main branch, or work outside the code (a runbook, a migration to run, a question to another team). `{ "title", "status": "todo" | "in_progress" | "done" | "blocked", "blockedOn", "repo", "commits": ["<sha>"] }` in graph.json.

- `koda step add <subtask> "Title" --repo owner/repo`.
- Whoever does the work keeps their status: in_progress when it starts, done when it's finished with the commits that did it (`koda step update <subtask> <n> --status done --commit <sha>`), blocked when your part is done and it waits on someone else (`--status blocked --blocked-on "design team's answer"`; another status clears it).
