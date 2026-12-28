import { describe, expect, it } from "vitest";
import { arrowCards, edgeSpot, merge, outOf, sideOf, stepAround, summary, toOutline, type Alone } from "./edgeArrows";
import type { Graph } from "./stories";

const graph = (ids: string[], groups: Record<string, string[]> = {}, areas: Record<string, object> = {}): Graph =>
  ({
    nodes: ids.map((id) => ({ id, title: id.toUpperCase(), status: "todo" })),
    edges: [],
    groups: Object.entries(groups).map(([id, nodes]) => ({ id, title: id, nodes })),
    areas: Object.entries(areas).map(([id, inside]) => ({ id, title: id, ...inside })),
  }) as unknown as Graph;

describe("which cards have an arrow", () => {
  it("are those whose Claude waits or has a reply I haven't seen, and nothing else", () => {
    const g = graph(["a", "b", "c", "d"], {}, { Cart: { nodes: ["a"] } });
    expect(arrowCards(g, { a: "waiting", b: "working", c: "done", d: null })).toEqual([
      { id: "a", title: "A", kind: "waiting", why: "Its Claude needs you · Cart", claudes: ["a"] },
      { id: "c", title: "C", kind: "reply", why: "Its Claude replied", claudes: ["c"] },
    ]);
  });

  it("count a series as one card, saying which of it", () => {
    const g = graph(["a", "b", "c"], { s: ["a", "b"] }, { Pay: { groups: ["s"] } });
    expect(arrowCards(g, { b: "waiting" })).toEqual([
      { id: "group:s", title: "s", kind: "waiting", why: "B: its Claude needs you · Pay", claudes: ["b"] },
    ]);
    expect(arrowCards(g, { a: "waiting", b: "waiting" })).toMatchObject([
      { why: "2 Claudes need you · Pay", claudes: ["a", "b"] },
    ]);
    expect(arrowCards(g, { a: "done", b: "done" })).toMatchObject([
      { kind: "reply", why: "2 Claudes replied · Pay", claudes: ["a", "b"] },
    ]);
  });

  it("say what stopped a Claude, over a reply and under a question", () => {
    const g = graph(["a", "b", "c"], { s: ["a", "b"] });
    const errors = { b: "API Error: 529", c: "API Error: 529" };
    expect(arrowCards(g, { a: "done", b: "error", c: "error" }, errors)).toMatchObject([
      { id: "c", kind: "error", why: "Its Claude stopped on an error: API Error: 529" },
      { id: "group:s", kind: "error", why: "B: its Claude stopped on an error: API Error: 529", claudes: ["b"] },
    ]);
    expect(arrowCards(g, { a: "waiting", b: "error" }, errors)).toMatchObject([{ kind: "waiting", claudes: ["a"] }]);
    expect(summary([{ kind: "reply" }, { kind: "error" }, { kind: "waiting" }])).toBe(
      "1 needs you · 1 stopped · 1 reply",
    );
  });

  it("show a series that needs me as that, over a reply in it", () => {
    const g = graph(["a", "b"], { s: ["a", "b"] });
    expect(arrowCards(g, { a: "done", b: "waiting" })).toMatchObject([{ kind: "waiting", claudes: ["b"] }]);
  });
});

const view = { l: 0, t: 0, r: 1000, b: 600 };
const size = { width: 100, height: 30 };

describe("where an arrow sits", () => {
  it("only when its card is fully out of view", () => {
    expect(outOf(view, { l: -240, t: 100, r: 0, b: 180 })).toBe(true);
    expect(outOf(view, { l: -239, t: 100, r: 1, b: 180 })).toBe(false);
    expect(outOf(view, { l: 100, t: 600, r: 340, b: 700 })).toBe(true);
  });

  it("is on the edge where its card would come in, or in the corner", () => {
    expect(edgeSpot({ x: -500, y: 200 }, size, view)).toEqual({ x: 63, y: 200 });
    expect(edgeSpot({ x: 400, y: 900 }, size, view)).toEqual({ x: 400, y: 572 });
    expect(edgeSpot({ x: 2000, y: -900 }, size, view)).toEqual({ x: 937, y: 28 });
  });

  it("keeps clear of the side panel", () => {
    expect(edgeSpot({ x: 2000, y: 200 }, size, { ...view, r: 600 })).toEqual({ x: 537, y: 200 });
  });

  it("knows its side, for the tooltip", () => {
    expect(sideOf({ x: 63, y: 200 }, size, view)).toBe(1);
    expect(sideOf({ x: 937, y: 200 }, size, view)).toBe(-1);
    expect(sideOf({ x: 400, y: 28 }, size, view)).toBe(0);
  });

  it("steps along the edge around what's in the way", () => {
    const pin = { l: 12, t: 12, r: 132, b: 46 };
    // On the left edge: down. On the top edge: right. In the corner: whichever is nearer.
    expect(stepAround({ x: 63, y: 60 }, size, view, [pin])).toEqual({ x: 63, y: 77 });
    expect(stepAround({ x: 180, y: 28 }, size, view, [pin])).toEqual({ x: 198, y: 28 });
    expect(stepAround({ x: 63, y: 28 }, size, view, [pin])).toEqual({ x: 63, y: 77 });
    expect(stepAround({ x: 400, y: 28 }, size, view, [pin])).toEqual({ x: 400, y: 28 });
  });

  it("points from its outline", () => {
    expect(toOutline(size, 0)).toBeCloseTo(50);
    expect(toOutline(size, Math.PI)).toBeCloseTo(50);
    expect(toOutline(size, Math.PI / 2)).toBeCloseTo(15);
  });
});

describe("arrows that would overlap", () => {
  const arrow = (id: string, y: number, more: Partial<Alone> = {}): Alone => ({
    id,
    kind: "reply",
    spot: { x: 63, y },
    size,
    since: 0,
    lead: null,
    ...more,
  });
  const teams = (...arrows: Alone[]) => Object.fromEntries(merge(arrows));

  it("join when under 4px apart", () => {
    expect(teams(arrow("a", 100), arrow("b", 133, { since: 1 }))).toEqual({ a: ["a", "b"] });
    expect(teams(arrow("a", 100), arrow("b", 134, { since: 1 }))).toEqual({ a: ["a"], b: ["b"] });
  });

  it("part only once 18px apart", () => {
    const joined = { since: 1, lead: "a" };
    expect(teams(arrow("a", 100, { lead: "a" }), arrow("b", 147, joined))).toEqual({ a: ["a", "b"] });
    expect(teams(arrow("a", 100, { lead: "a" }), arrow("b", 148, joined))).toEqual({ a: ["a"], b: ["b"] });
  });

  it("are led by a waiting one, then whoever led before, then the oldest", () => {
    expect(teams(arrow("a", 100), arrow("b", 110, { since: 1 }))).toEqual({ a: ["a", "b"] });
    expect(teams(arrow("a", 100), arrow("b", 110, { since: 1, lead: "b" }))).toEqual({ b: ["b", "a"] });
    expect(teams(arrow("a", 100, { lead: "a" }), arrow("b", 110, { since: 1, kind: "waiting" }))).toEqual({
      b: ["b", "a"],
    });
  });

  it("say how many of each", () => {
    const of = (...kinds: ("waiting" | "reply")[]) => summary(kinds.map((kind) => ({ kind })));
    expect(of("reply", "waiting", "reply")).toBe("1 needs you · 2 replies");
    expect(of("waiting", "waiting", "reply")).toBe("2 need you · 1 reply");
    expect(of("reply", "reply")).toBe("2 replies");
  });
});
