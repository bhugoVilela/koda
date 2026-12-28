// Where Koda puts a card it places itself (a subtask a Claude added), and
// making room below something that grew.

import { AREA_PAD, PLANNER, areaFrames, areaParents, memberOfCard, type Area, type Box, type Point } from "./stories";

/** Room between cards, as Tidy up leaves it. */
const GAP_X = 48;
const GAP_Y = 16;

type Size = { id: string; w: number; h: number };
type Edge = { from: string; to: string };

const bottom = (b: Box) => b.y + b.h;
const right = (b: Box) => b.x + b.w;
/** Whether two boxes are closer than the gaps given (overlapping, at 0). */
const near = (a: Box, b: Box, gx: number, gy: number) =>
  a.x < right(b) + gx && b.x < right(a) + gx && a.y < bottom(b) + gy && b.y < bottom(a) + gy;
const record = (boxes: Iterable<Box>) => Object.fromEntries([...boxes].map((b) => [b.id, b]));

/** The area a card (a subtask, or a series as `group:<id>`) is directly in. */
function areaOfCard(card: string, parents: Map<string, string>): string | undefined {
  const m = memberOfCard(card);
  return parents.get(`${m.kind}:${m.id}`);
}

/** An area and the areas around it, innermost first. */
function areaChain(area: string | undefined, parents: Map<string, string>): string[] {
  const out: string[] = [];
  for (let a = area; a && !out.includes(a); a = parents.get(`areas:${a}`)) out.push(a);
  return out;
}

/**
 * What a card Koda placed was placed by: its area and the cards it needs. When
 * it changes, the card is placed again (until I move it myself).
 */
export function placementKey(card: string, edges: Edge[], areas: Area[]): string {
  const needs = [...new Set(edges.filter((e) => e.to === card).map((e) => e.from))].sort();
  return `${areaOfCard(card, areaParents(areas)) ?? ""}|${needs.join(",")}`;
}

/** Cards in the order they're placed: those they need first, else as given. */
export function needsFirst<C extends { id: string }>(cards: C[], edges: Edge[]): C[] {
  const todo = [...cards];
  const order: C[] = [];
  while (todo.length) {
    const ready = todo.findIndex(
      (c) => !edges.some((e) => e.to === c.id && e.from !== c.id && todo.some((t) => t.id === e.from)),
    );
    order.push(...todo.splice(Math.max(ready, 0), 1));
  }
  return order;
}

/**
 * Places several cards in turn (those they need first), each as placeCard
 * does, with the ones placed before it where they went. Returns the new spots,
 * and those of any card pushed down to make room.
 */
export function placeCards(cards: Size[], boxes: Box[], edges: Edge[], areas: Area[]): Record<string, Point> {
  const ids = new Set(cards.map((c) => c.id));
  let now = boxes.filter((b) => !ids.has(b.id));
  const out: Record<string, Point> = {};
  for (const c of needsFirst(cards, edges)) {
    const moved = placeCard(c, now, edges, areas);
    Object.assign(out, moved);
    now = [...now.map((b) => (moved[b.id] ? { ...b, ...moved[b.id] } : b)), { ...c, ...moved[c.id] }];
  }
  return out;
}

/**
 * Where a card goes, given every other card's box (subtasks, series as
 * `group:<id>`, the Planner) and the arrows between them.
 *
 * Its area wins: in an area, it goes inside the area's frame, level with what
 * it needs if there's room (right of what it needs in the same area), else in
 * the area's first free spot below its cards. In no area: right of the
 * rightmost card it needs, at its height; needing nothing, below the graph.
 * It never overlaps a card or another area's frame: it moves down past them.
 * If its area's frame grows into what's below, that moves down (makeRoom).
 *
 * Returns its spot, and those of any card pushed down.
 */
