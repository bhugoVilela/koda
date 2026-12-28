import { useReactFlow, useStoreApi, ViewportPortal } from "@xyflow/react";
import { useCallback, useEffect, useRef, useState } from "react";
import { FLIGHT_MS, type Box } from "../lib/flight";
import { rowBox } from "../lib/rowBox";
import { reducedMotion, type Flight } from "./useFlight";

const DIM = 0.85;
const DIM_IN = 150;
/** The rest starts coming back as the camera lands, while the ripple plays on. */
const DIM_OUT = 300;
const RIPPLE = 900;
/** The ripple starts just before the camera lands. */
const RIPPLE_LEAD = 80;
const RIPPLE_GROWS = 30;

/** What's lit: a card, or a subtask's row in a series' card. The ring goes round `box`; all of its card is raised. */
interface Lit {
  /** The subtask's, a series' (`group:<id>`) or PLANNER. */
  id: string;
  box: Box;
  /** Its card, by flow id: the series' for a row, otherwise the same. */
  card: string;
  cardBox: Box;
}
/** What shows: a new object for each spotlight, so asking again plays it again. */
interface Shown {
  cards: Lit[];
  /** Cards of the spotlights this one took over from, going dark with the rest under their veils. */
  leaving: Lit[];
  /** The cards of both, by flow id: what's raised above the dimming. */
  raised: string[];
  reduced: boolean;
  /** How long until the camera lands: 0 when it was there already. */
  flight: number;
  /** I took over the view on the way: fade out from here. */
  cut: boolean;
  /** Only the ring: where a jump from another plan lands, whose cards fade in themselves. */
  plain?: boolean;
}

/** The next spotlight, with the cards of the one still showing, if any, on their way out. */
function next(prev: Shown | null, cards: Lit[], reduced: boolean, flight: number): Shown {
  const leaving = [...(prev?.cards ?? []), ...(prev?.leaving ?? [])].filter((c) => !cards.some((n) => n.id === c.id));
  return {
    cards,
    leaving,
    raised: [...new Set([...cards, ...leaving].map((c) => c.card))],
    reduced,
    flight,
    cut: false,
  };
}

/**
 * Fly to some cards, or subtasks' rows in a series, and spotlight them: the
 * camera arcs to them, the rest of the graph dims, and a ring ripples out of
 * each as it lands. Touching the view on the way stops it there. With reduced motion the view jumps, and the
 * dimming and rings only fade. When the view is there already, they play at
 * once. Returns whether it was.
 *
 * One asked for while another plays takes over from it: the camera carries on
 * from its motion, the dimming from where it is, and the cards change places
 * in the light. A row's whole card stays lit, so it's clear where the row is.
 *
 * `lit` are the cards to raise above the dimming (the `lit` class on their
 * nodes), and `layer` goes inside ReactFlow. `find` says where a card or row is, or null when it isn't drawn yet.
 */
