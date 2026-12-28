# Koda Dev

`npm run app:dev` runs Koda from the source, as an app of its own beside the installed one. The page reloads as you edit; a change to Rust rebuilds and restarts it.

## In the clone

Port 1420, data in `~/.koda-dev`. Settings › General › Plans from any Claude installs its command as `koda-dev`.

## In a worktree

`npm ci && npm run app:dev` in a git worktree runs a Koda Dev of its own, beside the clone's and other worktrees'. Its window's title and the badge by the window buttons name the branch. The first build compiles all of the Rust code, into that worktree's `src-tauri/target` (several GB).

- **Data** is in `.koda-dev/` in the worktree (git-ignored) and starts empty. `npm run app:dev -- --seed <plan id>…` first copies plans from `~/.koda-dev`, without their conversations; `--seed` alone lists them. A copy still names the original's worktrees and PRs.
- **App id and port** come from the worktree's path (the next free port if that one is taken).
- **The `koda-dev` command and the skill** stay the clone's: a worktree's Koda Dev doesn't install them. Claudes it starts use its own `koda`.
- **Removing the worktree** (`git worktree remove`, after quitting its Koda Dev) removes its data and build. Outside it there are only two sockets, in `/tmp` and `~/Library/Caches/koda-sockets`, which go when it quits; ones left by a crash go when another worktree's Koda Dev quits. Web views share their cookies and cache (`~/Library/WebKit/review-assistant`) with every Koda Dev. Claude Code keeps its own transcripts of conversations you had there, in `~/.claude/projects`.

`app:dev` drops the `KODA_DATA_DIR` and `KODA_PLAN` it inherits, so it can be run from a Claude that Koda started. macOS names every Koda Dev process "review-assistant", so the Dock and ⌘Tab don't tell them apart: look at the badge.
