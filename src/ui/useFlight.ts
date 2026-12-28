import { type ReactFlowState, useReactFlow, useStoreApi } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { alreadyThere, cameraOf, cameraOn, fly, nearestInView, type Box, type Motion } from "../lib/flight";
import { PLANNER } from "../lib/stories";
import { getState } from "../lib/store";

export const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** How much of the graph's right the side panel floats over. */
export const panelOver = (s = getState()) => (s.r.panel.open && s.r.panel.stack.length ? s.p.settings.panelWidth : 0);

/** The part of the graph's width that can be seen. */
export const seenWidth = (width: number) => Math.max(120, width - panelOver());

/** The Planner's card is out of view, so its pin shows. */
export function plannerPinned({ nodeLookup, transform: [tx, ty, zoom], width, height }: ReactFlowState): boolean {
  const planner = nodeLookup.get(PLANNER);
  if (planner?.type !== "planner" || !planner.measured.width) return false;
  const { x, y } = planner.internals.positionAbsolute;
  const left = x * zoom + tx;
  const top = y * zoom + ty;
  return !(
    left + planner.measured.width * zoom > 0 &&
    left < width &&
    top + (planner.measured.height ?? 0) * zoom > 0 &&
    top < height
  );
}

/**
 * The graph's one camera: a flight replaces the one before it, carrying its
 * motion on, and touching the view stops it where it is. With reduced motion the view jumps.
 *
 * `touch` goes on the element around the graph, `touched` is for what else
 * moves the view (the arrow keys), and `touchedAt` says when I last did.
 * `asked` is for a flight I ask for: the view is mine, but nothing stops first.
 *
 * `hold` is for cards about to jump to new places: the one nearest the middle
 * stays where it is on screen, at the same zoom. With none in view, nothing moves.
 *
 * Cards are centered in what the side panel leaves of the graph.
 *
 * `flyTo` returns whether the view was there already. The flight then only
 * keeps the cards centered, should a drawer open meanwhile, and stopping it
 * isn't told to `onStop`: as far as anyone can see, it had landed.
 *
 * `halt` hands the camera to a jump to another plan, with the motion it had. `onTouched` is told whenever I move the view.
 */
export function useFlight(onTouched?: () => void) {
  const flow = useReactFlow();
  const store = useStoreApi();
  const flight = useRef<{ cancel: () => Motion | null; onStop?: () => void } | null>(null);
  const at = useRef(-Infinity);
  useEffect(
    () => () => {
      flight.current?.cancel();
      flight.current = null;
    },
    [],
  );

  const asked = useCallback(() => void (at.current = performance.now()), []);
  const touched = useCallback(() => {
    asked();
    const stopped = flight.current;
    flight.current = null;
    stopped?.cancel();
    stopped?.onStop?.();
    onTouched?.();
  }, [asked, onTouched]);
  const halt = useCallback(() => {
    const motion = flight.current?.cancel() ?? null;
    flight.current = null;
    return motion;
  }, []);

  const flyTo = useCallback(
    (boxes: Box[], ms: number, { dip, onStop }: { dip?: number; onStop?: () => void } = {}) => {
      const motion = flight.current?.cancel() ?? null;
      const pane = () => {
        const { width, height } = store.getState();
        return { width: seenWidth(width), height };
      };
      // React Flow hears of a new size a moment late: a drawer that just opened counts here.
      const { domNode } = store.getState();
      const now = domNode ? { width: seenWidth(domNode.clientWidth), height: domNode.clientHeight } : pane();
      const there = alreadyThere(cameraOf(flow.getViewport(), now), cameraOn(boxes, now), motion);
      const cancel = fly(
        cameraOn(boxes, pane()),
        reducedMotion() ? 0 : ms,
        { pane, get: flow.getViewport, set: (v) => void flow.setViewport(v) },
        () => (flight.current = null),
        dip,
        reducedMotion() ? null : motion,
      );
      flight.current = { cancel, onStop: there ? undefined : onStop };
      return there;
    },
    [flow, store],
  );

  const hold = useCallback(
    (cards: (Box & { id: string })[], to: Record<string, { x: number; y: number }>) => {
      touched();
      const { width, height } = store.getState();
      const v = flow.getViewport();
      const card = nearestInView(cards, cameraOf(v, { width, height }), { width, height });
      const next = card && to[card.id];
      if (!next) return;
      void flow.setViewport({ x: v.x + (card.x - next.x) * v.zoom, y: v.y + (card.y - next.y) * v.zoom, zoom: v.zoom });
    },
    [flow, store, touched],
  );

  return useMemo(
    () => ({
      flyTo,
      hold,
      touched,
      asked,
      halt,
      touchedAt: () => at.current,
      touch: {
        onPointerDownCapture: touched,
        onPointerUpCapture: touched,
        onWheelCapture: touched,
        // A drag that goes on for a while: the view is still mine.
        onPointerMoveCapture: (e: React.PointerEvent) => e.buttons && touched(),
      },
    }),
    [flyTo, hold, touched, asked, halt],
  );
}

export type Flight = ReturnType<typeof useFlight>;
