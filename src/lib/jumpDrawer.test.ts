import { beforeEach, expect, it, vi } from "vitest";
import { planReadWith } from "./planReadMock";
import { FLIGHT_MS } from "./flight";
import type { JumpMove } from "./jumpList";

const disk = new Map<string, string>();
/** How long looking for a clone takes, which a Claude waits for before it starts. */
let slow = 0;
const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const storeRead = async (path: string) => (await wait(1), disk.get(path) ?? null);
vi.mock("./native", async (original) => ({
  ...(await original<typeof import("./native")>()),
  storeDir: async () => "/data",
  storeMigratePlan: async () => false,
  claudeContext: async () => ({}),
  pathExists: async () => false,
  expandHome: async (p: string) => p,
  findClone: async () => (await wait(slow), null),
  ptyRunning: async () => ["planner", "a1"],
  storeRead,
  planRead: (id: string, since: number | null) => planReadWith(storeRead, id, since),
  storeWrite: async (path: string, text: string) => void disk.set(path, text),
  storeSwap: async (id: string, file: string, was: string | null, text: string) => {
    const path = `stories/${id}/${file}`;
    if ((disk.get(path) ?? null) !== was) return false;
    disk.set(path, text);
    return true;
  },
}));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/home" }));
vi.stubGlobal("window", { setTimeout, clearTimeout });
const { goToNeeding, jumped, jumpTo, openTaskClaude, switchDrawer } = await import("./views");
const { drawerState, PLANNER, refreshStory, setDrawer } = await import("./stories");
const { getState, setPersisted, setRuntime } = await import("./store");

beforeEach(async () => {
  const at = "2026-12-01T10:00:00Z";
  slow = 0;
  disk.set("stories/p/story.json", '{"repos":["o/r"]}');
  disk.set(
    "stories/p/graph.json",
    JSON.stringify({
      version: 1,
      edges: [],
      nodes: ["a", "b"].map((id) => ({ id, title: id, status: "todo", prs: [] })),
    }),
  );
  disk.set(
    "stories/p/sessions.json",
    JSON.stringify([
      { id: "planner", kind: "first", startedAt: at, lastOpenedAt: at },
      { id: "a1", kind: "task", node: "a", startedAt: at, lastOpenedAt: at },
    ]),
  );
  setPersisted((p) => ({
    ...p,
    settings: { ...p.settings, plansTab: true },
    stories: { p: { createdAt: at, openedAt: at, open: true } },
  }));
  setRuntime((r) => ({ ...r, activeTab: "story:p" }));
  await refreshStory("p");
  setDrawer("p", {
    launch: { session: "planner", prompt: null, addDirs: [], cwd: null },
    ended: false,
    card: undefined,
    hidden: false,
  });
  jumped("p", PLANNER);
});
const shown = () => drawerState("p").launch?.session;
const shownNode = () => getState().r.storyFiles.p.sessions.find((s) => s.id === shown())?.node;
/** Press a jump key, and wait for the camera to land and the Claude to open. */
const jump = async (move: JumpMove) => {
  expect(jumpTo(move)).toBe(true);
  await wait(FLIGHT_MS + 150);
};
const click = (node: string) => {
  jumped("p", node);
  return openTaskClaude("p", node);
};

it("switches between the planner and a card's Claude, with every key", async () => {
  await click("a");
  expect(shown()).toBe("a1");
  for (const move of ["alternate", "back"] as const) {
    await jump(move);
    expect(shown()).toBe("planner");
    await jump(move === "back" ? "forward" : "alternate");
    expect(shown()).toBe("a1");
  }
}, 10_000);

it("opens a closed drawer on the card's Claude", async () => {
  await click("a");
  setDrawer("p", { hidden: true });
  await jump("alternate");
  expect(drawerState("p")).toMatchObject({ hidden: false, launch: { session: "planner" } });
});

it("shows a card without a Claude as empty, and starts none", async () => {
  jumped("p", "b");
  await jump("alternate");
  expect(shown()).toBe("planner");
  await jump("alternate");
  expect(drawerState("p")).toMatchObject({ launch: null, card: "b", hidden: false });
  expect(getState().r.storyFiles.p.sessions).toHaveLength(2);
  // Its Claude starts there, and takes its place.
  await openTaskClaude("p", "b");
  expect(shownNode()).toBe("b");
  expect(drawerState("p").card).toBeUndefined();
}, 10_000);

it("keeps a closed drawer closed for a card without a Claude", async () => {
  jumped("p", "b");
  await jump("alternate");
  setDrawer("p", { hidden: true });
  await jump("alternate");
  expect(drawerState("p")).toMatchObject({ launch: null, card: "b", hidden: true });
}, 10_000);

it("an open drawer follows what else goes to a card without a Claude", async () => {
  await switchDrawer("p", "b");
  expect(drawerState("p")).toMatchObject({ launch: null, card: "b" });
  setDrawer("p", { launch: null, card: undefined, hidden: true });
  await switchDrawer("p", "b");
  expect(drawerState("p").card).toBeUndefined();
});

it("a series with several that need me: an open drawer goes to the first, a closed one stays closed", async () => {
  const needing = { id: "group:s", title: "s", kind: "waiting", why: "", claudes: ["a", "b"], story: "p", key: "" };
  goToNeeding(needing as Parameters<typeof goToNeeding>[0]);
  await wait(50);
  expect(shown()).toBe("a1");
  await click("a");
  setDrawer("p", { hidden: true });
  goToNeeding(needing as Parameters<typeof goToNeeding>[0]);
  await wait(50);
  expect(drawerState("p").hidden).toBe(true);
});

it("a Claude still starting doesn't take the drawer from the card I jumped to", async () => {
  slow = 600;
  const starting = click("b");
  await jump("alternate");
  await starting;
  expect(shown()).toBe("planner");
  // Back at its card, there it is.
  slow = 0;
  await jump("alternate");
  expect(shownNode()).toBe("b");
}, 10_000);

it("coming back to a card while its Claude still starts shows it once it's ready", async () => {
  slow = 1500;
  const starting = click("b");
  await jump("alternate");
  expect(shown()).toBe("planner");
  jumpTo("alternate");
  expect(drawerState("p")).toMatchObject({ launch: null, card: "b" });
  await starting;
  expect(shownNode()).toBe("b");
}, 10_000);

it("goes to the planner conversation that needs me, past the one the drawer is on, and then on from it", async () => {
  const at = "2026-12-01T09:00:00Z";
  const sessions = JSON.parse(disk.get("stories/p/sessions.json")!) as object[];
  disk.set(
    "stories/p/sessions.json",
    JSON.stringify([...sessions, { id: "asking", kind: "fresh", startedAt: at, lastOpenedAt: at }]),
  );
  await refreshStory("p");
  const waits = { state: "waiting" as const, at: Date.now() };
  setRuntime((r) => ({
    ...r,
    tabs: [{ kind: "story", id: "p" }],
    storyFiles: { ...r.storyFiles, p: { ...r.storyFiles.p, statuses: { asking: waits, a1: waits } } },
  }));
  const { goToNextNeeding, showPlanner } = await import("./views");
  // Shown for itself, it stays on the conversation that's there.
  showPlanner("p");
  await wait(50);
  expect(shown()).toBe("planner");
  await switchDrawer("p", PLANNER, true);
  expect(shown()).toBe("asking");
  setRuntime((r) => ({
    ...r,
    storyFiles: { ...r.storyFiles, p: { ...r.storyFiles.p, statuses: { asking: waits, a1: waits } } },
  }));
  expect(goToNextNeeding()?.id).toBe("a");
});
