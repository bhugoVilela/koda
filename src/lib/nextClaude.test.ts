import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./native", async (original) => ({
  ...(await original<typeof import("./native")>()),
  menuSet: vi.fn(),
  storeWrite: async () => undefined,
  ptyRunning: async () => [],
}));
vi.stubGlobal("window", { setTimeout: () => 0, clearTimeout: () => undefined });

import { planArrows } from "./edgeArrows";
import { needing, needingEach, nextNeeding, NOT_BEEN, type Needing } from "./nextClaude";
import { runAsked } from "./runActions";
import { getState, setPersisted, setRuntime } from "./store";
import { changedDrawer, type LoadedStory, parseGraph, PLANNER, type SessionState } from "./stories";
import { goToNeeding, goToNextNeeding, jumped, jumpTo, landed, showSubtask } from "./views";

const PLAN_ENTRY = { createdAt: "", openedAt: "", open: true };

const NOW = Date.now();
type Claude = [state: SessionState, minutesAgo: number, seen?: true];

/** A plan with a subtask for each Claude; `groups` are series of them. */
function plan(claudes: Record<string, Claude | null>, groups: Record<string, string[]> = {}): LoadedStory {
  const graph = parseGraph(
    JSON.stringify({
      version: 1,
      edges: [],
      nodes: Object.keys(claudes).map((id) => ({ id, title: id.toUpperCase(), status: "todo", prs: [] })),
      groups: Object.entries(groups).map(([id, nodes]) => ({ id, title: id, nodes })),
    }),
  );
  if (!graph.ok) throw new Error(graph.error);
  const live = Object.entries(claudes).flatMap(([id, c]) =>
    c ? [{ id, state: c[0], at: NOW - c[1] * 60_000, seen: c[2] }] : [],
  );
  const at = new Date(NOW).toISOString();
  return {
    story: {},
    memory: "",
    contexts: {},
    graphError: null,
    layout: { positions: {} },
    graph: graph.value,
    sessions: live.map((c) => ({
      id: `${c.id}-1`,
      kind: "task",
      node: c.id,
      startedAt: at,
      lastOpenedAt: at,
      ...(c.seen ? { seenAt: NOW } : {}),
    })),
    statuses: Object.fromEntries(live.map((c) => [`${c.id}-1`, { state: c.state, at: c.at }])),
  } as LoadedStory;
}
const ids = (cards: Needing[]) => cards.map((c) => c.id);

describe("the cards with something for me", () => {
  const mixed = plan({
    newReply: ["done", 1],
    oldReply: ["done", 50],
    error: ["error", 5],
    newWait: ["waiting", 2],
    oldWait: ["waiting", 30],
    working: ["working", 1],
    seen: ["done", 3, true],
    none: null,
  });

  it("are waiting first, then stopped, then replied, the oldest of each first", () => {
    expect(ids(needing("p", mixed, NOW))).toEqual(["oldWait", "newWait", "error", "oldReply", "newReply"]);
  });

  it("are exactly those with an edge arrow, a series as one card", () => {
    const series = plan({ a: ["done", 9], b: ["waiting", 1], c: ["waiting", 5], d: ["error", 20] }, { s: ["a", "b"] });
    for (const p of [mixed, series]) {
      const arrows = planArrows(p, NOW);
      const cards = needing("p", p, NOW);
      expect(ids(cards).sort()).toEqual(arrows.map((a) => a.id).sort());
      for (const a of arrows) expect(cards).toContainEqual(expect.objectContaining(a));
    }
    // By how long its waiting Claude has waited, not the reply in it.
    expect(needing("p", series, NOW).map((c) => [c.id, c.claudes])).toEqual([
      ["c", ["c"]],
      ["group:s", ["b"]],
      ["d", ["d"]],
    ]);
  });
});

