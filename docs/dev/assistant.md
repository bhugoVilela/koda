# Assistant

The bar that opens over any screen with ⌘K: your own Claude Code, run without a terminal, in a chat Koda draws itself. It answers questions about your plans and PRs, runs Koda's actions, and passes messages to planners.

**[src/assistant/README.md](../../src/assistant/README.md) is the reference:** each layer, how Claude Code is run, and what to do when Claude Code changes. Read it before changing anything below the UI. This page says where to start.

## How it fits together

Rust (`src-tauri/src/assistant.rs`) runs `claude` and passes lines both ways without reading them. `protocol.ts` turns lines into a conversation (`model.ts`) and what you do into lines. `assistant.ts` ties them together, and `ui/` draws the model.

## Where to look

Files are in `src/assistant/` unless a path says otherwise.

| To change | Look in |
| --- | --- |
| What it knows and how it behaves | `plan-files/roles/assistant.md` |
| What it may do without asking | `role.ts` |
| Anything about Claude Code's format | `protocol.ts`, and nowhere else |
| The panel, its size and folding | `ui/AssistantBar.tsx`, `ui/bar.css` |
| Messages, tool rows, permission prompts | `ui/Thread.tsx`; how rows are grouped and named, `ui/view.ts` |
| Streaming text | `ui/Reply.tsx` |
| Commands typed with `/` | `ui/commands.ts`, `ui/SlashMenu.tsx` |
| Images and files | `ui/attach.ts`, `ui/Attachments.tsx` |
| Questions it asks | `ui/questions.ts`, `ui/Question.tsx` |
| File changes as diffs | `changes.ts`, `ui/Change.tsx` |
| Messages from planners, and approvals passed to them | `incoming.ts`, `approvals.ts` |
| What it can do in Koda | the actions in `src/lib/actions.ts` ([App shell](app-shell.md)): a new one is there for it with no more work |

## How it behaves, and why

- **It works in auto mode,** so most things run without a prompt. What can't be undone (merging, force-pushing, removing) always asks, by `ask` rules that win over any "Always allow".
- **It never says yes for you.** A planner takes a message as your approval only when Koda confirms the words were yours (`approvals.ts`).
- **The app closes the bar when an action shows something,** as it would be underneath.

## Gotchas

- **Lines of a kind Koda doesn't know are ignored,** since Claude Code adds them often. If something is missing from the chat, look at the raw lines first.
- **Fixtures are real sessions.** Read through new ones before committing: they can hold your email, tools and instructions.
- **A page that's covered doesn't get animation frames,** so the reveal and the spring stall. Keep the window visible when checking them.

## Checking a change

- `npx vitest run src/assistant` replays recorded sessions through the protocol.
- `npm run assistant:live` does the round trips with your real `claude`, and costs a little.
- In Koda Dev, `.koda-dev/assistant/pipe.log` (`~/.koda-dev/assistant/pipe.log` for the clone's) says what went each way and when, never what was said.
