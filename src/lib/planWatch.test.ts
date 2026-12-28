import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PlanFiles } from "./native";

/** The native side: what it was asked, and what it answers. */
let asked: { watch: string[][]; journals: string[][]; read: [string, number | null][] };
/** Both kinds of question, in the order asked. */
let order: string[];
/** What the native side makes of the plans to watch, and of a save. */
let watching: () => Promise<void>;
let writing: () => Promise<void>;
let stuck: string[];
let answer: (id: string, since: number | null) => Promise<PlanFiles>;
let tell: (changed: PlanFiles) => void = () => {};
const contexts = vi.fn(async () => ({}));
vi.mock("./native", async (original) => ({
  ...(await original<typeof import("./native")>()),
  plansWatch: (ids: string[], journals: string[]) => (
    asked.watch.push(ids),
    asked.journals.push(journals),
    order.push("watch"),
    watching()
  ),
  planRead: (id: string, since: number | null) => (asked.read.push([id, since]), order.push("read"), answer(id, since)),
  onPlanFiles: async (fn: typeof tell) => ((tell = fn), () => {}),
  claudeContext: contexts,
  storeWrite: () => writing(),
  storeAppend: async (_: string, line: string) => void stuck.push(line),
}));
vi.stubGlobal("document", { hasFocus: () => true });
const { listenForPlanFiles, SAFETY_READ_MS, watchPlan } = await import("./planWatch");
const { planText } = await import("./planFiles");
const { READ_MS, refreshStory, saveLayout } = await import("./stories");
const { getState, setRuntime } = await import("./store");

const graph = (title: string) =>
  JSON.stringify({ version: 1, edges: [], nodes: [{ id: "a", title, status: "todo", prs: [] }] });
const sessions = () =>
  JSON.stringify([{ id: "s1", kind: "task", node: "a", startedAt: "", lastOpenedAt: new Date().toISOString() }]);
const secs = () => Math.floor(Date.now() / 1000);

let n = 0;
let id: string;
let stops: (() => void)[] = [];
const open = async (plan = id, withJournal = false) => {
  const stop = watchPlan(plan, withJournal);
  stops.push(stop);
  await vi.advanceTimersByTimeAsync(0);
  return stop;
};
const changed = (seq: number, files: PlanFiles["files"]) => tell({ id, seq, full: false, files });
const loaded = () => getState().r.storyFiles[id];

beforeEach(async () => {
  vi.useFakeTimers();
  id = `plan${n++}`;
  asked = { watch: [], journals: [], read: [] };
  order = [];
  stuck = [];
  watching = writing = async () => {};
  answer = async (of, since) => ({
    id: of,
    seq: 10,
    full: since === null,
    files: (since === null
      ? { "graph.json": graph("one"), "sessions.json": sessions(), "status/s1": "" }
      : {}) as PlanFiles["files"],
  });
  setRuntime((r) => ({ ...r, toasts: [] }));
  await listenForPlanFiles();
});
afterEach(async () => {
  stops.forEach((s) => s());
  stops = [];
  await Promise.resolve();
  vi.useRealTimers();
});

it("reads a plan once when it opens, and then only every so often, for what changed", async () => {
  await open();
  await open();
  expect(asked).toEqual({ watch: [[id]], journals: [[]], read: [[id, null]] });
  await vi.advanceTimersByTimeAsync(SAFETY_READ_MS - 1);
  expect(asked.read).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(asked.read).toEqual([
    [id, null],
    [id, 10],
  ]);
});

it("watches a plan until the last thing showing it goes", async () => {
  const [tab, page] = [await open(), await open()];
  const other = await open("other");
  tab();
  tab();
  await Promise.resolve();
  expect(asked.watch).toEqual([[id], [id, "other"]]);
  // Let go of and taken again at once, as React does: nothing changes.
  page();
  const again = await open();
  expect(asked.watch).toHaveLength(2);
  again();
  await Promise.resolve();
  other();
  await Promise.resolve();
  expect(asked.watch.slice(2)).toEqual([["other"], []]);
  const reads = asked.read.length;
  await vi.advanceTimersByTimeAsync(3 * SAFETY_READ_MS);
  expect(asked.read).toHaveLength(reads);
});

