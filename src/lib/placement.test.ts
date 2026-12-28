import { describe, expect, it } from "vitest";
import { FLICKER, followHeights, makeRoom, placeCard, placeCards, placementKey, pullBack } from "./placement";
import { AREA_PAD, areaFrames, type Area, type Box } from "./stories";

const W = 240;
const H = 80;
const card = (id: string, x: number, y: number, h = H): Box => ({ id, x, y, w: W, h });
const size = (id: string) => ({ id, w: W, h: H });
const arrow = (from: string, to: string) => ({ from, to });
const area = (id: string, nodes: string[], inner: string[] = []): Area => ({ id, title: id, nodes, areas: inner });
const overlapping = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
/** Every card's box once the moves are applied. */
const apply = (boxes: Box[], moved: Record<string, { x: number; y: number }>, added: Box[] = []) =>
  [...boxes, ...added].map((b) => (moved[b.id] ? { ...b, ...moved[b.id] } : b));

describe("placeCard", () => {
  it("goes right of what it needs in its own area, level with it", () => {
    const areas = [area("A", ["a1", "a2", "n"])];
    const boxes = [card("a1", 0, 0), card("a2", 0, 100)];
    const p = placeCard(size("n"), boxes, [arrow("a1", "n")], areas);
    expect(p.n).toEqual({ x: W + 48, y: 0 });
  });

  it("stays in its area when what it needs is in another, level with it if there's room", () => {
    // A on the left, B on the right with a gap at the top of its column.
    const areas = [area("A", ["a"]), area("B", ["b1", "b2", "n"])];
    const boxes = [card("a", 0, 0), card("b1", 400, 0), card("b2", 400, 200)];
    const p = placeCard(size("n"), boxes, [arrow("a", "n")], areas);
    expect(p.n).toEqual({ x: 400, y: 96 });
  });

  it("goes below its area's cards when there's no room level with a dependency in another area", () => {
    const areas = [area("A", ["a"]), area("B", ["b", "n"])];
    const boxes = [card("a", 0, 0), card("b", 400, 0)];
    const p = placeCard(size("n"), boxes, [arrow("a", "n")], areas);
    expect(p.n).toEqual({ x: 400, y: H + 16 });
    // Inside B's frame, not next to a.
    const b = areaFrames(areas, Object.fromEntries(apply(boxes, p, [card("n", 0, 0)]).map((x) => [x.id, x]))).find(
      (f) => f.id === "B",
    )!;
    expect(p.n.x).toBeGreaterThanOrEqual(b.x + AREA_PAD);
  });

  it("moves down past a card in the way", () => {
    const boxes = [card("a", 0, 0), card("x", W + 48, 0)];
    const p = placeCard(size("n"), boxes, [arrow("a", "n")], []);
    expect(p.n).toEqual({ x: W + 48, y: H + 16 });
  });

  it("doesn't land inside an area it isn't in", () => {
    const areas = [area("A", ["x"])];
    const boxes = [card("a", 0, 0), card("x", W + 48, 30)];
    const p = placeCard(size("n"), boxes, [arrow("a", "n")], areas);
    const [frame] = areaFrames(areas, { x: boxes[1] });
    expect(overlapping({ ...size("n"), ...p.n }, frame)).toBe(false);
    expect(p.n.y).toBe(frame.y + frame.h + 16);
  });

  it("needing nothing and in no area, goes below the graph at its left edge", () => {
    const boxes = [card("_planner", -300, 500), card("a", 0, 0), card("b", 300, 200)];
    const p = placeCard(size("n"), boxes, [], []);
    expect(p.n).toEqual({ x: 0, y: 200 + H + 16 });
  });

  it("needing nothing, goes below the rest of its area", () => {
    const areas = [area("A", ["a", "b", "n"])];
    const boxes = [card("a", 0, 0), card("b", 300, 120)];
    const p = placeCard(size("n"), boxes, [], areas);
    expect(p.n).toEqual({ x: 0, y: 120 + H + 16 });
  });

  it("pushes what's below down when its area's frame grows into it, keeping its layout", () => {
    // A over B, tidy's 16 apart; c loose below both, d beside A.
    const areas = [area("A", ["a", "n"]), area("B", ["b1", "b2"])];
    const boxes = [
      card("a", 0, 0),
      card("b1", 0, H + AREA_PAD + 16 + AREA_PAD),
      card("b2", 300, H + AREA_PAD + 16 + AREA_PAD + 40),
      card("c", 700, 600),
      card("d", 700, 50),
    ];
    const p = placeCard(size("n"), boxes, [], areas);
    expect(p.n).toEqual({ x: 0, y: H + 16 });
    const grew = H + 16;
    expect(p.b1).toEqual({ x: 0, y: boxes[1].y + grew });
    expect(p.b2).toEqual({ x: 300, y: boxes[2].y + grew });
    expect(p.c).toEqual({ x: 700, y: 600 + grew });
    expect(p.d).toBeUndefined();
    // Frames apart again.
    const after = apply(boxes, p, [{ ...size("n"), ...p.n }]);
    const [a, b] = ["A", "B"].map((id) =>
      areaFrames(areas, Object.fromEntries(after.map((x) => [x.id, x]))).find((f) => f.id === id)!,
    );
    expect(a.y + a.h + 16).toBe(b.y);
  });

  it("pushes nothing when its area grows into empty space", () => {
    const areas = [area("A", ["a", "n"]), area("B", ["b"])];
    const boxes = [card("a", 0, 0), card("b", 0, 600)];
    const p = placeCard(size("n"), boxes, [], areas);
    expect(Object.keys(p)).toEqual(["n"]);
  });

  it("a series can be what it needs", () => {
    const boxes = [{ id: "group:s", x: 0, y: 40, w: W, h: 200 }];
    const p = placeCard(size("n"), boxes, [arrow("group:s", "n")], []);
    expect(p.n).toEqual({ x: W + 48, y: 40 });
  });
});

