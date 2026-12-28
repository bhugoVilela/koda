import { describe, expect, it } from "vitest";
import { getState, keepingPanel, moveBefore, neighbour, restoredTabs, setRuntime, type PanelItem } from "./store";
import type { StoryEntry } from "./types";

describe("moving a tab", () => {
  const key = (t: string) => t;
  const tabs = ["a", "b", "c", "d"];

  it("puts it just before another, or at the end", () => {
    expect(moveBefore(tabs, "d", "b", key)).toEqual(["a", "d", "b", "c"]);
    expect(moveBefore(tabs, "a", "c", key)).toEqual(["b", "a", "c", "d"]);
    expect(moveBefore(tabs, "b", null, key)).toEqual(["a", "c", "d", "b"]);
  });

  it("leaves them as they are when nothing moves", () => {
    expect(moveBefore(tabs, "b", "c", key)).toEqual(tabs);
    expect(moveBefore(tabs, "b", "b", key)).toBe(tabs);
    expect(moveBefore(tabs, "x", "a", key)).toBe(tabs);
    expect(moveBefore(tabs, "a", "x", key)).toBe(tabs);
  });
});

describe("tabs after a restart", () => {
  const plan = (createdAt: string, open: boolean, tabOrder?: number): StoryEntry => ({
    createdAt,
    openedAt: createdAt,
    open,
    ...(tabOrder === undefined ? {} : { tabOrder }),
  });
  const stories = {
    a: plan("2026-12-01", true, 0),
    b: plan("2026-12-02", true, 3),
    c: plan("2026-12-03", false, 1),
    d: plan("2026-12-04", true),
  };
  const pages = [
    { id: "x", url: "https://github.com/o/r/pull/1", title: "PR one", order: 2 },
    { id: "y", url: "https://example.com/", order: 4 },
  ];
  const ids = (tabs: ReturnType<typeof restoredTabs>) => tabs.map((t) => ("id" in t ? t.id : t.kind));

  it("brings back open plans and browser tabs in the order they had", () => {
    expect(ids(restoredTabs(stories, true, pages))).toEqual(["a", "x", "b", "y", "d"]);
    expect(restoredTabs(stories, true, pages)[1]).toEqual({
      kind: "browser",
      id: "x",
      url: "https://github.com/o/r/pull/1",
      title: "PR one",
    });
  });

  it("keeps browser tabs while Plans is off, and works without any", () => {
    expect(ids(restoredTabs(stories, false, pages))).toEqual(["x", "y"]);
    expect(ids(restoredTabs(stories, true))).toEqual(["a", "b", "d"]);
  });
});

describe("switching tabs", () => {
  const review: PanelItem = { kind: "review", key: "o/r#1" };
  const web: PanelItem = { kind: "web", url: "https://example.com/" };
  const switchTo = (tab: string) => setRuntime((r) => ({ ...r, activeTab: tab }));
  const open = (...stack: PanelItem[]) => {
    switchTo("board");
    setRuntime((r) => ({ ...r, panel: { open: true, stack } }));
  };

  it("closes a review in the side panel, and anything opened from it", () => {
    open(review, web);
    switchTo("my-prs");
    expect(getState().r.panel).toEqual({ open: false, stack: [] });
  });

  it("keeps web pages and a plan's pages", () => {
    open(web, { kind: "node", story: "s", node: "n" });
    switchTo("my-prs");
    expect(getState().r.panel.open).toBe(true);
  });

  it("keeps the panel when the tab stays", () => {
    open(review);
    setRuntime((r) => ({ ...r, activeTab: "board", modals: 0 }));
    expect(getState().r.panel.open).toBe(true);
  });

  it("keeps the panel while a send from it brings a plan to the front", async () => {
    open(review);
    await keepingPanel(async () => switchTo("story:s"));
    expect(getState().r.panel.open).toBe(true);
    switchTo("board");
    expect(getState().r.panel.open).toBe(false);
  });
});

describe("the tab after or before", () => {
  it("goes round at the ends, and is null without another", () => {
    expect(neighbour(["a", "b", "c"], "c", 1)).toBe("a");
    expect(neighbour(["a", "b", "c"], "a", -1)).toBe("c");
    expect(neighbour(["a"], "a", 1)).toBeNull();
    expect(neighbour([], null, 1)).toBeNull();
  });

  it("starts from an end when the one shown isn't in the list", () => {
    expect(neighbour(["a", "b", "c"], "gone", 1)).toBe("a");
    expect(neighbour(["a", "b", "c"], "gone", -1)).toBe("c");
  });
});