describe("the subtasks it goes through", () => {
  it("are each of a series, in its order, where its card would be", () => {
    const p = plan(
      { late: ["waiting", 1], c: ["waiting", 9], a: ["waiting", 2], b: ["working", 1], mid: ["waiting", 5] },
      { s: ["a", "b", "c"] },
    );
    expect(ids(needing("p", p, NOW))).toEqual(["group:s", "mid", "late"]);
    expect(ids(needingEach("p", p, NOW))).toEqual(["a", "c", "mid", "late"]);
    // Its arrow, or its plan's chip, goes to the same one first.
    expect(needing("p", p, NOW)[0].claudes).toEqual(["a", "c"]);
  });

  it("are the most pressing first, in a series too, and a reply there isn't left out", () => {
    const p = plan({ a: ["done", 90], b: ["waiting", 1], x: ["waiting", 5], y: ["error", 1] }, { s: ["a", "b"] });
    expect(ids(needingEach("p", p, NOW))).toEqual(["x", "b", "y", "a"]);
  });

  it("don't mix two series whose Claudes have needed me equally long", () => {
    const p = plan(
      { a: ["done", 5], b: ["done", 5], c: ["done", 5], d: ["done", 5] },
      { s: ["a", "c"], t: ["b", "d"] },
    );
    expect(ids(needingEach("p", p, NOW))).toEqual(["a", "c", "b", "d"]);
  });
});

/** The same plan with conversations of its own. */
function withPlanner(p: LoadedStory, planners: Record<string, Claude>): LoadedStory {
  const at = new Date(NOW).toISOString();
  const all = Object.entries(planners);
  return {
    ...p,
    sessions: [...p.sessions, ...all.map(([id]) => ({ id, kind: "fresh" as const, startedAt: at, lastOpenedAt: at }))],
    statuses: {
      ...p.statuses,
      ...Object.fromEntries(all.map(([id, c]) => [id, { state: c[0], at: NOW - c[1] * 60_000 }])),
    },
  };
}

describe("the Planner", () => {
  it("has an arrow and is gone through like the other cards, by how long it has needed me", () => {
    const p = withPlanner(plan({ a: ["waiting", 9], b: ["waiting", 1], c: ["done", 5] }), { boss: ["waiting", 4] });
    expect(planArrows(p, NOW)).toContainEqual({
      id: PLANNER,
      title: "Planner",
      kind: "waiting",
      why: "Its Claude needs you",
      claudes: [PLANNER],
    });
    expect(ids(needing("p", p, NOW))).toEqual(["a", PLANNER, "b", "c"]);
    expect(planArrows(withPlanner(plan({}), { boss: ["working", 1] }), NOW)).toEqual([]);
  });
});

describe("the next one", () => {
  const walk = (cards: Needing[], times: number, here: Parameters<typeof nextNeeding>[2] = null) => {
    let been = NOT_BEEN;
    return Array.from({ length: times }, () => {
      const next = nextNeeding(cards, been, here)!;
      been = next.been;
      return next.card.id;
    });
  };
  const three = needing("p", plan({ a: ["waiting", 3], b: ["waiting", 2], c: ["done", 1] }), NOW);

  it("goes on through them, and round at the end", () => {
    expect(walk(three, 7)).toEqual(["a", "b", "c", "a", "b", "c", "a"]);
    expect(walk(three.slice(0, 1), 2)).toEqual(["a", "a"]);
    expect(nextNeeding([], NOT_BEEN, null)).toBeNull();
  });

  it("isn't the one whose Claude I have open, unless it's the only one", () => {
    const here = { story: "p", node: "a" };
    expect(nextNeeding(three, NOT_BEEN, here)!.card.id).toBe("b");
    expect(nextNeeding(three.slice(0, 1), NOT_BEEN, here)!.card.id).toBe("a");
    expect(nextNeeding(three, NOT_BEEN, { story: "other", node: "a" })!.card.id).toBe("a");
  });

  it("is one I've been to that needs me again, or a new one more pressing", () => {
    const { been } = nextNeeding(three, NOT_BEEN, null)!;
    const later = needing("p", plan({ a: ["waiting", 0], b: ["waiting", 2], c: ["done", 1], d: ["waiting", 9] }), NOW);
    expect(ids(later)).toEqual(["d", "b", "a", "c"]);
    const seen: string[] = [];
    let now = been;
    for (let i = 0; i < 4; i++) {
      const next = nextNeeding(later, now, null)!;
      now = next.been;
      seen.push(next.card.id);
    }
    expect(seen).toEqual(["d", "b", "a", "c"]);
  });
});