describe("placeCards", () => {
  it("places what's needed first", () => {
    const p = placeCards([size("c"), size("b")], [card("a", 0, 0)], [arrow("a", "b"), arrow("b", "c")], []);
    expect(p.b).toEqual({ x: W + 48, y: 0 });
    expect(p.c).toEqual({ x: 2 * (W + 48), y: 0 });
  });

  it("places a card again from scratch when it gets a new arrow", () => {
    const areas = [area("A", ["a", "n"])];
    // Added with no arrows: below a.
    const first = placeCards([size("n")], [card("a", 0, 0)], [], areas);
    expect(first.n).toEqual({ x: 0, y: H + 16 });
    const keyBefore = placementKey("n", [], areas);
    // Then linked: its key changes, and placed again it goes beside a, ignoring where it was.
    const edges = [arrow("a", "n")];
    expect(placementKey("n", edges, areas)).not.toBe(keyBefore);
    const again = placeCards([size("n")], [card("a", 0, 0), { ...size("n"), ...first.n }], edges, areas);
    expect(again.n).toEqual({ x: W + 48, y: 0 });
  });
});

describe("placementKey", () => {
  it("is its area and what it needs, in any order", () => {
    const areas = [area("A", ["n"])];
    expect(placementKey("n", [arrow("b", "n"), arrow("a", "n"), arrow("n", "z")], areas)).toBe("A|a,b");
    expect(placementKey("n", [arrow("a", "n"), arrow("b", "n")], [])).toBe("|a,b");
  });
});

describe("makeRoom", () => {
  it("moves what's below a card that grew, within its area, then the areas below", () => {
    const areas = [area("A", ["a1", "a2"]), area("B", ["b"])];
    const before = [card("a1", 0, 0), card("a2", 0, H + 16), card("b", 0, 2 * H + 16 + AREA_PAD + 16 + AREA_PAD)];
    const after = before.map((b) => (b.id === "a1" ? { ...b, h: H + 50 } : b));
    const moved = makeRoom(before, after, areas, "a1");
    expect(moved.a2).toEqual({ x: 0, y: H + 16 + 50 });
    expect(moved.b).toEqual({ x: 0, y: before[2].y + 50 });
  });

  it("moves nothing when nothing grew", () => {
    const before = [card("a", 0, 0), card("b", 0, H + 16)];
    expect(makeRoom(before, before, [], "a")).toEqual({});
  });
});

