/**
 * Plays the jumps between plans (lib/crossing): one at a time, over the graphs of a plan's page. The graph I leave stays
 * up until the top; the one I go to is drawn under it, unseen, so it has been measured by then.
 */

import { atRest, crossing, type Leg, type Pose, type Speed, speedAt, speedOf, turn } from "./crossing";
import type { Camera, Motion } from "./flight";

/** What a graph lets it do. */
export interface Plane {
  camera: () => Camera;
  /** How far its left edge just moved to the right, before anything was drawn: the other plan's drawer opened, or closed. */
  shifted: () => number;
  /** The width that can be seen. */
  width: () => number;
  /** Stop a flight within the plan, if one is under way: the motion it had. */
  halt: () => Motion | null;
  /** Without `camera`, the view is left where it is. */
  show: (pose: Omit<Pose, "camera"> & { camera?: Camera }) => void;
  /** A ring ripples out of a card as the camera lands on it, in `ms`. */
  ripple: (card: string, ms: number) => void;
  /** Stop the ripple, and any dimming of a spotlight. */
  quiet: () => void;
}

export interface Trip {
  to: string;
  dir: 1 | -1;
}

interface Target {
  card: string;
  camera: Camera;
}
interface Going extends Trip {
  asked: number;
  drawerShown: boolean;
  target: Target | null;
  /** Null until it sets off. */
  leg: Leg | null;
  start: number;
  /** On the way down, or it never had to change plans. */
  there: boolean;
  /** I took the view: only the cards come back, from this pose. */
  settling: Pose | null;
}

/** It sets off without the drawer or the other graph after this long: something has to move. */
export const SET_OFF_MS = 300;
/** At the top (or, from outside a plan, before anything shows), how long the other graph can take to be drawn. */
export const GIVE_UP_MS = 4000;
/** Frames closer than this: the other graph and its terminal are done being drawn. */
const CALM_MS = 25;
const SETTLE_MS = 160;
const NO_DOTS = { x: 0, y: 0 };

export class Crosser {
  private planes = new Map<string, Plane>();
  private trip: Going | null = null;
  private frame = 0;
  private lastFrame = 0;
  private pose: Pose | null = null;
  private speed: Speed | null = null;
  /** Where the view belongs in the plan that's up: where it was, or the card it goes to. For going back to its tab before the top. */
  private home: Camera | null = null;

  /**
   * `front`: the plan whose graph is up, null for none yet. `onEnd` hears that no jump goes to a plan any more.
   * `onFront` puts another's graph up: within a frame, before it returns.
   */
  constructor(
    private front: string | null,
    private onEnd: (to: string) => void,
    private onFront: (plan: string, inFrame: boolean) => void,
  ) {}

  /** Whether a plan's graph is on its way out: where its view goes then isn't one to remember. */
  leaving(plan: string) {
    return !!this.trip && this.trip.to !== plan;
  }

  add(plan: string, plane: Plane): () => void {
    this.planes.set(plan, plane);
    return () => {
      if (this.planes.get(plan) === plane) this.planes.delete(plan);
    };
  }

  /** A jump to a card in another plan. One under way is taken over where it is, and its motion goes on. */
  begin(trip: Trip) {
    const now = performance.now();
    const under = this.trip;
    const plane = this.front === null ? undefined : this.planes.get(this.front);
    this.takeOver();
    if (plane) {
      // The graph stays where it is on screen, whatever the drawer does beside it.
      const by = plane.shifted();
      if (this.pose) {
        const { camera } = this.pose;
        this.pose = { ...this.pose, camera: { ...camera, x: camera.x + by / 2 / camera.zoom } };
      } else if (by) {
        const camera = plane.camera();
        this.home ??= { ...camera, x: camera.x + by / 2 / camera.zoom };
        plane.show({ fade: 0, dots: NO_DOTS, camera: { ...camera, x: camera.x + by / camera.zoom } });
      }
    }
    this.trip = {
      ...trip,
      asked: now,
      drawerShown: true,
      target: null,
      leg: null,
      start: now,
      there: trip.to === this.front,
      settling: null,
    };
    if (under?.leg && this.pose) {
      plane?.quiet();
      // On the way already: nothing to wait for.
      if (!this.trip.there) this.setOff(now);
    }
    this.play();
  }

  /** Not to set off before the drawer shows the other plan's Claude: a terminal starting on the way makes it stutter. */
  waitFor(drawer: Promise<unknown>) {
    const { trip } = this;
    if (!trip) return;
    trip.drawerShown = false;
    void drawer.catch(() => null).then(() => (trip.drawerShown = true));
  }

  /** The card a plan's graph is to go to, now that it's drawn. False when no jump between plans is going there. */
  aim(plan: string, card: string, camera: Camera): boolean {
    const trip = this.trip;
    if (!trip || trip.to !== plan) return false;
    if (trip.there) this.takeOver();
    trip.target = { card, camera };
    // Another card in the plan it's coming down in, or the plan it had only begun to leave.
    if (trip.there && this.pose) {
      this.home = camera;
      this.planes.get(plan)?.quiet();
      trip.leg = turn({ pose: this.pose, speed: this.speed });
      trip.start = performance.now();
      trip.settling = null;
      this.planes.get(plan)?.ripple(card, trip.leg.land);
    } else if (trip.there) {
      // It had not even begun: an ordinary flight does.
      this.end();
      return false;
    }
    return true;
  }

