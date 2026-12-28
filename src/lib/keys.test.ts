import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./native", async (original) => ({
  ...(await original<typeof import("./native")>()),
  menuSet: vi.fn(),
}));

import { ACTIONS, type Action } from "./actions";
import { actionGroups, keysDoc, LOCAL_KEYS, searchKeys } from "./keys";
import { saveSetting } from "./settingsList";

vi.stubGlobal("window", { setTimeout: () => 0, clearTimeout: () => undefined });
afterEach(() => saveSetting("shortcuts", {}));

const find = (id: string) => {
  const group = actionGroups().find((g) => g.rows.some((r) => r.id === id));
  return group && { group: group.title, shortcut: group.rows.find((r) => r.id === id)!.shortcut };
};
const ids = (query: string) => searchKeys(actionGroups(), query).flatMap((g) => g.rows.map((r) => r.id));

describe("the list of keys", () => {
  it("has every action a key can run once, and none that needs an argument", () => {
    const listed = actionGroups().flatMap((g) => g.rows.map((r) => r.id));
    const wanted = (ACTIONS as readonly Action[]).filter((a) => a.args.every((x) => x.optional)).map((a) => a.id);
    expect(listed.sort()).toEqual(wanted.sort());
  });

  it("shows the user's shortcuts, and the menu an action is in with them", () => {
    expect(find("toggle-jira")).toEqual({ group: "View menu", shortcut: "⌘J" });
    expect(find("show-board")).toEqual({ group: "Not in the menu", shortcut: null });
    saveSetting("shortcuts", { "toggle-jira": { shortcut: null }, "show-board": { shortcut: "Cmd+1" } });
    expect(find("toggle-jira")).toEqual({ group: "View menu", shortcut: null });
    expect(find("show-board")).toEqual({ group: "View menu", shortcut: "⌘1" });
  });

  it("is searched by title, description, key and menu, every word of it", () => {
    expect(ids("JIRA")).toEqual(["toggle-jira"]);
    expect(ids("⌘j")).toEqual(["toggle-jira"]);
    expect(ids("cmd+j")).toEqual(["toggle-jira"]);
    expect(ids("help menu")).toEqual(["keyboard-shortcuts"]);
    expect(ids("jira nothing")).toEqual([]);
    expect(ids(" ")).toEqual(actionGroups().flatMap((g) => g.rows.map((r) => r.id)));
    expect(searchKeys(LOCAL_KEYS, "assistant ⌃W").map((g) => g.rows.length)).toEqual([1]);
  });
});

describe("docs/keys-and-actions.md", () => {
  // Out of date? `npm run docs:keys` writes it.
  it("is what the actions and keys make now", async () => {
    await expect(keysDoc()).toMatchFileSnapshot("../../docs/keys-and-actions.md");
  });
});
