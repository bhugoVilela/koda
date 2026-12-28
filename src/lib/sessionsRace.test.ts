import { expect, it, vi } from "vitest";
import { planReadWith } from "./planReadMock";

const disk = new Map<string, string>();
/** Like Tauri's commands: each answers a little later, in no set order. */
const later = () => new Promise((ok) => setTimeout(ok, Math.random() * 3));

const storeRead = async (path: string) => {
  await later();
  if (path.endsWith("unreadable/sessions.json")) throw new Error("Too many open files");
  return disk.get(path) ?? null;
};
vi.mock("./native", async (original) => ({
  ...(await original<typeof import("./native")>()),
  storeDir: async () => "/data",
  storeMigratePlan: async () => false,
  claudeContext: async () => ({}),
  pathExists: async () => false,
  findClone: async () => null,
  storeRead,
  planRead: (id: string, since: number | null) => planReadWith(storeRead, id, since),
  storeWrite: async (path: string, text: string) => {
    await later();
    disk.set(path, text);
  },
  storeSwap: async (id: string, file: string, was: string | null, text: string) => {
    await later();
    return swap(`stories/${id}/${file}`, was, text);
  },
  storeChangeGraph: async (id: string, was: string | null, text: string) => {
    await later();
    return swap(`stories/${id}/graph.json`, was, text);
  },
}));

function swap(path: string, was: string | null, text: string) {
  if ((disk.get(path) ?? null) !== was) return false;
  disk.set(path, text);
  return true;
}

const { markSeen, prepareInApp, renameArea } = await import("./stories");

const sessions = (id: string) => JSON.parse(disk.get(`stories/${id}/sessions.json`)!) as { id: string; node: string }[];
const start = (id: string, node: string) => prepareInApp(id, { task: node, folder: `/data/tasks/${node}`, repos: [] });

it("Claudes started at the same moment all keep their conversations", async () => {
  disk.set("stories/p1/sessions.json", "[]\n");
  const nodes = Array.from({ length: 20 }, (_, i) => `s${i}`);
  const launched = await Promise.all(nodes.map((n) => start("p1", n)));
  expect(sessions("p1").map((s) => s.id)).toHaveLength(20);
  expect(new Set(sessions("p1").map((s) => s.id))).toEqual(new Set(launched.map((l) => l.session)));
});

it("looking at a conversation while others start loses neither", async () => {
  disk.set("stories/p2/sessions.json", JSON.stringify([{ id: "old", startedAt: "x", lastOpenedAt: "x" }]));
  await Promise.all([start("p2", "a"), markSeen("p2", "old", 5), start("p2", "b"), markSeen("p2", "old", 7)]);
  expect(sessions("p2")).toHaveLength(3);
  expect(sessions("p2").find((s) => s.id === "old")).toMatchObject({ seenAt: 7 });
});

it("a sessions list that can't be read isn't replaced by an empty one", async () => {
  await expect(start("unreadable", "a")).rejects.toThrow("Too many open files");
  expect(disk.has("stories/unreadable/sessions.json")).toBe(false);
  disk.set("stories/p4/sessions.json", '[{ "id": "old"');
  await expect(start("p4", "a")).rejects.toThrow("sessions.json");
  expect(disk.get("stories/p4/sessions.json")).toBe('[{ "id": "old"');
});

it("graph changes made at the same moment all land", async () => {
  const areas = ["a", "b", "c"].map((id) => ({ id, title: id, nodes: [id] }));
  const nodes = ["a", "b", "c"].map((id) => ({ id, title: id, status: "todo", prs: [] }));
  disk.set("stories/p5/graph.json", JSON.stringify({ version: 1, nodes, edges: [], areas }));
  const done = await Promise.all(["a", "b", "c"].map((id) => renameArea("p5", id, id.toUpperCase())));
  expect(done).toEqual([true, true, true]);
  const now = JSON.parse(disk.get("stories/p5/graph.json")!) as { areas: { title: string }[] };
  expect(now.areas.map((a) => a.title)).toEqual(["A", "B", "C"]);
});