it("asks for a plan's journal while a page showing it is open, and reads it when the first one opens", async () => {
  await open();
  const page = await open(id, true);
  expect(order).toEqual(["watch", "read", "watch", "read"]);
  expect(asked.watch).toEqual([[id], [id]]);
  expect(asked.journals).toEqual([[], [id]]);
  // What changed since, which the journal is then part of.
  expect(asked.read[1]).toEqual([id, 10]);
  const second = await open(id, true);
  page();
  await vi.advanceTimersByTimeAsync(0);
  // One page swapped for another, as React does it.
  second();
  const third = await open(id, true);
  expect(asked.journals).toHaveLength(2);
  // Another plan's page instead.
  third();
  const other = await open("other3", true);
  expect(asked.watch[2]).toEqual([id, "other3"]);
  expect(asked.journals[2]).toEqual(["other3"]);
  // Closing it only tells: there's nothing to read.
  const reads = asked.read.length;
  other();
  await vi.advanceTimersByTimeAsync(0);
  expect(asked.watch[3]).toEqual([id]);
  expect(asked.journals[3]).toEqual([]);
  expect(asked.read).toHaveLength(reads);
  await open(id, true);
  expect(asked.journals[4]).toEqual([id]);
  expect(asked.read).toHaveLength(reads + 1);
  await vi.advanceTimersByTimeAsync(SAFETY_READ_MS);
  expect(asked.journals[5]).toEqual([id]);
});

it("shows changes as they come, and says when a Claude replied", async () => {
  await open();
  const before = loaded();
  changed(11, { "subtasks/a/spec.md": "the spec", "log.jsonl": "{}" });
  // Not in what the graph shows, so it isn't drawn again.
  expect(loaded()).toBe(before);
  expect(planText(id, "subtasks/a/spec.md")).toBe("the spec");
  contexts.mockClear();
  changed(12, { "status/s1": `done ${secs()}` });
  expect(loaded().statuses.s1.state).toBe("done");
  expect(loaded().graph).toBe(before.graph);
  expect(contexts).toHaveBeenCalledWith(["s1"]);
  expect(getState().r.toasts.map((t) => t.text)).toEqual(["A plan · one: claude replied."]);
  changed(13, { "graph.json": graph("two"), "status/s1": null });
  expect(loaded().graph.nodes[0].title).toBe("two");
  expect(loaded().statuses).toEqual({});
});

it("puts events and answers in the order things happened", async () => {
  let reply = (_: PlanFiles) => {};
  answer = () => new Promise((ok) => (reply = ok));
  await open();
  changed(12, { "graph.json": graph("newest") });
  // Not all there yet.
  expect(loaded()).toBeUndefined();
  reply({ id, seq: 11, full: true, files: { "graph.json": graph("older"), "memory.md": "m" } });
  await vi.advanceTimersByTimeAsync(0);
  expect(loaded()).toMatchObject({ memory: "m", graph: { nodes: [{ title: "newest" }] } });
  changed(10, { "memory.md": "late" });
  expect(loaded().memory).toBe("m");
});

it("a full answer drops files that are gone", async () => {
  await open();
  changed(11, { "memory.md": "m" });
  answer = async () => ({ id, seq: 20, full: true, files: { "graph.json": graph("one") } });
  await vi.advanceTimersByTimeAsync(SAFETY_READ_MS);
  expect(loaded()).toMatchObject({ memory: "", sessions: [] });
});

it("a card dragged twice doesn't jump back when word of the first save comes", async () => {
  await open();
  const at = (x: number) => ({ positions: { a: { x, y: 0 } }, directions: {}, placed: {} });
  const text = (x: number) => `${JSON.stringify(at(x), null, 2)}\n`;
  await saveLayout(id, at(1));
  await saveLayout(id, at(2));
  changed(11, { "layout.json": text(1) });
  expect(loaded().layout.positions.a.x).toBe(2);
  changed(12, { "layout.json": text(2) });
  // From then on, what others write counts, whatever it says.
  changed(13, { "layout.json": text(3) });
  changed(14, { "layout.json": text(1) });
  expect(loaded().layout.positions.a.x).toBe(1);
});