describe("pullBack", () => {
  it("moves what's below a card that shrank back up, within its area, then the areas below", () => {
    const areas = [area("A", ["a1", "a2"]), area("B", ["b"])];
    const before = [
      card("a1", 0, 0, H + 50),
      card("a2", 0, H + 50 + 16),
      card("b", 0, 2 * H + 50 + 16 + AREA_PAD + 16 + AREA_PAD),
    ];
    const after = before.map((b) => (b.id === "a1" ? { ...b, h: H } : b));
    const moved = pullBack(before, after, areas, "a1");
    expect(moved.a2).toEqual({ x: 0, y: H + 16 });
    expect(moved.b).toEqual({ x: 0, y: before[2].y - 50 });
  });

  it("stops at the usual gap under something that moved in above", () => {
    // x moved in beside the card meanwhile, reaching lower than the card now does.
    const before = [card("a", 0, 0, H + 50), card("x", 100, 0, H + 20), card("b", 0, H + 50 + 16)];
    const after = before.map((b) => (b.id === "a" ? { ...b, h: H } : b));
    const moved = pullBack(before, after, [], "a");
    expect(moved.b).toEqual({ x: 0, y: H + 20 + 16 });
  });

  it("leaves what's far below where it is", () => {
    const before = [card("a", 0, 0, H + 50), card("b", 0, H + 50 + 200)];
    const after = before.map((b) => (b.id === "a" ? { ...b, h: H } : b));
    expect(pullBack(before, after, [], "a")).toEqual({});
  });
});

describe("followHeights", () => {
  it("a card that grows pushes the cards and areas below it down", () => {
    const areas = [area("A", ["a1", "a2"]), area("B", ["b"])];
    const boxes = [
      card("a1", 0, 0, H + 60),
      card("a2", 0, H + 16),
      card("b", 0, 2 * H + 16 + AREA_PAD + 16 + AREA_PAD),
      card("side", 700, 0),
    ];
    const seen = { a1: H, a2: H, b: H, side: H };
    const moved = followHeights(boxes, seen, areas);
    expect(moved).toEqual({ a2: { x: 0, y: H + 16 + 60 }, b: { x: 0, y: boxes[2].y + 60 } });
    // Nothing overlaps once saved.
    const after = apply(boxes, moved);
    const frames = areaFrames(areas, Object.fromEntries(after.map((x) => [x.id, x])));
    const [a, b] = ["A", "B"].map((id) => frames.find((f) => f.id === id)!);
    expect(a.y + a.h + 16).toBe(b.y);
  });

  it("grows then shrinks back to where things were", () => {
    const areas = [area("A", ["a"]), area("M", ["m1", "m2"])];
    const start = [card("a", 0, 0), card("m1", 0, H + 2 * AREA_PAD + 16 + AREA_PAD), card("m2", 300, 400)];
    const grown = start.map((b) => (b.id === "a" ? { ...b, h: H + 120 } : b));
    const down = followHeights(grown, { a: H, m1: H, m2: H }, areas);
    expect(down.m1.y).toBe(start[1].y + 120);
    expect(down.m2.y).toBe(400 + 120);
    const shrunk = apply(grown, down).map((b) => (b.id === "a" ? { ...b, h: H } : b));
    const up = followHeights(shrunk, { a: H + 120, m1: H, m2: H }, areas);
    expect(apply(shrunk, up)).toEqual(start);
  });

  it("several cards changing at once each move what's below them", () => {
    const boxes = [card("a", 0, 0, H + 40), card("b", 0, H + 16, H + 40), card("c", 0, 2 * (H + 16))];
    const moved = followHeights(boxes, { a: H, b: H, c: H }, []);
    expect(moved.b).toEqual({ x: 0, y: H + 16 + 40 });
    expect(moved.c).toEqual({ x: 0, y: 2 * (H + 16) + 80 });
  });

  it("a flicker under the threshold moves nothing", () => {
    const boxes = [card("a", 0, 0, H + FLICKER), card("b", 0, H + 16)];
    expect(followHeights(boxes, { a: H, b: H }, [])).toEqual({});
    expect(
      followHeights(
        boxes.map((b) => ({ ...b, h: H - FLICKER })),
        { a: H, b: H },
        [],
      ),
    ).toEqual({});
  });

  it("a card never seen before is placement's, not this", () => {
    const boxes = [card("a", 0, 0, H + 60), card("b", 0, H + 16)];
    expect(followHeights(boxes, { b: H }, [])).toEqual({});
  });
});
