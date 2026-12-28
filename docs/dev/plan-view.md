# Plan view

A plan's tab: the graph of subtasks, the cards on it, the camera and its jumps, and the pages in the side panel. The Claude in the drawer is [Claudes and terminals](claudes-and-terminals.md); the files behind it all, and the `koda` command, are [Plans and the `koda` command](plans-and-koda.md). What the user sees is described in [docs/plans.md](../plans.md).

The code says "story" for plan and "node" for subtask. A "card" is a subtask on its own, a series (`group:<id>`) or the Planner (`_planner`, the constant `PLANNER`).

## How it fits together

1. **Files.** `src-tauri/src/plan_watch.rs` watches the open plans' folders and sends what changed as `plan-files` events. `src/lib/planWatch.ts` says which plans to watch, and reads them all again every 30 seconds in case an event was lost.
2. **Store.** `loadStory` in `src/lib/stories.ts` parses the files into `r.storyFiles[id]`, a `LoadedStory`: graph, layout, sessions, statuses, memory. A graph.json that doesn't parse leaves the last good graph up, with the error above it.
3. **Page.** `src/ui/StoryPage.tsx`: drawer on the left, header and graph on the right. One page serves all plans, so that a jump between two can show both graphs for a moment.
4. **Graph.** `src/ui/StoryGraph.tsx` turns that into React Flow nodes and edges. React Flow measures, drags and selects; everything else (placing, arrows, camera) is ours, worked out by plain functions in `src/lib/`.
5. **Changes made here** go back to the files. Positions: `saveLayout` writes `layout.json`, which is the app's alone. Series, areas and titles: `changeGraph` writes `graph.json` only if it still says what was read, else makes the change again, since Claudes write it too.

## Where to look

