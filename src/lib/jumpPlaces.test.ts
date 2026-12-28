/** Which cards the jump keys come back to, however I left them: jumps, tabs, the drawer's menu. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { STAY_MS } from "./jumpList";
import { planReadWith } from "./planReadMock";

const disk = new Map<string, string>();
const storeRead = async (path: string) => disk.get(path) ?? null;
vi.mock("./native", async (original) => ({
  ...(await original<typeof import("./native")>()),
  storeDir: async () => "/data",
  storeMigratePlan: async () => false,
  claudeContext: async () => ({}),
  pathExists: async () => false,
  expandHome: async (p: string) => p,
  findClone: async () => null,
  ptyRunning: async () => [],
  storeRead,
  planRead: (id: string, since: number | null) => planReadWith(storeRead, id, since),
  storeWrite: async (path: string, text: string) => void disk.set(path, text),
  storeSwap: async (id: string, file: string, _: string | null, text: string) => {
    disk.set(`stories/${id}/${file}`, text);
    return true;
  },
}));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/home" }));
vi.stubGlobal("window", { setTimeout, clearTimeout });

type Views = typeof import("./views");
let views: Views;
let store: typeof import("./store");
let stories: typeof import("./stories");

const at = "2026-12-01T10:00:00Z";
/** Plans p (cards a, b, c), q (x, y), s and t (one each), with a Claude for each card; every drawer on its first card. */
const PLANS: Record<string, string[]> = { p: ["a", "b", "c"], q: ["x", "y"], s: ["s1"], t: ["t1"] };

beforeEach(async () => {
  vi.useFakeTimers();
  // The list and where I am are the module's own: each test starts as after a restart.
  vi.resetModules();
  store = await import("./store");
  stories = await import("./stories");
  views = await import("./views");
  store.setPersisted((p) => ({
    ...p,
    settings: { ...p.settings, plansTab: true },
    stories: Object.fromEntries(Object.keys(PLANS).map((id) => [id, { createdAt: at, openedAt: at, open: true }])),
  }));
  store.setRuntime((r) => ({ ...r, tabs: Object.keys(PLANS).map((id) => ({ kind: "story" as const, id })) }));
  for (const [id, cards] of Object.entries(PLANS)) {
    const nodes = cards.map((node) => ({ id: node, title: node, status: "todo", prs: [] }));
    const sessions = cards.map((node) => ({ id: `${node}1`, kind: "task", node, startedAt: at, lastOpenedAt: at }));
    disk.set(`stories/${id}/story.json`, "{}");
    disk.set(`stories/${id}/graph.json`, JSON.stringify({ version: 1, edges: [], nodes }));
    disk.set(`stories/${id}/sessions.json`, JSON.stringify(sessions));
    await stories.refreshStory(id);
    const first = store.getState().r.storyFiles[id].sessions[0];
    stories.setDrawer(id, { launch: stories.attachLaunch(first), hidden: false });
  }
  tab("p");
});
afterEach(() => vi.useRealTimers());

const tab = (id: string) => views.activateTab(id === "board" ? id : `story:${id}`);
const stay = () => vi.advanceTimersByTimeAsync(STAY_MS);
const jump = (story: string, node: string) => views.showSubtask(story, node, false);
/** Where a jump key goes; null when nowhere. */
const press = (move: "back" | "forward" | "alternate") => {
  if (!views.jumpTo(move)) return null;
  const card = views.cardImOn()!;
  expect(store.getState().r.activeTab).toBe(`story:${card.story}`);
  return `${card.story}:${card.node}`;
};
const toAThenB = async () => {
  await jump("p", "a");
  await jump("p", "b");
};

it("after a tab click, back and alternate return to the card I left", async () => {
  await toAThenB();
  tab("q");
  expect(press("back")).toBe("p:b");
  expect(press("forward")).toBe("q:x");
  expect(press("alternate")).toBe("p:b");
  expect(press("alternate")).toBe("q:x");
});

it("from the Board, back returns to the card I left, and then goes on", async () => {
  await toAThenB();
  tab("board");
  expect(press("back")).toBe("p:b");
  expect(press("back")).toBe("p:a");
});

it("a jump keeps the card it leaves, however short my stay", async () => {
  await toAThenB();
  tab("q");
  await jump("q", "y");
  expect(press("back")).toBe("q:x");
  expect(press("back")).toBe("p:b");
});

it("a jump that switches tabs counts once, whichever comes first", async () => {
  await toAThenB();
  await stay();
  await jump("q", "y"); // tab first
  expect(press("back")).toBe("p:b");
  expect(press("forward")).toBe("q:y");
  await stay();
  await views.openInPlan("p", "c"); // jump first
  expect(press("back")).toBe("q:y");
  expect(press("back")).toBe("p:b");
});

it("a jump to a plan I was in doesn't count the card I'd left there", async () => {
  await toAThenB();
  await jump("q", "x");
  await jump("p", "c");
  expect(press("back")).toBe("q:x");
});

it("the drawer's menu is a jump", async () => {
  await toAThenB();
  views.jumped("p", "c");
  views.jumped("p", "a");
  expect(press("back")).toBe("p:c");
  expect(press("back")).toBe("p:b");
});

it("tabs I flick through don't count, and those I stay on do", async () => {
  await toAThenB();
  tab("q");
  tab("s");
  tab("t");
  expect(press("back")).toBe("p:b");
  tab("q");
  await stay();
  tab("s");
  tab("board");
  expect(press("back")).toBe("q:x");
  expect(press("back")).toBe("p:b");
});

it("a stay counts when I close the tab or open another plan", async () => {
  tab("q");
  await stay();
  views.closeTab("story:q");
  await vi.advanceTimersByTimeAsync(0);
  tab("board");
  expect(press("back")).toBe("q:x");
  await stay();
  await stories.openStory("t");
  tab("board");
  expect(press("back")).toBe("q:x");
});

it("after going back, passing a tab keeps what's ahead, and staying there drops it", async () => {
  await toAThenB();
  await jump("p", "c");
  expect(press("back")).toBe("p:b");
  tab("q");
  expect(press("forward")).toBe("p:c");
  expect(press("back")).toBe("q:x");
  expect(press("back")).toBe("p:b");
  tab("s");
  await stay();
  expect(press("forward")).toBeNull();
  expect(press("back")).toBe("p:b");
});

it("the card a drawer came back on after a restart counts", async () => {
  await jump("p", "b");
  expect(press("back")).toBe("p:a");
});

it("with the drawer closed, I'm on the card I last went to; reopened, on the one it shows", async () => {
  await toAThenB();
  stories.setDrawer("p", { hidden: true });
  await jump("p", "c");
  tab("board");
  expect(press("back")).toBe("p:c");
  stories.setDrawer("p", { hidden: true });
  await jump("p", "a");
  views.reopenDrawer("p");
  expect(views.cardImOn()?.node).toBe("b");
  expect(press("back")).toBe("p:a");
});

it("skips a card removed since", async () => {
  await toAThenB();
  tab("q");
  store.setRuntime((r) => {
    const { p } = r.storyFiles;
    const graph = { ...p.graph, nodes: p.graph.nodes.filter((n) => n.id !== "b") };
    return { ...r, storyFiles: { ...r.storyFiles, p: { ...p, graph } } };
  });
  expect(press("back")).toBe("p:a");
});
