import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./native", async (original) => ({
  ...(await original<typeof import("./native")>()),
  menuSet: vi.fn(),
}));
vi.mock("./views", async (original) => ({
  ...(await original<typeof import("./views")>()),
  terminalHasFocus: vi.fn(() => false),
  assistantHasFocus: vi.fn(() => false),
  closeInTerminal: vi.fn(() => false),
  toggleTerminal: vi.fn(),
  openTerminalTab: vi.fn(),
  jumpTo: vi.fn(() => true),
  closeInFront: vi.fn(),
}));

import { ACTIONS, type Action } from "./actions";
import {
  ECHO_MS,
  handleKey,
  handleMenu,
  listActions,
  menus,
  parseArgs,
  recordKeys,
  runAsked,
  tooltip,
} from "./runActions";
import { CLOSED_TERMINAL } from "./shellTerminal";
import { isShortcut } from "./shortcuts";
import { menuSet } from "./native";
import { saveSetting } from "./settingsList";
import { getState, setPersisted, setRuntime } from "./store";
import {
  assistantHasFocus,
  closeInFront,
  closeInTerminal,
  jumpTo,
  openTerminalTab,
  terminalHasFocus,
  toggleTerminal,
} from "./views";

vi.stubGlobal("window", { setTimeout: () => 0, clearTimeout: () => undefined });

const all = ACTIONS as readonly Action[];
const byId = (id: string) => all.find((a) => a.id === id)!;
const press = (key: string, code: string, over: object) => ({
  key,
  code,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  repeat: false,
  ...over,
});
const ctrlO = press("o", "KeyO", { ctrlKey: true });
const ctrlBackslash = press("\\", "Backslash", { ctrlKey: true });
const cli = { from: "cli" } as const;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(terminalHasFocus).mockReturnValue(false);
  vi.mocked(assistantHasFocus).mockReturnValue(false);
  vi.mocked(closeInTerminal).mockReturnValue(false);
  setRuntime((r) => ({ ...r, activeTab: "board", terminal: CLOSED_TERMINAL }));
});

describe("the list", () => {
  it("has unique kebab-case ids and shortcuts that read, and a description each", () => {
    expect(new Set(all.map((a) => a.id)).size).toBe(all.length);
    const shortcuts = all.flatMap((a) => (a.shortcut ? [a.shortcut] : []));
    expect(new Set(shortcuts).size).toBe(shortcuts.length);
    expect(shortcuts.filter((s) => !isShortcut(s))).toEqual([]);
    for (const a of all) {
      expect(a.id).toMatch(/^[a-z]+(-[a-z]+)*$/);
      expect(a.description).toMatch(/^[A-Z][^\n]+[^.]$/);
      // Given in order, so none that's required follows an optional one.
      expect(a.args.map((x) => !!x.optional)).toEqual(a.args.map((x) => !!x.optional).sort());
    }
  });

  it("puts in the menu, in its order, everything with a shortcut that has to work in a web page", () => {
    const shown = Object.values(menus()).map((groups) =>
      groups.map((g) => g.map((i) => `${i.title} ${i.accelerator}`)),
    );
    expect(shown).toEqual([
      [["Settings… Cmd+,"]],
      [["New Plan Cmd+N", "Open Location… Cmd+L"]],
      [
        [
          "Close Side Panel or Tab Cmd+W",
          "Next Tab Ctrl+L",
          "Previous Tab Ctrl+H",
          "Show or Hide Jira Cmd+J",
          "Show or Hide Terminal Ctrl+\\",
        ],
        ["Show or Hide Assistant Cmd+K", "Assistant: Start Fresh Shift+Cmd+K"],
        ["Back to Card Ctrl+O", "Forward to Card Ctrl+I", "Previous Card, or Back Again Ctrl+P"],
        [
          "New Terminal Tab Cmd+T",
          "Next Claude Needing You Ctrl+N",
          "Show the Planner Ctrl+.",
          "Tidy Up Cmd+F",
          "Reload Page Cmd+R",
        ],
      ],
      [["Close Window Shift+Cmd+W"]],
      [["Keyboard Shortcuts Cmd+/"]],
    ]);
  });

  it("makes tooltips of descriptions and shortcuts", () => {
    expect(tooltip("toggle-jira")).toBe("Show or hide Jira in the side panel, where you left it (⌘J)");
    expect(tooltip("check-github")).toBe("Check GitHub for changes to your PRs now");
  });
});

