/** Which plans' files are followed: those open in a tab or shown in the side panel, while they are. */

import { onPlanFiles, plansWatch } from "./native";
import { refreshStory, refreshStoryAnew, takePlanChanges } from "./stories";

/** How often open plans are read anyway, in case macOS dropped an event. */
export const SAFETY_READ_MS = 30_000;

/** How many of the things showing now follow each plan, and how many its journal. */
const users = new Map<string, number>();
const journalUsers = new Map<string, number>();
/** The plans, and the journals, the native side was last told to watch. */
let watched: string[] = [];
let journals: string[] = [];
let timer: ReturnType<typeof setInterval> | undefined;

/** Named again each time, in case the native side didn't get it: it leaves those it watches already alone. */
const tellWatched = () => void plansWatch(watched, journals).catch(() => null);

function safetyRead() {
  tellWatched();
  watched.forEach((id) => void refreshStory(id));
}

function update() {
  const [was, wasJournals] = [watched, journals];
  watched = [...users.keys()];
  journals = [...journalUsers.keys()];
  const openedIn = (now: string[], before: string[]) => now.filter((id) => !before.includes(id));
  const opened = openedIn(watched, was);
  const shown = openedIn(journals, wasJournals);
  const same = watched.length === was.length && journals.length === wasJournals.length;
  if (!opened.length && !shown.length && same) return;
  tellWatched();
  // Watched first, then read, so no change falls between: a read already under way may be from before.
  new Set([...opened, ...shown]).forEach((id) => void refreshStoryAnew(id));
  if (watched.length) timer ??= setInterval(safetyRead, SAFETY_READ_MS);
  else {
    clearInterval(timer);
    timer = undefined;
  }
}

function count(of: Map<string, number>, id: string, by: 1 | -1) {
  const n = (of.get(id) ?? 0) + by;
  if (n) of.set(id, n);
  else of.delete(id);
}

/** Follow a plan's files until the returned function is called: its journal, which is long, only `withJournal`. */
export function watchPlan(id: string, withJournal = false): () => void {
  const add = (by: 1 | -1) => {
    count(users, id, by);
    if (withJournal) count(journalUsers, id, by);
    // A moment later: when what shows changes, React lets go of every plan before it takes them again.
    queueMicrotask(update);
  };
  add(1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    add(-1);
  };
}

/** Take in changes as they come. Plans opened while this was being set up are read again. */
export async function listenForPlanFiles() {
  const off = await onPlanFiles(takePlanChanges);
  watched.forEach((id) => void refreshStoryAnew(id));
  return off;
}
