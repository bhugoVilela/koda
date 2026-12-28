import { expect, it, vi } from "vitest";
import fixture from "./planFiles.fixture.json";

/** What reaches Tauri: the names and arguments src-tauri/src/plan_watch.rs has, whose test reads the same fixture. */
const invoke = vi.fn(async (..._: unknown[]): Promise<unknown> => undefined);
const listening = new Map<string, (e: { payload: unknown }) => void>();
vi.mock("@tauri-apps/api/core", () => ({ invoke, Channel: class {} }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => (listening.set(name, fn), () => {}),
}));
const { onPlanFiles, planRead, plansWatch } = await import("./native");
const { planText, takePlanFiles } = await import("./planFiles");

it("asks the native side by the names it has", async () => {
  await plansWatch(["a", "b"], ["b"]);
  await planRead("a", null);
  await planRead("a", 7);
  expect(invoke.mock.calls).toEqual([
    ["plans_watch", { ids: ["a", "b"], journals: ["b"] }],
    ["plan_read", { id: "a", since: null }],
    ["plan_read", { id: "a", since: 7 }],
  ]);
});

it("takes in an event as the native side sends it", async () => {
  await onPlanFiles((changed) => void takePlanFiles(changed, false));
  expect([...listening.keys()]).toEqual([fixture.event]);
  takePlanFiles({ id: "p", seq: 1, full: true, files: { "status/s1": "working 1" } }, true);
  listening.get(fixture.event)!({ payload: fixture.payload });
  expect(planText("p", "memory.md")).toBe('It\'s "here"\n');
  expect(planText("p", "status/s1")).toBeNull();
});
