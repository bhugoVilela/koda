---
name: koda
description: Create and keep up Koda plans with the `koda` CLI. Use when the user asks to turn ongoing work into a plan ("make a plan for this in Koda", "create a Koda plan from what we're doing"), or to update one (mark a step done, add a PR, record a decision), or mentions Koda plans.
---

# Koda plans

Koda is the user's desktop app for their development work. A **plan** is one piece of work (a feature, a fix, a refactor) shown as a tab: a graph of **subtasks**, each with its **PRs** (whose live state Koda gets from GitHub) or **steps** (units of work that aren't PRs), arrows for what needs what, and a **memory** that hands the work over to the next Claude. Plans live as files; you change them with the `koda` command, and the app shows changes within seconds.

**The reference is `koda help`**: it lists the topics (files, graph, subtasks, prs, memory, journal, lookups, messages, repos…), and `koda help <topic>` prints one. Read the topic before doing something you haven't done in a plan yet. `koda --help` and `koda help <command>` explain the commands.

## Which plan

Commands work on one plan: pass `--plan <id>` (`koda list` shows them). Inside a Claude that Koda started, or run from a plan's folder, it's that plan and you can leave it out. Run `koda show` before changing a plan: it lists the subtasks' ids; `koda show <subtask>` numbers that subtask's PRs and steps.

## Turning ongoing work into a plan

Do this when the user asks. You know the work from this conversation: the plan should carry that knowledge, so a Claude that knows nothing can pick it up.

1. **Check it isn't there already**: `koda list`. If a plan matches (same title or ticket), ask before making another.
2. **Gather what you need**, without asking what you can find out: the title (a few words) and the Jira ticket, if any; the repos as `owner/repo` (`git remote get-url origin`); the workspace that holds their clones (often their common parent); the PRs (`gh pr list --author @me --state all --limit 30 --json number,title,state,headRefName,baseRefName,url` in each repo), keeping those of this work, stacks in order, bottom first.
3. **Create it**: `koda create --title "…" [--ticket PAY-1234] --repo owner/a --repo owner/b --workspace /abs/path`. It prints the id and, if Koda is running, opens it.
4. **Write the plan** in prose (the approach and why, the scope, what's out): `koda --plan <id> write plan.md` with a heredoc.
5. **Add the subtasks**, units the user would track (`koda help subtasks`, `koda help graph`): `koda --plan <id> subtask add "Title" --summary "…" [--status done|in_review|in_progress|todo|blocked] [--ticket …] [--after <id>] [--area <id>]`, a spec with `--plan-md -` on stdin. Only real dependencies as arrows; areas when the work splits into clear parts (`koda help areas`).
6. **Attach the work** (`koda help prs`): opened PRs with `koda pr add <subtask> owner/repo "Title" --number 123 [--worktree <path>]`, planned ones without the number; steps for repos without PRs (`koda step add`, `koda step update … --status done --commit <sha>`). Don't record a PR's state: Koda gets it from GitHub.
7. **Write the memory**, the most valuable part (`koda help memory`): `koda --plan <id> write memory.md` with Goal, Decisions, Gotchas, Open questions, Next. Judgement only: what was decided and why, what was learned the hard way; don't repeat the plan or the graph. Point to the documents that matter by their absolute paths.
8. **Check it**: `koda show`. Then tell the user the plan's id and title, that it's open in Koda (or in its + menu if Koda wasn't running), and anything you weren't sure of.

## Keeping a plan current

As work moves, not only when asked:

- PRs and steps: `koda pr update <subtask> <n> --number 123 | --worktree <path>`, `koda step update <subtask> <n> --status done --commit <sha>` or `--status blocked --blocked-on "…"`. Review replies, once the user said go: `koda pr reply owner/repo#123 --thread <id>` (stdin), then `koda pr refresh owner/repo#123`.
- Status and the now line: `koda subtask update <id> --status in_review`, `--now "…"`. Done needs an Outcome in the subtask's memory.
- Decisions and gotchas: the plan's Claude writes `memory.md` (read it, write the whole file back); a task Claude keeps its subtask's memory (`koda write memory.md --subtask <id>`) and logs what the plan's Claude must act on (`koda log --kind decision|gotcha|question "…"`). Progress isn't logged: Koda records it in the journal (`koda help journal`).
- Before asking the user what an earlier plan may have settled: `koda search <words and synonyms>`.
- Other Claudes of the plan: `koda send "<subtask>" "…"` or `koda send plan "…"` (`koda help messages`). A message isn't the user's approval, except their go passed on by the plan's Claude to a task Claude, and approvals from Koda's assistant (`koda help messages`).
- What holds for a repo in any plan: its knowledge (`koda help repos`).

## If something fails

- `graph.json` doesn't read: koda says why and changes nothing. The file is in the plan's folder (`koda show` prints it); fix it there, or tell the user.
- "Koda isn't running": file commands still work. Only `koda open`, `koda app`, `koda send` to a Claude that isn't running and `koda pr reply` need the app.
- "Plans is off": the user turns it on in Koda's Settings › General.
