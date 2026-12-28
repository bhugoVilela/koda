/** Optimistic updates: local changes made before GitHub confirms them, and the Undo window before a post is sent. */

import { setRuntime, toast } from "./store";
import type { PrKey, PrSnapshot } from "./types";

// --- optimistic updates --------------------------------------------------

/**
 * A change made locally before GitHub confirms it. Polls keep applying it
 * until one starts after the request settled, so a poll that races the
 * request can't undo it.
 */
export interface Override {
  key: PrKey;
  apply: (pr: PrSnapshot) => PrSnapshot;
  settledAt: number | null;
}
export const overrides = new Map<string, Override>();

/** Tests only: forget posts still in flight between test cases. */
export const clearOverridesForTests = () => overrides.clear();

export function applyOverrides(next: Record<PrKey, PrSnapshot>, pollStartedAt: number) {
  for (const [id, o] of overrides) {
    if (o.settledAt !== null && o.settledAt < pollStartedAt) {
      overrides.delete(id);
      continue;
    }
    if (next[o.key]) next[o.key] = o.apply(next[o.key]);
  }
}

export function setPosting(id: string, on: boolean) {
  setRuntime((r) => {
    const posting = { ...r.posting };
    if (on) posting[id] = true;
    else delete posting[id];
    return { ...r, posting };
  });
}

/** How long a post can be undone before it's sent. */
export const UNDO_MS = 5000;

/**
 * Show an "Undo" toast. If it isn't undone within UNDO_MS (or it's closed
 * with ×), `commit` runs; Undo runs `undo` instead and nothing is sent.
 */
export function undoable(text: string, commit: () => void, undo: () => void) {
  let settled = false;
  const once = (fn: () => void) => () => {
    if (settled) return;
    settled = true;
    fn();
  };
  toast(
    text,
    "info",
    { label: "Undo", run: once(undo) },
    { durationMs: UNDO_MS, countdown: true, onDismiss: once(commit) },
  );
}

// Dev only: this module holds app-wide state (timers, queues, posts in
// flight). Hot-swapping it would leave the UI on a fresh copy while the
// old one keeps running, so reload the page instead.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
