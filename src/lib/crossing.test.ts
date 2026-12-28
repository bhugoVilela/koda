import { describe, expect, it } from "vitest";
import { atRest, crossing, opacityAt, type Pose, speedAt, turn } from "./crossing";

const HERE = { x: 100, y: 200, zoom: 1 };
const CARD = { x: 5000, y: -300, zoom: 1 };
const WIDTH = 1000;
const leg = crossing({ pose: atRest(HERE), speed: null }, 1, WIDTH);
/** How far the camera moves on screen in a ms, and by how much of its zoom. */
const step = (a: Pose, b: Pose) => ({
  x: Math.abs(b.camera.x - a.camera.x) * b.camera.zoom,
  zoom: Math.abs(Math.log(b.camera.zoom / a.camera.zoom)),
});

describe("from a plan", () => {
  it("changes plans at the top after 487 ms, and lands at 1250", () => {
    expect(Math.round(leg.swap)).toBe(487);
    expect(Math.round(leg.land)).toBe(1250);
    expect(leg.at(leg.swap, CARD).camera.zoom).toBeCloseTo(0.55);
    expect(leg.at(0, CARD)).toEqual(atRest(HERE));
    expect(leg.at(leg.land, CARD)).toEqual(atRest(CARD));
  });

  it("drifts toward the other tab all the way, in step across the change", () => {
    const [up, down] = [leg.at(leg.swap - 1, CARD), leg.at(leg.swap + 1, CARD)];
    expect(up.camera.x - HERE.x).toBeCloseTo(CARD.x - down.camera.x, -1);
    expect(up.camera.x).toBeGreaterThan(HERE.x);
    const left = crossing({ pose: atRest(HERE), speed: null }, -1, WIDTH);
    expect(left.at(300, CARD).camera.x).toBeLessThan(HERE.x);
    const before = step(leg.at(leg.swap - 2, CARD), up);
    const after = step(down, leg.at(leg.swap + 2, CARD));
    expect(after.x).toBeCloseTo(before.x, 1);
  });

  it("shows only the dots around the top, which carry on into the other plan's", () => {
    for (const t of [leg.swap - 1, leg.swap + 1]) expect(opacityAt(leg.at(t, CARD).fade)).toBeLessThan(0.01);
    const at = (p: Pose) => (((p.camera.x + p.dots.x) % 20) + 20) % 20;
    const [a, b] = [at(leg.at(leg.swap - 0.001, CARD)), at(leg.at(leg.swap, CARD))];
    expect(Math.min(Math.abs(a - b), 20 - Math.abs(a - b))).toBeLessThan(0.1);
  });

  it("still rises a little from a view further out than the top", () => {
    const far = crossing({ pose: atRest({ ...HERE, zoom: 0.4 }), speed: null }, 1, WIDTH);
    expect(far.at(far.swap, CARD).camera.zoom).toBeCloseTo(0.32);
    expect(crossing({ pose: atRest({ ...HERE, zoom: 0.2 }), speed: null }, 1, WIDTH).at(300, CARD).camera.zoom).toBe(
      0.2,
    );
  });
});

it("only comes down from outside a plan, in 763 ms", () => {
  const down = crossing(null, 1, WIDTH);
  expect(down.swap).toBe(0);
  expect(Math.round(down.land)).toBe(763);
  expect(down.at(0, CARD)).toMatchObject({ camera: { zoom: expect.closeTo(0.55) as number }, fade: 1 });
});

describe("taken over on the way", () => {
  const taken = (t: number) => ({ pose: leg.at(t, CARD), speed: speedAt(leg, t, CARD) });

  it.each([100, 300, 450, 700, 1000])("goes on from the same place at the same speed (at %i ms)", (t) => {
    for (const next of [crossing(taken(t), 1, WIDTH), turn(taken(t))]) {
      const end = { x: -900, y: 40, zoom: 1 };
      const was = taken(t);
      const first = next.at(0.001, end);
      expect(first.camera.x).toBeCloseTo(was.pose.camera.x, 0);
      expect(first.camera.zoom).toBeCloseTo(was.pose.camera.zoom, 2);
      expect(first.fade).toBeCloseTo(was.pose.fade, 1);
      const [a, b] = [next.at(1, end), next.at(2, end)];
      const speed = step(leg.at(t - 1, CARD), leg.at(t, CARD));
      expect(Math.abs(step(a, b).x - speed.x)).toBeLessThan(0.8);
      expect(next.at(next.land, end)).toEqual(atRest(end));
    }
  });

  it("has less left to rise the higher it is", () => {
    expect(crossing(taken(400), 1, WIDTH).swap).toBeLessThan(crossing(taken(200), 1, WIDTH).swap);
  });
});
