# Board and reviews

From GitHub to a posted review: checking for PRs, the Board's columns, running a review with Claude, the review page and its diff, posting, and what changed since. Also My PRs, handing its comments to a Claude, and reviewing a worktree before it's pushed (Local review).

A PR's key is `owner/repo#123`. A "round" is one finished review; a "finding" is one thing it found, with the comment to post. "Me" in the code is whoever is signed in to `gh`.

## How it fits together

1. **Checking.** `poll` in `src/lib/polling.ts` asks GitHub every few minutes, and when the window gets the focus: a search for the PRs, then their threads in one query (`src/lib/github.ts`). What it finds is a `PrSnapshot` per PR, saved in `state.json`.
2. **Sorting.** `classify` in `src/lib/classify.ts` gives each snapshot its column, from the snapshot alone. `diffSnapshots` compares two checks for notifications and follow-ups.
3. **Reviewing.** `startReview` in `src/lib/reviewQueue.ts` queues it. `execute` makes a worktree at the PR's head (`ensureWorktree` in `src/lib/repos.ts`), then `runReview` in `src/lib/reviewer.ts` runs `claude -p` with a JSON schema for the answer (`src/lib/claude.ts`). The round is saved as `reviews/<pr>/round-<n>.json`.
4. **Editing.** `src/ui/ReviewPage.tsx` shows the latest round. What you tick and rewrite are drafts in `state.json`, never the round itself.
5. **Posting.** `post` in `src/lib/posting.ts` takes the PR off the Board at once, waits out the Undo time, then sends one GitHub review.
6. **Since then.** When the head moves, `src/lib/checks.ts` works out in the background whether the author changed anything or only brought in the base branch.

## Where to look

| To change | Look in |
| --- | --- |
| Which PRs are found | `searchPrs`, `searchMyPrs` in `src/lib/github.ts`; which list one is on, `listOf` in `classify.ts` |
| Which column a PR is in, and the reason on its card | `classify` in `classify.ts` |
| The columns' names, help and order | `COLUMNS` in `src/ui/Board.tsx`; a card, `Card` there |
| Notifications | `handleEvents` and `notifyMine` in `polling.ts` |
| Keys on cards | `src/ui/cardKeys.tsx` |
| What the reviewer is told | `INSTRUCTIONS`, `firstPrompt`, `followUpPrompt` in `reviewer.ts` |
| What a finding holds | `REVIEW_SCHEMA` in `reviewer.ts`, `Finding` in `src/lib/types.ts` |
| What the reviewer may do | `accessArgs`, `READ_ONLY_TOOLS` in `claude.ts` |
| Automatic follow-ups | `followUpWhenQuiet`, `runDueFollowUps` in `reviewQueue.ts`; what sets one off, `authorBack` in `diffSnapshots` |
| What became of my comments, and the suggested Approve | `src/lib/commentChecks.ts`; `approveSuggested` in `posting.ts` |
| The review page | `ReviewPage.tsx`: `FindingCard`, `PostBar` (`ReviewBar`, or `ClaudeBar` on your own PR) |
| Comments, Approve and what GitHub gets | `post` in `posting.ts`; the Undo toast, `undoable` in `src/lib/optimistic.ts` |
| The diff | `src/lib/diff.ts` to read it, `src/lib/highlight.ts` for colours, `src/ui/DiffView.tsx` to draw it |
| "Nothing changed since your approval" | `checkReapproval` in `src/lib/reapproval.ts`, `src/ui/Reapproval.tsx` |
| Changing findings from the review's conversation | `src/lib/reviewEdits.ts`, for `koda review` |
| Improve from feedback | `src/lib/feedback.ts` |
| My PRs: stacks and status | `groupMine`, `classifyMine`, `myStatus` in `classify.ts`; `src/ui/MyPrs.tsx` |
| Address comments, and findings sent to a Claude | `src/lib/address.ts` |
| Local review | `src/lib/localReview.ts`, `src/ui/LocalReview.tsx` |

## How it behaves, and why

