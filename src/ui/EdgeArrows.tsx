import { useStore as useFlowStore, useStoreApi } from "@xyflow/react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  edgeSpot,
  kindOf,
  merge,
  outOf,
  sideOf,
  stepAround,
  summary,
  toOutline,
  union,
  type ArrowCard,
  type Rect,
  type Spot,
} from "../lib/edgeArrows";
import type { Size } from "../lib/flight";
import { useStore } from "../lib/store";
import { ClaudeMascot } from "./common";
import { OtherPlanChips, useOtherPlans } from "./OtherPlanChips";
import { panelOver, plannerPinned, reducedMotion, seenWidth } from "./useFlight";
import { TIP_LINGERS, useTip } from "./useTip";

/** How fast an arrow glides to a new place on the edge, and turns: the time constants, in ms. */
const GLIDE = 75;
const TURN = 55;
/** A leaving arrow has faded by then (App.css). */
const LEAVE_MS = 260;
const EASE_OUT = "cubic-bezier(.22, 1, .36, 1)";

/**
 * Off: not shown yet. Absorbed: part of the arrow beside it. Seen: its card
 * came into view, so it goes on toward it. Gone: no longer needed.
 */
type Phase = "off" | "on" | "absorbed" | "seen" | "gone";

/** What React draws of an arrow. Where it is changes every frame, so that's written straight to its element. */
interface Drawn {
  /** The card's, and the time it was made: a new arrow for the same card starts over. */
  key: string;
  id: string;
  phase: Phase;
  /** Goes up each time it should be noticed. */
  pings: number;
  /** The cards it stands for: its own, or those merged into it. */
  group: ArrowCard[];
}

interface Chip extends Drawn {
  card: ArrowCard;
  since: number;
  /** Just started waiting, stopped or replied: pops and pings once it shows. */
  fresh: boolean;
  lead: string | null;
  /** Its size alone, and as it is now. */
  solo: Size | null;
  size: Size | null;
  /** The middle of its card. */
  at: Spot;
  /** Its own spot on the edge, which follows the view exactly; and how far from there it's drawn, which is eased. */
  raw: Spot | null;
  off: Spot | null;
  view: string;
  angle: number | null;
  /** When to take it away, once it's leaving. */
  until: number;
}

const sameCards = (a: ArrowCard[], b: ArrowCard[]) => a.length === b.length && a.every((c, i) => c === b[i]);
const sameDrawn = (a: Drawn[], b: Drawn[]) =>
  a.length === b.length &&
  a.every((d, i) => d.key === b[i].key && d.phase === b[i].phase && d.pings === b[i].pings && d.group === b[i].group);

/**
 * Chips at the graph's edge pointing at `cards` that are out of view, each
 * beside its card and sliding with the view. Chips that would overlap merge.
 * A click goes to the card, or all of a merged chip's (`onGo`). Inside
 * ReactFlow. The side panel's edge counts as the graph's. The other open plans' chips, which these step around, are
 * drawn here too.
 */
