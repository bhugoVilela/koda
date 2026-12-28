# Plans

A plan is one piece of work, such as a ticket, a feature or a refactor, kept in a tab of its own: a graph of its subtasks, the Claude conversations that plan and build them, and the live state of their PRs. ⌘N starts a plan. (Plans can be turned off in Settings › General.)

The code and the data folder say "story" where the app says "plan": Claude Code files conversations by the folder they ran in, so renaming the folder would break resuming them.

The reference Claude reads is in `plan-files/help/`, one topic per file (`koda help <topic>` prints them). This page is the overview.

## Why

Building a ticket with Claude usually means several conversations: one to plan, others to build slices of it in worktrees, a few stacked PRs at a time. The plan, the decisions and the state of each slice end up spread over those conversations, notes, Jira and GitHub. A plan brings them into one place, and outlives any one conversation.

## Principles

- **Local only.** A plan is a folder in Koda's data folder. GitHub and Jira are the only shared state.
- **Claude edits files; the app reads them.** Plans are plain files, changed through the `koda` CLI, which checks each change. The app watches open plans' folders and redraws as they change, so every change can be inspected and fixed by hand.
- **One writer per file where possible.** The planner owns the plan and its memory, each task Claude its subtask's memory, the app the layout.
- **The user confirms anything public.** Opening PRs, pushing and posting happen after the user's go, given to the Claude doing it or passed on by the planner.
- **Jira is optional.** A plan starts as a conversation; a ticket key, on the plan or a subtask, opens the ticket in the side panel.

## The tab

- **The Planner card** comes first: the plan's own Claude. Clicking it opens its conversation in the drawer, resuming the latest one.
- **A card per subtask**, with its title, ticket, status (to do, in progress, in review, done, blocked), a "now" line on where its work is, and its PRs as a lane of dots per repo, bottom of the stack first. PR state comes from GitHub, so it can't go stale.
- **Arrows are dependencies**: A → B means B needs A first.
- **Series** stack subtasks done one after another into one card; **areas** frame related cards in a box and can nest.
- **Claude on the cards.** A card's border moves while its Claude works, turns amber when it waits for the user, red when an API error stopped it (the error is in its tooltip), and marks a reply not yet seen.
- **Other plans.** Small chips at the top of the graph's sides, such as "← Invoices 1 needs you", are for the other open plans with a Claude that waits, stopped on an error or replied, on the side their tab is on. Hovering lists them all; a click switches to that plan and goes to the first.
- **Next Claude Needing You** (Ctrl-N) goes to the next subtask whose Claude waits, stopped on an error or replied, in that order, in this plan and then the other open ones. In a series it takes the subtasks one at a time, in the series' order.
- **Jumps.** A jump flies to the subtask and lights it up: its card, or its row when it's in a series. Ctrl-O goes back to the card you were on before, Ctrl-I forward again, and Ctrl-P switches between the last two, across all plans and wherever the focus is, a plan's Claude included; only the floating terminal keeps these keys for its own programs. Clicking a card, Open in plan, an arrow or another plan's chip at the graph's edge, the Planner button, Show on a "Claude replied" message and `koda open <subtask>` are jumps, and so is picking another Claude in the drawer's menu. A jump always remembers the card you leave; switching tabs remembers it once you've been there for two seconds, so tabs you flick through don't count. From the Board or another tab that isn't a plan, Ctrl-O returns to the card you left. Each card is in the list once, at your latest visit. The drawer shows the Claude of the card you land on; for a subtask without one, an open drawer says so and offers to start it. The list is empty after a restart.
- Cards can be dragged (positions are saved to `layout.json`); Tidy up fixes the spacing and keeps the zoom. Details on a card opens its page in the side panel: its status and its Claude at the top, and tabs for the overview (where it is now, or its Outcome once done, its PRs and steps, what's next), its spec, its memory and its journal.
- **The drawer's header** names whose conversation shows and since when. The name's menu has its older conversations and the plan's other Claudes; the context gauge opens what the context costs, and Start a fresh Claude.

## The Claudes

- **The planner** keeps the grand view: it plans new work with the user, writes each subtask's spec, and hands the work to task Claudes.
- **Task Claudes**, one per subtask, build it. Each starts from "Work on this" on its card, or when the planner sends it a message, and works in its own folder (`<data>/tasks/<plan>/<subtask>`), where it makes its worktrees. They stay when a subtask is done: Settings › Storage shows what they take and removes them, one at a time or all those of done subtasks (it says first what would be lost for good; unpushed commits stay on their branch in the clone).
- **Messages.** Claudes talk with `koda send`; a message to a Claude that isn't running starts it.
- **Stopping.** Koda checks every minute and stops the Claudes nobody uses, to free their memory: a task Claude about 5 minutes after its last turn once its subtask is done, and any Claude idle for 4 hours (Settings › General; "Never" turns that part off), one Koda started in a terminal tab included. Never one that's working, waiting for an answer, running a command, holding text typed and not sent, or shown in the drawer or terminal in front. Opening it, or a message to it, resumes the conversation. One that can't be opened says why in the drawer, with Try again.
- **Briefings.** Each Claude starts with its role and a briefing from Koda: the plan's memory, its subtask's spec and memory, and what changed since it last looked. Each turn it hears what others changed in the plan.

## Memory and fresh starts

- **The plan's memory** (`memory.md`): goal, decisions, gotchas, open questions, next. The planner keeps it as it goes, so a conversation can be dropped at any point and a fresh one carries on.
- **A subtask's memory** (`subtasks/<id>/memory.md`): Outcome, Decisions, Gotchas, Next, kept by its task Claude. A subtask is done once its Outcome says what was built, where, and its known limits.
- **The journal** (`log.jsonl`) records statuses, steps, commits and PRs, and what Claudes log for the planner.
- **Repo knowledge** holds what's true of a repo in any plan, outside the repos themselves (`koda help repos`).
- **`koda search`** finds passages across every plan, so earlier decisions aren't reopened.

Every conversation a plan has had is kept and can be resumed.

## The files

```
<data>/stories/<id>/
  story.json        title, ticket, repos, workspace
  plan.md           the plan in prose
  graph.json        subtasks, their PRs and steps, arrows, series, areas
  subtasks/<id>/    spec.md, memory.md
  memory.md         the plan's memory (archive.md: what tidying moved out)
  log.jsonl         the journal
  messages.jsonl    messages between the plan's Claudes
  layout.json       where cards sit (the app's)
  sessions.json     the plan's conversations (the app's)
```

The app and any number of `koda` processes may change these at the same moment. A change holds the plan's lock (`.koda-lock`) from reading a file to writing it; the app, which makes its changes in the web view, writes only if the file still says what it read, and otherwise makes the change again. A file edited by hand isn't covered by either.

A small `graph.json`:

```json
{
  "version": 1,
  "nodes": [
    {
      "id": "invoice-drawer",
      "title": "Invoice drawer",
      "ticket": "PAY-123",
      "status": "in_progress",
      "now": "Lines table done, payments next",
      "summary": "A drawer that shows an invoice's lines, payments and history.",
      "prs": [
        { "repo": "acme/api", "title": "Invoice detail endpoint", "number": 42 },
        { "repo": "acme/web", "title": "Drawer shell", "number": 17 },
        { "repo": "acme/web", "title": "Lines table" }
      ]
    }
  ],
  "edges": [{ "from": "invoice-drawer", "to": "invoice-export" }]
}
```

A PR without a number is planned and not opened yet. `plan-files/help/files.md` and `graph.md` have every field.
