# Koda

A macOS desktop app for reviewing pull requests and planning work with Claude. Tauri 2: React 19 and TypeScript in `src/`, Rust in `src-tauri/`, and the `koda` command in `src-tauri/koda-plans/`. There is no server: it uses the user's own `gh` and Claude Code logins. Koda is built from source, and whoever builds it owns their copy.

## Which file to read

Read the one for the part you're changing before you start: where things are, why they behave as they do, and what has gone wrong before.

| Part                                                           | File                                                                   |
| -------------------------------------------------------------- | ---------------------------------------------------------------------- |
| A plan's tab: graph, cards, camera, jumps, subtask pages       | [docs/dev/plan-view.md](docs/dev/plan-view.md)                         |
| Plans' files, the `koda` command, journal, messages, briefings | [docs/dev/plans-and-koda.md](docs/dev/plans-and-koda.md)               |
| Starting and stopping Claudes, hooks, the drawer, terminals    | [docs/dev/claudes-and-terminals.md](docs/dev/claudes-and-terminals.md) |
| The Board, My PRs, reviews, posting, diffs, Local review       | [docs/dev/board-and-reviews.md](docs/dev/board-and-reviews.md)         |
| The assistant (⌘K)                                             | [docs/dev/assistant.md](docs/dev/assistant.md)                         |
| Tabs, side panel, Settings, shortcuts, setup, storage, updates | [docs/dev/app-shell.md](docs/dev/app-shell.md)                         |
| Checking a push for tokens, emails and private words           | [docs/dev/leak-check.md](docs/dev/leak-check.md)                       |

What the user sees is in [README.md](README.md) and [docs/plans.md](docs/plans.md). When a change makes any of these wrong, fix them in the same commit.

## Working on it

The default flow; the user's own wishes come first.

1. **A worktree per piece of work,** on its own branch, so the clone stays on master and several can go on at once: `git worktree add <folder> -b koda/<name>` from an up-to-date master, then `npm ci` there.
2. **Koda Dev to see it:** `npm run app:dev` in the worktree, beside the installed app. It has its own data, empty at first, and shows the branch by the window's buttons. The first build takes a while and several GB. More in [docs/dev/koda-dev.md](docs/dev/koda-dev.md).
3. **`npm run check` before committing:** types, lint, format, tests, build, rustfmt, clippy, Rust tests. CI runs the same.
4. **Let the user try it** in Koda Dev before it's merged.
5. **Merge:** rebase onto master, check again, then `git merge --ff-only koda/<name>` in the clone. Stop and ask if the clone has uncommitted changes to the same files. Ask before pushing or opening a PR. If the clone has the [leak check](docs/dev/leak-check.md) on, it runs before every push: when it stops one, fix what it found, and never go round it with `--no-verify` without the user's go.
6. **Update the installed app** from Settings › Setup & updates, which can build local commits that aren't pushed.
7. **Clean up** when the user says it's done: quit its Koda Dev, `git worktree remove` the worktree, delete the branch.

Commits: a subject like "Board: what it does now", then why, in prose.

## Everywhere in the code

- **"Story" is a plan and "node" a subtask.** The app says plan and subtask; the code and folder names keep the old words, because Claude Code files conversations by folder path.
- **Comments say why,** and each module starts with what it's for. Read that first.
- **Logic goes in plain functions in `src/lib/`,** with a test beside it. Components draw.
- **Words on screen are plain:** what happened and what to do, no jargon.
- **Compare times with `Date.parse`,** never as text: GitHub's and JavaScript's differ in form.
- **A command from the page to Rust** is listed in three places: see [App shell](docs/dev/app-shell.md#where-to-look).
- **Nothing reaches GitHub without the user's click or go.** Keep it so.

## Watch out

- **Don't try things on the installed app's data** (`~/.koda`). Use Koda Dev, or `KODA_DATA_DIR` for the command.
- **Koda Dev restarts when a Rust file changes,** committing, rebasing and switching branches included, and takes its Claudes with it.
- **`git stash` is shared between worktrees.** Commit work in progress instead.
- **vitest doesn't print `console.log`.** Write to a file to look at something.
- **`stories.test.ts` can time out while Rust compiles.** Run it again alone.
