import { describe, expect, it } from "vitest";
import { union } from "./edgeArrows";
import { otherPlans } from "./otherPlans";
import { type LoadedStory, parseGraph, type SessionState } from "./stories";
import type { Tab } from "./store";

const NOW = Date.now();

/** A plan with a subtask per Claude, by state and how many minutes ago; `planner` is the plan's own. */
function plan(claudes: Record<string, [SessionState, number]>): LoadedStory {
  const ids = Object.keys(claudes).filter((id) => id !== "planner");
  const nodes = ids.map((id) => ({ id, title: id.toUpperCase(), status: "todo", prs: [] }));
  const graph = parseGraph(JSON.stringify({ version: 1, edges: [], nodes }));
  if (!graph.ok) throw new Error(graph.error);
  const at = new Date(NOW).toISOString();
  return {
    graph: graph.value,
    sessions: Object.keys(claudes).map((id) => ({
      id: `${id}-1`,
      startedAt: at,
      lastOpenedAt: at,
      ...(id === "planner" ? { kind: "fresh" } : { kind: "task", node: id }),
    })),
    statuses: Object.fromEntries(
      Object.entries(claudes).map(([id, [state, ago]]) => [`${id}-1`, { state, at: NOW - ago * 60_000 }]),
    ),
  } as LoadedStory;
}
const tabs = (...ids: string[]): Tab[] =>
  ids.map((id) => (id === "web" ? { kind: "browser", id, url: "https://example.com" } : { kind: "story", id }));
const waits = plan({ a: ["waiting", 1] });

describe("other plans' chips", () => {
  const files = { p1: waits, p2: waits, p3: waits, p4: waits };
  const sides = (order: Tab[], front: string, of: Parameters<typeof otherPlans>[2] = files) => {
    const { left, right } = otherPlans(order, front, of, {}, NOW);
    return [left.map((p) => p.story), right.map((p) => p.story)];
  };

  it("are on the side of their tab, in tab order, without the plan in front", () => {
    const order = tabs("p3", "web", "p1", "p2", "p4");
    expect(sides(order, "p1")).toEqual([["p3"], ["p2", "p4"]]);
    expect(sides(order, "p4")).toEqual([["p3", "p1", "p2"], []]);
    // A tab dragged past it changes sides.
    expect(sides(tabs("p1", "p3", "p2", "p4"), "p1")).toEqual([[], ["p3", "p2", "p4"]]);
  });

  it("are only for open plans that are read and have a Claude needing me", () => {
    const some = { p1: waits, p2: plan({ a: ["working", 1] }), closed: waits };
    expect(sides(tabs("p2", "p1", "unread"), "p1", some)).toEqual([[], []]);
    expect(sides(tabs("p1", "p2"), "gone", files)).toEqual([[], []]);
  });

  it("count the most pressing kind, and list every one, the first being where a click goes", () => {
    const mixed = plan({
      replied: ["done", 90],
      stopped: ["error", 60],
      late: ["waiting", 2],
      planner: ["waiting", 5],
    });
    const chip = (p: LoadedStory) =>
      otherPlans(tabs("p", "me"), "me", { p }, { p: { title: "Invoices" } }, NOW).left[0];
    expect(chip(mixed)).toMatchObject({ title: "Invoices", kind: "waiting", says: "2 need you" });
    expect(chip(mixed).cards.map((c) => c.title)).toEqual(["Planner", "LATE", "STOPPED", "REPLIED"]);
    expect(chip(plan({ r: ["done", 1], e: ["error", 1] }))).toMatchObject({ kind: "error", says: "1 stopped" });
    expect(chip(plan({ r: ["done", 1], s: ["done", 1] }))).toMatchObject({ kind: "reply", says: "2 replies" });
  });

  it("are named as their tabs are", () => {
    const titles = { p2: { ticket: "ABC-1" }, p3: { title: "Three", ticket: "ABC-2" } };
    const { right } = otherPlans(tabs("p1", "p2", "p3", "p4"), "p1", files, titles, NOW);
    expect(right.map((p) => p.title)).toEqual(["ABC-1", "Three", "New plan"]);
  });
});

it("the pin and the chips under it are one box to step around", () => {
  expect(union([])).toEqual([]);
  expect(
    union([
      { l: 12, t: 12, r: 120, b: 46 },
      { l: 13, t: 58, r: 200, b: 82 },
    ]),
  ).toEqual([{ l: 12, t: 12, r: 200, b: 82 }]);
});