describe("the actions", () => {
  const cli = { from: "cli" } as const;
  const drawer = (story: string, node: string | null, hidden = false) =>
    setRuntime((r) => ({
      ...r,
      planDrawer: {
        ...r.planDrawer,
        [story]: changedDrawer(undefined, {
          hidden,
          launch: node ? { session: `${node}-1`, prompt: null, addDirs: [], cwd: null } : null,
        }),
      },
    }));
  const open = (plans: Record<string, LoadedStory>, activeTab: string) =>
    setRuntime((r) => ({
      ...r,
      tabs: Object.keys(plans).map((id) => ({ kind: "story", id })),
      storyFiles: plans,
      planDrawer: {},
      graphFocus: null,
      crossing: null,
      graphAsked: null,
      graphSelected: null,
      panel: { open: false, stack: [] },
      activeTab,
    }));
  beforeEach(() => setPersisted((p) => ({ ...p, settings: { ...p.settings, plansTab: true } })));

  describe("Next Claude Needing You", () => {
    const go = () => {
      const card = goToNextNeeding()!;
      const { activeTab, graphFocus } = getState().r;
      expect(activeTab).toBe(`story:${card.story}`);
      expect(graphFocus).toEqual({ story: card.story, node: card.claudes[0] });
      return `${card.story} ${card.id}`;
    };

    it("goes through the plan in front, then every other open one in tab order, switching tabs", () => {
      const one = {
        p1: plan({ x: ["waiting", 60] }),
        p2: plan({ a: ["done", 1], b: ["done", 9] }),
        p3: plan({ y: ["waiting", 1] }),
      };
      open(one, "story:p2");
      for (const id of Object.keys(one)) drawer(id, null, true);
      expect(Array.from({ length: 5 }, go)).toEqual(["p2 b", "p2 a", "p1 x", "p3 y", "p1 x"]);
      // A closed drawer stays closed.
      expect(Object.values(getState().r.planDrawer).map((d) => d.hidden)).toEqual([true, true, true]);
    });

    it("steps through a series one at a time, with single cards and other plans", () => {
      const p1 = plan({ x: ["waiting", 9], b: ["waiting", 1], a: ["waiting", 3] }, { s: ["a", "b"] });
      open({ p1, p2: plan({ c: ["done", 1], d: ["done", 2] }, { t: ["c", "d"] }) }, "story:p1");
      for (const id of ["p1", "p2"]) drawer(id, null, true);
      expect(Array.from({ length: 6 }, go)).toEqual(["p1 x", "p1 a", "p1 b", "p2 c", "p2 d", "p2 c"]);
    });

    it("goes on in the series from the one whose Claude is open", () => {
      open({ p: plan({ a: ["waiting", 1], b: ["waiting", 2] }, { s: ["a", "b"] }) }, "story:p");
      drawer("p", "a");
      expect(go()).toBe("p b");
    });

    it("skips the Planner only while the conversation in the drawer is the one that needs me", () => {
      const planners = { talking: ["working", 1], asking: ["waiting", 5] } satisfies Record<string, Claude>;
      const p = withPlanner(plan({ z: ["waiting", 1] }), planners);
      const showing = (session: string) => {
        open({ s: p }, "story:s");
        setRuntime((r) => ({
          ...r,
          planDrawer: { s: changedDrawer(undefined, { launch: { session, prompt: null, addDirs: [], cwd: null } }) },
        }));
      };
      showing("asking");
      expect(go()).toBe("s z");
      showing("talking");
      expect(go()).toBe(`s ${PLANNER}`);
    });

    it("is also where another plan's chip goes: its tab, its card, and back with the jump keys", () => {
      open({ p1: plan({ x: ["working", 1] }), p2: plan({ a: ["done", 9], b: ["waiting", 1] }) }, "story:p1");
      setPersisted((p) => ({ ...p, stories: { p2: { openedAt: "", createdAt: "", open: true } } as never }));
      goToNeeding(needing("p2", getState().r.storyFiles.p2)[0]);
      expect(getState().r).toMatchObject({ activeTab: "story:p2", graphFocus: { story: "p2", node: "b" } });
      goToNeeding(needing("p2", getState().r.storyFiles.p2)[1]);
      expect(getState().r.graphFocus).toEqual({ story: "p2", node: "a" });
      expect(jumpTo("back")).toBe(true);
    });

    it("flies there from another tab, once the drawer has switched, but not within the plan", async () => {
      const plans = { p1: plan({ x: ["working", 1] }), p2: plan({ a: ["done", 9], b: ["waiting", 1] }) };
      open(plans, "story:p1");
      setPersisted((p) => ({ ...p, stories: { p1: PLAN_ENTRY, p2: PLAN_ENTRY } }));
      const [first, second] = needing("p2", plans.p2);
      goToNeeding(first);
      const { crossing } = getState().r;
      expect(crossing).toMatchObject({ from: "story:p1", to: "p2", drawer: expect.any(Promise) as unknown });
      goToNeeding(second);
      expect(getState().r.crossing?.turn).toBe(crossing?.turn);
      landed("p2");
      goToNeeding(first);
      expect(getState().r.crossing).toBeNull();
      // The jump keys and a toast's Show, back to the other plan and from the Board.
      jumped("p1", "x");
      jumped("p2", "a");
      expect(jumpTo("back")).toBe(true);
      expect(getState().r.crossing).toMatchObject({ from: "story:p2", to: "p1" });
      landed("p1");
      setRuntime((r) => ({ ...r, activeTab: "board" }));
      void showSubtask("p2", "b", false).catch(() => null);
      expect(getState().r.crossing).toMatchObject({ from: "board", to: "p2" });
      landed("p2");
    });

    it("moves nothing when none needs me, and says so to a Claude", async () => {
      open({ q: plan({ a: ["working", 1], b: ["done", 1, true] }) }, "board");
      expect(goToNextNeeding()).toBeNull();
      await expect(runAsked("next-claude-needing-you", [], cli)).rejects.toThrow("No Claude needs you");
      expect(getState().r).toMatchObject({ activeTab: "board", graphFocus: null });
    });
  });

  describe("Show or Hide Subtask Details", () => {
    const run = (...words: string[]) => runAsked("toggle-subtask-details", words, cli);
    const shown = () => {
      const { panel } = getState().r;
      const top = panel.open ? panel.stack.at(-1) : undefined;
      return top?.kind === "node" ? top.node : null;
    };
    const select = (...cards: string[]) => setRuntime((r) => ({ ...r, graphSelected: { story: "p", cards } }));
    beforeEach(() => open({ p: plan({ a: ["working", 1], b: ["working", 1] }) }, "story:p"));

    it("is of the card whose Claude is in the drawer, over the selected one, and closes again", async () => {
      drawer("p", "a");
      select("b");
      await run();
      expect(shown()).toBe("a");
      await run();
      expect(getState().r.panel.open).toBe(false);
    });

    it("is of the selected card with no subtask's Claude in an open drawer", async () => {
      select("b");
      await run();
      expect(shown()).toBe("b");
      await run("hide");
      drawer("p", "a", true);
      await run("show");
      await run("show");
      expect(shown()).toBe("b");
    });

    it("takes the place of another subtask's page", async () => {
      drawer("p", "a");
      await run();
      drawer("p", "b");
      await run();
      expect(shown()).toBe("b");
      await run();
      expect(shown()).toBeNull();
    });

    it("does nothing with neither, and says why to a Claude", async () => {
      await expect(run()).rejects.toThrow("No subtask's Claude is in the drawer");
      select("a", "b");
      await expect(run()).rejects.toThrow("no single card is selected");
      expect(getState().r.panel.open).toBe(false);
    });
  });

  it("Show the Planner goes to its card in the plan in front, and leaves a closed drawer closed", async () => {
    open({ p: plan({ a: null }) }, "story:p");
    drawer("p", null, true);
    await runAsked("show-planner", [], cli);
    expect(getState().r.graphFocus).toEqual({ story: "p", node: PLANNER });
    expect(getState().r.planDrawer.p.hidden).toBe(true);
    setRuntime((r) => ({ ...r, activeTab: "board" }));
    await expect(runAsked("show-planner", [], cli)).rejects.toThrow("No plan is in front.");
  });

  it("Fit the Graph and Tidy Up ask the graph in front, and need one", async () => {
    open({ p: plan({ a: null }) }, "story:p");
    await runAsked("fit-graph", [], cli);
    expect(getState().r.graphAsked).toEqual({ story: "p", what: "fit" });
    await runAsked("tidy-up", [], cli);
    expect(getState().r.graphAsked).toEqual({ story: "p", what: "tidy" });
    setRuntime((r) => ({ ...r, activeTab: "board" }));
    await expect(runAsked("fit-graph", [], cli)).rejects.toThrow("No plan is in front.");
  });
});
