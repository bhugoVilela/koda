import { expect, it, vi } from "vitest";
import { planReadWith } from "./planReadMock";

const disk = new Map<string, string>();
let held: Promise<void> | null = null;
const storeRead = async (path: string) => {
  const text = disk.get(path) ?? null;
  await held;
  return text;
};
vi.mock("./native", async (original) => ({
  ...(await original<typeof import("./native")>()),
  storeRead,
  planRead: (id: string, since: number | null) => planReadWith(storeRead, id, since),
  storeWrite: async (path: string, text: string) => void disk.set(path, text),
}));

const { refreshStory, saveLayout } = await import("./stories");
const { getState } = await import("./store");

it("a layout saved while the plan's files are read isn't undone by the read", async () => {
  disk.set("stories/p1/layout.json", JSON.stringify({ positions: {} }));
  await refreshStory("p1");
  let release = () => {};
  held = new Promise((ok) => (release = ok));
  const reading = refreshStory("p1");
  await saveLayout("p1", { positions: { a: { x: 1, y: 2 } } });
  release();
  await reading;
  expect(getState().r.storyFiles.p1.layout).toMatchObject({ positions: { a: { x: 1, y: 2 } } });
});
