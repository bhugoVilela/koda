import {
  applyNodeChanges,
  Background,
  BaseEdge,
  ControlButton,
  Controls,
  getSmoothStepPath,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useNodesInitialized,
  useReactFlow,
  useStore as useFlowStore,
  useUpdateNodeInternals,
  ViewportPortal,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeChange,
  type NodeProps,
  type Viewport,
} from "@xyflow/react";
import "@xyflow/react/dist/base.css";
import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { jumped, openJiraPage, openNode, openPlanDetails, openTaskClaude, switchDrawer } from "../lib/app";
import {
  ARRIVE_DIP,
  ARRIVE_FLIGHT_MS,
  ARROW_MS,
  handsOff,
  newCards,
  quietIn,
  schedule,
  slides,
  subtasksOf,
  toFrame,
  type Slide,
} from "../lib/arrivals";
import { type ArrowCard, planArrows } from "../lib/edgeArrows";
import { busPath, busTrunks, turnX, type Bus } from "../lib/bus";
import type { Crosser } from "../lib/crosser";
import { landed } from "../lib/views";
import { BesideCard, useBeside } from "./BesideCard";
import { cameraOn, easeInOut, MIN_ZOOM } from "../lib/flight";
import { lostHandles } from "../lib/handles";
import { followHeights, needsFirst, placeCards, placementKey, resized } from "../lib/placement";
import type { PrState } from "../lib/github";
import {
  DOT_LABEL,
  groupKey,
  groupNodes,
  groupOf,
  lanes,
  liveStatus,
  NODE_W,
  openPlanner,
  placeNodes,
  PLANNER,
  plannerSessions,
  plannerSpot,
  startCards,
  AREA_PAD,
  areaFrames,
  makeArea,
  removeArea,
  renameArea,
  type AreaFrame,
  sessionName,
  prDot,
  renameGroup,
  saveLayout,
  setDirection,
  tidyLayout,
  touched,
  STATUS_LABEL,
  ticketUrl,
  ungroup,
  visibleEdges,
  arrange,
  areaEdges,
  areaKey,
  attention,
  workNote,
  type Badge,
  type Arrangement,
  type Direction,
  type GraphNode,
  type LoadedStory,
  type PlannedPr,
  type PrDot,
  type Point,
  graphActivity,
  graphErrors,
  seenTimes,
  type SessionState,
  stoppedText,
  wantsMe,
  stepLabel,
  type Step,
  type StepStatus,
  type StoryGroup,
} from "../lib/stories";
import { getState, setRuntime, toast, useStore } from "../lib/store";
import type { PrSnapshot } from "../lib/types";
import { typing } from "./cardKeys";
import { ClaudeMascot, ContextGauge, Ticketed } from "./common";
import { EdgeArrows } from "./EdgeArrows";
import { useSpotlight } from "./spotlight";
import { usePrSnapshots, usePrStates, useStoryPrs } from "./storyHooks";
import { usePlane } from "./useCrosser";
import { plannerPinned, reducedMotion, useFlight } from "./useFlight";

/** What every card needs besides its own subtasks. */
type Shared = {
  story: string;
  snapshots: Record<string, PrSnapshot>;
  states: Record<string, PrState>;
  /** The subtask open in the side panel. */
  active: string | null;
  /** The subtask whose Claude is open in the drawer. */
  claudeOpen: string | null;
  /** What each subtask's task Claudes are doing. */
  activity: Record<string, SessionState | null>;
  /** What stopped a subtask's Claude, for those stopped on an error. */
  errors: Record<string, string>;
  /** Open a subtask's latest Claude conversation, or start one. */
  onClaude: (nodeId: string) => void;
  /** Subtasks that have had a task Claude. */
  taskNodes: string[];
  /** The graph's arrows and its subtasks' titles, for what a subtask waits on and unblocks. */
  edges: { from: string; to: string }[];
  titles: Record<string, string>;
};
type SubtaskNode = Node<Shared & { node: GraphNode }, "subtask">;
type SeriesNode = Node<
  Shared & {
    group: StoryGroup;
    members: GraphNode[];
    direction: Direction;
    /** Just made: open the title for editing. */
    rename: boolean;
    onRenamed: () => void;
  },
  "series"
>;
/** The plan's own Claude: always on the graph, first. */
type PlannerNode = Node<
  {
    story: string;
    state: SessionState | null;
    /** What stopped it, when `state` is "error". */
    error: string | undefined;
    /** The conversation it opens, if there is one yet. */
    name: string | null;
    tokens: number | undefined;
    /** No subtasks yet. */
    empty: boolean;
  },
  "planner"
>;
type FlowNode = SubtaskNode | SeriesNode | PlannerNode;
/** An area as an end for arrows: invisible, over its frame, with a handle on each side. */
type AreaNode = Node<Record<string, never>, "area">;

/** New cards being shown, all at once (lib/arrivals), in the order they come. A new object for each batch. */
interface Arrival {
  cards: string[];
  /** Whether the camera goes to them. */
  flies: boolean;
}

/**
 * An arrow drawn as part of a bus (see lib/bus): `data.bus` says where its trunk goes.
 * While a batch arrives, a new arrow draws in `drawAt` ms after it starts, and one
 * whose bend moves for it slides there (`slide`, for that `arrival`).
 */
type BusEdge = Edge<{ bus: Bus; drawAt?: number; slide?: Slide; arrival?: Arrival }, "bus">;