  /** I moved the view myself: on the way down it stops there. On the way up, that graph isn't the one I'm going to. */
  touched(plan: string) {
    const trip = this.trip;
    if (!trip?.leg || !trip.there || trip.to !== plan || trip.settling || !this.pose) return;
    this.planes.get(plan)?.quiet();
    trip.settling = this.pose;
    trip.start = performance.now();
  }

  /** Another tab, or a plan that can't be shown: `plan`'s graph is up, at once. */
  cancel(plan: string) {
    const back = this.front === plan;
    if (this.trip && back) this.planes.get(plan)?.quiet();
    this.end(back ? this.home : null);
    if (back) return;
    this.front = plan;
    this.onFront(plan, false);
  }

  /** The page is gone. */
  stop() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  /** Again, after `stop` (React runs a page's effects twice in development). */
  play() {
    if (this.trip && !this.frame) this.frame = requestAnimationFrame(this.tick);
  }

  /** After I took the view, it's where I left it, and still. */
  private takeOver() {
    if (!this.trip?.settling || !this.pose) return;
    const camera = this.planes.get(this.trip.to)?.camera() ?? this.pose.camera;
    this.pose = { ...this.pose, camera };
    this.home = camera;
    this.speed = null;
  }

  private end(rest: Camera | null = null) {
    this.stop();
    const plane = this.front === null ? undefined : this.planes.get(this.front);
    if (this.pose || rest) plane?.show({ fade: 0, dots: NO_DOTS, camera: rest ?? undefined });
    const was = this.trip;
    this.trip = this.pose = this.speed = this.home = null;
    if (was) this.onEnd(was.to);
  }

  private setOff(now: number) {
    const trip = this.trip!;
    const plane = this.front === null ? undefined : this.planes.get(this.front);
    if (plane && !this.pose) {
      this.speed = speedOf(plane.halt());
      this.pose = atRest(plane.camera());
      this.home ??= this.pose.camera;
      plane.quiet();
    }
    const width = plane?.width() ?? this.planes.get(trip.to)?.width() ?? 0;
    trip.leg = crossing(plane && this.pose ? { pose: this.pose, speed: this.speed } : null, trip.dir, width);
    trip.start = now;
  }

  private tick = (now: number) => {
    this.frame = 0;
    const trip = this.trip;
    if (!trip) return;
    const calm = now - this.lastFrame < CALM_MS;
    this.lastFrame = now;
    this.step(trip, now, calm);
    this.play();
  };

  private step(trip: Going, now: number, calm: boolean) {
    const waited = now - trip.asked;
    if (!trip.leg) {
      const late = waited > SET_OFF_MS;
      const ready = trip.target && ((trip.drawerShown && calm) || late);
      // With no plan in front there's nothing to move yet; back in the one in front, its graph says where to.
      const blind = this.front === null || trip.there;
      if (!ready && (blind || !late)) {
        if (waited > GIVE_UP_MS) this.cancel(trip.to);
        return;
      }
      this.setOff(now);
    }
    const leg = trip.leg!;
    // A frame's time can be from just before it was asked for.
    let t = Math.max(0, now - trip.start);

    if (trip.settling) {
      const k = Math.min(1, t / SETTLE_MS);
      const { fade, dots } = trip.settling;
      const now = { fade: fade * (1 - k), dots: { x: dots.x * (1 - k), y: dots.y * (1 - k) } };
      this.pose = { ...trip.settling, ...now };
      this.show(trip.to, now);
      if (k === 1) this.end();
      return;
    }

    if (!trip.there && t >= leg.swap) {
      if (!trip.target) {
        // Not drawn yet: it waits at the top.
        if (waited > GIVE_UP_MS) return this.cancel(trip.to);
        t = leg.swap;
        trip.start = now - t;
        this.speed = null;
        this.pose = leg.at(t - 0.01, this.pose!.camera);
        return this.show(this.front!, this.pose);
      }
      const { card, camera } = trip.target;
      trip.there = true;
      this.home = camera;
      this.pose = leg.at(t, camera);
      this.show(trip.to, this.pose);
      this.front = trip.to;
      this.onFront(trip.to, true);
      this.planes.get(trip.to)?.ripple(card, leg.land - t);
      return;
    }

    const end = trip.target?.camera ?? this.pose!.camera;
    this.pose = leg.at(t, end);
    this.speed = speedAt(leg, t, end);
    this.show(this.front!, this.pose);
    if (t >= leg.land) this.end();
  }

  private show(plan: string, pose: Parameters<Plane["show"]>[0]) {
    this.planes.get(plan)?.show(pose);
  }
}
