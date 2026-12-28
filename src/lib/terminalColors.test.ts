import { describe, expect, it } from "vitest";
import { withAlpha } from "./terminalColors";

describe("withAlpha", () => {
  it("gives a hex colour an alpha xterm.js can read", () => {
    expect(withAlpha("#2f6fdd", 0.35)).toBe("#2f6fdd59");
    expect(withAlpha(" #4C8DFF ", 1)).toBe("#4c8dffff");
    expect(withAlpha("#abc", 0)).toBe("#aabbcc00");
  });

  it("keeps alpha between 0 and 1", () => {
    expect(withAlpha("#000000", 2)).toBe("#000000ff");
    expect(withAlpha("#000000", -1)).toBe("#00000000");
  });

  it("leaves other forms to xterm's default", () => {
    expect(withAlpha("rgb(1, 2, 3)", 0.5)).toBeUndefined();
    expect(withAlpha("color-mix(in srgb, #2f6fdd 35%, transparent)", 0.5)).toBeUndefined();
    expect(withAlpha("", 0.5)).toBeUndefined();
  });
});
