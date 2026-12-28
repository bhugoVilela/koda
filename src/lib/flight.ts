/** The graph's camera moving to some cards: the path it takes, and a flight that can be stopped. */

/** The graph point at the middle of the pane, and the zoom. */
export interface Camera {
  x: number;
  y: number;
  zoom: number;
}
export interface Size {
  width: number;
  height: number;
}
export interface Box extends Size {
  x: number;
  y: number;
}
/** React Flow's: where the graph's origin is in the pane, and the zoom. */
interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

export const FLIGHT_MS = 800;
/** As far out as the graph goes (React Flow's minZoom). */
export const MIN_ZOOM = 0.2;
const FRAME_PAD = 36;

export const cameraOf = (v: Viewport, pane: Size): Camera => ({
  x: (pane.width / 2 - v.x) / v.zoom,
  y: (pane.height / 2 - v.y) / v.zoom,
  zoom: v.zoom,
});

export const viewportOf = (c: Camera, pane: Size): Viewport => ({
  x: pane.width / 2 - c.x * c.zoom,
  y: pane.height / 2 - c.y * c.zoom,
  zoom: c.zoom,
});

/** One card is shown at full size, whatever the pane's; several are all brought into view. */
export function cameraOn(boxes: Box[], pane: Size): Camera {
  const left = Math.min(...boxes.map((b) => b.x));
  const top = Math.min(...boxes.map((b) => b.y));
  const width = Math.max(...boxes.map((b) => b.x + b.width)) - left;
  const height = Math.max(...boxes.map((b) => b.y + b.height)) - top;
  const fits = Math.min((pane.width - FRAME_PAD * 2) / width, (pane.height - FRAME_PAD * 2) / height);
  return {
    x: left + width / 2,
    y: top + height / 2,
    zoom: boxes.length === 1 ? 1 : Math.max(MIN_ZOOM, Math.min(1, fits)),
  };
}

/** The box nearest the middle of the pane, of those in view, if any. */
export function nearestInView<B extends Box>(boxes: B[], camera: Camera, pane: Size): B | undefined {
  const away = (b: B) => ({
    x: Math.max(b.x - camera.x, camera.x - b.x - b.width, 0),
    y: Math.max(b.y - camera.y, camera.y - b.y - b.height, 0),
  });
  const reach = { x: pane.width / 2 / camera.zoom, y: pane.height / 2 / camera.zoom };
  let best: { box: B; distance: number } | undefined;
  for (const box of boxes) {
    const { x, y } = away(box);
    if (x >= reach.x || y >= reach.y) continue;
    const distance = Math.hypot(x, y);
    if (!best || distance < best.distance) best = { box, distance };
  }
  return best?.box;
}

export const easeInOut = (t: number) => (t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2);

/** Where the camera is at `t` (0 to 1): it pulls back on the way by `dip`, or more the further it goes. */
export function arc(from: Camera, to: Camera, t: number, dip?: number): Camera {
  if (t >= 1) return to;
  const k = easeInOut(t);
  const back = dip ?? Math.min(0.5, Math.hypot(to.x - from.x, to.y - from.y) / 3600);
  const zoom = from.zoom * (to.zoom / from.zoom) ** k * (1 - back * Math.sin(Math.PI * k));
  return { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k, zoom: Math.max(MIN_ZOOM, zoom) };
}

/** A flight stopped on the way: where the camera was, when, and how fast it moved (a ms; the zoom's as its logarithm). */
export interface Motion {
  camera: Camera;
  at: number;
  speed: Camera;
}

/** This close to where it would go, in pixels on screen and in zoom, the camera is there already. */
const THERE_PX = 4;
const THERE_ZOOM = 0.01;
/** Slower than this (pixels a ms, on screen), a flight under way has as good as stopped. */
const STILL = 0.03;

/** Whether flying to `to` would show nothing: the camera is on it, and not passing by in a flight under way. */
export function alreadyThere(from: Camera, to: Camera, motion?: Motion | null): boolean {
  const near = (c: { x: number; y: number }) => Math.hypot(c.x, c.y) * to.zoom;
  return (
    near({ x: to.x - from.x, y: to.y - from.y }) <= THERE_PX &&
    Math.abs(from.zoom / to.zoom - 1) <= THERE_ZOOM &&
    (!motion || near(motion.speed) <= STILL)
  );
}

/** How far the motion a flight took over still carries it at `t`, for a speed of 1 a flight: all of it at first, none by the end. */
const carried = (t: number) => t * (1 - t) ** 3;

/** The camera of a flight at `t` (see `arc`), begun from another's motion when there is one. */
function along(from: Camera, to: Camera, t: number, ms: number, dip?: number, motion?: Motion | null): Camera {
  const c = arc(from, to, t, dip);
  if (!motion || t >= 1) return c;
  const k = carried(t) * ms;
  return {
    x: c.x + motion.speed.x * k,
    y: c.y + motion.speed.y * k,
    zoom: Math.max(MIN_ZOOM, c.zoom * Math.exp(motion.speed.zoom * k)),
  };
}

/**
 * Fly to a camera, frame by frame, in `ms` (0 jumps there on the next frame).
 * The pane is read on every frame, so a drawer opening on the way doesn't
 * leave the cards off centre. Returns what stops it where it is, and gives its
 * motion: passed to the next flight, that one carries on from it, turning
 * instead of stopping first.
 */
export function fly(
  to: Camera,
  ms: number,
  view: { pane: () => Size; get: () => Viewport; set: (v: Viewport) => void },
  onLand: () => void,
  dip?: number,
  motion?: Motion | null,
): () => Motion | null {
  let from = motion?.camera ?? null;
  let start = motion?.at ?? 0;
  let last: Motion | null = motion ?? null;
  const tick = (now: number) => {
    if (!from) {
      from = cameraOf(view.get(), view.pane());
      start = now;
    }
    const t = ms ? Math.min(1, (now - start) / ms) : 1;
    const camera = along(from, to, t, ms, dip, motion);
    const passed = last ? now - last.at : 0;
    // Two frames can have the same time: the speed is still the last one's.
    const speed = !last
      ? { x: 0, y: 0, zoom: 0 }
      : passed > 0
        ? {
            x: (camera.x - last.camera.x) / passed,
            y: (camera.y - last.camera.y) / passed,
            zoom: Math.log(camera.zoom / last.camera.zoom) / passed,
          }
        : last.speed;
    last = { camera, at: now, speed };
    view.set(viewportOf(camera, view.pane()));
    if (t < 1) frame = requestAnimationFrame(tick);
    else onLand();
  };
  let frame = requestAnimationFrame(tick);
  return () => {
    cancelAnimationFrame(frame);
    return last;
  };
}
