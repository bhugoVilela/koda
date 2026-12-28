import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alreadyThere, arc, cameraOf, cameraOn, fly, MIN_ZOOM, nearestInView, viewportOf } from "./flight";

const pane = { width: 1000, height: 600 };

describe("cameraOn", () => {
  it("shows one card at full size, even one taller than the pane", () => {
    expect(cameraOn([{ x: 100, y: 50, width: 200, height: 2000 }], pane)).toEqual({ x: 200, y: 1050, zoom: 1 });
  });

  it("brings several into view, never closer than full size", () => {
    const at = (x: number) => ({ x, y: 0, width: 200, height: 100 });
    expect(cameraOn([at(0), at(300)], pane)).toEqual({ x: 250, y: 50, zoom: 1 });
    expect(cameraOn([at(0), at(1656)], pane).zoom).toBeCloseTo(0.5);
    expect(cameraOn([at(0), at(90000)], pane).zoom).toBe(MIN_ZOOM);
  });
});

describe("alreadyThere", () => {
  const to = { x: 500, y: 300, zoom: 1 };
  const speed = (x: number) => ({ camera: to, at: 0, speed: { x, y: 0, zoom: 0 } });

  it("is on the card, or a few pixels off", () => {
    expect(alreadyThere(to, to)).toBe(true);
    expect(alreadyThere({ ...to, x: 503, y: 302 }, to)).toBe(true);
    expect(alreadyThere({ ...to, x: 505 }, to)).toBe(false);
  });

  it("counts the pixels on screen, not on the graph", () => {
    const out = { ...to, zoom: 0.25 };
    expect(alreadyThere({ ...out, x: 512 }, out)).toBe(true);
    expect(alreadyThere({ ...out, x: 520 }, out)).toBe(false);
  });

  it("needs the zoom too", () => {
    expect(alreadyThere({ ...to, zoom: 0.995 }, to)).toBe(true);
    expect(alreadyThere({ ...to, zoom: 0.9 }, to)).toBe(false);
  });

  it("isn't passing over it on the way elsewhere", () => {
    expect(alreadyThere(to, to, speed(1))).toBe(false);
    expect(alreadyThere(to, to, speed(0.01))).toBe(true);
  });
});

describe("nearestInView", () => {
  const camera = { x: 0, y: 0, zoom: 1 };
  const box = (id: string, x: number, y: number, height = 80) => ({ id, x, y, width: 240, height });

  it("measures to a card's edge, so a tall series around the middle wins", () => {
    const boxes = [box("near", 130, 0), box("series", -120, -50, 2000)];
    expect(nearestInView(boxes, camera, pane)?.id).toBe("series");
  });

  it("takes only cards in view, which depends on the zoom", () => {
    const boxes = [box("right", 600, 0), box("below", 0, 400)];
    expect(nearestInView(boxes, camera, pane)).toBeUndefined();
    expect(nearestInView(boxes, { ...camera, zoom: 0.5 }, pane)?.id).toBe("below");
  });

  it("counts a card partly in view", () => {
    expect(nearestInView([box("edge", -730, 0)], camera, pane)?.id).toBe("edge");
  });
});

describe("arc", () => {
  const from = { x: 0, y: 0, zoom: 1 };

  it("starts and ends where it's told", () => {
    const to = { x: 900, y: -300, zoom: 0.7 };
    expect(arc(from, to, 0)).toEqual(from);
    expect(arc(from, to, 1)).toEqual(to);
  });

  it("pulls back with the distance, by half at most", () => {
    expect(arc(from, { x: 900, y: 0, zoom: 1 }, 0.5)).toEqual({ x: 450, y: 0, zoom: 0.75 });
    expect(arc(from, { x: 1800, y: 0, zoom: 1 }, 0.5).zoom).toBeCloseTo(0.5);
    expect(arc(from, { x: 20000, y: 0, zoom: 1 }, 0.5).zoom).toBeCloseTo(0.5);
    expect(arc(from, { ...from }, 0.5).zoom).toBe(1);
  });

  it("pulls back by what it's told, however far it goes", () => {
    expect(arc(from, { x: 20000, y: 0, zoom: 1 }, 0.5, 0.16).zoom).toBeCloseTo(0.84);
    expect(arc(from, { ...from }, 0.5, 0.16).zoom).toBeCloseTo(0.84);
  });

  it("never goes further out than the graph does", () => {
    const far = { x: 0, y: 0, zoom: MIN_ZOOM };
    for (let t = 0; t < 1; t += 0.05) expect(arc(far, { x: 9000, y: 0, zoom: 1 }, t).zoom).toBeGreaterThanOrEqual(0.2);
  });
});