/** How far along its slide a bend is, 0 to 1; 1 when it isn't sliding. */
function useSlide(slide: Slide | undefined, arrival: Arrival | undefined): number {
  const [now, setNow] = useState<{ arrival: Arrival; k: number } | null>(null);
  const at = slide?.at;
  useEffect(() => {
    if (at === undefined || !arrival) return;
    const ms = reducedMotion() ? 0 : ARROW_MS;
    let start: number | undefined;
    const tick = (time: number) => {
      start ??= time;
      const t = time - start - at;
      if (t >= 0) setNow({ arrival, k: ms ? easeInOut(Math.min(1, t / ms)) : 1 });
      if (t < ms) frame = requestAnimationFrame(tick);
    };
    let frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [at, arrival]);
  if (!slide) return 1;
  return now?.arrival === arrival && now ? now.k : 0;
}

function BusArrow({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
  markerEnd,
}: EdgeProps<BusEdge>) {
  const bus = data?.bus ?? null;
  const k = useSlide(data?.slide, data?.arrival);
  const to = turnX(sourceX, targetX, bus);
  const from = data?.slide ? turnX(sourceX, targetX, data.slide.from) : to;
  const path =
    busPath(sourceX, sourceY, targetX, targetY, bus, from + (to - from) * k) ??
    getSmoothStepPath({ sourceX, sourceY, sourcePosition, targetX, targetY, targetPosition })[0];
  if (data?.drawAt === undefined) return <BaseEdge id={id} path={path} markerEnd={markerEnd} />;
  // Its line draws in, then its head shows: a marker can't fade on its own, so it has a path of its own.
  return (
    <g style={after(data.drawAt)}>
      <BaseEdge id={id} path={path} pathLength={1} className="arrow-line" />
      <path d={path} className="arrow-head" markerEnd={markerEnd} />
    </g>
  );
}

/** When something in a batch starts, for its animation (App.css). */
const after = (ms: number) => ({ "--arrive": `${ms}ms` }) as React.CSSProperties;

const edgeTypes = { bus: BusArrow };

const nodeTypes = {
  subtask: memo(SubtaskCard),
  series: memo(SeriesCard),
  planner: memo(PlannerCard),
  area: memo(AreaPorts),
};

/** Roughly where a group's subtasks sit, for moving between them with the arrow keys. */
const MEMBER_STEP_Y = 56;
const HEAD_H = 34;

/**
 * Pan, zoom, drag cards (saved to layout.json), click a subtask for its
 * detail. Shift-click or shift-drag selects several, to group them as a series.
 */
export function StoryGraph({
  id,
  loaded,
  crosser,
  onSelected,
}: {
  id: string;
  loaded: LoadedStory;
  /** For the jumps that come from another tab. */
  crosser: Crosser;
  /** The cards selected together, as they change: none unless there are several, as for the selection bar. */
  onSelected: (cards: string[]) => void;
}) {
  const { graph, layout } = loaded;
  const snapshots = usePrSnapshots();
  const states = usePrStates();
  useStoryPrs(graph);
  const flow = useReactFlow<FlowNode>();
  const active = useStore((s) => {
    const top = s.r.panel.open ? s.r.panel.stack.at(-1) : undefined;
    return top?.kind === "node" && top.story === id ? top.node : null;
  });
  const inDrawer = useStore((s) => {
    const drawer = s.r.planDrawer[id];
    return drawer?.hidden ? undefined : drawer?.launch?.session;
  });
  const opening = useStore((s) => (s.r.claudeOpening?.story === id ? s.r.claudeOpening.node : null));
  const claudeOpen = opening ?? loaded.sessions.find((s) => s.id === inDrawer && s.kind === "task")?.node ?? null;
  const fitCards = useCallback(() => void flow.fitView({ maxZoom: 1, padding: 0.15, duration: 300 }), [flow]);
  const tookOver = useCallback(() => crosser.touched(id), [crosser, id]);
  const flight = useFlight(tookOver);
  const { flyTo, hold, touched: touchedView, asked, touchedAt } = flight;
  const { find, spotlight, ripple, quiet, lit, layer: spotlightLayer } = useSpotlight(flight);
  const plane = usePlane(crosser, id, { halt: flight.halt, ripple, quiet });

  // Never laid out (a plan set up outside the app, or Claude's first graph): tidied once its cards are measured.
  const fresh = useRef(Object.keys(layout.positions).filter((k) => k !== PLANNER).length === 0);
  // Positions: what's saved, plus a stand-in spot for new subtasks, drawn hidden until they're placed (below).
  const positions = useMemo(() => placeNodes(graph, layout.positions), [graph, layout.positions]);
  // Subtasks I've seen on this graph. When it opens, all but those with no place yet: they came while I was elsewhere.
  const [known, setKnown] = useState<ReadonlySet<string>>(
    () =>
      new Set(
        graph.nodes.map((n) => n.id).filter((n) => layout.positions[n] || groupOf(graph).has(n) || fresh.current),
      ),
  );
  const see = useCallback(
    (ids: string[]) => setKnown((k) => (ids.every((i) => k.has(i)) ? k : new Set([...k, ...ids]))),
    [],
  );
  // Cards a Claude added, which wait to arrive together; and every card not drawn yet, those included.
  const waiting = useMemo(() => newCards(graph, layout.positions, known), [graph, layout.positions, known]);
  const unplaced = useMemo(() => {
    const of = groupOf(graph);
    return new Set([
      ...graph.nodes.filter((n) => !of.has(n.id) && !layout.positions[n.id]).map((n) => n.id),
      ...waiting,
    ]);
  }, [graph, layout.positions, waiting]);
  useEffect(() => {
    const unseen = new Set(subtasksOf(graph, waiting));
    see(graph.nodes.map((n) => n.id).filter((n) => !unseen.has(n)));
  }, [graph, waiting, see]);
  const [arrival, setArrival] = useState<Arrival | null>(null);

  // Where each group sits: saved, or where its first subtask was.
  const groupAt = useMemo(() => {
    const out: Record<string, Point> = {};
    for (const g of graph.groups ?? []) {
      const saved = layout.positions[groupKey(g.id)];
      const first = g.nodes.map((n) => positions[n]).filter(Boolean);
      out[g.id] = saved ?? {
        x: Math.min(...first.map((p) => p.x), 0),
        y: Math.min(...first.map((p) => p.y), 0),
      };
    }
    return out;
  }, [graph.groups, layout.positions, positions]);

  // The Planner card: where I put it, or left of the graph.
  const cardSpots = useCallback(() => {
    const of = groupOf(graph);
    return [
      ...graph.nodes.filter((n) => !of.has(n.id) && positions[n.id]).map((n) => positions[n.id]),
      ...Object.values(groupAt),
    ];
  }, [graph, positions, groupAt]);
  // It points to where work starts, and sits left of them until laid out.
  const starts = useMemo(() => startCards(graph), [graph]);
  const plannerAt = useMemo(() => {
    const startSpots = starts
      .map((c) => (c.startsWith("group:") ? groupAt[c.slice("group:".length)] : positions[c]))
      .filter(Boolean);
    return layout.positions[PLANNER] ?? plannerSpot(cardSpots(), startSpots);
  }, [layout.positions, cardSpots, starts, groupAt, positions]);
  // A graph from before the Planner card: place it, and bring it into view once.
  useEffect(() => {
    if (fresh.current || !graph.nodes.length || layout.positions[PLANNER]) return;
    const current = getState().r.storyFiles[id]?.layout ?? layout;
    void saveLayout(id, { ...current, positions: { ...current.positions, [PLANNER]: plannerAt } });
    setTimeout(fitCards, 100);
  }, [id, graph, layout, plannerAt, fitCards]);

  // A click on a card: its latest conversation in the drawer, or a first one started.
  const openClaude = useCallback(
    (nodeId: string) => {
      jumped(id, nodeId);
      void openTaskClaude(id, nodeId);
    },
    [id],
  );

  // React Flow keeps the nodes (it measures, moves and selects them); they follow the files.
  const [nodes, setNodes] = useState<FlowNode[]>([]);
  // A group just made from the selection opens its title for editing.
  const [renaming, setRenaming] = useState<string | null>(null);
  useEffect(() => {
    const seen = seenTimes(loaded.sessions);
    const { nodes: activity, planner: plannerState } = graphActivity(loaded);
    const errors = graphErrors(loaded);
    const taskNodes = [...new Set(loaded.sessions.filter((s) => s.kind === "task" && s.node).map((s) => s.node!))];
    const planners = plannerSessions(loaded.sessions);
    // The one it opens (see openPlanner): with something for me, else the latest.
    const shown =
      planners.find((s) => wantsMe(liveStatus(loaded.statuses[s.id], Date.now(), seen[s.id])?.state)) ?? planners[0];
    const shared: Shared = {
      story: id,
      snapshots,
      states,
      active,
      claudeOpen,
      activity,
      errors: errors.nodes,
      onClaude: openClaude,
      taskNodes,
      edges: graph.edges,
      titles: Object.fromEntries(graph.nodes.map((n) => [n.id, n.title])),
    };
    const of = groupOf(graph);
    const times = arrival && schedule(arrival.cards.length, arrival.flies);
    // A card not placed yet is drawn, so it's measured, but not seen; one arriving says when it starts.
    const look = (flowId: string) => {
      const hidden = unplaced.has(flowId);
      const place = hidden ? -1 : (arrival?.cards.indexOf(flowId) ?? -1);
      return {
        className: [place >= 0 && "arriving", lit?.includes(flowId) && "lit"].filter(Boolean).join(" ") || undefined,
        style: hidden ? { visibility: "hidden" as const } : place >= 0 ? after(times!.card(place)) : undefined,
      };
    };
    setNodes((prev) => {
      const old = new Map(prev.map((n) => [n.id, n]));
      const keep = (flowId: string, at: Point) => {
        const was = old.get(flowId);
        return { ...was, id: flowId, position: was?.dragging ? was.position : at, selected: !!was?.selected };
      };
      const single: FlowNode[] = graph.nodes
        .filter((n) => !of.has(n.id))
        .map((n) => ({
          ...keep(n.id, positions[n.id] ?? { x: 0, y: 0 }),
          type: "subtask" as const,
          data: { ...shared, node: n },
          ...look(n.id),
        }));
      const series: FlowNode[] = (graph.groups ?? []).map((g) => ({
        ...keep(groupKey(g.id), groupAt[g.id]),
        type: "series" as const,
        ...look(groupKey(g.id)),
        data: {
          ...shared,
          group: g,
          members: g.nodes.map((n) => graph.nodes.find((x) => x.id === n)!).filter(Boolean),
          direction: layout.directions?.[g.id] ?? "vertical",
          rename: renaming === g.id,
          onRenamed: () => setRenaming(null),
        },
      }));
      const planner: PlannerNode = {
        ...keep(PLANNER, plannerAt),
        ...look(PLANNER),
        type: "planner",
        selectable: false,
        data: {
          story: id,
          state: plannerState,
          error: errors.planner,
          name: shown ? sessionName(shown, loaded) : null,
          tokens: shown ? loaded.contexts[shown.id]?.tokens : undefined,
          empty: graph.nodes.length === 0,
        },
      };
      return [planner, ...single, ...series];
    });
  }, [
    graph,
    positions,
    groupAt,
    layout.directions,
    active,
    claudeOpen,
    id,
    snapshots,
    states,
    renaming,
    loaded,
    plannerAt,
    openClaude,
    unplaced,
    arrival,
    lit,
  ]);
  // Cards that lost their handles, and so their arrows (see lib/handles): measured again.
  const lost = useFlowStore((s) => lostHandles(s.nodeLookup.values()).join(" "));
  const remeasure = useUpdateNodeInternals();
  useEffect(() => {
    if (lost) remeasure(lost.split(" "));
  }, [lost, remeasure]);
  // Areas' nodes follow their frames: changes are only the cards'.
  const onNodesChange = (changes: NodeChange<FlowNode | AreaNode>[]) =>
    setNodes((ns) =>
      applyNodeChanges(
        changes.filter(
          (c): c is NodeChange<FlowNode> =>
            (c.type === "position" || c.type === "dimensions" || c.type === "select") && !c.id.startsWith("area:"),
        ),
        ns,
      ),
    );

  /**
   * Subtasks a Claude added, placed once they're drawn and measured (see
   * lib/placement), and saved as a drag would. A card Koda placed is placed
   * again when its arrows or area change, until I drag it or tidy up. New
   * ones wait until graph.json is quiet, then are placed and arrive together.
   */
  const placing = useRef(false);
  // Bumped when a save is done, to look again for what came in meanwhile.
  const [placedSaves, setPlacedSaves] = useState(0);
  const changedAt = useRef(0);
  useEffect(() => {
    changedAt.current = performance.now();
  }, [graph]);
  const pending = waiting.length > 0;
  useEffect(() => {
    if (!pending) return;
    // Out of sight, they wait until I'm back.
    const back = () => setPlacedSaves((n) => n + 1);
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, [pending]);
  useEffect(() => {
    if (placing.current || (fresh.current && !waiting.length)) return;
    if (waiting.length) {
      if (arrival || document.hidden) return; // one batch at a time
      const wait = quietIn(changedAt.current, performance.now());
      if (wait > 0) {
        const t = setTimeout(() => setPlacedSaves((n) => n + 1), wait);
        return () => clearTimeout(t);
      }
    }
    const of = groupOf(graph);
    const arrows = visibleEdges(graph);
    const areas = graph.areas ?? [];
    const cards = graph.nodes.filter((n) => !of.has(n.id)).map((n) => n.id);
    const placed = layout.placed ?? {};
    const due = [
      ...cards.filter((c) => !layout.positions[c] || (c in placed && placed[c] !== placementKey(c, arrows, areas))),
      ...waiting.filter((c) => !cards.includes(c) && !layout.positions[c]),
    ];
    // Gone, or now in a series: nothing more to place.
    const gone = Object.keys(placed).filter((c) => !cards.includes(c));
    if (!due.length && !gone.length && !waiting.length) return;
    const drawn = new Map(nodes.map((n) => [n.id, n]));
    // `nodes` changes once they're measured.
    if ((fresh.current ? nodes.map((n) => n.id) : due).some((c) => !drawn.get(c)?.measured?.height)) return;
    if (waiting.length) {
      setArrival({
        cards: needsFirst(
          waiting.map((c) => ({ id: c })),
          arrows,
        ).map((c) => c.id),
        flies: handsOff(touchedAt(), performance.now()),
      });
    }
    const arrived = () => see(subtasksOf(graph, waiting));
    if (fresh.current) {
      // The plan's first cards: laid out as a whole.
      fresh.current = false;
      void tidy(true, false, false).finally(arrived);
      return;
    }
    const size = (n: FlowNode) => ({ w: n.measured?.width ?? NODE_W, h: n.measured?.height ?? 80 });
    const moved = placeCards(
      due.map((c) => ({ id: c, ...size(drawn.get(c)!) })),
      nodes.filter((n) => !due.includes(n.id)).map((n) => ({ id: n.id, ...n.position, ...size(n) })),
      arrows,
      areas,
    );
    const nextPlaced = Object.fromEntries(Object.entries(placed).filter(([c]) => !gone.includes(c)));
    for (const c of due) if (cards.includes(c)) nextPlaced[c] = placementKey(c, arrows, areas);
    placing.current = true;
    const current = getState().r.storyFiles[id]?.layout ?? layout;
    void saveLayout(id, { ...current, positions: { ...current.positions, ...moved }, placed: nextPlaced }).finally(
      () => {
        placing.current = false;
        arrived();
        setPlacedSaves((n) => n + 1);
      },
    );
    // `tidy` is made on every render, from what's listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, graph, layout, nodes, placedSaves, waiting, arrival, touchedAt, see]);

  // A batch is in its place: the camera sets off (its cards, area and arrows go by the same start, in App.css).
  const begun = useRef<Arrival | null>(null);
  const arrivalTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!arrival || begun.current === arrival || arrival.cards.some((c) => unplaced.has(c))) return;
    begun.current = arrival;
    const sizes = new Map(nodes.map((n) => [n.id, n.measured]));
    const at = (c: string): Point | undefined =>
      c.startsWith("group:") ? groupAt[c.slice("group:".length)] : positions[c];
    const box = (c: string) => {
      const p = at(c);
      const size = sizes.get(c);
      return p && size?.width && size.height ? [{ ...p, width: size.width, height: size.height }] : [];
    };
    const arrows = visibleEdges(graph);
    const boxes = toFrame(arrival.cards, arrows).flatMap(box);
    const inBatch = new Set(arrival.cards);
    const cards = nodes.flatMap(({ id: c }) =>
      box(c).map((b) => [c, { id: c, x: b.x, y: b.y, w: b.width, h: b.height }]),
    );
    const areas = areaFrames(graph.areas ?? [], Object.fromEntries(cards)).filter((f) =>
      f.cards.every((c) => inBatch.has(c)),
    );
    if (arrival.flies && boxes.length && handsOff(touchedAt(), performance.now())) {
      flyTo([...boxes, ...areas.map((f) => ({ x: f.x, y: f.y, width: f.w, height: f.h }))], ARRIVE_FLIGHT_MS, {
        dip: ARRIVE_DIP,
      });
    }
    const drawn = arrows.filter((e) => inBatch.has(e.from) || inBatch.has(e.to)).length + starts.length;
    const { end } = schedule(arrival.cards.length, arrival.flies);
    arrivalTimer.current = window.setTimeout(() => setArrival(null), end(drawn) + 100);
  }, [arrival, unplaced, nodes, positions, groupAt, graph, starts, flyTo, touchedAt]);
  useEffect(() => () => window.clearTimeout(arrivalTimer.current), []);

  /**
   * A card that changes height (a task starting, steps, badges) moves what's
   * below it to match, down or back up (lib/placement's followHeights), saved
   * as a drag would but still Koda's arrangement: placement's marks stay.
   * Heights settle first, so cards changing together give one save; a card's
   * first height is placement's, not this.
   */
  const heights = useRef<Record<string, number>>({});
  const draggingArea = useRef(false);
  const latest = useRef({ nodes, graph });
  latest.current = { nodes, graph };
  const settling = useRef<number | undefined>(undefined);
  useEffect(() => {
    const seen = heights.current;
    const ids = new Set(nodes.map((n) => n.id));
    for (const k of Object.keys(seen)) if (!ids.has(k)) delete seen[k];
    for (const n of nodes)
      if (n.measured?.height && (!(n.id in seen) || unplaced.has(n.id))) seen[n.id] = n.measured.height;
    const boxes = nodes
      .filter((n) => n.measured?.height)
      .map((n) => ({ id: n.id, ...n.position, w: 0, h: n.measured!.height! }));
    if (!Object.keys(resized(boxes, seen)).length) return;
    const follow = () => {
      settling.current = undefined;
      const { nodes, graph } = latest.current;
      if (fresh.current || placing.current || draggingArea.current || nodes.some((n) => n.dragging)) {
        settling.current = window.setTimeout(follow, 500);
        return;
      }
      const current = getState().r.storyFiles[id]?.layout;
      if (!current) return;
      // Cards not placed yet sit at a stand-in spot: they're placement's.
      const laid = nodes.filter((n) => n.measured?.height && (n.type !== "subtask" || current.positions[n.id]));
      const boxes = laid.map((n) => ({
        id: n.id,
        ...n.position,
        w: n.measured?.width ?? NODE_W,
        h: n.measured!.height!,
      }));
      const changed = resized(boxes, heights.current);
      const moved = followHeights(boxes, heights.current, graph.areas ?? []);
      for (const c of Object.keys(changed)) heights.current[c] = boxes.find((b) => b.id === c)!.h;
      if (!Object.keys(moved).length) return;
      setNodes((ns) => ns.map((n) => (moved[n.id] ? { ...n, position: moved[n.id] } : n)));
      placing.current = true;
      void saveLayout(id, { ...current, positions: { ...current.positions, ...moved } }).finally(() => {
        placing.current = false;
        setPlacedSaves((n) => n + 1);
      });
    };
    window.clearTimeout(settling.current);
    settling.current = window.setTimeout(follow, 500);
  }, [id, nodes, unplaced]);
  useEffect(() => () => window.clearTimeout(settling.current), []);

  // Work on this, asked for from elsewhere (Address comments on a PR this plan owns).

  // Asked to show a card (from a PR's menu, a jump key): fly to it, or its row in a series, once it's drawn.
  const focusAsked = useStore((s) => (s.r.graphFocus?.story === id ? s.r.graphFocus : null));
  useEffect(() => {
    if (!focusAsked) return;
    const done = () => setRuntime((r) => ({ ...r, graphFocus: null }));
    const { node, onThere } = focusAsked;
    if (node !== PLANNER && !graph.nodes.some((n) => n.id === node)) {
      landed(id);
      return done();
    }
    const group = groupOf(graph).get(node);
    const flowId = group ? groupKey(group.id) : node;
    // Not drawn yet, or a new card still where it's measured, not where it goes: `nodes` changes when it is.
    const card = flow.getInternalNode(flowId);
    if (!card?.measured?.width || card.style?.visibility === "hidden") return;
    // Just put in a series, or taken out of one: it's drawn there in a moment, and the card measured again.
    const at = find(node);
    if (at?.card !== flowId) return;
    done();
    asked(); // I asked to be here: new cards don't take the view away
    if (crosser.aim(id, node, cameraOn([at.box], at.box))) return; // from another plan
    if (spotlight([node])) onThere?.();
  }, [id, focusAsked, graph, nodes, flow, crosser, find, spotlight, asked]);

  // Arrows at the edge for cards out of view whose Claude waits for me, stopped on an error or
  // has a new reply. A click goes there, and an open drawer switches to that Claude; for a series, to its first subtask that has something. With several
  // cards, all come into view and the drawer stays as it is.
  const { sessions, statuses } = loaded;
  const arrows = useMemo(() => planArrows({ graph, sessions, statuses }), [graph, sessions, statuses]);
  const goToCards = useCallback(
    (cards: ArrowCard[]) => {
      // Several cards at once aren't one to come back to.
      if (cards.length === 1) jumped(id, cards[0].claudes[0]);
      asked();
      spotlight(cards.map((c) => c.claudes[0]));
      if (cards.length === 1) void switchDrawer(id, cards[0].claudes[0], true);
    },
    [id, spotlight, asked],
  );

  const viewportTimer = useRef<number | undefined>(undefined);
  const saveViewport = (v: Viewport) => {
    if (crosser.leaving(id)) return;
    clearTimeout(viewportTimer.current);
    viewportTimer.current = window.setTimeout(() => {
      const current = getState().r.storyFiles[id]?.layout ?? layout;
      void saveLayout(id, { ...current, viewport: v });
    }, 500);
  };

  // For the arrow keys: every subtask's spot, grouped ones inside their group.
  const navPositions = useMemo(() => {
    const out: Record<string, Point> = { ...positions };
    for (const g of graph.groups ?? []) {
      const at = groupAt[g.id];
      const horizontal = layout.directions?.[g.id] === "horizontal";
      g.nodes.forEach((n, i) => {
        out[n] = horizontal
          ? { x: at.x + i * (NODE_W + 10), y: at.y + HEAD_H }
          : { x: at.x, y: at.y + HEAD_H + i * MEMBER_STEP_Y };
      });
    }
    return out;
  }, [positions, graph.groups, groupAt, layout.directions]);
  useGraphKeys(id, graph.nodes, navPositions, active, touchedView);

  /**
   * Lay the cards out. Stable (the Tidy up button) keeps the order cards and
   * areas are in now, and cards that were never placed go wherever fits;
   * otherwise (right-click) it lays every card out afresh. Undo puts them back.
   * The zoom stays, and so does the card I was looking at; only a plan's first
   * layout (quiet) is fitted to the view. Returns when it's saved.
   */
  const tidy = (quiet = false, stable = false, fit = quiet) => {
    const current = getState().r.storyFiles[id]?.layout ?? layout;
    const before = current.positions;
    const keep = stable
      ? Object.fromEntries(nodes.filter((n) => before[n.id]).map((n) => [n.id, n.position]))
      : undefined;
    // The Planner card leads to where work starts, so it lays out as the first column.
    const placed = tidyLayout(
      nodes.map((n) => ({ id: n.id, w: n.measured?.width ?? NODE_W, h: n.measured?.height ?? 80 })),
      [...starts.map((to) => ({ from: PLANNER, to })), ...visibleEdges(graph)],
      graph.areas,
      keep,
    );
    const move = (to: Record<string, Point>) => {
      if (!quiet) {
        const cards = latest.current.nodes.filter((n) => n.measured?.height && n.style?.visibility !== "hidden");
        hold(
          cards.map((n) => ({ id: n.id, ...n.position, width: n.measured!.width!, height: n.measured!.height! })),
          to,
        );
      }
      setNodes((ns) => ns.map((n) => (to[n.id] ? { ...n, position: to[n.id] } : n)));
    };
    move(placed);
    // New cards are laid out here: nothing else places them until it's saved.
    placing.current = true;
    const layoutNow = { ...current, positions: { ...current.positions, ...placed }, placed: {} };
    const saved = saveLayout(id, layoutNow).finally(() => {
      placing.current = false;
      setPlacedSaves((n) => n + 1);
    });
    if (fit) setTimeout(fitCards, 50);
    if (!quiet) {
      toast(stable ? "Tidied up the graph." : "Laid the graph out afresh.", "info", {
        label: "Undo",
        run: () => {
          const now = getState().r.storyFiles[id]?.layout ?? current;
          move(before);
          void saveLayout(id, { ...now, positions: before });
        },
      });
    }
    return saved;
  };
  const measured = useNodesInitialized();
  useEffect(() => {
    if (!fresh.current || !measured || !graph.nodes.length || waiting.length) return;
    fresh.current = false;
    void tidy(true);
    // Once, when the cards of a never-laid-out graph have been measured. Its first cards, added while it's open, arrive instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measured, nodes.length]);

  // Fit the Graph and Tidy Up, asked for by a shortcut or the assistant: once its cards are measured.
  const whatAsked = useStore((s) => (s.r.graphAsked?.story === id ? s.r.graphAsked : null));
  const doAsked = useRef<(what: "fit" | "tidy") => void>(undefined);
  doAsked.current = (what) => {
    if (what === "tidy") return void tidy(false, true);
    touchedView(); // a flight under way would take the view back
    fitCards();
  };
  useEffect(() => {
    if (!whatAsked || !measured) return;
    setRuntime((r) => ({ ...r, graphAsked: null }));
    doAsked.current?.(whatAsked.what);
  }, [whatAsked, measured]);

  const selected = nodes.filter((n) => n.selected);
  const selectedSubtasks = selected.filter((n) => n.type === "subtask").map((n) => n.id);
  const group = async () => {
    const made = await groupNodes(id, selectedSubtasks, "Group");
    if (made) setRenaming(made);
  };
  // An area around the selected cards (subtasks and series), named straight away.
  const [renamingArea, setRenamingArea] = useState<string | null>(null);
  const selectedCards = selected.filter((n) => n.type === "subtask" || n.type === "series").map((n) => n.id);
  // For Show or Hide Subtask Details.
  const selectedIds = selectedCards.join(" ");
  useEffect(() => {
    const cards = selectedIds ? selectedIds.split(" ") : [];
    setRuntime((r) => ({ ...r, graphSelected: { story: id, cards } }));
  }, [id, selectedIds]);
  useEffect(() => () => setRuntime((r) => (r.graphSelected?.story === id ? { ...r, graphSelected: null } : r)), [id]);
  // A plain click selects its card too, so one alone doesn't count.
  const together = selectedCards.length >= 2 ? selectedCards.join(" ") : "";
  useEffect(() => onSelected(together ? together.split(" ") : []), [together, onSelected]);
  const frameAsArea = async () => {
    const made = await makeArea(id, selectedCards, "Area");
    if (made) {
      setRenamingArea(made);
      clear();
    }
  };
  const clear = () => setNodes((ns) => ns.map((n) => ({ ...n, selected: false })));

  // Areas: frames drawn around their cards as they are now, so they follow a drag.
  const frames = useMemo(
    () =>
      areaFrames(
        graph.areas ?? [],
        Object.fromEntries(
          nodes
            .filter((n) => !unplaced.has(n.id))
            .map((n) => [
              n.id,
              {
                id: n.id,
                x: n.position.x,
                y: n.position.y,
                w: n.measured?.width ?? NODE_W,
                h: n.measured?.height ?? 80,
              },
            ]),
        ),
      ),
    [graph.areas, nodes, unplaced],
  );
  // Arrows: those that cross an area's border attach to the area, drawn once where they meet.
  const framedIds = frames.map((f) => f.id).join(" ");
  // Arrows share trunks (see lib/bus), chosen from where the cards' sides are now.
  const edges: BusEdge[] = useMemo(() => {
    const all = [...starts.map((to) => ({ from: PLANNER, to })), ...visibleEdges(graph)].filter(
      (e) => !unplaced.has(e.from) && !unplaced.has(e.to),
    );
    const framed = framedIds.split(" ").filter(Boolean);
    const drawn = areaEdges(all, graph.areas ?? [], new Set(framed));
    const side = new Map<string, { left: number; right: number }>([
      ...nodes.map((n) => [n.id, { left: n.position.x, right: n.position.x + (n.measured?.width ?? NODE_W) }] as const),
      ...frames.map((f) => [areaKey(f.id), { left: f.x, right: f.x + f.w }] as const),
    ]);
    const edgeId = (e: { from: string; to: string }) => `${e.from}->${e.to}`;
    const ends = drawn.flatMap((e) => {
      const from = side.get(e.from);
      const to = side.get(e.to);
      return from && to ? [{ id: edgeId(e), from: e.from, to: e.to, sx: from.right, tx: to.left }] : [];
    });
    const bus = busTrunks(ends);
    // While a batch arrives: its arrows (those that wouldn't be drawn without it), and the bends they move.
    const drawAt = new Map<string, number>();
    if (arrival) {
      const inBatch = new Set(arrival.cards);
      const without = new Set(
        areaEdges(
          all.filter((e) => !inBatch.has(e.from) && !inBatch.has(e.to)),
          graph.areas ?? [],
          new Set(framed),
        ).map(edgeId),
      );
      const { arrow } = schedule(arrival.cards.length, arrival.flies);
      for (const e of drawn) if (!without.has(edgeId(e))) drawAt.set(edgeId(e), arrow(drawAt.size));
    }
    const slide = drawAt.size ? slides(ends, drawAt) : null;
    return drawn.map((e) => ({
      id: edgeId(e),
      source: e.from,
      target: e.to,
      type: "bus" as const,
      data: {
        bus: bus.get(edgeId(e)) ?? null,
        drawAt: drawAt.get(edgeId(e)),
        slide: slide?.get(edgeId(e)),
        arrival: arrival ?? undefined,
      },
      className: e.from === PLANNER ? "planner-edge" : undefined,
      markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
    }));
  }, [graph, starts, framedIds, nodes, frames, unplaced, arrival]);
  const areaNodes: AreaNode[] = useMemo(
    () =>
      frames.map((f) => ({
        id: areaKey(f.id),
        type: "area" as const,
        position: { x: f.x, y: f.y },
        width: f.w,
        height: f.h,
        // Rebuilt whenever a card moves, so its size and handles are given: React Flow drops a
        // node's handles when it's re-made without a measured size. It still measures once, when the
        // node first shows, so AreaPorts has the same handles.
        measured: { width: f.w, height: f.h },
        handles: [
          { type: "target" as const, position: Position.Left, x: 0, y: f.h / 2, width: 1, height: 1 },
          { type: "source" as const, position: Position.Right, x: f.w - 1, y: f.h / 2, width: 1, height: 1 },
        ],
        data: {},
        draggable: false,
        selectable: false,
        focusable: false,
        zIndex: -1,
        style: { pointerEvents: "none" as const },
      })),
    [frames],
  );
  // How far along each area is: its subtasks done, series members included.
  const progress = useMemo(() => {
    const status = new Map(graph.nodes.map((n) => [n.id, n.status]));
    const members = (card: string) =>
      card.startsWith("group:") ? (graph.groups?.find((g) => groupKey(g.id) === card)?.nodes ?? []) : [card];
    return Object.fromEntries(
      frames.map((f) => {
        const ids = f.cards.flatMap(members);
        return [f.id, { done: ids.filter((n) => status.get(n) === "done").length, total: ids.length }];
      }),
    );
  }, [frames, graph.nodes, graph.groups]);

  /** Dragging an area's title moves everything in it; let go, and where they are is saved. */
  const dragArea = (frame: AreaFrame, e: React.PointerEvent, onClick: () => void) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const zoom = flow.getZoom();
    const startX = e.clientX;
    const startY = e.clientY;
    const inside = new Set(frame.cards);
    const from = Object.fromEntries(nodes.filter((n) => inside.has(n.id)).map((n) => [n.id, n.position]));
    draggingArea.current = true;
    const to = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / zoom;
      const dy = (ev.clientY - startY) / zoom;
      return Object.fromEntries(Object.entries(from).map(([k, p]) => [k, { x: p.x + dx, y: p.y + dy }]));
    };
    const move = (ev: PointerEvent) => {
      const at = to(ev);
      setNodes((ns) => ns.map((n) => (at[n.id] ? { ...n, position: at[n.id] } : n)));
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      draggingArea.current = false;
      if (Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) < 3) {
        setNodes((ns) => ns.map((n) => (from[n.id] ? { ...n, position: from[n.id] } : n)));
        return onClick();
      }
      const current = getState().r.storyFiles[id]?.layout ?? layout;
      void saveLayout(id, {
        ...current,
        positions: { ...current.positions, ...to(ev) },
        ...touched(current, frame.cards),
      });
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  const arrangeSelected = (kind: Arrangement) => {
    const moved = arrange(
      kind,
      selected.map((n) => ({
        id: n.id,
        x: n.position.x,
        y: n.position.y,
        w: n.measured?.width ?? NODE_W,
        h: n.measured?.height ?? 80,
      })),
    );
    setNodes((ns) => ns.map((n) => (moved[n.id] ? { ...n, position: moved[n.id] } : n)));
    const current = getState().r.storyFiles[id]?.layout ?? layout;
    void saveLayout(id, {
      ...current,
      positions: { ...current.positions, ...moved },
      ...touched(current, Object.keys(moved)),
    });
  };

  return (
    <div className="story-graph" ref={plane} {...flight.touch}>
      <ReactFlow<FlowNode | AreaNode, BusEdge>
        nodes={[...nodes, ...areaNodes]}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        colorMode="system"
        defaultViewport={layout.viewport}
        fitView={!layout.viewport}
        fitViewOptions={{ maxZoom: 1, padding: 0.2 }}
        minZoom={MIN_ZOOM}
        maxZoom={2}
        nodesConnectable={false}
        edgesFocusable={false}
        deleteKeyCode={null}
        selectionKeyCode="Shift"
        multiSelectionKeyCode="Shift"
        panOnScroll
        zoomOnPinch
        proOptions={{ hideAttribution: true }}
        onNodesChange={onNodesChange}
        onNodeClick={(e, n) => {
          if (e.shiftKey) return;
          // Like the Planner card: a click opens its Claude; Details is on the hover card.
          if (n.type === "subtask") openClaude(n.id);
          if (n.type === "planner") {
            jumped(id, PLANNER);
            void openPlanner(id);
          }
        }}
        onNodeDragStop={(_, __, dragged) => {
          const current = getState().r.storyFiles[id]?.layout ?? layout;
          const moved = Object.fromEntries(dragged.map((n) => [n.id, n.position]));
          void saveLayout(id, {
            ...current,
            positions: { ...current.positions, ...moved },
            ...touched(current, Object.keys(moved)),
          });
        }}
        onMoveEnd={(_, v) => saveViewport(v)}
      >
        <Background gap={20} size={1} />
        <PlannerPin
          onShow={() => {
            jumped(id, PLANNER);
            asked();
            spotlight([PLANNER]);
            void switchDrawer(id, PLANNER);
          }}
        />
        <EdgeArrows story={id} cards={arrows} onGo={goToCards} />
        <ViewportPortal>
          {frames.map((f) => (
            <AreaView
              key={f.id}
              frame={f}
              arrives={
                arrival && f.cards.every((c) => arrival.cards.includes(c))
                  ? schedule(arrival.cards.length, arrival.flies).areas
                  : undefined
              }
              story={id}
              rename={renamingArea === f.id}
              progress={progress[f.id]}
              onRenamed={() => setRenamingArea(null)}
              onDrag={dragArea}
            />
          ))}
        </ViewportPortal>
        {spotlightLayer}
        <Controls showInteractive={false} position="bottom-right">
          <ControlButton
            onClick={() => tidy(false, true)}
            onContextMenu={(e) => {
              e.preventDefault();
              tidy();
            }}
            title="Tidy up: fix the spacing, keep the order of cards and areas. Right-click to lay the graph out afresh."
            aria-label="Tidy up"
          >
            <svg
              viewBox="0 0 16 16"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              className="wand"
              aria-hidden="true"
            >
              <path d="M2.5 13.5l7.5-7.5M8.8 4.8l2.4 2.4M12.5 1.8v2.4M11.3 3h2.4M4.5 2v1.6M3.7 2.8h1.6M13.6 8.6v1.6M12.8 9.4h1.6" />
            </svg>
          </ControlButton>
        </Controls>
      </ReactFlow>
      {selected.length >= 2 && (
        <SelectionBar
          count={selected.length}
          subtasks={selectedSubtasks.length}
          onArrange={arrangeSelected}
          onGroup={() => void group()}
          onArea={() => void frameAsArea()}
          cards={selectedCards.length}
          onClear={clear}
        />
      )}
    </div>
  );
}

const ARRANGE: { kind: Arrangement; label: string; path: string }[] = [
  { kind: "left", label: "Align left edges", path: "M2.5 2v12M5 4h8v3H5zM5 9h5v3H5z" },
  { kind: "center", label: "Align centres", path: "M8 2v12M3.5 4h9v3h-9zM5 9h6v3H5z" },
  { kind: "right", label: "Align right edges", path: "M13.5 2v12M3 4h8v3H3zM6 9h5v3H6z" },
  { kind: "top", label: "Align top edges", path: "M2 2.5h12M4 5h3v8H4zM9 5h3v5H9z" },
  { kind: "middle", label: "Align middles", path: "M2 8h12M4 3.5h3v9H4zM9 5h3v6H9z" },
  { kind: "bottom", label: "Align bottom edges", path: "M2 13.5h12M4 3h3v8H4zM9 6h3v5H9z" },
  { kind: "distributeX", label: "Space evenly, left to right", path: "M1.5 2v12M14.5 2v12M6 4.5h4v7H6z" },
  { kind: "distributeY", label: "Space evenly, top to bottom", path: "M2 1.5h12M2 14.5h12M4.5 6h7v4h-7z" },
];

/**
 * Shown while several cards are selected: line them up or space them out,
 * and group the subtasks among them as a series (G).
 */
function SelectionBar({
  count,
  subtasks,
  onArrange,
  onGroup,
  onArea,
  cards,
  onClear,
}: {
  count: number;
  /** How many of the selected are cards an area can hold (subtasks and series). */
  cards: number;
  onArea: () => void;
  /** How many of the selected cards are subtasks on their own, which can be grouped. */
  subtasks: number;
  onArrange: (kind: Arrangement) => void;
  onGroup: () => void;
  onClear: () => void;
}) {
  const canGroup = subtasks >= 2;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typing(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key.toLowerCase() === "g" && canGroup) {
        e.preventDefault();
        onGroup();
      }
      if (e.key.toLowerCase() === "a" && cards > 0) {
        e.preventDefault();
        onArea();
      }
      if (e.key === "Escape") onClear();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canGroup, onGroup, onArea, cards, onClear]);
  return (
    <div className="selection-bar">
      <span className="small">{count} selected</span>
      <span className="selection-sep" />
      {ARRANGE.map((a, i) => (
        <span key={a.kind} style={{ display: "contents" }}>
          {i === 6 && <span className="selection-sep" />}
          <button
            className="icon"
            title={a.label}
            aria-label={a.label}
            disabled={a.kind.startsWith("distribute") && count < 3}
            onClick={() => onArrange(a.kind)}
          >
            <svg
              viewBox="0 0 16 16"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d={a.path} />
            </svg>
          </button>
        </span>
      ))}
      <span className="selection-sep" />
      <button
        className="primary"
        disabled={!canGroup}
        title={
          canGroup ? "Group the subtasks as a series, in the order they're done (G)" : "Select two or more subtasks"
        }
        onClick={onGroup}
      >
        Group
      </button>
      <button
        disabled={cards === 0}
        title="Frame them as an area: a box around what belongs together, keeping their places and arrows (A)"
        onClick={onArea}
      >
        Area
      </button>
      <button className="icon" title="Clear the selection (Esc)" aria-label="Clear the selection" onClick={onClear}>
        ×
      </button>
    </div>
  );
}

