import { describe, expect, it } from "vitest";
import { busPath, busTrunks, RADIUS, TRUNK, type Bus, type Ends } from "./bus";

/** The points a path goes through, control points included, in order. */
const points = (path: string) =>
  [...path.matchAll(/(-?[\d.]+),(-?[\d.]+)/g)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
/** The x of the path's vertical run. */
const trunkX = (path: string) => {
  const p = points(path);
  return p.find((a, i) => i > 0 && a.x === p[i - 1].x && a.y !== p[i - 1].y)!.x;
};
const route = (e: Ends, sy: number, ty: number, bus: Map<string, Bus>) => busPath(e.sx, sy, e.tx, ty, bus.get(e.id)!)!;

describe("busTrunks and busPath", () => {
  it("gives the arrows leaving one card one trunk, just past it", () => {
    const edges: Ends[] = [
      { id: "a", from: "p", to: "x", sx: 100, tx: 300 },
      { id: "b", from: "p", to: "y", sx: 100, tx: 600 },
      { id: "c", from: "p", to: "z", sx: 100, tx: 180 },
    ];
    const bus = busTrunks(edges);
    const xs = edges.map((e, i) => trunkX(route(e, 50, 100 + i * 80, bus)));
    expect(new Set(xs).size).toBe(1);
    expect(xs[0]).toBe(100 + TRUNK);
  });

  it("gives the arrows into one card one trunk, just before it, when their sources lead nowhere else", () => {
    const edges: Ends[] = [
      { id: "a", from: "p", to: "t", sx: 100, tx: 500 },
      { id: "b", from: "q", to: "t", sx: 250, tx: 500 },
    ];
    const bus = busTrunks(edges);
    expect(trunkX(route(edges[0], 0, 200, bus))).toBe(500 - TRUNK);
    expect(trunkX(route(edges[1], 400, 200, bus))).toBe(500 - TRUNK);
  });

  it("keeps an arrow on its source's trunk when both would apply", () => {
    const edges: Ends[] = [
      { id: "a", from: "p", to: "t", sx: 100, tx: 500 },
      { id: "b", from: "p", to: "u", sx: 100, tx: 500 },
      { id: "c", from: "q", to: "t", sx: 100, tx: 500 },
    ];
    const bus = busTrunks(edges);
    expect(bus.get("a")).toEqual({ side: "source", d: TRUNK });
    expect(bus.get("b")).toEqual({ side: "source", d: TRUNK });
    expect(bus.get("c")).toEqual({ side: "target", d: TRUNK });
  });

  it("puts a lone arrow's trunk at the midpoint", () => {
    const bus = busTrunks([{ id: "a", from: "p", to: "t", sx: 100, tx: 300 }]);
    expect(bus.get("a")).toBeNull();
    expect(trunkX(busPath(100, 0, 300, 100, null)!)).toBe(200);
  });

  it("brings a shared trunk in when a target is close, and never backtracks", () => {
    const edges: Ends[] = [
      { id: "a", from: "p", to: "x", sx: 100, tx: 124 },
      { id: "b", from: "p", to: "y", sx: 100, tx: 400 },
    ];
    const bus = busTrunks(edges);
    expect(bus.get("a")).toEqual({ side: "source", d: 12 });
    for (const [i, e] of edges.entries()) {
      const p = points(route(e, 100, i ? 300 : -100, bus));
      expect(p[0].x).toBe(100);
      for (let k = 1; k < p.length; k++) expect(p[k].x).toBeGreaterThanOrEqual(p[k - 1].x);
      expect(trunkX(route(e, 100, i ? 300 : -100, bus))).toBe(112);
    }
  });

  it("goes to the midpoint when the gap is too small for the trunk, without a backwards stub", () => {
    const path = busPath(100, 0, 110, 60, { side: "source", d: 8 })!;
    const p = points(path);
    expect(trunkX(path)).toBe(105);
    for (let k = 1; k < p.length; k++) expect(p[k].x).toBeGreaterThanOrEqual(p[k - 1].x);
  });

  it("shrinks corners to fit the room there is", () => {
    // Plenty of room: full corners.
    expect(points(busPath(0, 0, 200, 100, null)!)[1]).toEqual({ x: 100 - RADIUS, y: 0 });
    // A 6px drop: corners of 3px.
    expect(points(busPath(0, 0, 200, 6, null)!)).toEqual([
      { x: 0, y: 0 },
      { x: 97, y: 0 },
      { x: 100, y: 0 },
      { x: 100, y: 3 },
      { x: 100, y: 3 },
      { x: 100, y: 6 },
      { x: 103, y: 6 },
      { x: 200, y: 6 },
    ]);
    // A 10px gap: corners of 5px.
    expect(points(busPath(0, 0, 10, 100, null)!)[1]).toEqual({ x: 0, y: 0 });
  });

  it("draws a level target as a straight line", () => {
    expect(busPath(0, 40, 300, 40, { side: "source", d: TRUNK })).toBe("M 0,40 L 300,40");
  });

  it("leaves a target behind its source to the caller", () => {
    expect(busPath(300, 0, 100, 100, null)).toBeNull();
  });
});
