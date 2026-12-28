import { existsSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { kodaBuildInfo, pathExists, run, type KodaBuildInfo } from "./native";
import { planReadWith } from "./planReadMock";
import { addStarterPlan, declineStarterPlan, PARTS, repoOf, starterFiles, starterState } from "./starterPlan";
import { getState, setPersisted, setRuntime } from "./store";
import { parseGraph, PLANNER } from "./stories";

/** The data folder. */
const files = new Map<string, string>();

vi.mock("./native", async (original) => ({
  ...(await original<object>()),
  run: vi.fn(),
  kodaBuildInfo: vi.fn(),
  pathExists: vi.fn(),
  storeRead: vi.fn(async (path: string) => files.get(path) ?? null),
  storeWrite: vi.fn(async (path: string, text: string) => void files.set(path, text)),
  storeMigratePlan: vi.fn(async () => false),
  storeAppend: vi.fn(async () => undefined),
  planRead: (id: string, since: number | null) => planReadWith(async (path) => files.get(path) ?? null, id, since),
}));

vi.stubGlobal("window", { setTimeout: () => 0 });

const CLONE = "/Users/me/code/koda";
const built = (from: Partial<KodaBuildInfo>) =>
  vi.mocked(kodaBuildInfo).mockResolvedValue({ clone: CLONE, worktree: null, ...from } as KodaBuildInfo);

beforeEach(() => {
  files.clear();
  vi.mocked(pathExists).mockResolvedValue(true);
  vi.mocked(run).mockResolvedValue({ code: 0, stdout: "git@github.com:me/koda.git\n", stderr: "" });
  built({});
  setPersisted((p) => ({ ...p, stories: {}, starterPlan: undefined }));
  setRuntime((r) => ({ ...r, tabs: [], activeTab: "board", planDrawer: {} }));
});

describe("the plan for changing Koda", () => {
  const { graph, layout, memory, specs, story } = starterFiles({ clone: CLONE, repo: "me/koda" });

  it("has a graph Koda can read: a first change, and a guide in each part's area, all to do", () => {
    const parsed = parseGraph(JSON.stringify(graph));
    expect(parsed).toEqual({ ok: true, value: graph });
    expect(graph.nodes.map((n) => n.id)).toEqual(["first-change", ...PARTS.map((p) => `guide-${p.id}`)]);
    expect(new Set(graph.nodes.map((n) => n.status))).toEqual(new Set(["todo"]));
    expect(graph.areas!.flatMap((a) => a.nodes)).toEqual(PARTS.map((p) => `guide-${p.id}`));
  });

  it("points to files the repo has, in the clone", () => {
    for (const p of PARTS) {
      expect(existsSync(p.file), p.file).toBe(true);
      expect(specs[`guide-${p.id}`]).toContain(`${CLONE}/${p.file}`);
      expect(memory).toContain(`| \`${p.id}\` | \`${p.file}\` |`);
    }
    expect(Object.keys(specs)).toEqual(graph.nodes.map((n) => n.id));
    for (const text of [memory, ...Object.values(specs)]) {
      expect(text).toContain(`${CLONE}/CLAUDE.md`);
      expect(text).not.toMatch(/\{\{|\}\}/);
    }
    expect(memory).toMatch(/\| -+ \|\n\| `plan-view`/);
  });

  it("places every card, the first change on top and the parts in order", () => {
    const { [PLANNER]: planner, ...cards } = layout.positions;
    expect(planner.x).toBe(0);
    expect(Object.keys(cards)).toEqual(graph.nodes.map((n) => n.id));
    const ys = Object.values(cards).map((c) => c.y);
    expect(ys).toEqual([...ys].sort((a, b) => a - b));
  });

  it("works on the clone's repository, found beside it", () => {
    expect(story).toEqual({ title: "Koda", repos: ["me/koda"], workspace: "/Users/me/code" });
    expect(starterFiles({ clone: CLONE, repo: null }).story).toEqual({ title: "Koda", workspace: "/Users/me/code" });
  });

  it("reads the repository from its remote", () => {
    expect(repoOf("git@github.com:me/koda.git\n")).toBe("me/koda");
    expect(repoOf("https://github.com/me/my.koda")).toBe("me/my.koda");
    expect(repoOf("ssh://git@github.com/me/koda.git/")).toBe("me/koda");
    expect(repoOf("koda")).toBeNull();
  });
});

describe("adding it", () => {
  it("makes a plan with a tab in the background, and starts nothing", async () => {
    const id = await addStarterPlan();
    const { p, r } = getState();
    expect(p.starterPlan).toBe(id);
    expect(p.stories[id]).toMatchObject({ title: "Koda", open: true });
    expect(r.tabs).toEqual([{ kind: "story", id }]);
    expect(r.activeTab).toBe("board");
    expect(r.planDrawer).toEqual({});
    expect(files.get(`stories/${id}/sessions.json`)).toBe("[]\n");
    expect(files.get(`stories/${id}/subtasks/guide-plan-view/spec.md`)).toContain("docs/dev/plan-view.md");
  });

  it("is once, also when asked twice at the same time", async () => {
    const [a, b] = await Promise.all([addStarterPlan(), addStarterPlan()]);
    expect(b).toBe(a);
    expect(await addStarterPlan()).toBe(a);
    expect(Object.keys(getState().p.stories)).toEqual([a]);
    expect(await starterState()).toEqual({ kind: "added", id: a });
  });

  it("can be done again once its folder is gone", async () => {
    const id = await addStarterPlan();
    files.delete(`stories/${id}/story.json`);
    expect(await starterState()).toEqual({ kind: "ready", clone: CLONE });
    expect(await addStarterPlan()).not.toBe(id);
  });

  it("adds nothing after a no, and still can later", async () => {
    declineStarterPlan();
    expect(getState().p.starterPlan).toBeNull();
    expect(files.size).toBe(0);
    expect(await starterState()).toEqual({ kind: "ready", clone: CLONE });
  });

  it("points a worktree's Koda Dev to the worktree", async () => {
    built({ worktree: "/w/koda" });
    expect(await starterState()).toEqual({ kind: "ready", clone: "/w/koda" });
  });

  it("goes without a repository when the clone has no remote", async () => {
    vi.mocked(run).mockResolvedValue({ code: 2, stdout: "", stderr: "no such remote" });
    const id = await addStarterPlan();
    expect(JSON.parse(files.get(`stories/${id}/story.json`)!).repos).toBeUndefined();
  });

  it("says why it can't: no clone, one that's gone, or one that's behind", async () => {
    built({ clone: null });
    expect(await starterState()).toMatchObject({ kind: "no-clone", why: expect.stringContaining("git clone") });
    built({});
    vi.mocked(pathExists).mockResolvedValue(false);
    expect(await starterState()).toMatchObject({ why: expect.stringContaining("isn't now") });
    vi.mocked(pathExists).mockImplementation(async (path) => path.endsWith("/.git"));
    expect(await starterState()).toMatchObject({ why: expect.stringContaining("git pull") });
    await expect(addStarterPlan()).rejects.toThrow("git pull");
    expect(files.size).toBe(0);
  });
});