/** Arrow keys move between subtasks, Enter opens one. Escape closes it (the side panel's own key). */
function useGraphKeys(
  id: string,
  nodes: GraphNode[],
  positions: Record<string, Point>,
  active: string | null,
  /** Before moving the view. */
  onMove: () => void,
) {
  const flow = useReactFlow();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typing(e.target) || e.metaKey || e.ctrlKey || e.altKey || !nodes.length) return;
      const dirs: Record<string, [number, number]> = {
        ArrowRight: [1, 0],
        ArrowLeft: [-1, 0],
        ArrowDown: [0, 1],
        ArrowUp: [0, -1],
      };
      const dir = dirs[e.key];
      if (!dir && e.key !== "Enter") return;
      e.preventDefault();
      const from = active ? positions[active] : null;
      const next = !from ? nodes[0].id : dir ? nearest(nodes, positions, active!, from, dir) : active;
      if (!next) return;
      openNode(id, next);
      const p = positions[next];
      if (!p) return;
      onMove();
      void flow.setCenter(p.x + NODE_W / 2, p.y + 40, { duration: 200, zoom: flow.getZoom() });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [id, nodes, positions, active, flow, onMove]);
}

/** The closest subtask in a direction, favouring ones straight ahead. */
function nearest(
  nodes: GraphNode[],
  positions: Record<string, Point>,
  current: string,
  from: Point,
  [dx, dy]: [number, number],
): string | null {
  let best: string | null = null;
  let bestScore = Infinity;
  for (const n of nodes) {
    const p = positions[n.id];
    if (!p || n.id === current) continue;
    const along = (p.x - from.x) * dx + (p.y - from.y) * dy;
    if (along <= 10) continue;
    const across = Math.abs((p.x - from.x) * dy) + Math.abs((p.y - from.y) * dx);
    const score = along + across * 2;
    if (score < bestScore) {
      bestScore = score;
      best = n.id;
    }
  }
  return best;
}

