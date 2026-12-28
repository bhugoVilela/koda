/**
 * The way from one plan's graph to a card in another's: the camera rises while the plan fades, the plans change at the
 * top, where only the dots show, and it comes down on the card. One curve, whose top is where they change, so
 * nothing slows down there; and a drift toward the other plan's tab all along. Tuned by eye in a prototype.
 */

import { type Camera, MIN_ZOOM, type Motion } from "./flight";

/** The whole of it, from a plan at rest. From outside a plan there's only the way down. */
const CROSSING_MS = 1250;
/** The share of that which goes on the way up. */
const UP = 510 / 1310;
/** The zoom at the top. */
export const TOP_ZOOM = 0.55;
/** How far it drifts, as a share of the view's width at the top. */
const DRIFT = 0.35;
/** The powers of time the plans fade with. */
const FADE_OUT = 0.75;
const FADE_IN = 1.15;
/** Back down in the plan it was leaving, or on to another card in the one it's landing in. */
const TURN_MS = 620;
/** The dots are this far apart (the graph's Background). */
export const DOT_GAP = 20;

/** The camera, how far the plan has faded (0 to 1: `opacityAt`), and how far its dots are from their own place. */
export interface Pose {
  camera: Camera;
  fade: number;
  dots: { x: number; y: number };
}
/** How fast a pose changes, a ms: the zoom as its logarithm. */
export interface Speed {
  x: number;
  y: number;
  zoom: number;
  fade: number;
}
export interface Leg {
  /** When the plans change: 0 when the one in front stays, or there's none. */
  swap: number;
  land: number;
  /** Until `swap`, of the plan it leaves, whatever `end` is; then of the one it lands in. */
  at: (t: number, end: Camera) => Pose;
}

const clamp = (v: number, low = 0, high = 1) => Math.max(low, Math.min(high, v));
const lerp = (a: number, b: number, k: number) => a + (b - a) * k;
const sine = (t: number) => (1 - Math.cos(Math.PI * t)) / 2;
/** Bends time so that `top` falls halfway, without a kink. */
const bend = (t: number, top: number) => t / (t + ((1 - t) * top) / (1 - top));
/** How high it is, 0 to 1 and back, and how far along the drift. */
const height = (t: number, top: number) => Math.sin(Math.PI * bend(t, top)) ** 2;
const drifted = (t: number, top: number) => sine(bend(t, top));

const NO_DOTS = { x: 0, y: 0 };
export const atRest = (camera: Camera): Pose => ({ camera, fade: 0, dots: NO_DOTS });

/** The speed a leg took over goes on, dying out over it. */
function carry(pose: Pose, speed: Speed | null, t: number, ms: number): Pose {
  if (!speed || t >= ms) return pose;
  const u = t / ms;
  const k = u * (1 - u) ** 3 * ms;
  const { x, y, zoom } = pose.camera;
  return {
    ...pose,
    camera: { x: x + speed.x * k, y: y + speed.y * k, zoom: Math.max(MIN_ZOOM, zoom * Math.exp(speed.zoom * k)) },
    fade: clamp(pose.fade + speed.fade * k),
  };
}

/**
 * To another plan. `from` is the plan in front, at rest or on the way somewhere else: a rise under way goes on, a
 * descent turns up again. Null outside a plan. `dir` is 1 when the other plan's tab is to the right, else -1.
 */
export function crossing(from: { pose: Pose; speed: Speed | null } | null, dir: 1 | -1, width: number): Leg {
  const was = from?.pose;
  const whole = !!was && was.fade === 0;
  // From a view that's further out than the top already, it still rises a little.
  const top = whole ? Math.max(MIN_ZOOM, Math.min(TOP_ZOOM, was.camera.zoom * 0.8)) : TOP_ZOOM;
  const left = was ? Math.max(1 - was.fade, Math.log(was.camera.zoom / top) / Math.log(1 / top)) : 0;
  const swap = was ? CROSSING_MS * UP * clamp(left, 0.25) : 0;
  const land = swap + CROSSING_MS * (1 - UP);
  const share = was ? swap / land : UP;
  const reach = (dir * DRIFT * width) / top;
  const along = (t: number) => (was ? drifted(Math.min(1, t / land), share) : 0.5 + sine(Math.min(1, t / land)) / 2);
  // The new plan's dots start where the old one's were.
  const near = (v: number) => v - DOT_GAP * Math.round(v / DOT_GAP);
  return {
    swap,
    land,
    at(t, end) {
      if (was && t < swap) {
        const up = whole ? height(t / land, share) : sine(t / swap);
        const { x, y, zoom } = was.camera;
        const camera = { x: x + reach * along(t), y, zoom: zoom * (top / zoom) ** up };
        const fade = lerp(was.fade, 1, (t / swap) ** FADE_OUT);
        return carry({ camera, fade, dots: was.dots }, from.speed, t, swap);
      }
      if (t >= land) return atRest(end);
      const u = clamp((t - swap) / (land - swap));
      const e = along(swap);
      const settle = 1 - sine(u);
      const dots = was && {
        x: near(was.camera.x + reach * e + was.dots.x - (end.x - reach * (1 - e))) * settle,
        y: near(was.camera.y + was.dots.y - end.y) * settle,
      };
      return {
        camera: {
          x: end.x - reach * (1 - along(t)),
          y: end.y,
          zoom: end.zoom * (top / end.zoom) ** height(lerp(share, 1, u), share),
        },
        fade: (1 - u) ** FADE_IN,
        dots: dots ?? NO_DOTS,
      };
    },
  };
}

/** Partway into or out of a plan, to a card in it: straight there, its cards coming back on the way. */
export function turn({ pose: was, speed }: { pose: Pose; speed: Speed | null }): Leg {
  return {
    swap: 0,
    land: TURN_MS,
    at(t, end) {
      if (t >= TURN_MS) return atRest(end);
      const k = sine(t / TURN_MS);
      const a = was.camera;
      const zoom = a.zoom * (end.zoom / a.zoom) ** k;
      // What's in the middle at the closer end moves straight there on screen.
      const w = end.zoom >= a.zoom ? 1 - ((1 - k) * a.zoom) / zoom : (k * end.zoom) / zoom;
      const camera = { x: lerp(a.x, end.x, w), y: lerp(a.y, end.y, w), zoom };
      const dots = { x: was.dots.x * (1 - k), y: was.dots.y * (1 - k) };
      return carry({ camera, fade: was.fade * (1 - k), dots }, speed, t, TURN_MS);
    },
  };
}

/** How fast a leg goes at `t`, in the plan it shows then. */
export function speedAt(leg: Leg, t: number, end: Camera): Speed | null {
  const before = Math.max(t < leg.swap ? 0 : leg.swap, t - 8);
  const passed = t - before;
  if (passed < 1 || t >= leg.land) return null;
  const a = leg.at(before, end);
  const b = leg.at(t, end);
  return {
    x: (b.camera.x - a.camera.x) / passed,
    y: (b.camera.y - a.camera.y) / passed,
    zoom: Math.log(b.camera.zoom / a.camera.zoom) / passed,
    fade: (b.fade - a.fade) / passed,
  };
}

/** The speed of a flight within the plan that this takes over. */
export const speedOf = (motion: Motion | null): Speed | null => motion && { ...motion.speed, fade: 0 };

/** How much shows of a plan faded by `fade`. */
export function opacityAt(fade: number): number {
  const k = clamp((fade - 0.3) / 0.68);
  return 1 - k * k * (3 - 2 * k);
}
