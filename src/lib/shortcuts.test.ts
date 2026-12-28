import { describe, expect, it } from "vitest";
import { isShortcut, type KeyPress, matches, shortcutFrom, shortcutLabel } from "./shortcuts";

const press = (key: string, code: string, over: Partial<KeyPress> = {}): KeyPress => ({
  key,
  code,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...over,
});
const ctrl = { ctrlKey: true };

describe("matches", () => {
  it("wants exactly its modifiers", () => {
    expect(matches("Ctrl+O", press("o", "KeyO", ctrl))).toBe(true);
    for (const over of [{}, { metaKey: true }, { ...ctrl, metaKey: true }, { ...ctrl, altKey: true }]) {
      expect(matches("Ctrl+O", press("o", "KeyO", over))).toBe(false);
    }
    expect(matches("Shift+Cmd+K", press("K", "KeyK", { metaKey: true, shiftKey: true }))).toBe(true);
    expect(matches("Cmd+K", press("K", "KeyK", { metaKey: true, shiftKey: true }))).toBe(false);
  });

  it("goes by the letter, or the key's place when there's no Latin one", () => {
    expect(matches("Ctrl+O", press("r", "KeyO", ctrl))).toBe(false);
    expect(matches("Ctrl+O", press("o", "KeyS", ctrl))).toBe(true);
    expect(matches("Ctrl+O", press("щ", "KeyO", ctrl))).toBe(true);
  });

  it("tells Tab from Ctrl-I, which a terminal can't", () => {
    expect(matches("Ctrl+I", press("Tab", "Tab", ctrl))).toBe(false);
    expect(matches("Ctrl+I", press("Tab", "Tab"))).toBe(false);
    expect(matches("Ctrl+Tab", press("i", "KeyI", ctrl))).toBe(false);
    expect(matches("Ctrl+Tab", press("Tab", "Tab"))).toBe(false);
  });

  it("finds Control-backslash on other layouts, by its character or its place", () => {
    expect(matches("Ctrl+\\", press("\\", "Backslash", ctrl))).toBe(true);
    expect(matches("Ctrl+\\", press("\\", "IntlBackslash", ctrl))).toBe(true);
    expect(matches("Ctrl+\\", press("#", "Backslash", ctrl))).toBe(true);
    expect(matches("Ctrl+\\", press("\\", "Backslash", { metaKey: true }))).toBe(false);
  });
});

it("shows shortcuts as macOS does", () => {
  expect(["Shift+Cmd+K", "Ctrl+\\", "Cmd+,", "Alt+Ctrl+Left"].map(shortcutLabel)).toEqual(["⇧⌘K", "⌃\\", "⌘,", "⌃⌥←"]);
});

it("tells a shortcut from other text", () => {
  for (const ok of ["Cmd+K", "Shift+Cmd+W", "Ctrl+\\", "F5"]) expect(isShortcut(ok)).toBe(true);
  for (const no of ["", "Cmd", "Cmd+", "Cmd+k", "Meta+K", "Cmd+Cmd+K", "Cmd+Foo"]) expect(isShortcut(no)).toBe(false);
});

it("reads the shortcut a key press is", () => {
  const presses: [KeyPress, string][] = [
    [press("k", "KeyK", { metaKey: true }), "Cmd+K"],
    [press("K", "KeyK", { metaKey: true, shiftKey: true }), "Shift+Cmd+K"],
    [press("ø", "KeyO", { altKey: true, ctrlKey: true }), "Ctrl+Alt+O"],
    [press("щ", "KeyO", ctrl), "Ctrl+O"],
    [press("!", "Digit1", { metaKey: true, shiftKey: true }), "Shift+Cmd+1"],
    [press("{", "BracketLeft", { metaKey: true, shiftKey: true }), "Shift+Cmd+["],
    [press("ArrowLeft", "ArrowLeft", ctrl), "Ctrl+Left"],
    [press(" ", "Space", ctrl), "Ctrl+Space"],
    [press("Tab", "Tab", ctrl), "Ctrl+Tab"],
    [press("Tab", "Tab", { ctrlKey: true, shiftKey: true }), "Ctrl+Shift+Tab"],
    [press("F5", "F5"), "F5"],
  ];
  for (const [e, shortcut] of presses) {
    expect(shortcutFrom(e)).toBe(shortcut);
    expect(isShortcut(shortcut)).toBe(true);
    expect(matches(shortcut, e)).toBe(true);
  }
  expect(shortcutFrom(press("Meta", "MetaLeft", { metaKey: true }))).toBeNull();
});
