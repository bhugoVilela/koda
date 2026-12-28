import { describe, expect, it } from "vitest";
import {
  clampHeight,
  claudeTabLabel,
  CLOSED_TERMINAL,
  editedLabel,
  restored,
  shellId,
  shellNumber,
  type ShellTerminalState,
  switched,
  tabLabel,
  toggled,
  withLabel,
  withoutTab,
  withTab,
} from "./shellTerminal";

describe("floating terminal", () => {
  const tab = (n: number) => ({ id: shellId(n) });
  const fresh = () => tab(9);
  const three: ShellTerminalState = { open: true, tabs: [tab(1), tab(2), tab(3)], active: shellId(2) };

  it("opens a tab the first time it's shown, and keeps the tabs when hidden", () => {
    const opened = toggled(CLOSED_TERMINAL, fresh);
    expect(opened).toEqual({ open: true, tabs: [tab(9)], active: "shell-9" });
    const hidden = toggled(opened, fresh);
    expect(hidden).toEqual({ ...opened, open: false });
    expect(toggled(hidden, fresh)).toEqual(opened);
  });

  it("shows the last active tab again", () => {
    const hidden = toggled(three, fresh);
    expect(toggled(hidden, fresh)).toEqual(three);
    // An active tab that has gone: the first.
    expect(toggled({ ...hidden, active: "shell-7" }, fresh).active).toBe("shell-1");
  });

  it("adds a tab last and shows it", () => {
    expect(withTab({ ...three, open: false }, tab(4))).toEqual({
      open: true,
      tabs: [tab(1), tab(2), tab(3), tab(4)],
      active: "shell-4",
    });
    expect(switched({ ...three, open: false }, "shell-3")).toEqual({ ...three, active: "shell-3" });
    expect(switched(three, "shell-8")).toBe(three);
  });

  it("closes a tab and picks the next one", () => {
    // The active one: the tab after it, or before it when it was last.
    expect(withoutTab(three, "shell-2")).toEqual({ open: true, tabs: [tab(1), tab(3)], active: "shell-3" });
    const last = { ...three, active: "shell-3" };
    expect(withoutTab(last, "shell-3").active).toBe("shell-2");
    // Another one: the active stays.
    expect(withoutTab(three, "shell-1")).toEqual({ open: true, tabs: [tab(2), tab(3)], active: "shell-2" });
    expect(withoutTab(three, "shell-8")).toBe(three);
  });

  it("hides when the last tab closes, and the next toggle opens a fresh one", () => {
    const one: ShellTerminalState = { open: true, tabs: [tab(1)], active: "shell-1" };
    const none = withoutTab(one, "shell-1");
    expect(none).toEqual({ open: false, tabs: [], active: null });
    expect(toggled(none, fresh)).toEqual({ open: true, tabs: [tab(9)], active: "shell-9" });
  });

  it("brings back the tabs a reload left, with any opened since", () => {
    const page: ShellTerminalState = { open: true, tabs: [tab(50)], active: "shell-50" };
    const back = restored(page, [{ id: "shell-3", label: "frontend#12", cwd: "/w" }, tab(1)]);
    expect(back.tabs.map((t) => t.id)).toEqual(["shell-1", "shell-3", "shell-50"]);
    expect(back.tabs[1]).toEqual({ id: "shell-3", label: "frontend#12", cwd: "/w" });
    expect(back.active).toBe("shell-50");
    expect(restored(CLOSED_TERMINAL, [tab(1), tab(2)])).toEqual({
      open: false,
      tabs: [tab(1), tab(2)],
      active: "shell-2",
    });
  });

  it("keys tabs so they never look like a Claude session", () => {
    expect(shellId(12)).toBe("shell-12");
    expect(shellNumber("shell-12")).toBe(12);
    expect(shellNumber("shell")).toBeNull();
    expect(shellNumber("0f3c2a1b-77aa-4e5d-9c1e-1234567890ab")).toBeNull();
    expect(/^[0-9a-f-]+$/i.test(shellId(Date.now()))).toBe(false);
  });

  it("names a tab by its label, then the program, then its folder", () => {
    expect(tabLabel({ id: "shell-1", label: "web#317" }, { cwd: "~/x", program: "vim" })).toBe("web#317");
    expect(tabLabel(tab(1), { cwd: "~/code/koda", program: "vim" })).toBe("vim");
    expect(tabLabel(tab(1), { cwd: "~/code/koda", program: null })).toBe("koda");
    expect(tabLabel(tab(1), { cwd: "~", program: null })).toBe("~");
    expect(tabLabel(tab(1), { cwd: "/", program: null })).toBe("/");
    expect(tabLabel({ id: "shell-1", cwd: "/Users/me/w/" })).toBe("w");
    expect(tabLabel(tab(1))).toBe("shell");
  });

  it("renames a tab, and goes back to its automatic name when the label is cleared", () => {
    const s: ShellTerminalState = {
      open: true,
      tabs: [tab(1), { id: "shell-2", label: "web#317", cwd: "/w" }],
      active: "shell-1",
    };
    const named = withLabel(s, "shell-1", "build");
    expect(named.tabs[0]).toEqual({ id: "shell-1", label: "build" });
    expect(tabLabel(named.tabs[0], { cwd: "~/x", program: "vim" })).toBe("build");
    // A given label is renamed like any other, and cleared back to the program or folder.
    const cleared = withLabel(named, "shell-2", null);
    expect(cleared.tabs[1]).toEqual({ id: "shell-2", cwd: "/w" });
    expect(tabLabel(cleared.tabs[1], { cwd: "~/x", program: "vim" })).toBe("vim");
    expect(tabLabel(cleared.tabs[1])).toBe("w");
    expect(cleared.active).toBe("shell-1");
    expect(withLabel(s, "shell-9", "x")).toBe(s);
  });

  it("turns a tab's edited name into a label, a clear, or no change", () => {
    const auto = tab(1);
    const given = { id: "shell-2", label: "web#317" };
    expect(editedLabel(auto, "vim", "  build ")).toBe("build");
    expect(editedLabel(given, "web#317", "review")).toBe("review");
    // Unchanged: the automatic name isn't pinned as a label.
    expect(editedLabel(auto, "vim", "vim")).toBeUndefined();
    expect(editedLabel(auto, "vim", " vim ")).toBeUndefined();
    expect(editedLabel(given, "web#317", "web#317")).toBeUndefined();
    // Emptied: back to the automatic name, or nothing to do without a label.
    expect(editedLabel(given, "web#317", "  ")).toBeNull();
    expect(editedLabel(auto, "vim", "")).toBeUndefined();
  });

  it("keeps a dragged height within the area", () => {
    expect(clampHeight(50, 800)).toBe(140);
    expect(clampHeight(500.4, 800)).toBe(500);
    expect(clampHeight(900, 800)).toBe(760);
  });
});

describe("a Claude's tab", () => {
  it("names a Claude tab for its PR or stack", () => {
    expect(claudeTabLabel([{ repo: "web", number: 317 }])).toBe("web#317");
    expect(
      claudeTabLabel([
        { repo: "backend", number: 10 },
        { repo: "backend", number: 12 },
        { repo: "backend", number: 15 },
      ]),
    ).toBe("backend#10 +2");
    expect(claudeTabLabel([])).toBe("claude");
  });
});
