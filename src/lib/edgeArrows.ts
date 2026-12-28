/**
 * The arrows at the graph's edge, pointing at cards out of view whose Claude
 * waits for me, stopped on an error or has a new reply: which cards have one, where each sits, and which merge.
 * ui/EdgeArrows.tsx draws them.
 */

import type { Size } from "./flight";
import {
  graphActivity,
  graphErrors,
  groupKey,
  groupOf,
  type Area,
  type Graph,
  type GraphNode,
  type LoadedStory,
  PLANNER,
  type SessionState,
} from "./stories";

/** Its Claude waits for me, or stopped on an error or replied and I haven't seen it. */
export type ArrowKind = "waiting" | "error" | "reply";

/** Most pressing first: a card, and a merged arrow, shows the first it has. */
const KINDS: { kind: ArrowKind; state: SessionState; one: string; several: string }[] = [
  { kind: "waiting", state: "waiting", one: "its Claude needs you", several: "need you" },
  { kind: "error", state: "error", one: "its Claude stopped on an error", several: "stopped on an error" },
  { kind: "reply", state: "done", one: "its Claude replied", several: "replied" },
];
export const stateOf = (kind: ArrowKind): SessionState => KINDS.find((k) => k.kind === kind)!.state;
export const rank = (kind: ArrowKind) => KINDS.findIndex((k) => k.kind === kind);

/** What a merged arrow looks like: its most pressing card. */
export const kindOf = (cards: Pick<ArrowCard, "kind">[]): ArrowKind =>
  KINDS.find((k) => cards.some((c) => c.kind === k.kind))?.kind ?? "reply";

/** A card that gets an arrow while it's out of view. */
export interface ArrowCard {
  /** Its flow id: a subtask's, `group:<id>` for a series, or PLANNER. */
  id: string;
  title: string;
  kind: ArrowKind;
  /** For the tooltip: why, and in which area. */
  why: string;
  /** The subtasks whose Claudes it's for: several only in a series. PLANNER for the plan's own. */
  claudes: string[];
}

/**
 * The cards with something for me from their Claude. Waiting beats an
 * error, and an error a reply. A series is one card, for any of its subtasks.
 * The Planner's is one too. `errors` say what stopped a Claude; both are by subtask, or PLANNER.
 */
export function arrowCards(
  graph: Graph,
  activity: Record<string, SessionState | null>,
  errors: Record<string, string> = {},
): ArrowCard[] {
  const of = groupOf(graph);
  const card = (id: string, title: string, members: Pick<GraphNode, "id" | "title">[], area?: Area): ArrowCard[] => {
    const is = KINDS.find((k) => members.some((n) => activity[n.id] === k.state));
    if (!is) return [];
    const those = members.filter((n) => activity[n.id] === is.state);
    const error = is.kind === "error" ? errors[those[0].id] : undefined;
    const says = error ? `${is.one}: ${error}` : is.one;
    const why =
      those.length > 1
        ? `${those.length} Claudes ${is.several}`
        : id === those[0].id
          ? says.replace("its", "Its")
          : `${those[0].title}: ${says}`;
    return [
      {
        id,
        title,
        kind: is.kind,
        why: area?.title ? `${why} · ${area.title}` : why,
        claudes: those.map((n) => n.id),
      },
    ];
  };
  return [
    ...card(PLANNER, "Planner", [{ id: PLANNER, title: "Planner" }]),
    ...graph.nodes
      .filter((n) => !of.has(n.id))
      .flatMap((n) => {
        const area = graph.areas?.find((a) => a.nodes?.includes(n.id));
        return card(n.id, n.title, [n], area);
      }),
    ...(graph.groups ?? []).flatMap((g) => {
      const members = graph.nodes.filter((n) => g.nodes.includes(n.id));
      const area = graph.areas?.find((a) => a.groups?.includes(g.id));
      return card(groupKey(g.id), g.title || "Untitled group", members, area);
    }),
  ];
}

/** A plan's cards with something for me: those that get an arrow, and those Next Claude Needing You goes through. */
export function planArrows(plan: Pick<LoadedStory, "graph" | "sessions" | "statuses">, now = Date.now()): ArrowCard[] {
  const activity = graphActivity(plan, now);
  const errors = graphErrors(plan, now);
  return arrowCards(
    plan.graph,
    { ...activity.nodes, [PLANNER]: activity.planner },
    { ...errors.nodes, ...(errors.planner ? { [PLANNER]: errors.planner } : {}) },
  );
}

/** What a merged arrow says: "1 needs you · 1 stopped · 2 replies". */
export function summary(cards: Pick<ArrowCard, "kind">[]): string {
  const count = (kind: ArrowKind) => cards.filter((c) => c.kind === kind).length;
  const [waits, errors, replies] = [count("waiting"), count("error"), count("reply")];
  return [
    waits && `${waits} need${waits === 1 ? "s" : ""} you`,
    errors && `${errors} stopped`,
    replies && `${replies} repl${replies === 1 ? "y" : "ies"}`,
  ]
    .filter(Boolean)
    .join(" · ");
}

