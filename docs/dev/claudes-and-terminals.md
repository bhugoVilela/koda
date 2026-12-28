# Claudes and terminals

How Koda starts, resumes and stops the planner and the task Claudes, how it knows what each is doing, and the terminals they're drawn in: a plan's drawer, and the floating terminal (Ctrl-\) with your own shells. What a Claude is told about its plan is [Plans and the `koda` command](plans-and-koda.md). Reviews run Claude without a terminal ([Board and reviews](board-and-reviews.md)), and so does the [Assistant](assistant.md).

A "session" is one Claude Code conversation, named by its id. A plan's are listed in its `sessions.json`; the planner's have no subtask.

## How it fits together

1. **The page decides what to open.** `prepareInApp` in `src/lib/stories.ts` picks the conversation (or a new id), its folder, the folders to add and the system prompt: an `InAppLaunch`. It goes in the drawer's state, `r.planDrawer[<plan>]`.
2. **`ClaudeTerminal.tsx` draws it** with xterm.js, and asks for `pty_story_claude` when it mounts.
3. **`src-tauri/src/pty.rs` runs it** in a pseudo-terminal, or attaches to it when it's already running, first replaying its recent output. The process belongs to the app, not the page: switching tabs or reloading the page leaves it running. Quitting Koda ends it.
4. **`src-tauri/src/terminals.rs` works out the launch:** folders, environment (`story_env`), permissions (`story_allowed_tools`) and settings (`status_settings`). `story_args` in `pty.rs` puts the arguments together.
5. **Hooks report back.** Those settings make Claude Code write its state to `status/<session>` in the plan's folder as it works. `plan_watch.rs` sees the file change, and the dots on tabs and cards follow.

## Where to look

| To change | Look in |
| --- | --- |
| Which conversation opens, new or resumed | `prepareInApp`, `openInDrawer`, `openPlanner`, `startTask` in `src/lib/stories.ts` |
| A Claude started by a message | `startWithMessage` in `stories.ts` |
| The arguments `claude` gets | `story_args` in `src-tauri/src/pty.rs` |
| Its environment, permissions and folders | `story_env`, `story_allowed_tools`, `story_dirs` in `src-tauri/src/terminals.rs` |
| Its hooks | `status_settings` in `terminals.rs` |
| What a state means on screen | `parseStatus`, `liveStatus`, `wantsMe` in `stories.ts`; the dot, `ClaudeStatus` in `src/ui/common.tsx` |
| The role prompts | `plan-files/roles/planner.md` and `task.md`; put together with the user's own by `systemPrompt` in `stories.ts` |
| Settings' "See what Koda gives it" | `src/lib/givenContext.ts` |
| The drawer's head and list of conversations | `src/ui/DrawerHead.tsx` |
| The drawer's place and states | `src/ui/StoryPage.tsx`, `setDrawer` in `stories.ts` |
| How full a conversation is | `src-tauri/src/sessions.rs`; the gauge, `ContextGauge` in `common.tsx` |
| Colours, links, copy and paste in every terminal | `src/ui/xterm.ts` |
| Files dropped on a terminal | `src/ui/fileDrop.ts` |
| Keys in a drawer | `ClaudeTerminal.tsx`; in the floating terminal, `src/ui/ShellTerminal.tsx` and `src/lib/kittyKeys.ts` |
| The floating terminal's tabs | rules, `src/lib/shellTerminal.ts`; actions, `openTerminalTab` and its neighbours in `src/lib/views.ts`; shells, `pty_shell` in `pty.rs` |
| A script a tab runs first | `FirstRuns` in `pty.rs`, `script_text` in `terminals.rs` |
| Stopping idle Claudes | when, `src-tauri/src/idle.rs`; which are in front of you, `src/lib/idleClaudes.ts` |
| The Claude Code version Koda needs | `CLAUDE_CODE` in `src/lib/claudeCode.ts` |

## How it behaves, and why

- **A Claude starts without a message.** Its role and briefing arrive as system prompt and hooks, and it waits for the user. The only first message is a request: "Work on this", or `koda send`.
- **A conversation without a transcript starts again under the same id.** Claude Code writes one only once something was said, and `--resume` fails without it (`has_transcript`).
- **`--system-prompt-snapshot off`.** Claude Code otherwise keeps the system prompt of a conversation's first request for good, and a change in Settings › Instructions would never reach a resumed one.
- **`koda` in a Claude is this app's.** `<data>/bin` is first on its PATH, so a Claude in Koda Dev talks to Koda Dev.
- **Its plan's files are editable without asking;** everything else follows the user's own permission settings.
- **Only the repos' knowledge loads from the added folders.** Claude Code would load the CLAUDE.md of every one; `with_quiet` leaves out the checkouts' and the plan's.
- **The states:** ready, working, waiting (a question or a permission), done, error, ended. Interrupting gives no Stop hook, so `Interrupt` and `StopFailure` have hooks of their own; without them a Claude looks busy for ever.
- **Stopping frees memory and loses nothing.** A done subtask's Claude stops after five minutes, any other after the time in Settings, unless it's in front of you or something still runs in it. Clicking its card resumes it.
- **Koda's shortcuts win in a drawer.** In the floating terminal, some are left to the program ([App shell](app-shell.md)).

## Gotchas

- **Running Claudes keep the settings they started with.** Stop and resume one to try a change to its hooks, arguments or prompt.
- **`--allowedTools` takes any number of values,** so anything positional after it is read as a tool.
- **Don't load a repo's settings where someone else's code is checked out.** A `.claude/settings.local.json` committed in a PR can hold hooks, and they run before Claude has read a line. Koda's reviews load neither project nor local ones (`accessArgs` in `src/lib/claude.ts`).
- **A terminal keeps only its last 2 MB** (`KEEP_BYTES`) for replaying. Modes a program set at its start can be gone from it after a long session.
- **A size change redraws Claude Code.** After attaching, the terminal is resized by a row and back; without that the replayed screen can be garbled.
- **A shell's program name can't be trusted for "is it busy":** in a pipeline it goes when the first program exits. Use `ShellInfo.busy`.
- **Ctrl-Z never reaches a Claude** (`without_ctrl_z`): with no shell around it, it would stay suspended. If `kittyKeys.ts` ever encodes Ctrl keys, that needs to know the new form.
- **macOS asks for folders in Koda's name** when a command a Claude ran reads Desktop or Photos. It isn't Koda.
- **The environment is the login shell's, read when Koda starts** (`src-tauri/src/env.rs`). A tool installed since isn't on the PATH until `env_reload`.

## Checking a change

- **Tests:** `cargo test` in `src-tauri/` for the launch (`pty.rs`, `terminals.rs` and `idle.rs` have theirs at the end). `npx vitest run src/lib/stories.test.ts src/lib/stuckDrawer.test.ts src/lib/shellTerminal.test.ts src/lib/kittyKeys.test.ts` for the page's side.
- **By eye:** `npm run app:dev`, make a plan (the recipe is in [Plan view](plan-view.md#checking-a-change)), open its planner, and check each way in: a new conversation, one that's running, one resumed after quitting, and one started by `koda send`.
- **What it was launched with:** `ps -ax -o command | grep -- --session-id` (or `--resume`) shows the arguments; `cat <plan's folder>/status/<session>` shows its state.
- **Use a new Claude Code with care.** Its hooks, flags and transcripts do change. Raise `CLAUDE_CODE.min` only when a launch needs something newer.