export function useSpotlight({ flyTo }: Flight) {
  const flow = useReactFlow();
  const store = useStoreApi();
  const [shown, setShown] = useState<Shown | null>(null);

  const find = useCallback(
    (id: string): Lit | null => {
      const row = store.getState().domNode?.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`);
      const node = row?.closest<HTMLElement>(".react-flow__node");
      const card = node?.dataset.id ?? id;
      const n = flow.getInternalNode(card);
      if (!n?.measured.width || !n.measured.height) return null;
      const cardBox = { ...n.internals.positionAbsolute, width: n.measured.width, height: n.measured.height };
      return { id, card, cardBox, box: row && node ? rowBox(cardBox, row, node) : cardBox };
    },
    [flow, store],
  );

  const spotlight = useCallback(
    (ids: string[]) => {
      const cards = ids.flatMap((id) => find(id) ?? []);
      if (!cards.length) return false;
      const reduced = reducedMotion();
      const there = flyTo(
        cards.map((c) => c.box),
        FLIGHT_MS,
        { onStop: () => setShown((s) => s && { ...s, cut: true }) },
      );
      setShown((prev) => next(prev, cards, reduced, reduced || there ? 0 : FLIGHT_MS));
      return there;
    },
    [find, flyTo],
  );

  /** Only the ring, out of a card or row the camera is on in `ms`. */
  const ripple = useCallback(
    (id: string, ms: number) => {
      const card = find(id);
      if (card)
        setShown({ cards: [card], leaving: [], raised: [], reduced: false, flight: ms, cut: false, plain: true });
    },
    [find],
  );
  const quiet = useCallback(() => setShown((s) => s && { ...s, cut: true }), []);

  const done = useCallback(() => setShown(null), []);
  return {
    find,
    spotlight,
    ripple,
    quiet,
    // One array while there's none: a new one would draw every card again as the camera moves.
    lit: shown?.raised.length ? shown.raised : undefined,
    layer: shown && <Spotlight shown={shown} onDone={done} />,
  };
}

const RIPPLES = { duration: RIPPLE, easing: "cubic-bezier(.2, .8, .2, 1)" };
const rippling = (b: Box) => [
  { opacity: 1, transform: "scale(1)" },
  {
    opacity: 0,
    transform: `scale(${(b.width + RIPPLE_GROWS * 2) / b.width}, ${(b.height + RIPPLE_GROWS * 2) / b.height})`,
  },
];

const opacityOf = (el: Element) => Number(getComputedStyle(el).opacity);

/**
 * The dimming and the rings, in the graph's own space: one box over every card
 * but the raised ones, and over each of those a veil in the same colour and a
 * ring, which goes round the row when it's one in a series. A lit card's veil
 * clears; a leaving one's follows the dimming, so it looks like the cards
 * under it.
 */
function Spotlight({ shown, onDone }: { shown: Shown; onDone: () => void }) {
  const dim = useRef<HTMLDivElement>(null);
  const veils = useRef(new Map<string, HTMLDivElement>());
  const rings = useRef(new Map<string, HTMLDivElement>());
  /** What plays on each element, so what follows starts from what it shows. */
  const playing = useRef(new Map<Element, Animation>());

  useEffect(() => {
    const { cards, leaving, reduced, flight, cut, plain } = shown;
    const play = (el: Element, frames: Keyframe[], options: KeyframeAnimationOptions) => {
      const before = playing.current.get(el);
      const now = el.animate(frames, options);
      before?.cancel();
      playing.current.set(el, now);
      return now;
    };
    const dimmed = dim.current!;
    const from = opacityOf(dimmed);

    if (cut) {
      const out = { duration: DIM_OUT, fill: "forwards" as const };
      for (const veil of veils.current.values()) play(veil, [{ opacity: opacityOf(veil) }, { opacity: 0 }], out);
      for (const ring of rings.current.values()) playing.current.get(ring)?.cancel();
      play(dimmed, [{ opacity: from }, { opacity: 0 }], out).onfinish = onDone;
      return;
    }

    const rippleAt = Math.max(0, flight - RIPPLE_LEAD);
    if (plain) {
      for (const { id, box } of cards) {
        play(rings.current.get(id)!, rippling(box), { ...RIPPLES, delay: rippleAt }).onfinish = onDone;
      }
      return;
    }

    // With no flight, it still fades in before it fades out.
    const until = Math.max(DIM_IN, flight);
    const total = until + DIM_OUT;
    const fade = { duration: total, fill: "forwards" as const };
    const dims = (start: number) => [
      { opacity: start, offset: 0 },
      { opacity: DIM, offset: DIM_IN / total },
      { opacity: DIM, offset: until / total },
      { opacity: 0, offset: 1 },
    ];
    // A card that was under the dimming until now looks as it did, then clears.
    const lit = new Set(cards.map((c) => c.card));
    for (const card of lit) {
      const veil = veils.current.get(card)!;
      const start = playing.current.has(veil) ? opacityOf(veil) : from;
      play(veil, [{ opacity: start }, { opacity: 0 }], { duration: DIM_IN, fill: "forwards" });
    }
    // From one row to another in a series, its card stays lit.
    for (const card of new Set(leaving.map((c) => c.card))) {
      if (lit.has(card)) continue;
      const veil = veils.current.get(card)!;
      play(veil, dims(opacityOf(veil)), fade);
    }
    for (const { id } of leaving) {
      // A ripple under way plays on; one still to come doesn't.
      const ringing = playing.current.get(rings.current.get(id)!);
      if (ringing) ringing.onfinish = null; // it ended the spotlight before
      const delay = ringing?.effect?.getTiming().delay ?? 0;
      if (ringing && Number(ringing.currentTime ?? 0) < delay) ringing.cancel();
    }
    const fading = play(dimmed, dims(from), fade);
    const ringing = cards.map(({ id, box: b }) => {
      const ring = rings.current.get(id)!;
      if (reduced) {
        return play(
          ring,
          [
            { opacity: 0, offset: 0 },
            { opacity: 1, offset: 0.15 },
            { opacity: 1, offset: 0.75 },
            { opacity: 0, offset: 1 },
          ],
          { duration: total },
        );
      }
      return play(ring, rippling(b), { ...RIPPLES, delay: rippleAt });
    });
    // The ripple can outlast the dimming.
    const last = !reduced && rippleAt + RIPPLE > total ? ringing[0] : fading;
    last.onfinish = onDone;
  }, [shown, onDone]);

  useEffect(() => {
    const all = playing.current;
    return () => {
      all.forEach((a) => a.cancel());
      all.clear();
    };
  }, []);

  const keep = (els: Map<string, HTMLDivElement>, id: string) => (el: HTMLDivElement | null) => {
    if (el) els.set(id, el);
    else els.delete(id);
  };
  // In one order whatever's lit: moving an element in the page would restart its animation.
  const all = [...shown.cards, ...shown.leaving].sort((a, b) => a.id.localeCompare(b.id));
  const byCard = [...new Map(all.map((c) => [c.card, c.cardBox]))].sort(([a], [b]) => a.localeCompare(b));
  const { x, y } = shown.cards[0].box;
  return (
    <ViewportPortal>
      <div ref={dim} className="spotlight-dim" style={{ left: x, top: y }} />
      {byCard.map(([card, b]) => (
        <div
          key={`veil ${card}`}
          ref={keep(veils.current, card)}
          className="spotlight-veil"
          style={{ left: b.x, top: b.y, width: b.width, height: b.height }}
        />
      ))}
      {all.map(({ id, box: b }) => (
        <div
          key={id}
          ref={keep(rings.current, id)}
          className="spotlight-ring"
          style={{ left: b.x - 4, top: b.y - 4, width: b.width + 8, height: b.height + 8 }}
        />
      ))}
    </ViewportPortal>
  );
}
