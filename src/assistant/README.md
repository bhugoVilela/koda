# The assistant's engine

Koda's assistant is the user's own `claude`, run headless, and shown in Koda's own chat UI. Claude Code's
headless protocol (stream-json) changes, so it's kept behind narrow seams, with each layer knowing only its
own job:

1. **Rust, a dumb pipe** (`src-tauri/src/assistant.rs`): starts one `claude` in `<data>/assistant/` with
   the arguments it's given, writes lines to its stdin, and emits its stdout lines (`assistant-line`) and
   its end (`assistant-exit`). It knows nothing of what the lines say. It also reads a session's transcript.
2. **The protocol** (`protocol.ts`): stream-json lines in, the conversation model out; the user's actions
   (send, answer a permission prompt, interrupt) out as lines. Pure functions. **The only file that knows
   stream-json.**
3. **The model** (`model.ts`): what the UI renders: messages, streaming text, tool calls with input, output
   and duration, permission prompts in the flow, interruptions, errors, the turn's status, the session id.

4. **The bar** (`ui/`): the React UI, rendering only the model. `AssistantBar.tsx` (the panel: input on
   top, which wraps and grows to 8 lines; the panel's height and its top part's, on one spring; folding, keys),
   `Thread.tsx` (messages, tool rows, permission prompts), `Reply.tsx` (streaming markdown), `view.ts` (pure: exchanges, grouped tool rows, labels), `open.ts`
   (open/closed, for the app menu's ⌘K and ⌘⇧K), `keys.ts` (the shell's keys in the input: Ctrl-W, Ctrl-U,
   Ctrl-←/→ by a word, and Ctrl-L, which folds the thread but for an exchange in progress and keeps the
   conversation), `bar.css`.

5. **The role** (`role.ts`): who the assistant is and what it may do, as its launch arguments: Koda's
   role prompt (`plan-files/roles/assistant.md`), its permission mode (`auto`, the user's choice: writes run
   without a prompt), the `ask` rules for the few irreversible things that always prompt (merges, deleting or
   archiving a repo, changing its visibility, forced pushes, hard resets, `koda … remove`) and for `koda approval send`, the reads that
   skip auto mode's own check, the user's instructions (Settings › Instructions), the tools the bar can't show
   (plan mode), and its memory: Claude Code's own auto-memory, kept in `<data>/assistant/memory/`, so Start
   fresh keeps it. `koda` knows it's run by the assistant from `KODA_ASSISTANT` (set by Rust), and a
   planner's message says so.

6. **Messages from plans** (`incoming.ts`): `koda send assistant "…"` (a planner answering, usually) asks
   the app (`cmd: "assistant"` in src/lib/cliRequests.ts), which hands it to `Assistant.deliver`: a turn
   now when Claude is idle, by starting it (resuming) when it isn't running, and after the turn in
   progress otherwise (queued here, not in Claude Code, so it never lands mid-reply). Its Claude reads an
   envelope (who sent it, that it isn't the user's approval, the command that answers); the model's user
   item gets `from`, and after a restart the envelope in the transcript is read back (`withSenders`), so
   the bar labels it again. A turn ending or a message arriving while the bar is closed puts a dot on the
   title bar's mascot (`hasNews` in view.ts, `markUnread` in open.ts).

