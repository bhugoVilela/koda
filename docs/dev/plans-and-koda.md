# Plans and the `koda` command

What a plan is on disk, the `koda` command that Claudes and people change it with, the journal, messages between Claudes, what a Claude is told when it starts, and the repos' knowledge. How a plan is drawn is [Plan view](plan-view.md); how its Claudes run is [Claudes and terminals](claudes-and-terminals.md). `koda help` and its topics (`plan-files/help/`) describe each command and file for whoever uses them.

The code says "story" for plan and "node" for subtask. A plan's folder is `<data>/stories/<id>/`.

## How it fits together

1. **The files are the truth.** The app, any number of `koda` processes, Claude Code's hooks and people all write them. There is no database, and the app keeps nothing that isn't there. [Which file is what](../../plan-files/help/files.md).
2. **`koda` is a Rust library,** `src-tauri/koda-plans`, which the app links too. The installed app's own binary is the command: started under the name `koda`, it runs the command instead of the window. So the two are always the same version.
3. **Most commands only touch files,** and work with Koda closed. Those that need the running app (`koda app`, `koda open`, `koda review`, `koda pr reply`, starting a Claude) send one line of JSON over a Unix socket. `handle` in `src-tauri/src/cli.rs` passes it to the page, and `answerCli` in `src/lib/cliRequests.ts` answers.
4. **Every change to the graph goes in the journal,** `log.jsonl`, by comparing the graph before and after. The user's changes in the app are recorded the same way (`store_change_graph`).
5. **A Claude is briefed by hooks.** When one starts, resumes or compacts, Claude Code runs `koda prime`, whose output becomes part of its context.
6. **Shared text lives once, in `plan-files/`:** role prompts, help topics, the schema, the skill, each plan's CLAUDE.md. Rust builds it in with `include_str!`, TypeScript with `?raw`.

## Where to look

Rust files are in `src-tauri/koda-plans/src/` unless a path says otherwise.

| To change | Look in |
| --- | --- |
| A command or its options | `cli.rs`: clap's types at the top, `run` for what each does |
| What a command changes in a plan | `plan.rs`; the graph's shape, `graph.rs` |
| A new plan's files | `Plans::create` in `plan.rs`, and `createStory` in `src/lib/stories.ts` for one made in the app |
| Reading and writing safely | `Plan::lock`, `Plan::swap` and `change_graph_as` in `plan.rs` |
| `koda show`, `koda changes` | `lookups.rs` |
| The journal: what's recorded and in what words | `graph_events` and `github_events` in `journal.rs`; as shown on a subtask's page, `src/lib/journal.ts` |
| The briefing | `prime.rs`; its "Since you last looked", and the line before a turn, `catchup.rs` |
| The line on saving to memory | `nudge.rs` |
| What a compaction's summary keeps | `plan-files/compact/`; which text, `compaction.rs`; in Settings, `src/lib/compaction.ts` |
| `koda send` and what the message says | `messages.rs`; starting a Claude for it, `startWithMessage` in `src/lib/stories.ts` |
| Subtask folders, specs, memories | `subtasks.rs`, `memory.rs` |
| `koda tidy`, `koda search` | `tidy.rs`, `search.rs` |
| The repos' knowledge (`koda repo`) | `knowledge.rs` |
| PRs' states for `koda show` | `prs.rs`; the app gives them, `recordPlanPrs` in `src/lib/stories.ts` |
| `koda app` | `actions.rs`, and [App shell](app-shell.md) for the actions |
| The socket | `app.rs`; the app's end, `src-tauri/src/cli.rs` |
| What Claudes are told to do | `plan-files/roles/`, `plan-files/skill/SKILL.md`, `plan-files/CLAUDE.md` |
| Help topics | `plan-files/help/`, listed in `help.rs` |
| Installing `koda` and the skill | `src-tauri/src/install.rs` |
| Which files the window follows | `TOP` and `PER_SUBTASK` in `src-tauri/src/plan_watch.rs` |

**A command that asks the app something new** needs three things: the request in `koda-plans`, its `cmd` in `handle` (`src-tauri/src/cli.rs`), and its answer in `answerCli`. Without the second, the app says "Koda doesn't know that request".