describe("keys", () => {
  it("runs a shortcut's action once, taking its repeats too", () => {
    expect(handleKey(ctrlO)).toBe(true);
    expect(handleKey({ ...ctrlO, repeat: true })).toBe(true);
    expect(jumpTo).toHaveBeenCalledTimes(1);
    expect(handleKey(press("o", "KeyO", {}))).toBe(false);
  });

  it("leaves the jump keys to the floating terminal, but not the key that hides it", () => {
    vi.mocked(terminalHasFocus).mockReturnValue(true);
    expect(handleKey(ctrlO)).toBe(false);
    expect(jumpTo).not.toHaveBeenCalled();
    const shown = () =>
      Object.fromEntries(
        menus()
          .view.flat()
          .map((i) => [i.id, i.accelerator]),
      );
    // The menu gets keys first, so it can't have them either.
    expect(shown()).toMatchObject({ "jump-back": undefined, "toggle-terminal": "Ctrl+\\" });
    vi.mocked(terminalHasFocus).mockReturnValue(false);
    expect(shown()).toMatchObject({ "jump-back": "Ctrl+O" });
    vi.mocked(terminalHasFocus).mockReturnValue(true);
    expect(handleKey(ctrlBackslash)).toBe(true);
    expect(toggleTerminal).toHaveBeenCalledTimes(1);
  });

  it("opens a terminal tab with ⌘T, in the terminal too", () => {
    vi.mocked(terminalHasFocus).mockReturnValue(true);
    expect(handleKey(press("t", "KeyT", { metaKey: true }))).toBe(true);
    expect(openTerminalTab).toHaveBeenCalledTimes(1);
  });

  it("leaves the assistant's editing keys to its box, whatever they're for, and takes the others there", () => {
    const next = () =>
      menus()
        .view.flat()
        .find((i) => i.id === "next-tab")?.accelerator;
    const ctrlL = press("l", "KeyL", { ctrlKey: true });
    vi.mocked(assistantHasFocus).mockReturnValue(true);
    expect([handleKey(ctrlL), next()]).toEqual([false, undefined]);
    expect(handleKey(ctrlO)).toBe(true);
    saveSetting("shortcuts", { "next-tab": { shortcut: "Ctrl+]" } });
    expect(next()).toBe("Ctrl+]");
    saveSetting("shortcuts", {});
    vi.mocked(assistantHasFocus).mockReturnValue(false);
    expect([handleKey(ctrlL), next()]).toEqual([true, "Ctrl+L"]);
  });

  it("drops the menu's echo of a key the page handled", () => {
    handleKey(ctrlBackslash, 1000);
    handleMenu("toggle-terminal", 1000 + ECHO_MS - 1);
    expect(toggleTerminal).toHaveBeenCalledTimes(1);
    handleMenu("jump-back", 1000 + ECHO_MS - 1);
    expect(jumpTo).toHaveBeenCalledTimes(1);
    handleMenu("toggle-terminal", 1000 + ECHO_MS + 1);
    expect(toggleTerminal).toHaveBeenCalledTimes(2);
  });

  it("leaves ⌘B to the page when no plan is in front", () => {
    const cmdB = press("b", "KeyB", { metaKey: true });
    expect(handleKey(cmdB)).toBe(false);
    setRuntime((r) => ({ ...r, activeTab: "story:abc123" }));
    expect(handleKey(cmdB)).toBe(true);
    expect(getState().r.planDrawer.abc123.hidden).toBe(true);
  });
});

