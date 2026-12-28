/**
 * New cards arriving on the graph as one batch: which cards are new, when a
 * burst of them is over, whether the camera may go to them, and what plays when.
 */

import { busTrunks, turnX, type Bus, type Ends } from "./bus";
import { groupKey, groupOf, type Graph, type Point } from "./stories";

/** graph.json unchanged for this long: whoever was adding cards is done. */
export const QUIET_MS = 1500;
/** The view is mine for this long after I touch it. */
export const HANDS_OFF_MS = 3000;

export const ARRIVE_FLIGHT_MS = 900;
/** How far the camera pulls back on the way. */
export const ARRIVE_DIP = 0.16;
/** Cards start while the camera is still slowing down. */
const LEAD = 0.7;
/** A new area shows this long before the cards. */
const AREA_LEAD = 90;
const CARD_STEP = 75;
/** From a card starting to its glow, and how long that lasts (App.css). */
const GLOW_AFTER = 180;
const GLOW_MS = 1700;
/** From the last card starting to the first arrow. */
const ARROWS_AFTER = 320;
const ARROW_STEP = 60;
export const ARROW_MS = 340;

/**
 * The cards nobody has seen yet, as flow ids: subtasks with no place on the
 * graph, and series none of whose subtasks have been shown. `known` are the
 * subtasks shown already, so one taken out of a series isn't new.
 */
export function newCards(graph: Graph, positions: Record<string, Point>, known: ReadonlySet<string>): string[] {
  const of = groupOf(graph);
  return [
    ...graph.nodes.filter((n) => !of.has(n.id) && !positions[n.id] && !known.has(n.id)).map((n) => n.id),
    ...(graph.groups ?? [])
      .filter((g) => g.nodes.length && !g.nodes.some((n) => known.has(n)))
      .map((g) => groupKey(g.id)),
  ];
}

/** The subtasks in some cards: a series' are its members. */
export const subtasksOf = (graph: Graph, cards: string[]): string[] =>
  cards.flatMap((c) => graph.groups?.find((g) => groupKey(g.id) === c)?.nodes ?? [c]);

/** How much longer to wait for a burst to be over; 0 when it is. */
export const quietIn = (changedAt: number, now: number) => Math.max(0, changedAt + QUIET_MS - now);

/** Whether the camera may move by itself: not while I'm using the view, or just did. */
export const handsOff = (touchedAt: number, now: number) => now - touchedAt >= HANDS_OFF_MS;

/** What the camera frames: the new cards, and those already there that they come out of. */
export function toFrame(cards: string[], edges: { from: string; to: string }[]): string[] {
  const batch = new Set(cards);
  return [...new Set([...edges.filter((e) => batch.has(e.to) && !batch.has(e.from)).map((e) => e.from), ...cards])];
}

/** When each part of a batch starts, in ms from the camera setting off. */
export interface Schedule {
  areas: number;
  card: (i: number) => number;
  arrow: (i: number) => number;
  /** When it's all over. */
  end: (arrows: number) => number;
}

export function schedule(cards: number, flies: boolean): Schedule {
  const areas = flies ? ARRIVE_FLIGHT_MS * LEAD : 0;
  const card = (i: number) => areas + AREA_LEAD + i * CARD_STEP;
  const last = card(Math.max(0, cards - 1));
  const arrow = (i: number) => last + ARROWS_AFTER + i * ARROW_STEP;
  return {
    areas,
    card,
    arrow,
    end: (arrows) => Math.max(last + GLOW_AFTER + GLOW_MS, arrows ? arrow(arrows - 1) + ARROW_MS : 0),
  };
}

/** An arrow already there whose bend moves: where it turned before, and when it sets off. */
export interface Slide {
  from: Bus;
  at: number;
}

/**
 * The arrows whose bend moves because of new ones: each slides as the first
 * new arrow it now shares a trunk with is drawn. `arrows` are all of them,
 * `at` when each new one starts.
 */
export function slides(arrows: Ends[], at: ReadonlyMap<string, number>): Map<string, Slide> {
  const old = arrows.filter((e) => !at.has(e.id));
  const before = busTrunks(old);
  const after = busTrunks(arrows);
  const out = new Map<string, Slide>();
  for (const e of old) {
    const from = before.get(e.id)!;
    const to = after.get(e.id)!;
    if (turnX(e.sx, e.tx, from) === turnX(e.sx, e.tx, to)) continue;
    const beside = arrows.filter((o) => at.has(o.id) && (to?.side === "target" ? o.to === e.to : o.from === e.from));
    const starts = beside.length ? beside.map((o) => at.get(o.id)!) : [...at.values()];
    out.set(e.id, { from, at: Math.min(...starts) });
  }
  return out;
}
