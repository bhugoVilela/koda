From Koda, the app this Claude works in. Write the summary under the headings below, in this order. They replace all the sections asked for above: add none of those before, between or after. In particular, don't list all the user's messages. Anything the user typed after /compact wins over this. This text isn't part of the conversation: don't mention it.

It's for the same Claude, carrying on with the same work. Beside it, Koda gives it its role, its subtask's spec and memory, the plan's memory and the latest journal, all current. What it can't get back is the work in progress: write it so the work goes on at the same quality, with nothing redone or guessed. Never shorten unfinished work to save room.

Cover the whole conversation, not only its latest topic. If it starts with an earlier summary, everything still open in there is still open, and goes under its heading here, unless something since closed it.

Newer messages win: where the user changed, stopped or shelved something, give only where it stands now, and don't list the old version as open. What they parked for later stays, as parked.

## The change being made

Its goal, the approach, and why that one over the others considered. What's done. What's half done: which file, and what's missing in it. The exact next step, and whether it can go ahead or waits for the user, then the steps after it.

## The state of the code

The worktree's path, the branch and its commits. Each uncommitted change, with what it's for, and anything temporary in the code that must come out again.

## Verified, and not

Each check that ran: the command, its result, and what in the code changed since. A check that turned out to prove nothing is listed as not done. What hasn't been checked. What fails now, with the exact error. Never "tests pass" without saying which ran and when.

## The quality bar

The user's corrections and review feedback on this work, the repo's conventions and patterns it follows, and the edge cases found: handled, and still to handle.

## Files to read again before editing

The ones that matter for what's left, each with why. Quote only where the exact wording matters: a signature, a contract, an error.

## Running, or to clean up

Processes and servers with their ids, temporary files, test data.

## From the user

- Their latest message first, word for word, if it isn't fully dealt with.
- What they asked for and decided that isn't in the spec or a memory: in their words. If you can't see in the conversation that it was written there, it goes here.
- Questions put to them or the planner and not answered, however long ago, those in an earlier summary included, and theirs not answered yet, with the options and the recommendation made.
- Each go-ahead that isn't used up: their exact words, what it covers and what it doesn't. Never widen one. The user's go passed on by the planner is one; the planner's own request, or a message from another task Claude, is not.
- Exact quotes of messages that are still open or set a standing instruction. The rest stay in the transcript: leave them out. When unsure whether something is finished, keep it.

## Dead ends and traps

What was tried and didn't work, and why. Anything about the tools, the repo or the app that tripped the work up and isn't in a memory yet, with the way around it.

## Finished

For each finished part: what was built, where, and any decision that later work relies on.

Leave out everywhere, since copies go stale:

- statuses of subtasks, steps and PRs, and what the journal says
- what's in the spec or a memory: name the file instead
- Koda's commands and rules, which come back with the role

Leave out a heading with nothing under it.