- **Columns say whose move it is.** Waiting on author: you've had your say. No rush: the author has work for someone else, or it's approved. Likely ready: the author answered you. Unblock someone: the rest. They're checked in that order, so a coworker's request for changes wins over an answer to you.
- **A push counts as an answer only if it changed code.** Merging the base branch moves the head too. Until the background check has run, or when there's no local clone, time decides.
- **"Did anything change?" isn't a diff of two commits,** which would show everything merged from the base. The approved changes are replayed onto today's base with `git merge-tree`, and the result is compared with today's PR.
- **The Board shows what you did before GitHub confirms it.** A post is an `Override` that every check applies again, until one that started after GitHub answered. A failure puts the PR back with your drafts.
- **Comments outside the diff go in the review's body,** as links: GitHub refuses a whole review for one comment on a line it doesn't have.
- **A review runs in its own worktree,** in Koda's data folder, under refs of its own (`refs/review-assistant/`). Your clones' branches and files aren't touched. Leftover worktrees are swept once per launch, except those with uncommitted work.
- **The reviewer reads and doesn't write,** unless the user gives it full access in Settings. Only the user can: a Claude can't change that setting with `koda app`.
- **New commits restart a running review** at the new head. An automatic follow-up is dropped instead, and runs again when the author is quiet.
- **An automatic follow-up waits until the author has been quiet for five minutes** (`QUIET_MS`), so a burst of pushes and replies costs one run. What's waiting is in `state.json` (`followUpDue`) and starts right after a check. A reply starts none when every comment of mine was already fixed in the code.
- **Approve is suggested only when every comment I left led to a code change.** My comments are read from GitHub, not from what Koda posted, so ones written there count. The reviewer says what became of each. One it leaves out, or calls fixed with no push since, is "unclear", and anything unclear or answered without a change means no button: the card says what to check. Nor is there one with a medium or high finding I haven't decided on (posted, dismissed, or left out when posting), a colleague's open feedback, or CI failing, and the card gives that as the reason.
- **Colleagues' comments outside the diff are judged by the reviewer too** (a review's own text, the conversation); the ones on lines by their threads, as for No rush. One that's open or unclear stops the suggestion, and so does one written after the round read the discussion, until the next follow-up. CI often posts as a person: the reviewer marks such text automated, and later posts by someone whose comments were all automated don't count. None of this moves a card to another column.
- **The suggestion is for the commit the round read.** A code push, or a new comment of mine, takes it away. Only the base branch coming in doesn't, as with Re-approve.
- **Address comments sends to the Claude that owns the PR** in a plan, or to a new one in a worktree for the stack. It's asked to show what it would push and reply before doing it.
- **Findings go to the Claude of the subtask that lists that PR** (`findingsOwner` in `stories.ts`), even when others own the rest of its stack. Address comments hands over the whole stack, so it goes to the stack's owner (`stackOwner`).

## Gotchas

- **A review comment's `createdAt` is when it was typed,** which can be long before its review was sent. `publishedAt` is when others could see it: use that.
- **A finding's id is never used twice on a PR** (`keepIdsApart` in `reviewer.ts`): what was posted or left out is kept by id alone.
- **Compare times with `Date.parse`** when one is GitHub's (`…00Z`) and the other JavaScript's (`…00.123Z`): as text they sort wrongly.
- **Never allow a command by prefix without checking its options.** `Bash(git grep:*)` skips Claude Code's own check, and `git grep -O<command>` runs a program. Plain read-only commands need no rule.
- **The worktree is the PR author's code.** Loading its settings could run their hooks on this machine, so reviews don't.
- **GitHub's searches ask for 50 PRs each,** without paging.
- **Team requests need `read:org`.** Without it the Board works, with only the PRs that ask for you by name.
- **The side panel's GitHub page is a separate browser.** When it closes or moves on, `watchPanel` checks that PR again, as you may have approved it there.
- **Only the local clone is used for background checks.** They never clone, so a repository Koda hasn't cloned says "unknown", and is tried again hourly.
- **`git merge-tree --merge-base` needs git 2.40.**
- **Reload after editing `polling.ts`, `posting.ts`, `reviewQueue.ts` or `claude.ts`:** they hold timers and requests in flight, so the page reloads itself, which loses a post in its Undo time.

## Checking a change

- **Tests:** `npx vitest run src/lib/classify.test.ts` for columns; `commentChecks.test.ts` for the suggested Approve; `followUps.test.ts` for automatic follow-ups; `post.test.ts`, `reviewer.test.ts`, `reviewEdits.test.ts`, `localReview.test.ts` and `sendFindings.test.ts` for the rest. `reapproval.test.ts` runs real git.
- **By eye:** `npm run app:dev`, with your own `gh` login: it shows your real PRs. **Posting there is real.** Undo within five seconds, or try on a PR of your own in a repository nobody watches.
- **A review costs what it costs.** For the page alone, copy `reviews/` and `state.json` from another data folder into Koda Dev's while it's closed.
