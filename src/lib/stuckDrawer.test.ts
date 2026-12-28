import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { planReadWith } from "./planReadMock";

const disk = new Map<string, string>();
/** Reads of the plan get no answer until let go. */
let lost = false;
let letGo: (() => void)[] = [];
const storeRead = async (path: string) => disk.get(path) ?? null;
/** Looking for a clone finds none, or never answers. */
let clones: "none" | "hang" = "none";
vi.mock("./native", async (original) => ({
  ...(await original<typeof import("./native")>()),
  storeDir: async () => "/data",
  storeMigratePlan: async () => false,
  claudeContext: async () => ({}),
  pathExists: async () => false,
  findClone: () => (clones === "hang" ? new Promise(() => {}) : Promise.resolve(null)),
  ptyRunning: async () => [],
  storeRead,
  planRead: async (id: string, since: number | null) => {
    const hold = lost && new Promise<void>((ok) => letGo.push(ok));
    const got = await planReadWith(storeRead, id, since);
    await hold;
    return got;
  },
  storeWrite: async (path: string, text: string) => void disk.set(path, text),
  storeAppend: async (path: string, line: string) => void disk.set(path, (disk.get(path) ?? "") + line),
  storeSwap: async (id: string, file: string, was: string | null, text: string) => {
    const path = `stories/${id}/${file}`;
    if ((disk.get(path) ?? null) !== was) return false;
    disk.set(path, text);
    return true;
  },
}));
vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/home" }));
vi.stubGlobal("window", { setTimeout, clearTimeout });
const { openTaskClaude, switchDrawer } = await import("./views");
const { drawerState, openInDrawer, PREPARE_MS, READ_MS, refreshStory, setDrawer } = await import("./stories");
const { getState, setPersisted, setRuntime } = await import("./store");

const at = "2026-12-01T10:00:00Z";
const launch = (session: string) => ({ session, prompt: null, addDirs: [], cwd: null });
const graph = (title: string) =>
  JSON.stringify({ version: 1, edges: [], nodes: ["a", "b"].map((id) => ({ id, title, status: "done", prs: [] })) });

beforeEach(async () => {
  vi.useFakeTimers();
  disk.delete("stuck.log");
  lost = false;
  letGo = [];
  clones = "none";
  disk.set("stories/p/story.json", '{"repos":["o/r"]}');
  disk.set("stories/p/graph.json", graph("before"));
  disk.set(
    "stories/p/sessions.json",
    // a's runs in its own folder, so its repos' clones are looked for.
    JSON.stringify([
      { id: "a1", kind: "task", node: "a", startedAt: at, lastOpenedAt: at, cwd: "/data/tasks/p/a" },
      { id: "b1", kind: "task", node: "b", startedAt: at, lastOpenedAt: at, cwd: "/code" },
    ]),
  );
  setPersisted((p) => ({ ...p, stories: { p: { createdAt: at, openedAt: at, open: true } } }));
  setRuntime((r) => ({ ...r, activeTab: "story:p", toasts: [] }));
  await refreshStory("p");
  setDrawer("p", { launch: launch("a1"), ended: true, stopped: "done", card: undefined, failed: undefined });
});
afterEach(() => vi.useRealTimers());
const toasts = () => getState().r.toasts.map((t) => t.text);

it("a click on a card whose Claude Koda stopped resumes it, on the same card and another", async () => {
  await openTaskClaude("p", "a");
  expect(drawerState("p")).toMatchObject({ launch: { session: "a1" }, ended: false, stopped: undefined });
  setDrawer("p", { ended: true, stopped: "idle" });
  await openTaskClaude("p", "b");
  expect(drawerState("p")).toMatchObject({ launch: { session: "b1" }, ended: false, stopped: undefined });
});

it("showing a card from outside (koda open, a toast's Show) resumes its Claude, stopped or exited", async () => {
  await switchDrawer("p", "a");
  expect(drawerState("p")).toMatchObject({ launch: { session: "a1" }, ended: false, stopped: undefined });
  setDrawer("p", { ended: true });
  await switchDrawer("p", "a");
  expect(drawerState("p").ended).toBe(false);
});

it("a read of the plan that gets no answer doesn't keep its Claudes from opening", async () => {
  lost = true;
  void refreshStory("p");
  lost = false;
  const opening = openTaskClaude("p", "a");
  await vi.advanceTimersByTimeAsync(READ_MS);
  await opening;
  expect(drawerState("p")).toMatchObject({ launch: { session: "a1" }, stopped: undefined });
  expect(disk.get("stuck.log")).toMatch(/ plan p: read given up after 5000 ms$/);
  // From then on, at once.
  await openTaskClaude("p", "b");
  expect(drawerState("p").launch?.session).toBe("b1");
});

it("a read given up doesn't undo what later ones read", async () => {
  lost = true;
  void refreshStory("p");
  lost = false;
  await vi.advanceTimersByTimeAsync(READ_MS);
  disk.set("stories/p/graph.json", graph("after"));
  await refreshStory("p");
  letGo.forEach((ok) => ok());
  await vi.advanceTimersByTimeAsync(10);
  expect(getState().r.storyFiles.p.graph.nodes[0].title).toBe("after");
});

it("a resume that fails says so in a toast and the drawer, can be tried again, and other cards open", async () => {
  clones = "hang";
  const opening = openTaskClaude("p", "a");
  await vi.advanceTimersByTimeAsync(PREPARE_MS);
  await opening;
  const { launch: shown, stopped, failed, card } = drawerState("p");
  expect({ shown, stopped, card }).toEqual({ shown: null, stopped: undefined, card: "a" });
  expect(failed?.error).toContain("took too long");
  expect(toasts()).toEqual([failed!.error]);
  expect(disk.get("stuck.log")).toContain("plan p: resuming a1: not ready");
  await openTaskClaude("p", "b");
  expect(drawerState("p")).toMatchObject({ launch: { session: "b1" }, failed: undefined });
  clones = "none";
  failed!.again();
  await vi.advanceTimersByTimeAsync(10);
  expect(drawerState("p")).toMatchObject({ launch: { session: "a1" }, failed: undefined });
});

it("one that fails after I went to another card leaves the drawer alone, and only toasts", async () => {
  clones = "hang";
  const opening = openInDrawer("p", { resume: "a1" });
  await openTaskClaude("p", "b");
  await vi.advanceTimersByTimeAsync(PREPARE_MS);
  await opening;
  expect(drawerState("p")).toMatchObject({ launch: { session: "b1" }, failed: undefined });
  expect(toasts()).toHaveLength(1);
});