export function placeCard(card: Size, boxes: Box[], edges: Edge[], areas: Area[]): Record<string, Point> {
  const others = boxes.filter((b) => b.id !== card.id);
  const byId = new Map(others.map((b) => [b.id, b]));
  const parents = areaParents(areas);
  const chain = areaChain(areaOfCard(card.id, parents), parents);
  const frames = areaFrames(areas, record(others));
  // Its area's frame; when its own area has no card yet, the nearest one around it that has.
  const home = chain.map((a) => frames.find((f) => f.id === a)).find((f) => !!f);
  // A first card in an area of its own needs room for that area's frame too.
  const pad = chain.length && chain[0] !== home?.id ? AREA_PAD : 0;
  const obstacles: Box[] = [...others, ...frames.filter((f) => !chain.includes(f.id))];
  const needs = edges
    .filter((e) => e.to === card.id)
    .map((e) => byId.get(e.from))
    .filter((b): b is Box => !!b);
  const rightmost = (bs: Box[]) => bs.reduce((r, b) => (right(b) > right(r) ? b : r));
  // Down from y, past whatever is in the way.
  const free = (x: number, y: number) => {
    for (;;) {
      const me = { id: card.id, x: x - pad, y: y - pad, w: card.w + 2 * pad, h: card.h + 2 * pad };
      const hits = obstacles.filter((o) => near(me, o, GAP_Y, GAP_Y));
      if (!hits.length) return y;
      y = Math.max(...hits.map(bottom)) + GAP_Y + pad;
    }
  };

  let spot: Point | undefined;
  if (home) {
    const inside = new Set(home.cards);
    const left = home.x + AREA_PAD;
    const floor = bottom(home) - AREA_PAD;
    const nested = new Set<Box>(frames.filter((f) => f !== home && f.cards.every((c) => inside.has(c))));
    const outside = obstacles.filter((o) => !inside.has(o.id) && !nested.has(o));
    const sameArea = needs.filter((d) => inside.has(d.id));
    const x = sameArea.length ? right(rightmost(sameArea)) + GAP_X : left;
    if (needs.length) {
      const y = free(x, Math.max(rightmost(sameArea.length ? sameArea : needs).y, home.y + AREA_PAD + pad));
      // Room there: within the frame's height, and if the frame widens, into nothing else.
      const widened = { ...home, w: Math.max(home.w, x + card.w + pad + AREA_PAD - home.x) };
      if (y + card.h + pad <= floor && !outside.some((o) => near(widened, o, 0, 0))) spot = { x, y };
    }
    // Below its cards, inside the frame's width when it fits.
    spot ??= { x: Math.max(left, Math.min(x, right(home) - AREA_PAD - card.w)) + pad, y: floor + GAP_Y + pad };
  } else if (needs.length) {
    const d = rightmost(needs);
    const x = right(d) + GAP_X + pad;
    spot = { x, y: free(x, d.y) };
  } else {
    const graph = obstacles.filter((o) => o.id !== PLANNER);
    if (!graph.length) spot = { x: pad, y: pad };
    else {
      const x = Math.min(...graph.map((o) => o.x)) + pad;
      spot = { x, y: free(x, Math.max(...graph.map(bottom)) + GAP_Y + pad) };
    }
  }

  const placed = { ...card, ...spot };
  return { [card.id]: spot, ...makeRoom(others, [...others, placed], areas, card.id) };
}

/**
 * Makes room below a card that grew, or was added: if its area's frame now
 * reaches into what's below it in that area, everything below moves down by
 * as much as the frame grew, keeping its layout (an area moves as a whole).
 * Then the same for that area within the area around it, and so on out to
 * the graph. `before` and `after` are every card's box (subtasks, series as
 * `group:<id>`, the Planner) before and after the change; `changed` is the
 * card that grew or was added. Returns the new spots of the cards moved.
 */
export function makeRoom(before: Box[], after: Box[], areas: Area[], changed: string): Record<string, Point> {
  return follow(before, after, areas, changed, "grow");
}

/**
 * makeRoom's mirror, for a card that shrank: what's below it that its growth
 * would have pushed (within the shrink plus the usual gap of its old bottom)
 * moves back up by as much as it shrank, but never closer than the usual gap
 * to the card or anything else above it, keeping its layout. Then the same
 * for its area's frame, level by level out to the graph.
 */
export function pullBack(before: Box[], after: Box[], areas: Area[], changed: string): Record<string, Point> {
  return follow(before, after, areas, changed, "shrink");
}