7. **Attachments** (`ui/attach.ts`, `ui/Attachments.tsx`): images and files dropped on the bar (any of the
   window while it's open, through `listenFileDrops`) or pasted into its box. Images go to Claude as image
   blocks; other files and folders by their paths, which Claude reads with its own tools (`Read` is free for
   the assistant). The model's `UserItem.attachments` holds them; `messageBlocks`/`messageContent` in
   `protocol.ts` write and read them (the image, an `[Attached image: <path>]` line when it came from a file,
   `[Attached file|folder: <path>]` lines, then the words), so the transcript gives them back after a
   restart. A paste that holds files copied in Finder is attached by their paths, read natively
   (`clipboard_files`: the page sees only names); an image with no file behind it (a screenshot) as an
   image; text pastes as text even when an app adds a picture of it. Images are fitted in the page before
   sending (longest side 2000 px, at most 3.75 MB, HEIC/TIFF/BMP converted); up to 10 images and 20
   attachments a message; image files over 50 MB are refused (Rust's `assistant_file_bytes` too).

8. **Commands and the model** (`ui/commands.ts`, `ui/SlashMenu.tsx`): typing `/` opens a menu under the input
   with Claude Code's commands that make sense here (`/compact [what to keep]`, `/context`, `/usage`, also
   found as `/cost`), `/model` (the model list) and `/clear` (Koda's Start fresh); ↑↓, Tab, ⏎, esc. Claude
   Code's own run between turns (`Assistant.command` → `runCommand`); the model has them as
   `CommandItem`s (what they printed, as markdown) and a `CompactedItem` where the conversation was
   summarised. Messages never run commands: one starting with `/` goes as words (`asWords`). The model is
   chosen in the bar (the footer names it) and kept in Koda's settings (`assistantModel`, "" for Claude
   Code's default): `--model` at each start, `set_model` for a running Claude (`chooseModel` in pipe.ts).
   What Claude Code offers (models, commands) comes from `initialize` at each start, kept in
   `<data>/assistant/claude.json` for before Claude starts.

9. **File changes** (`changes.ts`, `ui/Change.tsx`): a call that edited a file (Edit, Write, NotebookEdit) has its
   `ToolItem.change`, a `FileDiff` as in Koda's PR diffs: its row says `+12 −3` and expands to the diff, drawn
   with Koda's own rows (`Hunks` in src/ui/DiffView.tsx). An edit that asks has its `PermissionItem.edit`, and
   the prompt shows what it would do before Allow: the bar reads the file as it is (`nativeFiles.text`) and
   `previewEdit` compares, so writing over a file shows the lines it loses. A file that can't be read (binary,
   over 2 MB) is said so. Files written by shell commands aren't shown as diffs: nothing says what they changed.

10. **The log** (`log.ts`): `<data>/assistant/pipe.log` says what kind of line went each way and when (starts,
    control requests and our answers, tool calls by id, results, exits, writes that failed, the window hidden or
    shown), for finding out why a turn stalled. Never what was said: `traceOut` and `traceIn` in `protocol.ts`
    choose the words. An error's text and the end of a dead Claude's stderr are there, cut. At 256 KB it becomes
    `pipe.1.log`. A `can_use_tool` with no `control_response` after it is a prompt nobody answered.

11. **Approval in the user's words** (`approvals.ts`): a planner may take a message as the user's approval only when
    Koda confirms it. The assistant runs `koda approval send --plan <id>`, giving no words: `Assistant` recognises
    that command's prompt (only that exact form, nothing chained), takes the words from what the user typed in the
    bar (`heard`: a whole message, this run of the app, this conversation; not a plan's message, a clicked
    suggestion or the transcript) and shows Koda's own prompt with them and the plan (`PermissionItem.approval`).
    Allow makes a grant, good for one send to that plan within a minute; the command picks it up over the CLI's
    socket (`cmd: "approval"`) and delivers it with an envelope that gives an id. The envelope proves nothing, since
    any Claude can write one: the planner runs `koda approval check <id>`, and the app answers from its memory with
    the words, and says when it was checked before, so the same message sent again isn't a new go-ahead.
    Nothing is on disk, where a Claude could write it, so a restart of Koda ends what it can confirm
    (the planner then asks the user). It guards against Claudes that write messages, files or requests, not
    against a program that replaces Koda or its `koda`.

12. **Questions** (`ui/questions.ts`, `ui/Question.tsx`): Claude's AskUserQuestion is a `QuestionItem`, in place of its
    tool call: a card that asks its questions one at a time. ↑↓ or a number moves to an option (with several to
    pick, a number or Space ticks it), ⏎ answers, ← goes back a question; a click answers too, and what's typed in
    the input is an answer in the user's own words (added to what's ticked). Skip tells Claude so, and it carries
    on; so does a message with something attached, since an answer is only text. No answer counts as the user's
    words for an approval (`heard`), typed ones included: without the question they could say yes to anything.
    Answered, the card stays as what was asked and answered, after a restart too.

`assistant.ts` ties them together (the `Assistant` class: start, resume, send, answer, interrupt, Start
fresh) behind two interfaces, a `Pipe` and a `SessionStore`; `pipe.ts` has the app's: Rust's commands, and
`<data>/assistant/session.json`. The UI uses only `Assistant` and `model.ts`.

## How Claude Code is run

See `launchArgs` in `protocol.ts`. What isn't obvious (Claude Code 2.1.353):

- Permission prompts reach us only with `--permission-prompt-tool stdio`; `--permission-prompts host` alone
  denies them all. They come as `control_request` `can_use_tool`, answered with a `control_response`
  (`allow` with `updatedInput`, plus `updatedPermissions` for "Always allow"; `deny` with a message). An
  interrupt cancels an open one with `control_cancel_request`.
- AskUserQuestion comes as a `can_use_tool` too, in every permission mode: `allow` with the input plus `answers`
  (`{<question's text>: <answer>}`, several labels joined with ", ", or any other text) answers it, `deny` with a
  message says it wasn't. Its result has them structured (`toolUseResult.answers`), in the transcript as well
  (checked in 2.1.354).
- "Always allow" writes the suggested rule to `<data>/assistant/.claude/settings.local.json`: the
  assistant's own, not the user's. A file write through a shell redirect is asked about even when a rule
  allows the command.
- `--resume` doesn't replay the conversation on stdout, so after a restart the history comes from Claude
  Code's transcript of the session (`fromTranscript`). A session with no transcript can't be resumed.
- The session id arrives in the first `system` `init`, which comes only after the first message.
- `--verbose` is required with stream-json output in `-p` mode.
- A user message's content may be content blocks: `image` blocks (base64) are taken as they are by stdin.
  Claude Code fits a large image itself (2500 px → 1932 px JPEG) and keeps the fitted one in the transcript,
  saves the original under its temp folder (`/tmp/claude-<uid>/<project>/<session>/images/<n>.png`) and
  adds an `isMeta` user message `[Image: source: <that file>]` (skipped by `fromTranscript`). The live
  stream doesn't echo the message.
