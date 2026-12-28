import { expect, it, vi } from "vitest";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn(), revealItemInDir: vi.fn() }));

import { justFinished, looked, NOT_RUN } from "./setupCommand";

/** Which looks say it finished; `x` is a look that finds something running, `.` the prompt. */
function finishes(looks: string) {
  let w = NOT_RUN;
  return [...looks].flatMap((c, i) => {
    w = looked(w, c === "x");
    return justFinished(w) ? [i] : [];
  });
}

it("finishes once, two looks after the command stops", () => {
  expect(finishes("..xxx.....")).toEqual([6]);
});

it("isn't fooled by the moment between two commands", () => {
  expect(finishes("xx.xx..")).toEqual([6]);
});

it("gives a command too quick to see ten looks", () => {
  expect(finishes(".".repeat(20))).toEqual([9]);
});
