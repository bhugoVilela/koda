import { describe, expect, it } from "vitest";
import { currentFlags, flagsReply, kittyKey, popped, pushed, setFlags } from "./kittyKeys";

const key = (over: Partial<KeyboardEvent>) =>
  ({ key: "Enter", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false, ...over }) as const;

describe("kitty keyboard protocol", () => {
  it("is off until a program turns it on, and says so when asked", () => {
    expect(currentFlags([])).toBe(0);
    expect(flagsReply([])).toBe("\x1b[?0u");
    expect(flagsReply(pushed([], 5))).toBe("\x1b[?5u");
  });

  it("pushes and pops flags, popping one when no count is given", () => {
    const two = pushed(pushed([], 1), 5);
    expect(currentFlags(two)).toBe(5);
    expect(popped(two, 0)).toEqual([1]);
    expect(popped(two, 2)).toEqual([]);
    expect(popped(two, 9)).toEqual([]);
    expect(popped([], 1)).toEqual([]);
  });

  it("keeps at most 16 entries", () => {
    let stack: number[] = [];
    for (let i = 1; i <= 20; i++) stack = pushed(stack, i);
    expect(stack).toHaveLength(16);
    expect(currentFlags(stack)).toBe(20);
  });

  it("sets, adds and removes flags in effect", () => {
    expect(setFlags([], 1, 1)).toEqual([1]);
    expect(setFlags([1, 4], 1, 1)).toEqual([1, 1]);
    expect(setFlags([4], 1, 2)).toEqual([5]);
    expect(setFlags([5], 4, 3)).toEqual([1]);
  });

  it("sends Shift-Enter and Esc as CSI u once a program asks to disambiguate", () => {
    const on = pushed([], 5);
    expect(kittyKey(on, key({ shiftKey: true }))).toBe("\x1b[13;2u");
    expect(kittyKey(on, key({ key: "Escape" }))).toBe("\x1b[27u");
    // Enter stays Enter, and other keys are xterm's.
    expect(kittyKey(on, key({}))).toBeNull();
    expect(kittyKey(on, key({ key: "a" }))).toBeNull();
    expect(kittyKey(on, key({ shiftKey: true, altKey: true }))).toBeNull();
  });

  it("leaves every key to xterm in a plain shell", () => {
    expect(kittyKey([], key({ shiftKey: true }))).toBeNull();
    expect(kittyKey([], key({ key: "Escape" }))).toBeNull();
    expect(kittyKey(pushed([], 4), key({ shiftKey: true }))).toBeNull();
    expect(kittyKey(popped(pushed([], 5), 1), key({ shiftKey: true }))).toBeNull();
  });
});
