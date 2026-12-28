/**
 * The jump list, like vim's: the cards I've been on, across all plans.
 * Ctrl-O goes back, Ctrl-I forward, Ctrl-P to the card I was on before this
 * one and back again. In memory only. views.ts says which cards I've been on,
 * and acts on the keys.
 */

/** A card: a plan's subtask, or its Planner card (PLANNER). */
export interface Jump {
  story: string;
  node: string;
}
export interface JumpList {
  /** Each card once, where I was on it last. */
  entries: readonly Jump[];
  /** The entry I'm on, or was on last; -1 when there are none. */
  at: number;
  /** The entry I was on before it, for Ctrl-P. */
  before: number | null;
}
export type JumpMove = "back" | "forward" | "alternate";

export const NO_JUMPS: JumpList = { entries: [], at: -1, before: null };
export const JUMPS_KEPT = 100;
/** How long I must stay on a tab for its card to count. Tabs I flick through would make Ctrl-O tedious. */
export const STAY_MS = 2000;

const same = (a: Jump, b: Jump) => a.story === b.story && a.node === b.node;

/**
 * I'm on a card: it follows the entry I was on, and those after that go, unless I'm only passing (`keepAhead`).
 * The card I was on already changes nothing.
 */
export function visit(list: JumpList, card: Jump, keepAhead = false): JumpList {
  const here = list.entries[list.at];
  if (here && same(here, card)) return list;
  const others = (l: readonly Jump[]) => l.filter((j) => !same(j, card));
  const behind = others(list.entries.slice(0, list.at + 1));
  const all = [...behind, card, ...(keepAhead ? others(list.entries.slice(list.at + 1)) : [])];
  const entries = all.slice(-JUMPS_KEPT);
  const at = behind.length - (all.length - entries.length);
  return { entries, at, before: at > 0 ? at - 1 : null };
}

/**
 * Move along the list, past cards that are gone (`exists`). `away` when I'm on no card, as on the Board: back is then
 * the one I was on last. Null when there's none that way.
 */
export function moveJump(list: JumpList, move: JumpMove, exists: (j: Jump) => boolean, away = false): JumpList | null {
  const { entries, at, before } = list;
  const fits = (i: number) => !!entries[i] && exists(entries[i]);
  const go = (to: number): JumpList => (to === at ? list : { entries, at: to, before: at });
  if (move === "alternate" && !away && before !== null && fits(before)) return go(before);
  const step = move === "forward" ? 1 : -1;
  for (let i = away && step < 0 ? at : at + step; i >= 0 && i < entries.length; i += step) if (fits(i)) return go(i);
  return null;
}
