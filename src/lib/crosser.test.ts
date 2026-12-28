import { beforeEach, expect, it, vi } from "vitest";
import { Crosser, GIVE_UP_MS, SET_OFF_MS } from "./crosser";
import type { Camera } from "./flight";

let now = 0;
let frames: ((t: number) => void)[] = [];
vi.stubGlobal("requestAnimationFrame", (f: (t: number) => void) => frames.push(f));
vi.stubGlobal("cancelAnimationFrame", () => (frames = []));
vi.stubGlobal("performance", { now: () => now });
/** `ms` of frames, 10 ms apart. */
const run = (ms: number) => {
  for (const until = now + ms; now < until;) {
    now += 10;
    const due = frames;
    frames = [];
    for (const f of due) f(now);
  }
};

const HOME: Record<string, Camera> = {
  a: { x: 0, y: 0, zoom: 0.9 },
  b: { x: 10, y: 10, zoom: 0.7 },
  c: { x: 20, y: 20, zoom: 0.8 },
};
const CARD = { x: 700, y: 300, zoom: 1 };
const OTHER = { x: -400, y: 90, zoom: 1 };

function graphs(front: string | null) {
  const views = structuredClone(HOME);
  const fades: Record<string, number> = { a: 0, b: 0, c: 0 };
  const ripples: string[] = [];
  const seen: string[] = [];
  const ended: string[] = [];
  const crosser = new Crosser(
    front,
    (to) => ended.push(to),
    (plan) => seen.push(plan),
  );
  for (const id of Object.keys(views)) {
    crosser.add(id, {
      camera: () => views[id],
      shifted: () => 0,
      width: () => 1000,
      halt: () => null,
      show: ({ camera, fade }) => {
        if (camera) views[id] = camera;
        fades[id] = fade;
      },
      ripple: (card) => ripples.push(`${id} ${card}`),
      quiet: () => null,
    });
  }
  return { crosser, views, fades, ripples, seen, ended };
}
beforeEach(() => {
  now = 0;
  frames = [];
});

it("rises in the plan I leave, comes down on the card in the other, and is over", () => {
  const g = graphs("a");
  g.crosser.begin({ to: "b", dir: 1 });
  expect(g.crosser.aim("b", "card", CARD)).toBe(true);
  run(400);
  expect(g.seen).toEqual([]);
  expect(g.views.a.zoom).toBeLessThan(0.7);
  expect(g.fades.a).toBeGreaterThan(0.5);
  expect(g.crosser.leaving("a")).toBe(true);
  run(200);
  expect(g.seen).toEqual(["b"]);
  expect(g.ripples).toEqual(["b card"]);
  run(800);
  expect(g.views.b).toEqual(CARD);
  expect(g.fades.b).toBe(0);
  expect(g.ended).toEqual(["b"]);
  expect(frames).toHaveLength(0);
});

it("waits for the drawer, but not long", async () => {
  const g = graphs("a");
  g.crosser.begin({ to: "b", dir: 1 });
  let shown = () => {};
  g.crosser.waitFor(new Promise<void>((ok) => (shown = ok)));
  g.crosser.aim("b", "card", CARD);
  run(100);
  expect(g.views.a).toEqual(HOME.a);
  shown();
  await Promise.resolve().then(() => null);
  await Promise.resolve();
  run(60);
  expect(g.views.a).not.toEqual(HOME.a);

  const slow = graphs("a");
  slow.crosser.begin({ to: "b", dir: 1 });
  slow.crosser.waitFor(new Promise(() => {}));
  slow.crosser.aim("b", "card", CARD);
  run(SET_OFF_MS + 60);
  expect(slow.views.a).not.toEqual(HOME.a);
});

