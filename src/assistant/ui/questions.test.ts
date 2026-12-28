import { describe, expect, test } from "vitest";

import type { QuestionItem } from "../model";
import { answerNow, answerWith, questionKey, reopen, startDraft, toggle, type QuestionDraft } from "./questions";

const options = (...labels: string[]) => labels.map((label) => ({ label, description: "" }));
const item: QuestionItem = {
  kind: "question",
  id: "q",
  state: "asking",
  questions: [
    { text: "Which colour?", header: "Colour", options: options("Blue", "Green", "Red"), multi: false },
    { text: "Which fruits?", header: "Fruits", options: options("Apple", "Pear", "Plum"), multi: true },
  ],
};
const key = (k: string, over = {}) => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...over,
});
const press = (d: QuestionDraft, ...keys: string[]) => keys.reduce((d, k) => questionKey(d, item, key(k)) ?? d, d);
const second = () => answerWith(startDraft(item), "Green").draft;

describe("answering a question's card", () => {
  test("arrows and numbers move between options, around the ends", () => {
    const d = startDraft(item);
    expect(answerNow(d, item)).toBe("Blue");
    expect(answerNow(press(d, "ArrowDown"), item)).toBe("Green");
    expect(answerNow(press(d, "ArrowUp"), item)).toBe("Red");
    expect(answerNow(press(d, "2"), item)).toBe("Green");
  });

  test("other keys are the input's: a number past the options, shortcuts, letters", () => {
    const d = startDraft(item);
    for (const k of ["4", "0", "a", " ", "ArrowLeft", "Enter"]) expect(questionKey(d, item, key(k)), k).toBeNull();
    expect(questionKey(d, item, key("1", { metaKey: true }))).toBeNull();
  });

  test("with several to pick, numbers and Space tick, and ⏎ takes what's ticked in the options' order", () => {
    const d = press(second(), "3", "1");
    expect(answerNow(d, item)).toBe("Apple, Plum");
    expect(answerNow(press(d, "1"), item)).toBe("Plum");
    expect(answerNow(press(second(), "ArrowDown", " "), item)).toBe("Pear");
    // Nothing ticked: the one the keys are on.
    expect(answerNow(press(second(), "ArrowDown"), item)).toBe("Pear");
  });

  test("typed words are the answer, added to what's ticked", () => {
    expect(answerNow(startDraft(item), item, " Purple ")).toBe("Purple");
    expect(answerNow(toggle(second(), 0), item, "figs")).toBe("Apple, figs");
  });

  test("each answer moves to the next question; the last gives them all, in order", () => {
    const one = answerWith(startDraft(item), "Green");
    expect(one.done).toBeNull();
    expect(one.draft).toMatchObject({ at: 1, cursor: 0, ticked: [] });
    expect(answerWith(one.draft, "Pear").done).toEqual(["Green", "Pear"]);
  });

  test("← goes back to answer again, and then on to the one still open", () => {
    const back = press(second(), "ArrowLeft");
    expect(back.at).toBe(0);
    expect(back.answers).toEqual([undefined, undefined]);
    expect(reopen(second(), 1)).toEqual(second());
    expect(answerWith(answerWith(back, "Red").draft, "Plum").done).toEqual(["Red", "Plum"]);
  });
});