const full = (seq: number, files: Record<string, string>): PlanFiles => ({ id, seq, full: true, files });
/** Answers that wait to be given. */
function hold() {
  const replies: ((got: PlanFiles) => void)[] = [];
  answer = () => new Promise((ok) => replies.push(ok));
  return async (i: number, got: PlanFiles) => {
    replies[i](got);
    await vi.advanceTimersByTimeAsync(0);
  };
}
const card = (x: number) => ({ positions: { a: { x, y: 0 } }, directions: {}, placed: {} });
const cardText = (x: number) => `${JSON.stringify(card(x), null, 2)}\n`;
const cardAt = () => loaded().layout.positions.a?.x;

it("reads a plan again when it opens during an earlier read, which may be from before the watch", async () => {
  const reply = hold();
  void refreshStory(id);
  await open();
  expect(asked.read).toHaveLength(1);
  await reply(0, full(5, { "graph.json": graph("old") }));
  expect(asked.read).toEqual([
    [id, null],
    [id, 5],
  ]);
  await reply(1, full(9, { "graph.json": graph("new") }));
  expect(loaded().graph.nodes[0].title).toBe("new");
});

it("watches first, then reads, and swaps one plan for another in one go", async () => {
  const stop = await open();
  expect(order).toEqual(["watch", "read"]);
  stop();
  await open("swapped");
  expect(asked.watch).toEqual([[id], ["swapped"]]);
  expect(asked.read.map(([of]) => of)).toEqual([id, "swapped"]);
  // Opening one more reads only that one.
  await open("third");
  expect(asked.read.map(([of]) => of)).toEqual([id, "swapped", "third"]);
});

it("reads open plans again once it's listening, as what came before wasn't heard", async () => {
  await open();
  await listenForPlanFiles();
  expect(asked.read).toEqual([
    [id, null],
    [id, 10],
  ]);
});

it("says which plans to watch again with each safety read, in case that failed", async () => {
  watching = () => Promise.reject(new Error("no"));
  await open();
  expect(loaded().graph.nodes[0].title).toBe("one");
  await vi.advanceTimersByTimeAsync(SAFETY_READ_MS);
  expect(asked.watch).toEqual([[id], [id]]);
});

it("keeps one safety read going, whatever opens and closes", async () => {
  expect(SAFETY_READ_MS).toBe(30_000);
  await open();
  await vi.advanceTimersByTimeAsync(SAFETY_READ_MS - 1000);
  const other = await open("other2");
  other();
  asked.read = [];
  await vi.advanceTimersByTimeAsync(1000);
  expect(asked.read).toEqual([[id, 10]]);
  stops.forEach((s) => s());
  await vi.advanceTimersByTimeAsync(0);
  await open();
  asked.read = [];
  await vi.advanceTimersByTimeAsync(2 * SAFETY_READ_MS);
  expect(asked.read).toHaveLength(2);
});

it("a read with no answer is made once more, not for ever", async () => {
  hold();
  await open();
  await vi.advanceTimersByTimeAsync(READ_MS);
  expect(asked.read).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(3 * READ_MS);
  expect(asked.read).toHaveLength(2);
  expect(stuck).toHaveLength(2);
});

it("a read that fails is made once more, and keeps the plan", async () => {
  const works = answer;
  let fails = 1;
  answer = (of, since) => (fails-- > 0 ? Promise.reject(new Error("no")) : works(of, since));
  await open();
  expect(asked.read).toHaveLength(2);
  expect(loaded().graph.nodes[0].title).toBe("one");
  await vi.advanceTimersByTimeAsync(READ_MS * 2);
  expect(stuck).toEqual([]);
  // For good: said once.
  fails = Infinity;
  asked.read = [];
  await vi.advanceTimersByTimeAsync(3 * SAFETY_READ_MS);
  expect(asked.read).toHaveLength(6);
  expect(loaded().graph.nodes[0].title).toBe("one");
  expect(stuck).toHaveLength(1);
  expect(stuck[0]).toContain(`plan ${id}: not read: Error: no`);
});

