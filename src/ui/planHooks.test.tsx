import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

/** What the effects and subscriptions left to undo, and whom a store tells. */
let cleanups: (() => void)[] = [];
let subscribed: ((fn: () => void) => () => void)[] = [];
// Server rendering runs no effects and subscribes to nothing: here they run at once.
vi.mock("react", async (original) => ({
  ...(await original<object>()),
  useEffect: (fn: () => void | (() => void)) => {
    const off = fn();
    if (off) cleanups.push(off);
  },
  useSyncExternalStore: (subscribe: (fn: () => void) => () => void, get: () => unknown) => {
    subscribed.push(subscribe);
    return get();
  },
}));
const follow = vi.hoisted(() => ({ on: [] as string[], off: [] as string[], journals: [] as string[] }));
vi.mock("../lib/planWatch", () => ({
  watchPlan: (id: string, withJournal = false) => {
    follow.on.push(id);
    if (withJournal) follow.journals.push(id);
    return () => void follow.off.push(id);
  },
}));

import { takePlanFiles, usePlanFile, usePlanJournal } from "../lib/planFiles";
import { useOpenPlansWatch, useStoryWatch } from "./storyHooks";

beforeEach(() => {
  cleanups = [];
  subscribed = [];
  follow.on = [];
  follow.off = [];
  follow.journals = [];
});

function run<T>(hook: () => T): T {
  let got: T;
  const Probe = () => ((got = hook()), null);
  renderToStaticMarkup(<Probe />);
  return got!;
}

it("a plan shown is followed until it isn't", () => {
  run(() => useStoryWatch("a"));
  expect(follow).toEqual({ on: ["a"], off: [], journals: [] });
  cleanups.forEach((off) => off());
  expect(follow.off).toEqual(["a"]);
  run(() => useStoryWatch("b", true));
  expect(follow.journals).toEqual(["b"]);
});

it("so is each plan open in a tab, and none when none is", () => {
  run(() => useOpenPlansWatch([]));
  expect(follow.on).toEqual([]);
  run(() => useOpenPlansWatch(["a", "b"]));
  expect(follow).toEqual({ on: ["a", "b"], off: [], journals: [] });
  cleanups.forEach((off) => off());
  expect(follow.off).toEqual(["a", "b"]);
});

it("a plan's file is null until the plan is read, then its text or nothing, and says when it changes", () => {
  const spec = () => run(() => usePlanFile("p", "subtasks/a/spec.md"));
  expect(spec()).toBeNull();
  const told = vi.fn();
  const off = subscribed[0](told);
  // An event before the first answer: not all there yet.
  takePlanFiles({ id: "p", seq: 2, full: false, files: { "subtasks/a/spec.md": "the spec" } }, false);
  expect(spec()).toBeNull();
  takePlanFiles({ id: "p", seq: 1, full: true, files: {} }, true);
  expect(spec()).toBe("the spec");
  takePlanFiles({ id: "p", seq: 3, full: false, files: { "subtasks/a/spec.md": null } }, false);
  expect(spec()).toBe("");
  expect(told).toHaveBeenCalledTimes(3);
  off();
  takePlanFiles({ id: "p", seq: 4, full: false, files: {} }, false);
  expect(told).toHaveBeenCalledTimes(3);
});

it("a plan's journal is null until it comes, or word that there's none, and again when an answer is without it", () => {
  const journal = () => run(() => usePlanJournal("j"));
  const take = (seq: number, full: boolean, files: Record<string, string | null>) =>
    takePlanFiles({ id: "j", seq, full, files }, true);
  take(1, true, { "memory.md": "m" });
  expect(journal()).toBeNull();
  take(2, false, { "log.jsonl": null });
  expect(journal()).toBe("");
  take(4, false, { "log.jsonl": "{}" });
  expect(journal()).toBe("{}");
  // From before it came.
  take(3, true, { "memory.md": "m" });
  expect(journal()).toBe("{}");
  take(5, true, { "memory.md": "m" });
  expect(journal()).toBeNull();
});