export function EdgeArrows({
  story,
  cards,
  onGo,
}: {
  story: string;
  cards: ArrowCard[];
  onGo: (cards: ArrowCard[]) => void;
}) {
  const flow = useStoreApi();
  const panel = useStore(panelOver);
  const others = useOtherPlans(story);
  const pinned = useFlowStore(plannerPinned);
  const [drawn, setDrawn] = useState<Drawn[]>([]);
  const chips = useRef(new Map<string, Chip>());
  const elements = useRef(new Map<string, HTMLElement>());
  const tipBox = useRef<HTMLDivElement>(null);
  const { tip, show: showTip, hide: hideTip } = useTip();
  const tipKey = useRef<string | null>(null);
  tipKey.current = tip?.key ?? null;

  // Cards whose Claude started waiting, or replied, since the last look. Those there from the start aren't.
  const before = useRef<Map<string, ArrowCard["kind"]> | null>(null);
  const fresh = useRef(new Set<string>());
  const latest = useRef(cards);

  const frame = useRef(0);
  const lastStep = useRef(0);
  const made = useRef(0);

  const step = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    const all = chips.current;
    if (!latest.current.length && !all.size) return;
    const now = performance.now();
    const dt = Math.min(50, now - lastStep.current);
    lastStep.current = now;
    const { nodeLookup, transform, width, height, domNode } = flow.getState();
    if (!width || !height) return;
    const [tx, ty, zoom] = transform;
    const view: Rect = { l: 0, t: 0, r: seenWidth(width), b: height };
    const viewKey = `${view.r},${view.b}`;

    const leave = (chip: Chip, phase: "seen" | "gone") => {
      if (chip.until) return;
      chip.until = now + LEAVE_MS;
      if (chip.phase !== "absorbed") chip.phase = phase;
    };

    // Which cards have an arrow now.
    const wanted = new Set<string>();
    for (const card of latest.current) {
      const node = nodeLookup.get(card.id);
      // Not drawn yet, or waiting to be placed.
      if (!node?.measured.width || !node.measured.height || node.style?.visibility === "hidden") continue;
      wanted.add(card.id);
      const { x, y } = node.internals.positionAbsolute;
      const box = {
        l: x * zoom + tx,
        t: y * zoom + ty,
        r: (x + node.measured.width) * zoom + tx,
        b: (y + node.measured.height) * zoom + ty,
      };
      const out = outOf(view, box);
      let chip = all.get(card.id);
      if (chip?.until && out) {
        all.delete(card.id);
        chip = undefined;
      }
      if (out && !chip) {
        const since = ++made.current;
        chip = {
          key: `${card.id} ${since}`,
          id: card.id,
          phase: "off",
          pings: 0,
          group: [card],
          card,
          since,
          fresh: false,
          lead: null,
          solo: null,
          size: null,
          at: { x: 0, y: 0 },
          raw: null,
          off: null,
          view: viewKey,
          angle: null,
          until: 0,
        };
        all.set(card.id, chip);
      } else if (chip && !out) leave(chip, "seen");
      if (chip) {
        chip.card = card;
        chip.at = { x: (box.l + box.r) / 2, y: (box.t + box.b) / 2 };
        if (out && fresh.current.has(card.id)) chip.fresh = true;
      }
      fresh.current.delete(card.id);
    }
    for (const [id, chip] of all) {
      if (!wanted.has(id)) leave(chip, "gone");
      if (chip.until && now >= chip.until) all.delete(id);
    }

    // Where each would sit alone, then who joins whom.
    const live = [...all.values()].filter((c) => !c.until && c.solo);
    const blocks = live.length && domNode ? furniture(domNode) : [];
    const teams = merge(
      live.map((c) => {
        const raw = edgeSpot(c.at, c.solo!, view);
        // The view itself changed (a panel opened): glide to the new edge.
        if (c.raw && c.off && c.view !== viewKey)
          c.off = { x: c.off.x + c.raw.x - raw.x, y: c.off.y + c.raw.y - raw.y };
        c.view = viewKey;
        c.raw = raw;
        const spot = stepAround(raw, c.solo!, view, blocks);
        return { id: c.id, kind: c.card.kind, spot, size: c.solo!, since: c.since, lead: c.lead };
      }),
    );

    // Sliding along the edge follows the view exactly; only jumps (joining, parting, stepping aside) are eased.
    const calm = reducedMotion();
    const glide = calm ? 1 : 1 - Math.exp(-dt / GLIDE);
    const turn = calm ? 1 : 1 - Math.exp(-dt / TURN);
    let moving = false;
    for (const [leadId, members] of teams) {
      const lead = all.get(leadId)!;
      const team = members.map((m) => all.get(m)!);
      const group = team.map((c) => c.card);
      if (!sameCards(group, lead.group)) lead.group = group;
      const size = lead.size ?? lead.solo!;
      const goal = stepAround(edgeSpot(lead.at, size, view), size, view, blocks);
      const toward = {
        x: team.reduce((sum, c) => sum + c.at.x, 0) / team.length,
        y: team.reduce((sum, c) => sum + c.at.y, 0) / team.length,
      };
      const want = Math.atan2(toward.y - goal.y, toward.x - goal.x);
      for (const c of team) {
        const to = { x: goal.x - c.raw!.x, y: goal.y - c.raw!.y };
        if (!c.off) c.off = to;
        else c.off = { x: c.off.x + (to.x - c.off.x) * glide, y: c.off.y + (to.y - c.off.y) * glide };
        if (Math.hypot(to.x - c.off.x, to.y - c.off.y) < 0.1) c.off = to;
        else moving = true;
        const left = c.angle === null ? 0 : Math.atan2(Math.sin(want - c.angle), Math.cos(want - c.angle));
        if (c.angle === null || Math.abs(left) < 0.002) c.angle = want;
        else {
          c.angle += left * turn;
          moving = true;
        }
        place(elements.current.get(c.key), c);
        c.lead = leadId;
        if (c.fresh) lead.pings++;
        c.fresh = false;
        c.phase = c === lead ? "on" : "absorbed";
        // Its own content again for when it parts.
        if (c !== lead && !sameCards(c.group, [c.card])) c.group = [c.card];
      }
    }
    const tipped = tipKey.current && live.find((c) => c.key === tipKey.current && c.phase === "on");
    if (tipped && tipBox.current) placeTip(tipBox.current, tipped, view, height);

    const next = [...all.values()].map(({ key, id, phase, pings, group }) => ({ key, id, phase, pings, group }));
    setDrawn((was) => (sameDrawn(was, next) ? was : next));
    if (moving || [...all.values()].some((c) => c.until)) frame.current = requestAnimationFrame(step);
  }, [flow]);

  // The view or a card moved: follow in the same frame, once for all that changed.
  useEffect(() => {
    let queued = false;
    let over = false;
    const follow = () => {
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!over) step();
      });
    };
    const stop = flow.subscribe(follow);
    return () => {
      over = true;
      stop();
      cancelAnimationFrame(frame.current);
    };
  }, [flow, step]);
  useLayoutEffect(() => {
    for (const c of cards) if (before.current && before.current.get(c.id) !== c.kind) fresh.current.add(c.id);
    before.current = new Map(cards.map((c) => [c.id, c.kind]));
    latest.current = cards;
    step();
  }, [cards, panel, step]);
  // What they step around changed.
  useLayoutEffect(() => step(), [others, pinned, step]);

  const measured = useCallback(
    (key: string, size: Size, alone: boolean) => {
      const chip = [...chips.current.values()].find((c) => c.key === key);
      if (!chip) return;
      chip.size = size;
      if (alone) chip.solo = size;
      step();
    },
    [step],
  );
  const element = useCallback((key: string, el: HTMLElement | null) => {
    if (el) elements.current.set(key, el);
    else elements.current.delete(key);
  }, []);

  const tipFor = drawn.find((d) => d.key === tip?.key && d.phase === "on");
  useLayoutEffect(() => {
    if (tipFor) step();
  }, [tipFor, step]);
  const go = useCallback(
    (group: ArrowCard[]) => {
      hideTip();
      onGo(group);
    },
    [hideTip, onGo],
  );

  return (
    <div
      className="edge-arrows"
      // An arrow under the pointer doesn't stop me panning the graph.
      onWheel={(e) =>
        flow
          .getState()
          .domNode?.querySelector(".react-flow__renderer")
          ?.dispatchEvent(new WheelEvent("wheel", e.nativeEvent))
      }
    >
      <OtherPlanChips plans={others} pinned={pinned} />
      {drawn.map((d) => (
        <EdgeArrow
          key={d.key}
          drawn={d}
          onElement={element}
          onMeasured={measured}
          onGo={go}
          onTip={showTip}
          onLeave={hideTip}
        />
      ))}
      {tipFor && (
        <div
          ref={tipBox}
          className={`edge-tip ${tip?.shown ? "shown" : ""}`}
          onPointerEnter={() => showTip(tipFor.key)}
          onPointerLeave={() => hideTip(TIP_LINGERS)}
        >
          {tipFor.group.map((c) => (
            <button key={c.id} className={c.kind} tabIndex={-1} onClick={() => go([c])}>
              <i />
              <span>
                <b>{c.title}</b>
                <small>{c.why}</small>
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** One arrow: a chip saying which card, or how many, with a triangle on its outline pointing there. */
function EdgeArrow({
  drawn: { key, phase, pings, group },
  onElement,
  onMeasured,
  onGo,
  onTip,
  onLeave,
}: {
  drawn: Drawn;
  onElement: (key: string, el: HTMLElement | null) => void;
  onMeasured: (key: string, size: Size, alone: boolean) => void;
  onGo: (group: ArrowCard[]) => void;
  onTip: (key: string) => void;
  onLeave: (after: number) => void;
}) {
  const pop = useRef<HTMLSpanElement>(null);
  const ping = useRef<HTMLSpanElement>(null);
  const ref = useCallback((el: HTMLElement | null) => onElement(key, el), [key, onElement]);
  const many = group.length > 1;
  const kind = kindOf(group);
  const says = many ? summary(group) : { waiting: "needs you", error: "stopped on an error", reply: "new reply" }[kind];
  const text = many ? says : group[0].title;
  useLayoutEffect(() => {
    const { offsetWidth: width, offsetHeight: height } = pop.current!;
    onMeasured(key, { width, height }, !many);
  }, [key, text, many, onMeasured]);
  useEffect(() => {
    if (!pings || reducedMotion()) return;
    const from = pop.current!.parentElement!.style;
    const toward = (px: number) =>
      `translate(${Number(from.getPropertyValue("--dx")) * px}px, ${Number(from.getPropertyValue("--dy")) * px}px)`;
    const playing = [
      pop.current!.animate(
        [
          { opacity: 0, transform: `${toward(-26)} scale(.4)` },
          { opacity: 1, transform: `${toward(3)} scale(1.14)`, offset: 0.55 },
          { opacity: 1, transform: "translate(0px, 0px) scale(1)" },
        ],
        { duration: 460, easing: EASE_OUT },
      ),
      ping.current!.animate(
        [
          { opacity: 0.75, transform: "scale(1)" },
          { opacity: 0, transform: "scale(1.22)" },
        ],
        { duration: 900, delay: 180, iterations: 2, easing: EASE_OUT },
      ),
    ];
    return () => playing.forEach((a) => a.cancel());
  }, [pings]);
  const shown = phase === "on";
  return (
    <button
      ref={ref}
      className={`edge-arrow ${phase} ${kind}`}
      aria-label={many ? `${says}, this way. Show them` : `${text}: ${says}. Show it`}
      aria-hidden={!shown}
      tabIndex={shown ? 0 : -1}
      onClick={() => onGo(group)}
      onPointerEnter={() => shown && onTip(key)}
      onPointerLeave={() => onLeave(TIP_LINGERS)}
      onFocus={() => shown && onTip(key)}
      onBlur={() => onLeave(TIP_LINGERS)}
    >
      <span ref={pop} className={`edge-chip ${many ? "many" : ""}`}>
        <span ref={ping} className="edge-ping" />
        <span className="edge-nub">
          <svg viewBox="0 0 10 14" width="10" height="14" aria-hidden="true">
            <path d="M0 0 9 7 0 14z" />
          </svg>
        </span>
        <ClaudeMascot width={18} />
        <span key={many ? text : ""} className={`edge-text ${many ? "bump" : ""}`}>
          {text}
        </span>
      </span>
    </button>
  );
}

/** What sits in the graph's corners, which arrows step around. */
function furniture(graph: HTMLElement): Rect[] {
  const around = graph.parentElement!;
  const origin = graph.getBoundingClientRect();
  const boxOf = (el: Element): Rect => {
    const r = el.getBoundingClientRect();
    return { l: r.left - origin.left, t: r.top - origin.top, r: r.right - origin.left, b: r.bottom - origin.top };
  };
  const pin = [...around.querySelectorAll(".planner-pin")].map(boxOf);
  // Other plans' chips, where they're going when they glide there.
  const stacks = [...around.querySelectorAll<HTMLElement>(".plan-chips")].map((el) => {
    const t = parseFloat(el.style.top);
    const l = el.style.left ? parseFloat(el.style.left) : origin.width - parseFloat(el.style.right) - el.offsetWidth;
    return { left: !!el.style.left, box: { l, t, r: l + el.offsetWidth, b: t + el.offsetHeight } };
  });
  return [
    // The pin and the chips under it are one: stepping around just the pin would land on them.
    ...union([...pin, ...stacks.filter((s) => s.left).map((s) => s.box)]),
    ...stacks.filter((s) => !s.left).map((s) => s.box),
    ...[...around.querySelectorAll(".react-flow__controls, .selection-bar")].map(boxOf),
  ];
}

function place(el: HTMLElement | undefined, { raw, off, angle, size, solo }: Chip) {
  if (!el) return;
  const box = (size ?? solo)!;
  el.style.transform = `translate(${raw!.x + off!.x}px, ${raw!.y + off!.y}px) translate(-50%, -50%)`;
  el.style.setProperty("--dx", Math.cos(angle!).toFixed(3));
  el.style.setProperty("--dy", Math.sin(angle!).toFixed(3));
  const out = toOutline(box, angle!);
  const nub = el.querySelector<HTMLElement>(".edge-nub")!;
  nub.style.transform = `translate(${out * Math.cos(angle!)}px, ${out * Math.sin(angle!)}px) rotate(${angle}rad)`;
}

/** The tooltip goes on the arrow's inner side, kept inside the view. */
function placeTip(tip: HTMLElement, chip: Chip, view: Rect, height: number) {
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  const size = (chip.size ?? chip.solo)!;
  const at = { x: chip.raw!.x + chip.off!.x, y: chip.raw!.y + chip.off!.y };
  const side = sideOf(at, size, view);
  const x = side === 1 ? at.x + size.width / 2 + 8 : side ? at.x - size.width / 2 - 8 - w : at.x - w / 2;
  const y = side ? at.y - h / 2 : at.y < height / 2 ? at.y + size.height / 2 + 10 : at.y - size.height / 2 - 10 - h;
  const within = (v: number, room: number) => Math.max(8, Math.min(room - 8, v));
  tip.style.transform = `translate(${within(x, view.r - w)}px, ${within(y, view.b - h)}px)`;
}