| To change | Look in |
| --- | --- |
| What a card shows | `SubtaskBody` in `StoryGraph.tsx`; its badges, `attention` in `stories.ts`; its PRs in words, `workNote`; a PR's state, `prDot` |
| The card shown on hover | `HoverCard` in `StoryGraph.tsx`; where it goes, `src/ui/BesideCard.tsx` |
| Series, area and Planner cards | `SeriesCard`, `AreaView`, `PlannerCard` and `PlannerPin` in `StoryGraph.tsx` |
| Colours, sizes, animations | `src/App.css`, from `/* stories */` down |
| Where a new card goes; what moves when a card grows or shrinks | `src/lib/placement.ts` |
| Tidy up | `tidyLayout` in `stories.ts` (dagre), run by `tidy` in `StoryGraph.tsx` |
| Which arrows are drawn | `visibleEdges` (leaves out those another path implies) and `areaEdges` (joins those crossing an area's border) in `stories.ts` |
| How arrows run | `src/lib/bus.ts`, drawn by `BusArrow` in `StoryGraph.tsx` |
| New cards arriving together | `src/lib/arrivals.ts` for the timing; the arrival effects in `StoryGraph.tsx` |
| The camera | `src/lib/flight.ts` for the path, `src/ui/useFlight.ts` to fly it, `src/ui/spotlight.tsx` for the dimming and the ring; where a series' row is, `src/lib/rowBox.ts` |
| Jumps between plans | `src/lib/crossing.ts` for the path, `src/lib/crosser.ts` to play it, `src/ui/useCrosser.ts` |
| Where a jump goes, and what the drawer does | `src/lib/views.ts`: `openInPlan`, `showSubtask`, `jumpTo`, `goToNeeding`, `switchDrawer` |
| Ctrl-O, Ctrl-I and Ctrl-P | `src/lib/jumpList.ts` for the list; `jumped`, `cardImOn` and `jumpTo` in `views.ts` |
| Chips at the edge for cards out of view | `src/lib/edgeArrows.ts`, `src/ui/EdgeArrows.tsx` |
| Chips for other plans | `src/lib/otherPlans.ts`, `src/ui/OtherPlanChips.tsx` |
| Next Claude Needing You | `src/lib/nextClaude.ts` |
| Selecting several cards | `SelectionBar` in `StoryGraph.tsx`; lining them up, `arrange` in `stories.ts` |
| Arrow keys and Enter | `useGraphKeys` in `StoryGraph.tsx` |
| Shortcuts such as Fit the Graph | the action in `src/lib/actions.ts` |
| A subtask's page | `NodePage` in `src/ui/StoryNode.tsx` |
| Plan details | `PlanPage` in `src/ui/PlanDetails.tsx` |
| The header's title and summary | `StoryHead` in `StoryPage.tsx`; the summary, `graphSummary` in `stories.ts` |

**A new field on a subtask** touches both languages: `plan-files/graph.schema.json` (and bump `plan-files/version`, so existing plans get the new schema), `parseGraph` in `stories.ts`, `src-tauri/koda-plans/src/graph.rs`, and the cases both parsers are tested against, `plan-files/graph-cases.json`. A field the parsers don't know is lost the next time the file is written.

## How it behaves, and why

- **Who places a card.** Koda places new cards and marks them in `layout.placed`; it places them again when their arrows or area change. Dragging a card, or tidying up, removes the mark, and Koda leaves it there.
- **New cards wait.** They're drawn hidden to be measured, and arrive as one batch once graph.json has been quiet for 1.5 seconds. The camera goes to them only if the user hasn't touched the view for 3 seconds.
- **The user's hand wins.** Touching the view stops a flight where it is. Anything else that moves the view must call `touched` from `useFlight` first, as the arrow keys do.
- **Two ways to ask for something from outside the graph.** Set `graphFocus` in the store (fly to a card) or `graphAsked` (fit, tidy up); the graph acts once its cards are drawn and clears it.
- **An open drawer follows a jump; most jumps leave a closed one closed.** Clicking a card or Open in plan opens it, and so do the jump keys when the card has a Claude.
- **A jump lands on the subtask.** In a series that's its row: the camera centres on it, and the ring and the halo go round it, while its whole card stays lit. A row isn't a React Flow node, so `find` in `spotlight.tsx` reads its place from the page (`data-row`).
- **Next Claude Needing You goes through subtasks, chips through cards.** `needingEach` takes a series' subtasks one by one, in its order; `needing` and the edge arrows count the series as one, and go to its first. Both start at the same one. A question comes before an error and an error before a reply, in a series too.
- **Whatever puts the drawer on another card calls `jumped`,** or Ctrl-O won't know I was there. Tab switches need nothing: `views.ts` watches the tab in front. A jump that switches tabs before it calls `jumped` first takes `cardImOn()` and passes it as `from`.
- **Reduced motion** (`reducedMotion()`) replaces flights with a jump. New animations need the same.

## Gotchas

- **A card that hasn't been placed has a made-up position.** Skip cards with `visibility: hidden` when reading boxes.
- **Arrows that vanish.** React Flow drops a node's handles if the node is re-made without its measured size. Cards are measured again (`src/lib/handles.ts`); area nodes are given their size and handles by hand, and need real `Handle`s too.
- **The `graph` object must stay the same while graph.json does.** The 1.5 seconds of quiet are counted from its last change.
- **Stacking.** The spotlight sits at z-index 2000 to 2002, between the cards and the lit one, so cards, areas and spotlight share one stacking context. A z-index on React Flow's viewport portal would break that.
- **What must show over the cards can't be inside one.** React Flow raises a selected card, and the edge arrows and the Planner's pill are over all of them. The hover card is drawn over the graph by `BesideCard`.
- **Don't animate cards one by one.** On a plan of over 100 cards, per-card opacity dropped frames. Dimming is one box over everything; a crossing fades the whole viewport.
- **The graph takes arrow keys and Enter from `window`.** A page in the side panel that uses them has to call `stopPropagation`.
- **A plain click selects its card** in React Flow. Only two or more count as a selection.
- **The side panel floats over the graph.** Centre things in `seenWidth`, not the full width.
- **Web animations in WebKit** throw when keyframe offsets go backwards, which takes the whole graph down.

## Checking a change

- **Tests:** `npx vitest run src/lib/placement.test.ts`, or the test beside whichever file you changed. Most of the logic is in plain functions so that it can be tested without a window; keep new logic there too. Layout and parsing are in `stories.test.ts`; jumps and the drawer, `jumpDrawer.test.ts`.
- **By eye:** `npm run app:dev` in your worktree. Its Koda Dev starts without plans, so make one from a terminal while it runs:

  ```sh
  export KODA_DATA_DIR="$PWD/.koda-dev"   # the worktree's Koda Dev, not your own Koda
  koda create --title "Try the graph"     # prints the plan's id
  koda --plan <id> subtask add "First card"
  koda --plan <id> subtask add "Second card" --after first-card
  koda app run tidy-up                    # runs an action in the app
  ```

- **Try it on a big plan** (50 cards or more) when it touches the camera, the arrows or an animation: a small one hides slow drawing. Measure speed in a production build, as the dev build renders twice.
- **Keep the window visible** when watching an animation: WebKit stops drawing one that's covered.