function follow(
  before: Box[],
  after: Box[],
  areas: Area[],
  changed: string,
  way: "grow" | "shrink",
): Record<string, Point> {
  const parents = areaParents(areas);
  const was = areaFrames(areas, record(before));
  const now = new Map(after.map((b) => [b.id, { ...b }]));
  const moved: Record<string, Point> = {};

  type Unit = { id: string; isArea: boolean; level: string | undefined; oldBottom: number };
  // The innermost area around a card that had a frame before.
  const framedFrom = (area: string | undefined): Unit | null => {
    for (const a of areaChain(area, parents)) {
      const f = was.find((x) => x.id === a);
      if (f) return { id: a, isArea: true, level: parents.get(`areas:${a}`), oldBottom: bottom(f) };
    }
    return null;
  };
  const old = before.find((b) => b.id === changed);
  const level = areaOfCard(changed, parents);
  let unit: Unit | null = old ? { id: changed, isArea: false, level, oldBottom: bottom(old) } : framedFrom(level);

  while (unit) {
    const frames = areaFrames(areas, record(now.values()));
    const box = unit.isArea ? frames.find((f) => f.id === unit!.id) : now.get(unit.id);
    if (!box) break;
    const grew = bottom(box) - unit.oldBottom;
    if (way === "grow" ? grew <= 0 : grew >= 0) break;
    // What else is directly at this level: its cards, and its areas as wholes.
    const u = unit;
    const others = [
      ...[...now.values()]
        .filter((b) => b.id !== u.id && areaOfCard(b.id, parents) === u.level)
        .map((b) => ({ box: b as Box, cards: [b.id] })),
      ...frames
        .filter((f) => parents.get(`areas:${f.id}`) === u.level && !(u.isArea && f.id === u.id))
        .map((f) => ({ box: f as Box, cards: f.cards })),
    ];
    const below = others.filter((o) => o.box.y >= u.oldBottom);
    let by = 0;
    if (way === "grow") {
      if (below.some((o) => near(box, o.box, 0, GAP_Y))) by = grew;
    } else {
      const shrank = -grew;
      const oldBox = { ...box, h: u.oldBottom - box.y };
      if (below.some((o) => near(oldBox, o.box, 0, shrank + GAP_Y))) {
        // Up by the shrink, stopping at the usual gap under whatever stays above.
        const stay = [box as Box, ...others.filter((o) => !below.includes(o)).map((o) => o.box)];
        const room = below.flatMap((m) =>
          stay
            .filter((s) => s.x < right(m.box) && m.box.x < right(s) && s.y < m.box.y)
            .map((s) => m.box.y - bottom(s) - GAP_Y),
        );
        by = -Math.max(0, Math.min(shrank, ...room));
      }
    }
    if (by)
      for (const c of below.flatMap((o) => o.cards)) {
        const b = now.get(c);
        if (!b) continue;
        b.y += by;
        moved[c] = { x: b.x, y: b.y };
      }
    unit = u.level ? framedFrom(u.level) : null;
  }
  return moved;
}

/** Height changes smaller than this (a status line's shimmer) move nothing. */
export const FLICKER = 8;

/**
 * The cards whose height changed past a flicker since it was last seen
 * (`seen`, card id → height), with their old height. Cards never seen are
 * placement's job, not this.
 */
export function resized(boxes: Box[], seen: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    boxes.filter((b) => b.id in seen && Math.abs(b.h - seen[b.id]) > FLICKER).map((b) => [b.id, seen[b.id]]),
  );
}

/**
 * Cards that changed height move what's below them to match: down when they
 * grew (makeRoom), back up when they shrank (pullBack). `boxes` are where
 * every card is, at its height now; `seen` the heights they were laid out at.
 * Several cards are taken top first, each with the moves before it applied.
 * Returns the new spots of the cards moved.
 */
export function followHeights(boxes: Box[], seen: Record<string, number>, areas: Area[]): Record<string, Point> {
  const oldH = resized(boxes, seen);
  let now = boxes.map((b) => (b.id in oldH ? { ...b, h: oldH[b.id] } : b));
  const out: Record<string, Point> = {};
  const order = boxes.filter((b) => b.id in oldH).sort((a, b) => a.y - b.y || a.x - b.x);
  for (const { id } of order) {
    const at = now.find((b) => b.id === id)!;
    const h = boxes.find((b) => b.id === id)!.h;
    const after = now.map((b) => (b.id === id ? { ...b, h } : b));
    const moved = (h > at.h ? makeRoom : pullBack)(now, after, areas, id);
    Object.assign(out, moved);
    now = after.map((b) => (moved[b.id] ? { ...b, ...moved[b.id] } : b));
  }
  return out;
}