// --- where they sit, in the graph's own pixels -----------------------------------

export interface Rect {
  l: number;
  t: number;
  r: number;
  b: number;
}
export interface Spot {
  x: number;
  y: number;
}

/** From the edge of the view. */
const MARGIN = 13;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export const outOf = (view: Rect, card: Rect) =>
  card.r <= view.l || card.l >= view.r || card.b <= view.t || card.t >= view.b;

/** Where an arrow's middle can go. */
const reach = (view: Rect, { width, height }: Size): Rect => ({
  l: view.l + MARGIN + width / 2,
  t: view.t + MARGIN + height / 2,
  r: view.r - MARGIN - width / 2,
  b: view.b - MARGIN - height / 2,
});

/** The spot on the edge beside a card centred at `card`: where it would come in. */
export function edgeSpot(card: Spot, size: Size, view: Rect): Spot {
  const { l, t, r, b } = reach(view, size);
  return { x: clamp(card.x, l, r), y: clamp(card.y, t, b) };
}

/** Which side of the view a spot is on: 1 left, -1 right, 0 the top or bottom. */
export function sideOf(spot: Spot, size: Size, view: Rect): -1 | 0 | 1 {
  const { l, r } = reach(view, size);
  return spot.x <= l + 1 ? 1 : spot.x >= r - 1 ? -1 : 0;
}

/** The one box around all of them: none for none. */
export const union = (boxes: Rect[]): Rect[] =>
  boxes.length
    ? [
        {
          l: Math.min(...boxes.map((b) => b.l)),
          t: Math.min(...boxes.map((b) => b.t)),
          r: Math.max(...boxes.map((b) => b.r)),
          b: Math.max(...boxes.map((b) => b.b)),
        },
      ]
    : [];

/** Step along the edge around what's in the way (the Planner's pin, the zoom buttons). */
export function stepAround(spot: Spot, size: Size, view: Rect, blocks: Rect[]): Spot {
  const edge = reach(view, size);
  const gap = MARGIN + 3;
  let p = spot;
  for (const o of blocks) {
    const l = o.l - gap - size.width / 2;
    const r = o.r + gap + size.width / 2;
    const t = o.t - gap - size.height / 2;
    const b = o.b + gap + size.height / 2;
    if (p.x <= l || p.x >= r || p.y <= t || p.y >= b) continue;
    const ways: Spot[] = [];
    if (p.x <= edge.l + 0.5 || p.x >= edge.r - 0.5) ways.push({ x: p.x, y: t }, { x: p.x, y: b });
    if (p.y <= edge.t + 0.5 || p.y >= edge.b - 0.5) ways.push({ x: l, y: p.y }, { x: r, y: p.y });
    const from = p;
    const far = (w: Spot) => Math.abs(w.x - from.x) + Math.abs(w.y - from.y);
    const [best] = ways
      .filter((w) => w.x >= edge.l - 1 && w.x <= edge.r + 1 && w.y >= edge.t - 1 && w.y <= edge.b + 1)
      .sort((a, b) => far(a) - far(b));
    if (best) p = best;
  }
  return p;
}

/** Arrows this close join; those together part only once this far, so they don't flicker. */
const JOIN = 4;
const PART = 18;

/** An arrow on its own: where it would sit, and how big it would be. */
export interface Alone {
  id: string;
  spot: Spot;
  size: Size;
  kind: ArrowKind;
  /** The order they showed up in. */
  since: number;
  /** Whose arrow it was part of (its own when it led), or null at first. */
  lead: string | null;
}

/** Who joins whom, by leader: the most pressing lead, then whoever led before, then the oldest. */
export function merge(arrows: Alone[]): Map<string, string[]> {
  const order = [...arrows].sort(
    (a, b) => rank(a.kind) - rank(b.kind) || Number(b.lead === b.id) - Number(a.lead === a.id) || a.since - b.since,
  );
  const teams: { leader: Alone; members: string[] }[] = [];
  for (const a of order) {
    const team = teams.find(({ leader: l }) => {
      const gap = a.lead === l.id || l.lead === a.id ? PART : JOIN;
      return (
        Math.abs(a.spot.x - l.spot.x) < (a.size.width + l.size.width) / 2 + gap &&
        Math.abs(a.spot.y - l.spot.y) < (a.size.height + l.size.height) / 2 + gap
      );
    });
    if (team) team.members.push(a.id);
    else teams.push({ leader: a, members: [a.id] });
  }
  return new Map(teams.map((t) => [t.leader.id, t.members]));
}

/** From a chip's middle to its outline, toward `angle`: its flat sides, or its round ends. */
export function toOutline({ width, height }: Size, angle: number): number {
  const r = height / 2;
  const half = Math.max(0, width / 2 - r);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const flat = r / Math.max(1e-6, Math.abs(s));
  return Math.abs(flat * c) <= half ? flat : half * Math.abs(c) + Math.sqrt(Math.max(0, r * r - half * half * s * s));
}