- `--permission-mode auto` works headless, resumes included (tried with Opus, Sonnet and Haiku): commands and edits
  run with no `can_use_tool`, and `ask` rules still send one, for a chained command too. Claude Code's own check
  may show as `system` `permission_check_status` (ignored); what it refuses comes as `system`
  `permission_denied`, not as a prompt, so the row says denied (checked in 2.1.354).
- Permission rules: `Bash(cmd *)` matches `cmd` alone and `cmd …`, not `cmdx`; a command chained after an
  allowed one is checked on its own. Rules with a wildcard in the middle would match more than they mean,
  so the role prompt puts `--plan <id>` after Koda's commands (`koda show --plan <id>`), and the other form
  goes through auto mode's check. `Read` alone allows reading any file.
- On a file edit outside its folders, Claude Code suggests `setMode acceptEdits` and `addDirectories`, for the
  session (in auto mode the edit usually just runs). Sent back as they are, edits then run without asking in
  every folder it works in, Koda's data folder (`--add-dir`, the plans' files) included. `sessionEdits` in `protocol.ts` grants `Edit(//folder/**)` for the
  session instead (it covers Write too), so the button does what it says (checked in 2.1.354).
- `ask` rules (in `--settings`) win over `allow` rules from anywhere, the assistant's own
  `settings.local.json` included, so a merge asks even after an "Always allow"
  of a broader rule like `gh pr *` (checked in 2.1.353). They get no "Always" suggestion.
- A file edit's result (`tool_use_result` live, `toolUseResult` in the transcript, the same) is structured: Edit
  and Write give `filePath` and `structuredPatch` (hunks of ` `/`+`/`-` lines); a new file has `type: "create"`,
  an empty patch and its `content`; NotebookEdit gives `old_source`, `new_source`, `cell_id`. A failed one is a
  string. The permission request has only the tool's input, no diff, and its `description` is the file's name.
- `initialize` (a `control_request`, as the Agent SDK sends first) answers with Claude Code's models
  (`value` for `--model`, `resolvedModel`, `displayName`, `overflow` for older ones) and commands, and more
  about the user (account, skills) that Koda doesn't keep.
- A message `/name args` runs the command `name`; with a space before the slash it's words to Claude.
  Local commands (`/context`, `/usage`; `/cost` is `/usage`) answer with an assistant message whose model is
  `<synthetic>`, then a `result` with `num_turns: 0`. It also carries `context_usage`, structured, which
  Koda doesn't read.
- `/compact`: `status` `compacting`, then `status` null with `compact_result` `success`|`failed`
  (+`compact_error`), a `compact_boundary` (`compact_metadata`: `trigger` manual|auto, `pre_tokens`,
  `post_tokens`), a replayed summary user message (not shown), a replayed `<local-command-stdout>` with
  `local_command_run`, and sometimes the previous command's synthetic output again (ignored). Older
  messages stay in the transcript: the bar keeps showing them above the marker.
- `set_model` (a `control_request`) switches from the next API request, mid-turn too; its answer is the
  resolved model, or an error ("Model 'x' not found"). Claude Code records it as a `/model` command. `/model`
  typed in `-p` is "for this session only", so Koda passes `--model` at each start instead.
- In a transcript, a command is a user `<command-name>…<command-args>` message (after an `isMeta` caveat)
  and its output a `system` `local_command` record; `fromTranscript` reads both, and `compact_boundary`.
- `/clear` emits `conversation_reset` and moves to a new session id; Koda's Start fresh does that itself.
- `autoMemoryDirectory` (in `--settings`) moves Claude Code's memory; writes there don't ask, and every
  session loads its `MEMORY.md`.

## When Claude Code changes

The fixtures in `fixtures/` are real sessions recorded from the installed `claude`, cleaned of anything
personal (`clean` in `testing.ts`), and `protocol.test.ts` replays each one into the model. To check a new
Claude Code against them:

```sh
npm run assistant:live     # the round trips with the real claude: a message, tools, prompts, interrupts, an error, a resume, commands
npm run assistant:record   # the same, rewriting fixtures/ from them; then npm test, and fix protocol.ts
```

Then raise `CLAUDE_CODE.tested` in `src/lib/claudeCode.ts` to that version. When a line of a kind Koda knows lacks
what it reads from it, or isn't JSON at all (`readable` in `protocol.ts`), the bar says so once per run, naming the
running version and that one. Kinds of line it doesn't know are ignored without a word, since Claude Code adds them often.

Both cost a little (about 12 short conversations). Before checking in new fixtures, look through them for
anything that shouldn't be public: `clean` cuts `/context` after its totals (below, it names the user's MCP
tools and skills), drops `context_usage` and the `initialize` answer's account and skills, and cuts a
compaction's summary (it retells the system prompt: the user's instructions, their email). It leaves
session, message and request ids as they were: the ones checked in were swapped for made-up ones of the same shape.
