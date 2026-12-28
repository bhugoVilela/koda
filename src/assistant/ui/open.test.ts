import { beforeEach, expect, test, vi } from "vitest";

// The store is the module's own state: a new one for each test.
let bar: typeof import("./open");

vi.mock("react", () => ({ useSyncExternalStore: (_: unknown, get: () => unknown) => get() }));

const read = () => ({
  open: bar.useAssistantOpen(),
  unread: bar.useAssistantUnread(),
  fresh: bar.useFreshRequests(),
});

beforeEach(async () => {
  vi.resetModules();
  bar = await import("./open");
});

test("starting fresh opens a closed bar, and clears its dot", () => {
  bar.markUnread();
  expect(read()).toEqual({ open: false, unread: true, fresh: 0 });
  bar.requestStartFresh();
  expect(read()).toEqual({ open: true, unread: false, fresh: 1 });
});

test("a request is taken once, however late", () => {
  expect(bar.takeFreshRequest()).toBe(false);
  bar.requestStartFresh();
  expect(bar.takeFreshRequest()).toBe(true);
  expect(bar.takeFreshRequest()).toBe(false);
});

test("starting fresh leaves an open bar open", () => {
  bar.setAssistantOpen(true);
  bar.requestStartFresh();
  bar.requestStartFresh();
  expect(read()).toEqual({ open: true, unread: false, fresh: 2 });
});
