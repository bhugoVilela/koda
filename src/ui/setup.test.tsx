import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Server rendering asks stores for a snapshot of its own, which the app's have no use for.
vi.mock("react", async (original) => ({
  ...(await original<object>()),
  useSyncExternalStore: (_: unknown, get: () => unknown) => get(),
}));

import type { SetupStep } from "../lib/setup";
import { setRuntime } from "../lib/store";
import { SetupSteps } from "./Setup";

const step = (id: SetupStep["id"], status: SetupStep["status"]): SetupStep => ({
  id,
  title: `Step ${id}`,
  why: "",
  status,
  detail: "",
  problems: [],
});

/** Where each comes on the screen; -1 when it isn't there. */
const places = (steps: SetupStep[]) => {
  setRuntime((r) => ({ ...r, setup: steps }));
  const page = renderToStaticMarkup(<SetupSteps ready={<b>All ready</b>} offer={<b>An offer</b>} />);
  return ["Step code", "An offer", "All ready", "Step github"].map((t) => page.indexOf(t));
};

describe("the setup screen", () => {
  it("shows the offer while something blocks, after it", () => {
    const [todo, offer, ready, done] = places([step("github", "ok"), step("code", "todo")]);
    expect(todo).toBeGreaterThan(-1);
    expect(offer).toBeGreaterThan(todo);
    expect(done).toBeGreaterThan(offer);
    expect(ready).toBe(-1);
  });

  it("shows it above the way out once nothing blocks", () => {
    const [, offer, ready] = places([step("github", "ok"), step("code", "ok")]);
    expect(offer).toBeGreaterThan(-1);
    expect(ready).toBeGreaterThan(offer);
  });
});
