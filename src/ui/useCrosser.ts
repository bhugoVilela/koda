import { useReactFlow, useStoreApi } from "@xyflow/react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { Crosser, type Plane } from "../lib/crosser";
import { opacityAt } from "../lib/crossing";
import { cameraOf, viewportOf } from "../lib/flight";
import { getState, setRuntime, tabBarIds, useStore } from "../lib/store";
import { landed } from "../lib/views";
import { reducedMotion, seenWidth } from "./useFlight";

/**
 * The jumps that come into a plan's page from another tab (lib/crosser), and the plan whose graph is `up`: another's than
 * the page's until the top of the flight, and none before the way down from outside a plan. With reduced motion there
 * are none: the tab changes, and the graph's own spotlight plays.
 */
export function useCrosser(id: string): { crosser: Crosser; up: string | null } {
  const asked = useStore((s) => s.r.crossing);
  const crossing = asked?.to === id && !reducedMotion() ? asked : null;
  const [up, setUp] = useState(crossing ? null : id);
  const [crosser] = useState(
    () =>
      new Crosser(up, landed, (plan, inFrame) => {
        if (!inFrame) return setUp(plan);
        // In the frame that's being drawn: the old graph goes as the new one comes.
        flushSync(() => {
          setUp(plan);
          setRuntime((r) => (r.crossing ? { ...r, crossing: { ...r.crossing, down: true } } : r));
        });
      }),
  );

  // Before the graphs' own effects, which say where their cards are.
  const turn = crossing?.turn;
  const from = up === null ? crossing?.from : `story:${up}`;
  useLayoutEffect(() => {
    if (turn === undefined) {
      crosser.cancel(id);
      if (getState().r.crossing?.to === id) landed(id); // reduced motion: nothing flies
      return;
    }
    const { p, r } = getState();
    const tabs = tabBarIds(r.tabs, p.settings);
    crosser.begin({ to: id, dir: tabs.indexOf(`story:${id}`) < tabs.indexOf(from ?? "") ? -1 : 1 });
    // `from` is where the camera is as the jump is asked for: it changes on the way.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [crosser, turn, id]);
  const drawer = crossing?.drawer;
  useLayoutEffect(() => {
    if (drawer) crosser.waitFor(drawer);
  }, [crosser, turn, drawer]);

  useEffect(() => {
    crosser.play();
    return () => {
      crosser.stop();
      // Off to a tab without a graph: nothing lands any more.
      const { crossing, activeTab } = getState().r;
      if (crossing && activeTab !== `story:${crossing.to}`) landed(crossing.to);
    };
  }, [crosser]);

  return { crosser, up: crossing ? up : id };
}

/** Lets a jump between plans move a graph: `el` is the element around it. Inside its ReactFlowProvider. */
export function usePlane(
  crosser: Crosser,
  id: string,
  { halt, ripple, quiet }: Pick<Plane, "halt" | "ripple" | "quiet">,
) {
  const el = useRef<HTMLDivElement>(null);
  const flow = useReactFlow();
  const store = useStoreApi();
  useLayoutEffect(() => {
    const graph = el.current!;
    // React Flow hears of a new size a moment late.
    const pane = () => ({ width: seenWidth(graph.clientWidth), height: graph.clientHeight });

    const plane: Plane = {
      camera: () => cameraOf(flow.getViewport(), pane()),
      shifted: () => store.getState().width - graph.clientWidth,
      width: () => pane().width,
      halt,
      ripple,
      quiet,
      show: ({ camera, fade, dots }) => {
        if (camera) void flow.setViewport(viewportOf(camera, pane()));
        const { zoom } = flow.getViewport();
        graph.classList.toggle("crossing", fade > 0);
        graph.style.setProperty("--dots-x", `${-dots.x * zoom}px`);
        graph.style.setProperty("--dots-y", `${-dots.y * zoom}px`);
        graph.style.setProperty("--faded", opacityAt(fade).toFixed(3));
      },
    };
    return crosser.add(id, plane);
  }, [crosser, id, flow, store, halt, ripple, quiet]);
  return el;
}