it("waits at the top for a graph that isn't drawn yet, and gives up on one that never is", () => {
  const g = graphs("a");
  g.crosser.begin({ to: "b", dir: 1 });
  run(1500);
  expect(g.seen).toEqual([]);
  expect(g.fades.a).toBeGreaterThan(0.99);
  g.crosser.aim("b", "card", CARD);
  run(900);
  expect(g.views.b).toEqual(CARD);

  const never = graphs("a");
  never.crosser.begin({ to: "b", dir: 1 });
  run(GIVE_UP_MS + 50);
  expect(never.seen).toEqual(["b"]);
  expect(never.views.b).toEqual(HOME.b);
  expect(never.ended).toEqual(["b"]);
});

it("only comes down from outside a plan", () => {
  const g = graphs(null);
  g.crosser.begin({ to: "b", dir: 1 });
  run(50);
  expect(g.seen).toEqual([]);
  g.crosser.aim("b", "card", CARD);
  run(20);
  expect(g.seen).toEqual(["b"]);
  run(780);
  expect(g.views).toEqual({ ...HOME, b: CARD });
});

it("a jump to a third plan on the way up never shows the second", () => {
  const g = graphs("a");
  g.crosser.begin({ to: "b", dir: 1 });
  g.crosser.aim("b", "card", CARD);
  run(300);
  const { zoom } = g.views.a;
  g.crosser.begin({ to: "c", dir: 1 });
  g.crosser.aim("c", "other", OTHER);
  run(20);
  expect(g.views.a.zoom).toBeLessThanOrEqual(zoom);
  run(1300);
  expect(g.seen).toEqual(["c"]);
  expect(g.views.c).toEqual(OTHER);
  expect(g.ripples).toEqual(["c other"]);
  expect(g.ended).toEqual(["c"]);
});

it("a jump to a third plan on the way down rises again from there", () => {
  const g = graphs("a");
  g.crosser.begin({ to: "b", dir: 1 });
  g.crosser.aim("b", "card", CARD);
  run(900);
  const { zoom } = g.views.b;
  g.crosser.begin({ to: "c", dir: -1 });
  g.crosser.aim("c", "other", OTHER);
  run(200);
  expect(g.views.b.zoom).toBeLessThan(zoom);
  run(1200);
  expect(g.seen).toEqual(["b", "c"]);
  expect(g.views.c).toEqual(OTHER);
});

it("a jump back before the top turns round, and another card in the plan it comes down in is flown to", () => {
  const g = graphs("a");
  g.crosser.begin({ to: "b", dir: 1 });
  g.crosser.aim("b", "card", CARD);
  run(300);
  g.crosser.begin({ to: "a", dir: -1 });
  expect(g.crosser.aim("a", "back", OTHER)).toBe(true);
  run(300);
  g.crosser.aim("a", "again", CARD);
  run(700);
  expect(g.seen).toEqual([]);
  expect(g.views.a).toEqual(CARD);
  expect(g.fades.a).toBe(0);
  expect(g.ripples).toEqual(["a back", "a again"]);
});

it("the tab I left, clicked on the way up, is as I left it", () => {
  const g = graphs("a");
  g.crosser.begin({ to: "b", dir: 1 });
  g.crosser.aim("b", "card", CARD);
  run(300);
  g.crosser.cancel("a");
  expect(g.views.a).toEqual(HOME.a);
  expect(g.fades.a).toBe(0);
  expect(g.ended).toEqual(["b"]);
  run(1500);
  expect(g.seen).toEqual([]);
});

it("stops where I take the view on the way down, and the cards come back", () => {
  const g = graphs("a");
  g.crosser.begin({ to: "b", dir: 1 });
  g.crosser.aim("b", "card", CARD);
  run(200);
  g.crosser.touched("a");
  run(600);
  g.crosser.touched("b");
  const stopped = g.views.b;
  run(200);
  expect(g.views.b).toEqual(stopped);
  expect(stopped).not.toEqual(CARD);
  expect(g.fades.b).toBe(0);
  expect(g.ended).toEqual(["b"]);
});

it("leaves a jump within the plan to the plan's own flight", () => {
  const g = graphs("a");
  expect(g.crosser.aim("a", "card", CARD)).toBe(false);
});