describe("the user's shortcuts", () => {
  beforeEach(() => saveSetting("shortcuts", {}));
  const view = () =>
    menus()
      .view.flat()
      .map((i) => `${i.id} ${i.accelerator}`);

  it("are the ones that run, in the menu and in tooltips", () => {
    saveSetting("shortcuts", { "toggle-terminal": { shortcut: "Ctrl+T", leaveToTerminals: true } });
    expect(handleKey(ctrlBackslash)).toBe(false);
    const ctrlT = press("t", "KeyT", { ctrlKey: true });
    expect(handleKey(ctrlT)).toBe(true);
    expect(toggleTerminal).toHaveBeenCalledTimes(1);
    expect(view()).toContain("toggle-terminal Ctrl+T");
    expect(tooltip("toggle-terminal")).toMatch("(⌃T)");
    vi.mocked(terminalHasFocus).mockReturnValue(true);
    expect(handleKey(ctrlT)).toBe(false);
    expect(view()).toContain("toggle-terminal undefined");
  });

  it("put an action without a menu item in the menu, so it works in web pages too", () => {
    expect(view().join()).not.toMatch("page-back");
    saveSetting("shortcuts", { "page-back": { shortcut: "Cmd+[" } });
    expect(view()).toContain("page-back Cmd+[");
  });

  it("run nothing while one is recorded", async () => {
    await recordKeys(true);
    expect(menuSet).toHaveBeenLastCalledWith(expect.anything(), true);
    expect(handleKey(ctrlO)).toBe(false);
    await recordKeys(false);
    expect(menuSet).toHaveBeenLastCalledWith(expect.anything(), false);
    expect(handleKey(ctrlO)).toBe(true);
  });
});

describe("next and previous tab", () => {
  const shell = (n: number) => ({ id: `shell-${n}` });
  const settings = getState().p.settings;
  beforeEach(() => {
    setPersisted((p) => ({ ...p, settings: { ...settings, myPrsTab: true, plansTab: true } }));
    setRuntime((r) => ({
      ...r,
      tabs: [
        { kind: "story", id: "a" },
        { kind: "browser", id: "b", url: "https://x.io" },
      ],
      activeTab: "board",
      terminal: { open: false, tabs: [shell(1), shell(2), shell(3)], active: "shell-1" },
    }));
  });
  const go = async (id: string, times: number, now: () => string | null) => {
    const seen = [];
    for (let i = 0; i < times; i++) {
      await runAsked(id, [], cli);
      seen.push(now());
    }
    return seen;
  };
  const tab = () => getState().r.activeTab;
  const terminalTab = () => getState().r.terminal.active;

  it("go through the tab bar in its order, and round at the ends", async () => {
    expect(await go("next-tab", 4, tab)).toEqual(["mine", "story:a", "browser:b", "board"]);
    expect(await go("previous-tab", 4, tab)).toEqual(["browser:b", "story:a", "mine", "board"]);
    expect(terminalTab()).toBe("shell-1");
  });

  it("skip tabs that are off", async () => {
    setPersisted((p) => ({ ...p, settings: { ...p.settings, myPrsTab: false, plansTab: false } }));
    expect(await go("next-tab", 2, tab)).toEqual(["browser:b", "board"]);
  });

  it("go through the terminal's tabs while it's open, whatever has the focus", async () => {
    setRuntime((r) => ({ ...r, terminal: { ...r.terminal, open: true } }));
    expect(terminalHasFocus()).toBe(false);
    expect(await go("next-tab", 3, terminalTab)).toEqual(["shell-2", "shell-3", "shell-1"]);
    expect(await go("previous-tab", 2, terminalTab)).toEqual(["shell-3", "shell-2"]);
    expect(tab()).toBe("board");
  });

  it("stay in an open terminal with one tab, and say so to a Claude", async () => {
    setRuntime((r) => ({ ...r, terminal: { open: true, tabs: [shell(1)], active: "shell-1" } }));
    await expect(runAsked("next-tab", [], cli)).rejects.toThrow("no other tab");
    expect(tab()).toBe("board");
  });

  it("leave their own shortcuts to the terminal's program, but not one given to them", () => {
    const key = press("]", "BracketRight", { ctrlKey: true });
    const ctrlL = press("l", "KeyL", { ctrlKey: true });
    expect(handleKey(ctrlL)).toBe(true);
    expect(tab()).toBe("mine");
    saveSetting("shortcuts", { "next-tab": { shortcut: "Ctrl+]" } });
    vi.mocked(terminalHasFocus).mockReturnValue(true);
    setRuntime((r) => ({ ...r, terminal: { ...r.terminal, open: true } }));
    saveSetting("shortcuts", {});
    expect(handleKey(ctrlL)).toBe(false);
    saveSetting("shortcuts", { "next-tab": { shortcut: "Ctrl+]" } });
    expect(handleKey(key)).toBe(true);
    expect(terminalTab()).toBe("shell-2");
    saveSetting("shortcuts", {});
  });
});