it("says nothing of what happened before the plan was read", async () => {
  answer = async () =>
    full(10, { "graph.json": graph("one"), "sessions.json": sessions(), "status/s1": `done ${secs()}` });
  await open();
  expect(loaded().statuses.s1.state).toBe("done");
  expect(getState().r.toasts).toEqual([]);
});

it("a graph.json that doesn't read keeps the graph, and says why", async () => {
  await open();
  const before = loaded().graph;
  changed(11, { "graph.json": "{" });
  expect(loaded().graph).toBe(before);
  expect(loaded().graphError).toBeTruthy();
  changed(12, { "graph.json": graph("fixed") });
  expect(loaded()).toMatchObject({ graphError: null, graph: { nodes: [{ title: "fixed" }] } });
});

it("a file told of during the first read stays, though the answer hasn't got it", async () => {
  const reply = hold();
  await open();
  changed(12, { "memory.md": "just made" });
  await reply(0, full(11, { "graph.json": graph("one") }));
  expect(loaded().memory).toBe("just made");
});

it("a save that fails goes back to what's on disk", async () => {
  await open();
  changed(11, { "layout.json": cardText(1) });
  writing = () => Promise.reject(new Error("disk full"));
  // As the disk has it still.
  answer = async (_, since) => full(12, since === null ? { "layout.json": cardText(1) } : {});
  asked.read = [];
  await expect(saveLayout(id, card(2))).rejects.toThrow("disk full");
  await vi.advanceTimersByTimeAsync(0);
  expect(asked.read).toEqual([[id, null]]);
  expect(planText(id, "layout.json")).toBe(cardText(1));
  expect(cardAt()).toBe(1);
  // From then on, only what changed again.
  await vi.advanceTimersByTimeAsync(SAFETY_READ_MS);
  expect(asked.read[1]).toEqual([id, 12]);
});

it("a save that fails during a read for what changed is followed by one for everything", async () => {
  await open();
  const reply = hold();
  void refreshStory(id);
  writing = () => Promise.reject(new Error("disk full"));
  await expect(saveLayout(id, card(2))).rejects.toThrow();
  await reply(0, { id, seq: 11, full: false, files: {} });
  expect(asked.read.slice(1)).toEqual([
    [id, 10],
    [id, null],
  ]);
});

it("an old layout that comes while the save is under way, or after three quick ones, changes nothing", async () => {
  await open();
  changed(11, { "layout.json": cardText(0) });
  let written = () => {};
  writing = () => new Promise((ok) => (written = ok));
  const saving = saveLayout(id, card(1));
  changed(12, { "layout.json": cardText(0), "memory.md": "m" });
  written();
  await saving;
  expect(loaded().memory).toBe("m");
  expect(cardAt()).toBe(1);
  writing = async () => {};
  await saveLayout(id, card(2));
  await saveLayout(id, card(3));
  await vi.advanceTimersByTimeAsync(1000);
  changed(13, { "layout.json": cardText(1) });
  expect(cardAt()).toBe(3);
});

it("an old layout put back on purpose shows: after 2 s at once, before then with the next read", async () => {
  await open();
  changed(11, { "layout.json": cardText(1) });
  await saveLayout(id, card(2));
  await vi.advanceTimersByTimeAsync(1999);
  answer = async (_, since) => ({ id, seq: 12, full: since === null, files: { "layout.json": cardText(1) } });
  await refreshStory(id);
  expect(cardAt()).toBe(2);
  asked.read = [];
  await vi.advanceTimersByTimeAsync(SAFETY_READ_MS);
  // Everything, as the native side thinks it was taken in.
  expect(asked.read).toEqual([[id, null]]);
  expect(cardAt()).toBe(1);
  await saveLayout(id, card(2));
  await vi.advanceTimersByTimeAsync(2000);
  changed(13, { "layout.json": cardText(1) });
  expect(cardAt()).toBe(1);
});
