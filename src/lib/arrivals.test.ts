import { describe, expect, it } from "vitest";
import { handsOff, newCards, quietIn, schedule, slides, subtasksOf, toFrame } from "./arrivals";
import { TRUNK, type Ends } from "./bus";
import type { Graph } from "./stories";

const graph = (ids: string[], groups: Record<string, string[]> = {}): Graph =>
  ({
    nodes: ids.map((id) => ({ id, title: id, status: "todo" })),
    edges: [],
    groups: Object.entries(groups).map(([id, nodes]) => ({ id, title: id, nodes })),
  }) as unknown as Graph;
const at = { x: 0, y: 0 };

describe("newCards", () => {
  it("are the subtasks with no place yet", () => {
    expect(newCards(graph(["a", "b", "c"]), { a: at }, new Set(["a"]))).toEqual(["b", "c"]);
  });

  it("don't include a subtask that was shown in a series", () => {
    expect(newCards(graph(["a", "b"]), {}, new Set(["a"]))).toEqual(["b"]);
  });

  it("include a series only when none of it was shown before", () => {
    const g = graph(["a", "b", "c", "d"], { old: ["a", "b"], new: ["c", "d"] });
    expect(newCards(g, {}, new Set(["a"]))).toEqual(["group:new"]);
    expect(subtasksOf(g, ["group:new", "x"])).toEqual(["c", "d", "x"]);
  });
});

describe("a burst", () => {
  it("is over once graph.json has been quiet for 1.5s, counted from its last change", () => {
    expect(quietIn(1000, 1000)).toBe(1500);
    expect(quietIn(1000, 2400)).toBe(100);
    expect(quietIn(2300, 2400)).toBe(1400);
    expect(quietIn(1000, 2500)).toBe(0);
    expect(quietIn(1000, 9000)).toBe(0);
  });
});

describe("the camera", () => {
  it("moves only when I haven't touched the view for 3s", () => {
    expect(handsOff(-Infinity, 0)).toBe(true);
    expect(handsOff(1000, 3999)).toBe(false);
    expect(handsOff(1000, 4000)).toBe(true);
  });

  it("frames the new cards and those they come out of, not what comes after them", () => {
    const edges = [
      { from: "old", to: "a" },
      { from: "old", to: "b" },
      { from: "a", to: "b" },
      { from: "b", to: "later" },
      { from: "other", to: "old" },
    ];
    expect(toFrame(["a", "b"], edges)).toEqual(["old", "a", "b"]);
  });
});

describe("schedule", () => {
  it("starts at 70% of the flight, cards 75ms apart, then arrows 60ms apart", () => {
    const s = schedule(3, true);
    expect(s.areas).toBeCloseTo(630);
    expect([0, 1, 2].map(s.card).map(Math.round)).toEqual([720, 795, 870]);
    expect([0, 1].map(s.arrow).map(Math.round)).toEqual([1190, 1250]);
  });

  it("starts straight away when the camera stays put, and ends with the last glow or arrow", () => {
    const s = schedule(1, false);
    expect(s.areas).toBe(0);
    expect(s.end(1)).toBe(90 + 180 + 1700);
    expect(s.end(40)).toBe(s.arrow(39) + 340);
  });
});

describe("slides", () => {
  const e = (id: string, from: string, to: string, sx = 100, tx = 300): Ends => ({ id, from, to, sx, tx });

  it("moves a card's only arrow out of the midpoint when it gets a second, in step with it", () => {
    const moved = slides([e("old", "p", "x"), e("new", "p", "y"), e("far", "q", "z")], new Map([["new", 1200]]));
    expect([...moved]).toEqual([["old", { from: null, at: 1200 }]]);
  });

  it("does the same for arrows that now meet at one card", () => {
    const moved = slides([e("old", "p", "t"), e("new", "q", "t")], new Map([["new", 900]]));
    expect(moved.get("old")).toEqual({ from: null, at: 900 });
  });

  it("leaves arrows whose trunk was already shared", () => {
    const arrows = [e("a", "p", "x"), e("b", "p", "y"), e("new", "p", "z")];
    expect(slides(arrows, new Map([["new", 0]])).size).toBe(0);
  });

  it("slides back from a shared trunk to a nearer one", () => {
    const arrows = [e("a", "p", "x"), e("b", "p", "y"), e("new", "p", "z", 100, 120)];
    expect(slides(arrows, new Map([["new", 50]])).get("a")).toEqual({ from: { side: "source", d: TRUNK }, at: 50 });
  });
});
