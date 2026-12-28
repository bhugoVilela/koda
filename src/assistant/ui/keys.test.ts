import { describe, expect, test } from "vitest";

import { shortcutFrom } from "../../lib/shortcuts";
import { deletion, SHELL_SHORTCUTS, shellKey } from "./keys";

const key = (over: object) => ({ key: "w", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, ...over });

/** The text after the key, with `|` as the caret (two of them: a selection). */
function press(k: "word" | "line", marked: string) {
  const start = marked.indexOf("|");
  const end = Math.max(start, marked.lastIndexOf("|") - 1);
  const text = marked.replaceAll("|", "");
  const cut = deletion(k, text, start, end);
  return cut && `${text.slice(0, cut[0])}|${text.slice(cut[1])}`;
}

describe("the shell's keys", () => {
  test("Control and the letter alone", () => {
    expect(shellKey(key({}))).toBe("word");
    expect(shellKey(key({ key: "U" }))).toBe("line");
    expect(shellKey(key({ key: "l" }))).toBe("clear");
    expect(shellKey(key({ key: "k" }))).toBeNull();
    expect(shellKey(key({ ctrlKey: false, metaKey: true }))).toBeNull();
    expect(shellKey(key({ shiftKey: true }))).toBeNull();
    expect(shellKey(key({ altKey: true }))).toBeNull();
  });

  test("Ctrl with an arrow moves by a word, and with ⇧ selects", () => {
    expect(shellKey(key({ key: "ArrowLeft" }))).toBe("left");
    expect(shellKey(key({ key: "ArrowRight" }))).toBe("right");
    expect(shellKey(key({ key: "ArrowLeft", shiftKey: true }))).toBe("select-left");
    expect(shellKey(key({ key: "ArrowRight", shiftKey: true }))).toBe("select-right");
    expect(shellKey(key({ key: "ArrowLeft", ctrlKey: false, altKey: true }))).toBeNull();
    expect(shellKey(key({ key: "ArrowUp" }))).toBeNull();
  });

  test("are the same ones as shortcuts", () => {
    const keys = [..."abcdefghijklmnopqrstuvwxyz", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"];
    const all = keys.flatMap((k) => [false, true].map((shiftKey) => ({ ...key({ key: k, shiftKey }), code: k })));
    const own = all.filter((e) => shellKey(e)).map(shortcutFrom);
    expect(own.sort()).toEqual([...SHELL_SHORTCUTS].sort());
  });

  test("Ctrl-W deletes the word before the caret, and the whitespace after it first", () => {
    expect(press("word", "one two|")).toBe("one |");
    expect(press("word", "one two  |three")).toBe("one |three");
    expect(press("word", "one tw|o")).toBe("one |o");
    expect(press("word", "see src/a.ts|")).toBe("see |");
    expect(press("word", "one\ntwo|")).toBe("one\n|");
    expect(press("word", "one\n|two")).toBe("|two");
    expect(press("word", "  |")).toBe("|");
    expect(press("word", "|one")).toBeNull();
  });

  test("Ctrl-U deletes to the start of the caret's line only", () => {
    expect(press("line", "one two|")).toBe("|");
    expect(press("line", "one\ntwo th|ree\nfour")).toBe("one\n|ree\nfour");
    expect(press("line", "one\n|two")).toBeNull();
    expect(press("line", "|one")).toBeNull();
  });

  test("a selection is what's deleted", () => {
    expect(press("word", "one t|w|o")).toBe("one t|o");
    expect(press("line", "one\nt|w|o")).toBe("one\nt|o");
  });
});