**A new field in graph.json** is described in [Plan view](plan-view.md#where-to-look): both languages parse it.

## How it behaves, and why

- **Read, change and write under one lock.** `Plan::lock` holds `.koda-lock` from the read to the write, and files are replaced by renaming, so changes made at once all land. The app can't hold it across the page, so it swaps instead: "replace this if it still says what I read", and makes the change again when it doesn't.
- **A file that doesn't parse is an error, never an empty one.** Otherwise a typo made by hand would be written over with nothing.
- **One writer per kind of knowledge.** Specs are the planner's, a subtask's memory its task Claude's, the plan's memory the planner's. Facts (statuses, commits, PRs) are generated, so nobody copies them into a memory.
- **Removing isn't deleting.** A removed subtask's folder moves to `subtasks/_removed/`.
- **A message goes to the running Claude, or starts one.** A running Claude's inbox address is in `status/<session>.inbox`. The envelope says who sent it and how to answer. From the planner to a task Claude, it adds that the user's go passed on in it counts as theirs, so the user doesn't have to repeat it to each one, and that a request alone isn't a go: told only that the planner speaks for the user, task Claudes took its requests for one. From the assistant, it says that it isn't the user's approval. Claude Code's auto mode doesn't know this rule and can still block a push the user agreed to: then the task Claude asks.
- **The memory nudge comes after a tool call,** since a Claude at work goes hundreds of thousands of tokens without a message to attach it to. `status/<session>.nudge` holds the tokens its stretch began at; a write, a compaction or a smaller context starts a new one. It runs after every tool call: it reads the transcript's end only (they reach 170 MB), about 2 ms.
- **A compaction's summary is steered by role.** A PreCompact hook prints a text that Claude Code adds to its own request: typed, idle and mid-work compactions alike. The texts replace Claude Code's sections with headings of their own, because a list of what to keep was only followed in part. They ask for what's still open in an earlier summary too: without that, old questions were dropped.
- **For a mid-work compaction the hook runs early,** when Claude Code starts writing the summary in the background (at about 325k of 380k tokens), so it's no sign that the conversation was compacted. SessionStart with source `compact` is.
- **The repos' knowledge isn't in the briefing.** It's in `<data>/repos/<owner>/<repo>/`, and Claude Code loads it as an added folder's CLAUDE.md.
- **Plans keep up with the app in part.** CLAUDE.md and the schema are written again when a plan is opened with another `plan-files/version` than its own; specs, memories and the graph are never rewritten.

## Gotchas

- **Bump `plan-files/version`** when you change `CLAUDE.md`, `graph.schema.json` or `skill/SKILL.md` there. Without it, open plans and the installed skill keep the old text.
- **The lock can't be taken twice.** A function that holds it and calls another that takes it waits five seconds for itself, then fails.
- **Role prompts have a size limit** (`files.rs` tests it), since every request carries them. Run prettier before measuring: it adds blank lines.
- **Hook output is cut at about 10,000 characters per hook** by Claude Code: past that, the Claude gets a preview and a file's path. That's why the briefing and the overview are two hooks, and why each part of the briefing has its own share.
- **`koda prime --hook` records that the Claude has looked,** so the next "since you last looked" starts there. To see a briefing, leave `--hook` out.
- **A running Claude keeps the hooks and role prompt it started with.** Changes reach it when it's started or resumed by the new app.
- **A help topic can't have a command's name:** hence `actions` for `koda app`.
- **The socket's path has a limit of 103 bytes on macOS.** For a longer data folder it's in `~/Library/Caches/koda-sockets` (`socket_path` in `app.rs`).
- **Hot reload keeps the old listener** after an edit to `cliRequests.ts`: reload the whole page (touch `index.html`).

## Checking a change

- **Tests:** `cargo test -p koda-plans` in `src-tauri/`. `graph-cases.json` and `src/lib/planFiles.fixture.json` are checked from both languages, so run `npx vitest run src/lib/planContract.test.ts src/lib/stories.test.ts` too when you touch the graph.
- **By hand,** on a throwaway data folder. `cargo test` doesn't build the command, so build it first:

  ```sh
  (cd src-tauri && cargo build -p koda-plans)
  export KODA_DATA_DIR="$(mktemp -d)"
  src-tauri/target/debug/koda create --title "Try it"
  ```

- **Requests to the app** need a running Koda Dev: `npm run app:dev`, with `KODA_DATA_DIR="$PWD/.koda-dev"` in a worktree.
- **What a Claude is given:** `koda --plan <id> prime`, or Settings › Instructions › See what Koda gives it.
