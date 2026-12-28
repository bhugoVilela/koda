import { beforeEach, expect, it, vi } from "vitest";
import { planReadWith } from "./planReadMock";

const disk = new Map<string, string>();
/** Holds reads back: each has what the file said when it began. */
let held: Promise<void> | null = null;
const storeRead = async (path: string) => {
  const text = disk.get(path) ?? null;
  await held;
  return text;
};
const ptyStoryClaude = vi.fn(async () => {});
vi.mock("./native", async (original) => ({
  ...(await original<typeof import("./native")>()),
  storeDir: async () => "/data",
  storeMigratePlan: async () => false,
  claudeContext: async () => ({}),
  pathExists: async () => false,
  expandHome: async (p: string) => p,
  findClone: async () => null,
  ptyRunning: async () => [],
  ptyStoryClaude,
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
const { refreshStory, startWithMessage } = await import("./stories");
const { getState, setPersisted } = await import("./store");

const subtasks = (...ids: string[]) =>
  disk.set(
    "stories/p/graph.json",
    JSON.stringify({ version: 1, edges: [], nodes: ids.map((id) => ({ id, title: id, status: "todo", prs: [] })) }),
  );

/** `koda subtask add new` while the app reads the plan: that read began too early to have it. */
function addDuringRead() {
  let release = () => {};
  held = new Promise((ok) => (release = ok));
  void refreshStory("p");
  subtasks("old", "new");
  setTimeout(() => {
    held = null;
    release();
  }, 20);
}

beforeEach(async () => {
  const at = "2026-12-01T10:00:00Z";
  ptyStoryClaude.mockClear();
  disk.set("stories/p/story.json", '{"repos":["o/r"]}');
  disk.set("stories/p/sessions.json", "[]");
  subtasks("old");
  setPersisted((p) => ({ ...p, stories: { p: { createdAt: at, openedAt: at, open: true } } }));
  await refreshStory("p");
});

it("a message to a subtask added during a read starts its Claude", async () => {
  addDuringRead();
  const session = await startWithMessage("p", { node: "new" }, "Build it");
  expect(ptyStoryClaude).toHaveBeenCalledOnce();
  expect(getState().r.storyFiles.p.sessions).toMatchObject([{ id: session, node: "new" }]);
});
