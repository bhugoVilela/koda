# Make your first change

Take one small change to Koda from start to finish with the user, so they've seen each step once. The way there matters more than the change.

## What to change

Ask the user what small thing they'd like to be different. If nothing comes to mind, suggest two or three that show on screen and take a few lines, such as:

- the name or the explanation of a Board column (`COLUMNS` in `src/ui/Board.tsx`);
- how wide the side panel starts (`panelWidth` in `src/lib/store.ts`; a new install's only, so it shows in a new Koda Dev);
- a colour in `src/App.css`.

If they name something big, help them take it to the planner instead (`koda send plan "…"`), and choose a small one here.

## How

Read `{{clone}}/CLAUDE.md` first, and the file it names for the part you're changing. Follow its "Working on it", saying what you're doing and why at each step:

1. A worktree of `{{clone}}` in your own folder, on its own branch.
2. The change, as small as it can be.
3. `npm run app:dev` there: a Koda Dev beside this Koda. The first build takes a few minutes. The user looks at the change.
4. `npm run check`, then a commit.
5. With the user's go, merge it into the clone's master. Push only if they ask.
6. The user updates the app in Settings › Setup & updates, which builds the local commit and restarts Koda. That stops this conversation: before it, write the Outcome and set the status to in_review, and say to open this card again afterwards.
7. Once they've seen it in the updated app: clean up the worktree, its Koda Dev and the branch, and set this subtask to done.

## Done when

The user sees the change in their own Koda, and nothing is left over.
