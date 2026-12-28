/**
 * Plans' files as the native side last read them (src-tauri/src/plan_watch.rs).
 * An open plan's changes come as events; reading one asks for what changed since
 * the last answer. Both carry the number of the change they're from, so it
 * doesn't matter in which order they arrive.
 */

import { useSyncExternalStore } from "react";
import type { PlanFiles } from "./native";

interface Known {
  /** The last answer's number, to ask for what changed since. Not an event's: one before it may have been lost. */
  answered: number | null;
  /** Ask for everything next: what's here may differ from the disk without the native side knowing. */
  askAll: boolean;
  files: Map<string, { text: string | null; seq: number }>;
}

const plans = new Map<string, Known>();
const listeners = new Set<() => void>();

const known = (id: string): Known => {
  let k = plans.get(id);
  if (!k) plans.set(id, (k = { answered: null, askAll: false, files: new Map() }));
  return k;
};

/** The plan's journal: here only once it's asked for (planWatch.ts), as it's long. */
export const JOURNAL = "log.jsonl";

/** What to ask for changes since; null for everything. */
export const askSince = (id: string) => {
  const k = plans.get(id);
  return k && !k.askAll ? k.answered : null;
};

/** A file's text; null when it isn't there. */
export const planText = (id: string, file: string): string | null => plans.get(id)?.files.get(file)?.text ?? null;

/** How long what a save replaced may still arrive. */
const ECHO_MS = 2000;

/** Per file the app saved without waiting: what it said before, which reads from before the save may still bring. */
const replaced = new Map<string, { texts: Set<string | null>; at: number }>();

function isReplaced(key: string, text: string | null) {
  const old = replaced.get(key);
  if (!old) return false;
  if (Date.now() - old.at < ECHO_MS && old.texts.has(text)) return true;
  replaced.delete(key);
  return false;
}

/** The app is saving a file: from now on it says this, whatever reads from before bring. */
export function savingPlanText(id: string, file: string, text: string) {
  const key = `${id}/${file}`;
  const entry = known(id).files.get(file);
  const texts = replaced.get(key)?.texts ?? new Set();
  texts.add(entry?.text ?? null);
  texts.delete(text);
  replaced.set(key, { texts, at: Date.now() });
  known(id).files.set(file, { text, seq: entry?.seq ?? 0 });
  listeners.forEach((l) => l());
}

/** That save failed: the file says what it says on disk, which the next read brings. */
export function planSaveFailed(id: string, file: string) {
  replaced.delete(`${id}/${file}`);
  known(id).askAll = true;
}

/** Take in an event or an answer. False while the plan has had no answer yet, and so isn't all there. */
export function takePlanFiles(got: PlanFiles, isAnswer: boolean): boolean {
  const k = known(got.id);
  let ignored = false;
  const take = (file: string, text: string | null) => {
    if ((k.files.get(file)?.seq ?? 0) > got.seq) return;
    if (isReplaced(`${got.id}/${file}`, text)) return void (ignored = true);
    k.files.set(file, { text, seq: got.seq });
  };
  if (got.full) {
    for (const [file, { seq }] of k.files) {
      if (file in got.files) continue;
      // Not gone, or it would say so: it wasn't asked for.
      if (file !== JOURNAL) take(file, null);
      else if (seq <= got.seq) k.files.delete(file);
    }
  }
  for (const [file, text] of Object.entries(got.files)) take(file, text);
  if (isAnswer) {
    k.answered = Math.max(k.answered ?? 0, got.seq);
    // What was ignored may have been put back on purpose, and wouldn't be told again.
    if (ignored) k.askAll = true;
    else if (got.full) k.askAll = false;
  }
  listeners.forEach((l) => l());
  return k.answered !== null;
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

/** One of a plan's files, as it changes: null until the plan is read, "" when it isn't there. */
export const usePlanFile = (id: string, file: string): string | null =>
  useSyncExternalStore(subscribe, () =>
    (plans.get(id)?.answered ?? null) === null ? null : (planText(id, file) ?? ""),
  );

/** A plan's journal, as it changes: null until it has come, "" when there's none. Followed with `useStoryWatch`. */
export const usePlanJournal = (id: string): string | null =>
  useSyncExternalStore(subscribe, () => (plans.get(id)?.files.has(JOURNAL) ? (planText(id, JOURNAL) ?? "") : null));
