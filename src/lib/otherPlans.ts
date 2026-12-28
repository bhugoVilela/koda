/**
 * The chips at a plan's graph's edges for the other open plans with a Claude needing me: one per plan, on the side its
 * tab is on. ui/OtherPlanChips.tsx draws them.
 */

import { type ArrowKind, kindOf, summary } from "./edgeArrows";
import { type Needing, needing } from "./nextClaude";
import type { LoadedStory } from "./stories";
import type { Tab } from "./store";

export interface PlanChip {
  story: string;
  title: string;
  /** Its most pressing kind, and how many cards are of it: "2 need you". The rest is in the tooltip. */
  kind: ArrowKind;
  says: string;
  /** All that need me, a series as one: a click goes to the first, where Next Claude Needing You would start there. */
  cards: Needing[];
}
export type Side = "left" | "right";

/** Left of the plan in front, and right of it, in tab order. Plans whose files aren't read yet have none. */
export function otherPlans(
  tabs: Tab[],
  front: string,
  files: Record<string, Pick<LoadedStory, "graph" | "sessions" | "statuses">>,
  titles: Record<string, { title?: string; ticket?: string }>,
  now = Date.now(),
): Record<Side, PlanChip[]> {
  const open = tabs.flatMap((t) => (t.kind === "story" ? [t.id] : []));
  const at = open.indexOf(front);
  if (at < 0) return { left: [], right: [] };
  const chips = (ids: string[]) =>
    ids.flatMap((story): PlanChip[] => {
      const cards = files[story] ? needing(story, files[story], now) : [];
      if (!cards.length) return [];
      const kind = kindOf(cards);
      const says = summary(cards.filter((c) => c.kind === kind));
      // As its tab says.
      const title = titles[story]?.title ?? titles[story]?.ticket ?? "New plan";
      return [{ story, title, kind, says, cards }];
    });
  return { left: chips(open.slice(0, at)), right: chips(open.slice(at + 1)) };
}
