import { describe, expect, it } from "vitest";
import { ACTIONS, type Action } from "./actions";
import {
  BINDABLE,
  bindings,
  holderOf,
  isChanged,
  refusal,
  withDefaults,
  withLeaveToTerminals,
  withShortcutFor,
} from "./shortcutChoices";
import type { ShortcutChoices } from "./types";

const byId = (id: string) => BINDABLE.find((a) => a.id === id)!;
const jira = byId("toggle-jira");
const assistant = byId("toggle-assistant");
const board = byId("show-board");
const of = (choices: ShortcutChoices, a: Action) => bindings(choices).get(a.id)!.shortcut;

describe("the user's shortcuts", () => {
  it("are the defaults until changed, and saved only where they differ", () => {
    for (const a of BINDABLE) expect(of({}, a)).toBe(a.shortcut ?? null);
    const moved = withShortcutFor({}, jira, "Cmd+D");
    expect(moved).toEqual({ "toggle-jira": { shortcut: "Cmd+D" } });
    expect(withShortcutFor(moved, jira, "Cmd+J")).toEqual({});
    expect(withShortcutFor({}, jira, null)).toEqual({ "toggle-jira": { shortcut: null } });
  });

  it("take over another action's default, which has it again once it's free", () => {
    expect(holderOf({}, "Cmd+K", jira.id)?.id).toBe(assistant.id);
    const taken = withShortcutFor({}, jira, "Cmd+K");
    expect([of(taken, jira), of(taken, assistant)]).toEqual(["Cmd+K", null]);
    expect(isChanged(taken, assistant)).toBe(true);
    expect(of(withShortcutFor(taken, jira, "Cmd+J"), assistant)).toBe("Cmd+K");
    // Or it takes it back, which leaves the other without.
    const back = withDefaults(taken, assistant);
    expect([of(back, jira), of(back, assistant)]).toEqual([null, "Cmd+K"]);
  });

  it("take over one the user gave another action", () => {
    const first = withShortcutFor({}, jira, "Cmd+D");
    const taken = withShortcutFor(first, board, "Cmd+D");
    expect([of(taken, jira), of(taken, board)]).toEqual([null, "Cmd+D"]);
  });

  it("keep Leave to terminals apart from the shortcut", () => {
    const left = withLeaveToTerminals(withShortcutFor({}, jira, "Ctrl+J"), jira, true);
    expect(left).toEqual({ "toggle-jira": { shortcut: "Ctrl+J", leaveToTerminals: true } });
    expect(withLeaveToTerminals(left, jira, false)).toEqual({ "toggle-jira": { shortcut: "Ctrl+J" } });
    expect(withShortcutFor(left, jira, "Cmd+J")).toEqual({ "toggle-jira": { leaveToTerminals: true } });
    expect(withDefaults(left, jira)).toEqual({});
  });

  it("keep what was saved before an action had a default", () => {
    const leave = (choices: ShortcutChoices, id: string) => bindings(choices).get(id)!.leaveToTerminals;
    // Its default now, or another: that one was Koda's in a terminal too, and still is.
    expect(leave({ "next-claude-needing-you": { shortcut: "Ctrl+N" } }, "next-claude-needing-you")).toBe(true);
    expect(leave({ "next-tab": { shortcut: "Ctrl+]" } }, "next-tab")).toBe(false);
    expect(leave({ "jump-back": { shortcut: "Ctrl+Y" } }, "jump-back")).toBe(true);
    const none = { "new-plan": { shortcut: null }, "show-board": { shortcut: "Cmd+R" } };
    expect([of(none, byId("new-plan")), of(none, board), of(none, byId("reload-page"))]).toEqual([null, "Cmd+R", null]);
  });

  it("keep Leave to terminals as it's set, whatever the shortcut", () => {
    const next = byId("next-tab");
    const leave = (choices: ShortcutChoices) => bindings(choices).get(next.id)!.leaveToTerminals;
    for (const shortcut of ["Ctrl+L", "Ctrl+]", null]) {
      const given = withShortcutFor({}, next, shortcut);
      expect(leave(given)).toBe(true);
      expect(leave(withLeaveToTerminals(given, next, false))).toBe(false);
      expect(withDefaults(withLeaveToTerminals(given, next, false), next)).toEqual({});
    }
  });

  it("are never two the same, nor one that doesn't read", () => {
    const odd = { "toggle-jira": { shortcut: "Cmd+Nope" }, "show-board": { shortcut: "Cmd+D" } };
    const twice = { ...odd, "show-my-prs": { shortcut: "Cmd+D" } };
    expect(of(odd, jira)).toBe("Cmd+J");
    expect([of(twice, board), of(twice, byId("show-my-prs"))]).toEqual(["Cmd+D", null]);
  });

  it("leaves out actions that need to be told something", () => {
    expect(byId("open-plan")).toBeUndefined();
    expect(byId("open-settings")).toBeDefined();
    for (const a of ACTIONS as readonly Action[]) if (a.shortcut) expect(byId(a.id)).toBeDefined();
  });
});

it("refuses what macOS, typing or Koda needs, and no default", () => {
  expect(refusal("Cmd+Q")).toBe("⌘Q quits Koda.");
  expect(refusal("Cmd+Space")).toMatch("Spotlight");
  expect(refusal("Alt+J")).toMatch("typing");
  expect(refusal("Shift+Cmd+Left")).toMatch("moves around");
  expect(refusal("Cmd+Tab")).toMatch("switch apps");
  expect(refusal("Shift+Tab")).toMatch("typing");
  for (const ok of ["Ctrl+Tab", "Ctrl+Shift+Tab", "F5", "Ctrl+J", "Alt+Cmd+J", "Ctrl+Cmd+Left"])
    expect(refusal(ok)).toBeNull();
  for (const a of BINDABLE) if (a.shortcut) expect(refusal(a.shortcut)).toBeNull();
});
