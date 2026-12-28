import { useEffect, useRef, useState } from "react";
import { moveFocus, type Grid } from "../lib/focus";
import { getState, type Runtime } from "../lib/store";

const MOVES: Record<string, [number, number]> = {
  ArrowDown: [0, 1],
  ArrowUp: [0, -1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
};

export const typing = (t: EventTarget | null) =>
  t instanceof HTMLElement && (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);

/**
 * Keyboard navigation for a board's cards: the arrows move the focus, Enter
 * opens the focused card (`open`), Esc clears the focus.
 * Keys are ignored while typing, while a dialog is open, or when `enabled` is
 * false (the board's tab isn't showing).
 */
export function useCardKeys(grid: Grid, enabled: boolean, open: (card: string) => void) {
  const [focus, setFocus] = useState<string | null>(null);
  // The listener reads the latest values without re-subscribing on every render.
  const latest = useRef({ grid, focus, open });
  useEffect(() => {
    latest.current = { grid, focus, open };
  });

  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || typing(e.target) || getState().r.modals > 0) return;
      const { grid, focus, open } = latest.current;
      const move = MOVES[e.key];
      if (move) {
        setFocus(moveFocus(grid, focus, move[0], move[1]));
      } else if (e.key === "Escape" && focus && !getState().r.panel.open) {
        // With the panel open, Esc closes the panel instead.
        setFocus(null);
      } else if (e.key === "Enter" && focus) {
        open(focus);
      } else {
        return;
      }
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enabled]);

  return focus;
}

/** Keep the focused card on screen. */
export function useScrollIntoView<T extends HTMLElement>(on: boolean) {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (on) ref.current?.scrollIntoView({ block: "nearest" });
  }, [on]);
  return ref;
}

/** Whether the side panel shows one of our own pages (a review or changes), which then takes the keys. */
export const panelHasPage = (r: Runtime) => {
  const top = r.panel.open ? r.panel.stack.at(-1) : undefined;
  return !!top && top.kind !== "github" && top.kind !== "jira" && top.kind !== "web";
};
