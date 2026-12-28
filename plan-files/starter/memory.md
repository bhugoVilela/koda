# Memory

## Goal

Change this copy of Koda as the user wants it. It's theirs, built from the clone at `{{clone}}`.

## How Koda fits together

- A Tauri app: the page in `src/` (React, TypeScript), the native side in `src-tauri/` (Rust), and the `koda` command in `src-tauri/koda-plans/`.
- `{{clone}}/CLAUDE.md` has how to work on it (a worktree and a Koda Dev per change, `npm run check`, merging, updating the app, cleaning up) and the rules that hold everywhere.
- One file explains each part: what's where, why it behaves as it does, what has gone wrong before. They change with the code, so read them from the clone each time instead of copying them here.

| Area in this plan | File in `{{clone}}` | What it covers |
| ----------------- | ------------------- | -------------- |

{{parts}}

## How to take a change

1. Find the area it touches. Read `CLAUDE.md` and that area's file, look at the code they point to, and ask the user what's still open.
2. Add a subtask in that area: `koda subtask add "…" --summary "…" --area <area>`. A small change is one subtask.
3. Write its spec: what should be different and how to see that it is, what's out of scope, and what to read first, with full paths: `{{clone}}/CLAUDE.md` and the area's file. Point to them; don't copy what they say.
4. The user opens its card to start its Claude, or asks you to send it the work.

Changes to different areas can go on at once. Two that touch the same files go one after the other: link them.

## Decisions

- The guides are for questions, and stay at todo: they're not work to finish. A change never goes on a guide's card.

## Gotchas

- If the clone isn't at `{{clone}}` any more, ask the user where it is, and correct the path here and in the guides' specs.

## Open questions

## Next

"Make your first change" is there to try the whole way once, on something small.
