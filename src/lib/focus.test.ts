import { describe, expect, it } from "vitest";
import { moveFocus, type Grid } from "./focus";

const grid: Grid = [["a1", "a2", "a3"], [], ["c1"], ["d1", "d2"]];

describe("moveFocus", () => {
  it("starts at the first card when nothing is focused", () => {
    expect(moveFocus(grid, null, 0, 1)).toBe("a1");
    expect(moveFocus(grid, "gone", 1, 0)).toBe("a1");
    expect(moveFocus([[], []], null, 0, 1)).toBeNull();
  });

  it("moves up and down within a column and stops at its ends", () => {
    expect(moveFocus(grid, "a1", 0, 1)).toBe("a2");
    expect(moveFocus(grid, "a3", 0, 1)).toBe("a3");
    expect(moveFocus(grid, "a1", 0, -1)).toBe("a1");
  });

  it("moves across columns, skipping empty ones and keeping the row where it can", () => {
    expect(moveFocus(grid, "a3", 1, 0)).toBe("c1");
    expect(moveFocus(grid, "c1", 1, 0)).toBe("d1");
    expect(moveFocus(grid, "d2", -1, 0)).toBe("c1");
    expect(moveFocus(grid, "d2", 1, 0)).toBe("d2");
  });
});
