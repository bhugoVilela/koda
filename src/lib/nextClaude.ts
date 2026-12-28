/**
 * Next Claude Needing You: the order it goes through the cards that have something for me, those with an edge arrow
 * (lib/edgeArrows). views.ts goes there.
 */

import { type ArrowCard, planArrows, rank, stateOf } from "./edgeArrows";
import { liveStatus, type LoadedStory, PLANNER } from "./stories";

export interface Needing extends ArrowCard {
  story: string;
  /** This time it needs me: asking again later is another. */
  key: string;
}

/** A plan's cards with something for me: the most pressing first, and of those alike, the one there longest. */
export function needing(
  story: string,
  plan: Pick<LoadedStory, "graph" | "sessions" | "statuses">,
  now = Date.now(),
): Needing[] {
  return planArrows(plan, now)
    .map((card) => {
      const times = plan.sessions
        .filter((s) => card.claudes.includes(s.kind === "task" ? s.node! : PLANNER))
        .map((s) => liveStatus(plan.statuses[s.id], now, s.seenAt))
        .filter((s) => s?.state === stateOf(card.kind))
        .map((s) => s!.at)
        .sort((a, b) => a - b);
      return { since: times[0], card: { ...card, story, key: [story, card.id, card.kind, ...times].join(" ") } };
    })
    .sort((a, b) => rank(a.card.kind) - rank(b.card.kind) || a.since - b.since)
    .map(({ card }) => card);
}

/** The cards gone to since it last started over, by key, and the last of them. */
export interface Been {
  keys: ReadonlySet<string>;
  last: string | null;
}
export const NOT_BEEN: Been = { keys: new Set(), last: null };

/**
 * The next of `cards`, which are in order with the plan in front's first. Going to one can bring another plan to the
 * front, so it's the first I haven't been to, not the one after the last; with none left, it starts over. The card
 * I'm on (`here`, its Claude in the drawer) counts as been to. Null when there are no cards.
 */
export function nextNeeding(
  cards: Needing[],
  been: Been,
  here: { story: string; node: string | null } | null,
): { card: Needing; been: Been } | null {
  const on = cards.find((c) => c.story === here?.story && c.claudes.every((n) => n === here.node))?.key ?? been.last;
  const keys = new Set(on === null ? been.keys : [...been.keys, on]);
  const left = cards.find((c) => !keys.has(c.key));
  const card = left ?? cards.find((c) => c.key !== on) ?? cards[0];
  if (!card) return null;
  return { card, been: { keys: new Set(left ? [...keys, card.key] : [card.key]), last: card.key } };
}