// --- cards ----------------------------------------------------------------------

/** A subtask on its own. */
function SubtaskCard({ data, selected }: NodeProps<SubtaskNode>) {
  return (
    <div style={{ width: NODE_W }}>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <SubtaskBody shared={data} node={data.node} selected={selected} />
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

/**
 * An area's frame. Its header (the band above its cards, title
 * included) drags everything in it; a click on the title renames it; ⊟
 * removes the area and leaves its cards where they are.
 */
function AreaView({
  frame,
  arrives,
  story,
  rename,
  progress,
  onRenamed,
  onDrag,
}: {
  frame: AreaFrame;
  /** New, with every card in it: when it fades in, in ms. */
  arrives: number | undefined;
  story: string;
  rename: boolean;
  /** Its subtasks, and how many are done. */
  progress: { done: number; total: number } | undefined;
  onRenamed: () => void;
  onDrag: (frame: AreaFrame, e: React.PointerEvent, onClick: () => void) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(frame.title);
  const edit = useCallback(() => {
    setTitle(frame.title);
    setEditing(true);
  }, [frame.title]);
  useEffect(() => {
    if (!rename) return;
    edit();
    onRenamed();
  }, [rename, edit, onRenamed]);
  const save = () => {
    setEditing(false);
    if (title.trim() && title.trim() !== frame.title) void renameArea(story, frame.id, title);
  };
  return (
    <div
      className={`area-frame depth-${Math.min(frame.depth, 3)} ${arrives === undefined ? "" : "arriving"}`}
      style={{
        transform: `translate(${frame.x}px, ${frame.y}px)`,
        width: frame.w,
        height: frame.h,
        ...(arrives === undefined ? {} : after(arrives)),
      }}
    >
      <div
        className="area-grip nopan"
        style={{ height: AREA_PAD }}
        title="Drag to move the area"
        onPointerDown={(e) => onDrag(frame, e, () => {})}
      />
      <div className="area-head">
        {editing ? (
          <input
            className="area-title-input"
            autoFocus
            onFocus={(e) => e.target.select()}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") save();
              if (e.key === "Escape") setEditing(false);
            }}
          />
        ) : (
          <span
            className="area-title nopan"
            title="Drag to move the area, click to rename"
            onPointerDown={(e) => onDrag(frame, e, edit)}
          >
            {frame.title || "Area"}
          </span>
        )}
        {progress && progress.total > 0 && (
          <span
            className={`area-progress ${progress.done === progress.total ? "all-done" : ""}`}
            title={`${progress.done} of ${progress.total} subtasks done`}
          >
            {progress.done}/{progress.total}
            <span className="area-bar">
              <span style={{ width: `${(progress.done / progress.total) * 100}%` }} />
            </span>
          </span>
        )}
        <button
          className="icon area-remove"
          title="Remove the area: its cards stay where they are"
          aria-label="Remove the area"
          onClick={() => void removeArea(story, frame.id)}
        >
          ⊟
        </button>
      </div>
    </div>
  );
}

/** An area's arrows' ends, where its node says its handles are: nothing to see. */
function AreaPorts() {
  return (
    <div className="area-ports">
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

/**
 * A group: a series of subtasks in one card, numbered in the order they're
 * done. Arrows go into and out of the card. The title renames on click.
 */
function SeriesCard({ data, selected }: NodeProps<SeriesNode>) {
  const { group, members, direction, story, rename, onRenamed } = data;
  const done = members.filter((m) => m.status === "done").length;
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(group.title);
  useEffect(() => {
    if (!rename) return;
    setTitle(group.title);
    setEditing(true);
    onRenamed();
  }, [rename, group.title, onRenamed]);
  const save = () => {
    setEditing(false);
    if (title.trim() && title.trim() !== group.title) void renameGroup(story, group.id, title);
  };
  const other: Direction = direction === "vertical" ? "horizontal" : "vertical";
  return (
    <div
      className={`series ${direction} ${selected ? "selected" : ""} ${done === members.length ? "all-done" : ""}`}
      style={direction === "vertical" ? { width: NODE_W } : undefined}
    >
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="series-head">
        {editing ? (
          <input
            className="nodrag series-title-input"
            autoFocus
            onFocus={(e) => e.target.select()}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") save();
              if (e.key === "Escape") setEditing(false);
            }}
          />
        ) : (
          <span
            className="series-title"
            title="Click to rename"
            onClick={(e) => {
              e.stopPropagation();
              setTitle(group.title);
              setEditing(true);
            }}
          >
            {group.title || "Untitled group"}
          </span>
        )}
        <span className="series-count">
          {done}/{members.length}
        </span>
        <span className="step-bar series-bar">
          {members.map((m) => (
            <span key={m.id} className={`step-seg ${m.status}`} />
          ))}
        </span>
        <button
          className="icon nodrag"
          title={direction === "vertical" ? "Lay out side by side" : "Stack vertically"}
          aria-label={direction === "vertical" ? "Lay out side by side" : "Stack vertically"}
          onClick={(e) => {
            e.stopPropagation();
            void setDirection(story, group.id, other);
          }}
        >
          {direction === "vertical" ? "⇄" : "⇅"}
        </button>
        <button
          className="icon nodrag"
          title="Ungroup: back to separate cards"
          aria-label="Ungroup"
          onClick={(e) => {
            e.stopPropagation();
            void ungroup(story, group.id);
          }}
        >
          ⊟
        </button>
      </div>
      <div className="series-members">
        {members.map((m, i) => (
          <div
            key={m.id}
            className="series-member"
            onClick={(e) => {
              if (e.shiftKey) return;
              e.stopPropagation();
              data.onClaude(m.id);
            }}
          >
            <SubtaskBody
              shared={data}
              node={m}
              step={i + 1}
              style={direction === "horizontal" ? { width: NODE_W } : undefined}
            />
          </div>
        ))}
      </div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

/**
 * A subtask's card shows what needs me and where the work is: its title, a
 * status pill (none while to do), badges for what needs me, its now line,
 * what a blocked step waits on, and one line for its PRs and steps. A done one is a single
 * line. The ticket, summary and PRs repo by repo show on hover.
 * `compact` is inside a group.
 */
function SubtaskBody({
  shared,
  node,
  selected,
  step,
  style,
}: {
  shared: Shared;
  node: GraphNode;
  selected?: boolean;
  /** Its place in a series: it's then a row of the series' card, with its number. */
  step?: number;
  style?: React.CSSProperties;
}) {
  const { snapshots, states, active } = shared;
  const done = node.status === "done";
  const steps = node.steps ?? [];
  const prLanes = lanes(node).map((lane) => ({
    repo: lane.repo,
    dots: lane.prs.map((pr) => ({ pr, dot: prDot(pr, snapshots, states) })),
  }));
  const dots = prLanes.flatMap((l) => l.dots.map((d) => d.dot));
  const claude = shared.activity[node.id] ?? null;
  const badges = attention({
    claude,
    error: shared.errors[node.id],
    dots,
    steps,
    me: getState().p.viewer ?? undefined,
  });
  const blockedOn = steps.flatMap((s) => (s.status === "blocked" && s.blockedOn ? [s.blockedOn] : []));
  const { beside, hover } = useBeside();
  const cls = `subtask ${node.status} ${beside ? "hovered" : ""} ${done ? "one-line" : ""} ${selected ? "selected" : ""} ${active === node.id ? "active" : ""} ${shared.claudeOpen === node.id ? "claude-open" : ""} ${claude ? `claude-${claude}` : ""}`;
  const more = beside && (
    <BesideCard at={beside}>
      <HoverCard shared={shared} node={node} lanes={prLanes} steps={steps} />
    </BesideCard>
  );

  const pill = node.status !== "todo" && (
    <span className={`status-pill ${node.status}`}>
      <span className={`status-dot ${node.status}`} />
      {STATUS_LABEL[node.status]}
    </span>
  );
  const body = done ? (
    <div className="subtask-line">
      {step === undefined && <DoneIcon />}
      <span className="subtask-title">{node.title}</span>
      {claude === "working" && <ClaudeBadge state="working" />}
      <Badges badges={badges} />
    </div>
  ) : (
    <>
      <span className="subtask-title">{node.title}</span>
      {(pill || badges.length > 0 || claude === "working") && (
        <div className="subtask-status">
          {pill}
          {claude === "working" && <ClaudeBadge state="working" />}
          <Badges badges={badges} />
        </div>
      )}
      {node.now && (
        <div className="subtask-now" title={node.now}>
          {node.now}
        </div>
      )}
      {blockedOn.length > 0 && (
        <div className="subtask-blocked">
          Blocked on: {blockedOn[0]}
          {blockedOn.length > 1 && <span className="dim"> (+{blockedOn.length - 1} more)</span>}
        </div>
      )}
      {(dots.length > 0 || steps.length > 0) && <WorkLine lanes={prLanes} steps={steps} />}
    </>
  );
  if (step !== undefined) {
    return (
      <div className={`${cls} member`} data-row={node.id} style={style} {...hover}>
        <StepNumber n={step} status={node.status} />
        <div className="member-body">{body}</div>
        {more}
      </div>
    );
  }
  return (
    <div className={cls} style={style} {...hover}>
      {body}
      {more}
    </div>
  );
}

/** A series member's number in a circle, coloured by its status; a check once done. */
function StepNumber({ n, status }: { n: number; status: GraphNode["status"] }) {
  if (status === "done")
    return (
      <svg className="step-number done" viewBox="0 0 20 20" width="20" height="20" aria-label={`Step ${n}, done`}>
        <circle cx="10" cy="10" r="9" />
        <path d="M6.2 10.2l2.6 2.6 5-5.2" />
      </svg>
    );
  return (
    <span className={`step-number ${status}`} aria-label={`Step ${n}`}>
      {n}
    </span>
  );
}

/**
 * What isn't on a subtask's card, beside it after a moment's hover: its
 * ticket, full title and summary, its PRs repo by repo, its steps, what it
 * waits on and unblocks, and its Claude. Moving onto it keeps it open.
 */
function HoverCard({
  shared,
  node,
  lanes,
  steps,
}: {
  shared: Shared;
  node: GraphNode;
  lanes: { repo: string; dots: LaneDot[] }[];
  steps: Step[];
}) {
  const url = node.ticket ? ticketUrl(node.ticket) : null;
  const titled = (ids: string[]) => ids.map((n) => shared.titles[n] ?? n).join(", ");
  const after = titled(shared.edges.filter((e) => e.to === node.id).map((e) => e.from));
  const unblocks = titled(shared.edges.filter((e) => e.from === node.id).map((e) => e.to));
  const task = hasTask(shared, node.id);
  return (
    <div className="hover-card nodrag nowheel" onClick={(e) => e.stopPropagation()}>
      <div className="hover-head">
        {node.ticket &&
          (url ? (
            <button className="hover-link" title="Open the ticket" onClick={() => openJiraPage(url)}>
              {node.ticket}
            </button>
          ) : (
            <span>{node.ticket}</span>
          ))}
        <span>{STATUS_LABEL[node.status]}</span>
      </div>
      <div className="hover-title">{node.title}</div>
      {node.summary && (
        <div className="hover-summary">
          <Ticketed text={node.summary} />
        </div>
      )}
      {node.now && (
        <div className="hover-section hover-now">
          <span className="hover-label">Now</span>
          <span>
            <Ticketed text={node.now} />
          </span>
        </div>
      )}
      {lanes.length > 0 && (
        <div className="hover-section">
          <span className="hover-label">Pull requests</span>
          {lanes.map((lane) => (
            <Lane key={lane.repo} repo={lane.repo} dots={lane.dots} />
          ))}
        </div>
      )}
      {steps.length > 0 && (
        <div className="hover-section">
          <span className="hover-label">Steps</span>
          {steps.map((st, i) => (
            <div key={i} className="hover-step" title={stepLabel(st)}>
              <span className={`step-seg ${st.status}`} />
              <span className="hover-step-title">
                <Ticketed text={st.title} />
              </span>
              <span className={`hover-step-status ${st.status}`}>{stepLabel(st)}</span>
            </div>
          ))}
        </div>
      )}
      {(after || unblocks) && (
        <div className="hover-section">
          {after && (
            <div>
              After <span className="hover-strong">{after}</span>
            </div>
          )}
          {unblocks && (
            <div>
              Unblocks <span className="hover-strong">{unblocks}</span>
            </div>
          )}
        </div>
      )}
      <div className="hover-actions">
        <button className="hover-button" onClick={() => shared.onClaude(node.id)}>
          <ClaudeMascot />
          {task ? "Open its Claude" : "Work on this"}
        </button>
        <button className="hover-link" onClick={() => openNode(shared.story, node.id)}>
          Details
        </button>
      </div>
    </div>
  );
}

/** A Claude's state as a badge: working, waiting for me, stopped on an error, or a reply I haven't read. */
function ClaudeBadge({ state, error }: { state: SessionState | null; error?: string }) {
  if (state === "working")
    return (
      <span className="badge working" title="Claude is working">
        <span className="spinner" />
        Working
      </span>
    );
  if (state === "waiting")
    return (
      <span className="badge needs-you" title="Claude is waiting for you">
        <span className="badge-dot" />
        Needs you
      </span>
    );
  if (state === "error")
    return (
      <span className="badge error" title={stoppedText(error)}>
        <span className="badge-dot" />
        Error
      </span>
    );
  if (state === "done")
    return (
      <span className="badge reply" title="Claude replied: you haven't seen it yet">
        <span className="badge-dot" />
        New reply
      </span>
    );
  return null;
}

/** What needs me on a subtask: the first two, and how many more. */
function Badges({ badges }: { badges: Badge[] }) {
  if (!badges.length) return null;
  const rest = badges.slice(2);
  return (
    <span className="badges">
      {badges.slice(0, 2).map((b) => (
        <span key={b.kind} className={`badge ${b.kind}`} title={b.title}>
          {(b.kind === "needs-you" || b.kind === "error" || b.kind === "reply") && <span className="badge-dot" />}
          {b.kind === "comments" && <CommentIcon />}
          {b.label}
        </span>
      ))}
      {rest.length > 0 && (
        <span className="badge more" title={rest.map((b) => b.title).join("\n")}>
          +{rest.length}
        </span>
      )}
    </span>
  );
}

function CommentIcon() {
  return (
    <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
      <path
        d="M2 2.5h8a1 1 0 0 1 1 1v4.5a1 1 0 0 1-1 1H5.5L3 11V9H2a1 1 0 0 1-1-1V3.5a1 1 0 0 1 1-1z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * A subtask's work on one line: every PR as a dot, repo by repo, what they
 * are in a few words, and its steps as a bar. The tooltip lists them all.
 */
function WorkLine({ lanes, steps }: { lanes: { repo: string; dots: LaneDot[] }[]; steps: Step[] }) {
  const dots = lanes.flatMap((l) => l.dots);
  const done = steps.filter((s) => s.status === "done").length;
  const tip = [
    ...lanes.flatMap((l) => l.dots.map((d) => `${l.repo.split("/")[1]}: ${dotTitle(d)}`)),
    ...steps.map((s, i) => `Step ${i + 1}. ${s.title} · ${stepLabel(s)}`),
  ].join("\n");
  return (
    <div className="work-line" title={tip}>
      {dots.length > 0 && (
        <>
          <span className="work-dots">
            {lanes.map((l, i) => (
              <Fragment key={l.repo}>
                {i > 0 && <span className="work-sep" />}
                {l.dots.map((d, j) => (
                  <PrDotIcon key={j} kind={d.dot.kind} />
                ))}
              </Fragment>
            ))}
          </span>
          <span className="work-note">{workNote(dots.map((d) => d.dot))}</span>
        </>
      )}
      {steps.length > 0 && (
        <>
          <span className="step-bar">
            {steps.map((s, i) => (
              <span key={i} className={`step-seg ${s.status}`} />
            ))}
          </span>
          <span className={`work-note ${done === steps.length ? "ok" : ""}`}>
            {done}/{steps.length}
            {dots.length > 0 ? "" : " steps"}
          </span>
        </>
      )}
    </div>
  );
}

function DoneIcon() {
  return (
    <svg className="done-icon" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
      <circle cx="6" cy="6" r="5.5" />
      <path d="M3.6 6.2l1.6 1.6 3.2-3.3" />
    </svg>
  );
}

type LaneDot = { pr: PlannedPr; dot: PrDot };

/** A repo's PRs as dots, bottom of the stack first, and the one thing most worth knowing about them. */
function Lane({ repo, dots }: { repo: string; dots: LaneDot[] }) {
  const me = getState().p.viewer;
  const count = (...kinds: PrDot["kind"][]) => dots.filter((d) => kinds.includes(d.dot.kind)).length;
  const snaps = dots.flatMap((d) => ("pr" in d.dot && d.dot.pr ? [d.dot.pr] : []));
  const comments = snaps.reduce(
    (n, pr) => n + (pr.threads ?? []).filter((t) => !t.isResolved && t.comments.at(-1)?.author.login !== me).length,
    0,
  );
  const changes = snaps.some((pr) => pr.reviewDecision === "CHANGES_REQUESTED");
  const failing = dots.some((d) => "ciFailing" in d.dot && d.dot.ciFailing);
  const merged = count("merged");
  const approved = count("approved");
  // The one thing most worth knowing, else what the PRs are in a few words.
  const note = failing ? (
    <span className="lane-note bad">CI failing</span>
  ) : comments > 0 ? (
    <span className="lane-note warn">
      {comments} comment{comments === 1 ? "" : "s"}
    </span>
  ) : changes ? (
    <span className="lane-note warn">Changes requested</span>
  ) : approved > 0 && approved + merged === dots.length ? (
    <span className="lane-note ok">
      {approved}/{dots.length - merged} approved
    </span>
  ) : (
    <span className="lane-note">{workNote(dots.map((d) => d.dot))}</span>
  );
  return (
    <div className="lane" title={dots.map((d, i) => `${i + 1}. ${dotTitle(d)}`).join("\n")}>
      <span className="lane-repo">{repo.split("/")[1]}</span>
      <span className="lane-dots">
        {dots.map((d, i) => (
          <PrDotIcon key={i} kind={d.dot.kind} />
        ))}
      </span>
      {note}
    </div>
  );
}

function dotTitle({ pr, dot }: LaneDot) {
  const title = "title" in dot ? dot.title : pr.title;
  return `${pr.number ? `#${pr.number} ` : ""}${title} · ${DOT_LABEL[dot.kind]}${"ciFailing" in dot && dot.ciFailing ? ", CI failing" : ""}`;
}

/** Whether a subtask has had a task Claude. */
const hasTask = (shared: Shared, nodeId: string) => shared.taskNodes.includes(nodeId);

/**
 * The plan's own Claude: its state and its latest conversation, which a
 * click opens in the drawer; its hover card also leads to the plan's details.
 */
function PlannerCard({ data }: NodeProps<PlannerNode>) {
  const { story, state, error, name, tokens, empty } = data;
  const { beside, hover } = useBeside();
  return (
    <div className={`subtask planner ${beside ? "hovered" : ""} ${state ? `claude-${state}` : ""}`} {...hover}>
      <Handle type="source" position={Position.Right} isConnectable={false} />
      <div className="planner-top">
        <ClaudeMascot />
        <span className="subtask-title">Planner</span>
        <span className="planner-state">
          <ClaudeBadge state={state} error={error} />
        </span>
      </div>
      <div className="planner-sub">
        <span className="planner-name">{name ?? "Start the plan's Claude"}</span>
        {tokens ? <ContextGauge tokens={tokens} /> : null}
      </div>
      {empty && (
        <div className="planner-hint">
          No subtasks yet. Plan the work with Claude: it splits it into subtasks and their PRs, and they appear here as
          it saves them.
        </div>
      )}
      {beside && (
        <BesideCard at={beside}>
          <div className="hover-card nodrag nowheel" onClick={(e) => e.stopPropagation()}>
            <div className="hover-title">Planner</div>
            <div className="hover-summary">The plan's own Claude: it plans the work with you and keeps the memory.</div>
            {name && (
              <div className="hover-section">
                <div>
                  Opens <span className="hover-strong">{name}</span>
                </div>
              </div>
            )}
            <div className="hover-actions">
              <button
                className="hover-button"
                onClick={() => {
                  jumped(story, PLANNER);
                  void openPlanner(story);
                }}
              >
                <ClaudeMascot />
                {name ? "Open its Claude" : "Start its Claude"}
              </button>
              <button className="hover-link" onClick={() => openPlanDetails(story)}>
                Details
              </button>
            </div>
          </div>
        </BesideCard>
      )}
    </div>
  );
}

/**
 * The Planner, pinned to the graph's corner while its card is out of view:
 * its Claude's state and context, and a click brings the card back.
 */
function PlannerPin({ onShow }: { onShow: () => void }) {
  const planner = useFlowStore((s) => s.nodeLookup.get(PLANNER));
  const pinned = useFlowStore(plannerPinned);
  if (!planner || !pinned) return null;
  const { state, error, tokens } = planner.data as PlannerNode["data"];
  return (
    <button className="planner-pin" title="Show the Planner" onClick={onShow}>
      <ClaudeMascot />
      <span className="planner-pin-title">Planner</span>
      <ClaudeBadge state={state} error={error} />
      {tokens ? <ContextGauge tokens={tokens} /> : null}
    </button>
  );
}

/** A step: faint when to do, half when in progress, a check when done, a bar when blocked. */
export function StepIcon({ status }: { status: StepStatus }) {
  return (
    <svg className={`step-dot ${status}`} viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
      {status === "todo" && <rect x="1.5" y="1.5" width="9" height="9" rx="2.5" fill="none" />}
      {status === "in_progress" && (
        <>
          <rect x="1.5" y="1.5" width="9" height="9" rx="2.5" fill="none" />
          <path d="M6 1.5h2a2.5 2.5 0 0 1 2.5 2.5v4A2.5 2.5 0 0 1 8 10.5H6z" className="fill" />
        </>
      )}
      {status === "done" && (
        <>
          <rect x="0.75" y="0.75" width="10.5" height="10.5" rx="3" className="fill" />
          <path d="M3.6 6.2l1.6 1.6 3.2-3.3" className="mark" />
        </>
      )}
      {status === "blocked" && (
        <>
          <rect x="0.75" y="0.75" width="10.5" height="10.5" rx="3" className="fill" />
          <path d="M3.5 6h5" className="mark" />
        </>
      )}
    </svg>
  );
}

/**
 * A PR's state as a small circle: faint dashed when planned, outlined as a
 * draft, half full in review, full when approved, a check once merged.
 */
export function PrDotIcon({ kind }: { kind: PrDot["kind"] }) {
  return (
    <svg className={`pr-dot ${kind}`} viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
      {kind === "planned" && <circle cx="6" cy="6" r="4.5" fill="none" strokeDasharray="2.2 1.6" />}
      {kind === "unknown" && <circle cx="6" cy="6" r="4.5" fill="none" />}
      {kind === "draft" && <circle cx="6" cy="6" r="4.5" fill="none" />}
      {kind === "review" && (
        <>
          <circle cx="6" cy="6" r="4.5" fill="none" />
          <path d="M6 1.5a4.5 4.5 0 0 0 0 9z" className="fill" />
        </>
      )}
      {kind === "approved" && <circle cx="6" cy="6" r="5.25" className="fill" />}
      {kind === "merged" && (
        <>
          <circle cx="6" cy="6" r="5.25" className="fill" />
          <path d="M3.6 6.2l1.6 1.6 3.2-3.3" className="mark" />
        </>
      )}
      {kind === "closed" && (
        <>
          <circle cx="6" cy="6" r="4.5" fill="none" />
          <path d="M4.3 4.3l3.4 3.4M7.7 4.3l-3.4 3.4" />
        </>
      )}
    </svg>
  );
}