describe("koda app", () => {
  it("reads arguments in order or by name", () => {
    const page = byId("open-web-page");
    expect(parseArgs(page, ["example.com", "tab"])).toEqual({ address: "example.com", in: "tab" });
    expect(parseArgs(page, ["in=tab", "https://x.io/?in=a"])).toEqual({ address: "https://x.io/?in=a", in: "tab" });
    expect(() => parseArgs(page, [])).toThrow("needs its address. Usage: koda app run open-web-page <address> [in]");
    expect(() => parseArgs(page, ["x.io", "window"])).toThrow("it's one of panel, tab");
    expect(() => parseArgs(page, ["x.io", "tab", "more"])).toThrow('doesn\'t take "more"');
  });

  it("says what it can't run", async () => {
    await expect(runAsked("nope", [], cli)).rejects.toThrow('Koda has no action "nope"');
    await expect(runAsked("close-window", [], cli)).rejects.toThrow("Only the user can run close-window (⇧⌘W)");
    await expect(runAsked("assistant-start-fresh", [], cli)).rejects.toThrow("Only the user");
    await expect(runAsked("toggle-claude", [], cli)).rejects.toThrow("No plan is in front.");
    vi.mocked(jumpTo).mockReturnValueOnce(false);
    await expect(runAsked("jump-back", [], cli)).rejects.toThrow("no card to go back to");
  });

  it("never closes a terminal tab, which would end the Claude asking", async () => {
    vi.mocked(closeInTerminal).mockReturnValue(true);
    await runAsked("close-panel-or-tab", [], cli);
    expect(closeInFront).toHaveBeenCalledTimes(1);
    expect(closeInTerminal).not.toHaveBeenCalled();
    handleMenu("close-panel-or-tab");
    expect(closeInTerminal).toHaveBeenCalledTimes(1);
    expect(closeInFront).toHaveBeenCalledTimes(1);
  });

  it("shows or hides as told, whatever it is now", async () => {
    await runAsked("toggle-terminal", ["hide"], cli);
    expect(toggleTerminal).not.toHaveBeenCalled();
    await runAsked("toggle-terminal", ["show"], cli);
    expect(toggleTerminal).toHaveBeenCalledTimes(1);
  });

  it("changes a setting to a value it takes, and no other", async () => {
    const settings = () => getState().p.settings;
    expect(await runAsked("change-setting", ["deep-review-effort", "max"], cli)).toBe("deep-review-effort is now max.");
    expect(settings().deep).toEqual({ model: "opus", effort: "max" });
    await expect(runAsked("change-setting", ["plans-tab", "maybe"], cli)).rejects.toThrow("takes one of: on, off");
    await expect(runAsked("change-setting", ["jira-board", "nope"], cli)).rejects.toThrow("https://");
    await expect(runAsked("change-setting", ["code-folder", "code"], cli)).rejects.toThrow("full path");
    // They go into every Claude's system prompt.
    await expect(runAsked("change-setting", ["planner-instructions", "x"], cli)).rejects.toThrow("isn't a setting");
  });

  it("lists actions with their shortcuts, and settings with their values", async () => {
    const { actions } = await listActions();
    expect(actions.find((a) => a.id === "toggle-jira")).toMatchObject({ title: "Show or Hide Jira", shortcut: "⌘J" });
    const { settings } = await listActions("change-setting");
    expect(settings?.find((s) => s.id === "plans-tab")).toMatchObject({ value: "on", values: ["on", "off"] });
  });
});
