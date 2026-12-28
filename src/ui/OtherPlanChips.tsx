import { useLayoutEffect, useMemo, useRef } from "react";
import { summary } from "../lib/edgeArrows";
import type { Needing } from "../lib/nextClaude";
import { otherPlans, type PlanChip, type Side } from "../lib/otherPlans";
import { useStore } from "../lib/store";
import { goToNeeding } from "../lib/views";
import { panelOver, reducedMotion } from "./useFlight";
import { TIP_LINGERS, useTip } from "./useTip";

/** From the graph's edges, and from its top under the Planner's pin (App.css). */
const MARGIN = 13;
const UNDER_PIN = 58;

export type OtherPlans = Record<Side, PlanChip[]>;

/** The other open plans with a Claude needing me, by the side their tab is on. */
export function useOtherPlans(story: string): OtherPlans {
  const tabs = useStore((s) => s.r.tabs);
  const files = useStore((s) => s.r.storyFiles);
  const titles = useStore((s) => s.p.stories);
  return useMemo(() => otherPlans(tabs, story, files, titles), [tabs, story, files, titles]);
}

/**
 * A small chip for each, in a stack at the top of its side: "← Invoices 1 needs you". A click goes to that plan's first
 * card needing me; the tooltip has them all. The left stack sits under the Planner's pin while that shows, and the
 * right one beside the side panel. In `.edge-arrows`.
 */
export function OtherPlanChips({ plans, pinned }: { plans: OtherPlans; pinned: boolean }) {
  const panel = useStore(panelOver);
  const { tip, show, hide } = useTip();
  const tipBox = useRef<HTMLDivElement>(null);
  const chips = useRef(new Map<string, HTMLElement>());

  // Pops when one of its Claudes starts needing me. Those that did from the start don't.
  const before = useRef<Set<string> | null>(null);
  useLayoutEffect(() => {
    const all = [...plans.left, ...plans.right];
    const now = new Set(all.flatMap((p) => p.cards.map((c) => `${p.story} ${c.id} ${c.kind}`)));
    const was = before.current;
    before.current = now;
    if (!was || reducedMotion()) return;
    for (const p of all) {
      if (p.cards.every((c) => was.has(`${p.story} ${c.id} ${c.kind}`))) continue;
      chips.current.get(p.story)?.animate(
        [
          { opacity: 0, transform: "scale(.4)" },
          { opacity: 1, transform: "scale(1.12)", offset: 0.55 },
          { opacity: 1, transform: "scale(1)" },
        ],
        { duration: 460, easing: "cubic-bezier(.22, 1, .36, 1)" },
      );
    }
  }, [plans]);

  const side: Side = plans.left.some((p) => p.story === tip?.key) ? "left" : "right";
  const tipFor = plans[side].find((p) => p.story === tip?.key);
  // Beside its chip, on the inner side, kept inside the graph.
  useLayoutEffect(() => {
    const box = tipBox.current;
    const chip = tipFor && chips.current.get(tipFor.story);
    if (!box || !chip) return;
    const stack = chip.parentElement!;
    const { clientWidth: width, clientHeight: height } = stack.parentElement!;
    // Where the stack is going, not where it is on its way there.
    const top = parseFloat(stack.style.top) + chip.offsetTop + chip.offsetHeight / 2 - box.offsetHeight / 2;
    const inner = MARGIN + chip.offsetWidth + 10;
    const left = side === "left" ? inner : width - panel - inner - box.offsetWidth;
    const within = (v: number, room: number) => Math.max(8, Math.min(room - 8, v));
    box.style.transform = `translate(${within(left, width - box.offsetWidth)}px, ${within(top, height - box.offsetHeight)}px)`;
  }, [tipFor, side, panel, pinned]);

  const go = (card: Needing) => {
    hide();
    goToNeeding(card);
  };
  const stack = (on: Side) =>
    plans[on].length > 0 && (
      <div
        className={`plan-chips ${on}`}
        style={
          on === "left" ? { top: pinned ? UNDER_PIN : MARGIN, left: MARGIN } : { top: MARGIN, right: panel + MARGIN }
        }
      >
        {plans[on].map((p) => (
          <button
            key={p.story}
            ref={(el) => {
              if (el) chips.current.set(p.story, el);
              else chips.current.delete(p.story);
            }}
            className={`plan-chip ${p.kind}`}
            aria-label={`${p.title}: ${summary(p.cards)}. Go there`}
            onClick={() => go(p.cards[0])}
            onPointerEnter={() => show(p.story)}
            onPointerLeave={() => hide(TIP_LINGERS)}
            onFocus={() => show(p.story)}
            onBlur={() => hide(TIP_LINGERS)}
          >
            {on === "left" && <Arrow side={on} />}
            <span className="plan-chip-name">{p.title}</span>
            <b>{p.says}</b>
            {on === "right" && <Arrow side={on} />}
          </button>
        ))}
      </div>
    );
  return (
    <>
      {stack("left")}
      {stack("right")}
      {tipFor && (
        <div
          ref={tipBox}
          className={`edge-tip ${tip?.shown ? "shown" : ""}`}
          onPointerEnter={() => show(tipFor.story)}
          onPointerLeave={() => hide(TIP_LINGERS)}
        >
          <button className={`edge-tip-plan ${side}`} tabIndex={-1} onClick={() => go(tipFor.cards[0])}>
            <Arrow side={side} />
            <span>{tipFor.title}</span>
          </button>
          {tipFor.cards.map((c) => (
            <button key={c.id} className={c.kind} tabIndex={-1} onClick={() => go(c)}>
              <i />
              <span>
                <b>{c.title}</b>
                <small>{c.why}</small>
              </span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}

const Arrow = ({ side }: { side: Side }) => (
  <svg className="plan-chip-arrow" viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
    <path d={side === "left" ? "M10.5 6h-9M5 2.5 1.5 6 5 9.5" : "M1.5 6h9M7 2.5 10.5 6 7 9.5"} />
  </svg>
);