describe("fly", () => {
  let frames = new Map<number, (now: number) => void>();
  let id = 0;
  const frame = (now: number) => {
    const due = [...frames.values()];
    frames.clear();
    for (const f of due) f(now);
  };
  beforeEach(() => {
    frames = new Map();
    vi.stubGlobal("requestAnimationFrame", (f: (now: number) => void) => (frames.set(++id, f), id));
    vi.stubGlobal("cancelAnimationFrame", (n: number) => void frames.delete(n));
  });
  afterEach(() => vi.unstubAllGlobals());

  const start = (ms: number) => {
    const at = { pane, viewport: { x: 0, y: 0, zoom: 1 } };
    const landed = vi.fn();
    const view = { pane: () => at.pane, get: () => at.viewport, set: (v: typeof at.viewport) => (at.viewport = v) };
    const stop = fly({ x: 2000, y: 300, zoom: 1 }, ms, view, landed);
    return { at, landed, stop };
  };

  it("lands with the card in the middle, once", () => {
    const { at, landed } = start(800);
    frame(5000);
    expect(at.viewport.x).toBeCloseTo(0);
    frame(5400);
    expect(cameraOf(at.viewport, pane).x).toBeCloseTo(1250);
    expect(landed).not.toHaveBeenCalled();
    frame(5900);
    expect(at.viewport).toEqual(viewportOf({ x: 2000, y: 300, zoom: 1 }, pane));
    expect(landed).toHaveBeenCalledOnce();
    expect(frames.size).toBe(0);
  });

  it("stays where it is once stopped", () => {
    const { at, landed, stop } = start(800);
    frame(0);
    frame(300);
    const there = at.viewport;
    stop();
    frame(400);
    frame(900);
    expect(at.viewport).toBe(there);
    expect(landed).not.toHaveBeenCalled();
  });

  it("lands in the middle of a pane that was resized on the way", () => {
    const { at } = start(800);
    frame(0);
    at.pane = { width: 600, height: 600 };
    frame(800);
    expect(at.viewport.x).toBe(300 - 2000);
  });

  /** A flight to the right, turned around at 400ms, and every frame's camera on either side of it. */
  const turned = () => {
    const at = { x: 0, y: 0, zoom: 1 };
    const seen: { x: number; zoom: number }[] = [];
    const view = {
      pane: () => pane,
      get: () => at,
      set: (v: typeof at) => {
        Object.assign(at, v);
        const c = cameraOf(at, pane);
        seen.push({ x: c.x, zoom: c.zoom });
      },
    };
    const stop = fly({ x: 2000, y: 300, zoom: 1 }, 800, view, () => {});
    let now = 0;
    for (; now <= 400; now += 16) frame(now);
    const turn = seen.length;
    fly({ x: 500, y: 300, zoom: 1 }, 800, view, () => {}, undefined, stop());
    for (; now <= 1300; now += 16) frame(now);
    return { seen, turn };
  };

  it("carries on from a flight it takes over, with no jump and no stop", () => {
    const { seen, turn } = turned();
    const steps = seen.slice(1).map((c, i) => c.x - seen[i].x);
    const zooms = seen.slice(1).map((c, i) => Math.log(c.zoom / seen[i].zoom));
    // The step into the new flight's first frame is much like the one before it.
    expect(steps[turn - 1] / steps[turn - 2]).toBeGreaterThan(0.7);
    expect(steps[turn - 1] / steps[turn - 2]).toBeLessThan(1.1);
    // And no frame anywhere changes speed by more than a flight's own hardest braking.
    const most = Math.max(...steps.map(Math.abs));
    steps.slice(1).forEach((d, i) => expect(Math.abs(d - steps[i])).toBeLessThan(most * 0.35));
    zooms.slice(1).forEach((d, i) => expect(Math.abs(d - zooms[i])).toBeLessThan(0.02));
  });

  it("still lands on the card after taking over", () => {
    expect(turned().seen.at(-1)).toEqual({ x: 500, zoom: 1 });
  });

  it("jumps when it has no time to fly", () => {
    const { at, landed } = start(0);
    frame(0);
    expect(at.viewport.x).toBe(500 - 2000);
    expect(landed).toHaveBeenCalledOnce();
  });
});
