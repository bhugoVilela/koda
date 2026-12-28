import { describe, expect, it } from "vitest";
import { linkTarget } from "./links";

describe("linkTarget", () => {
  it("opens http(s) pages in the side panel", () => {
    expect(linkTarget("https://github.com/acme/api/pull/12", false)).toBe("panel");
    expect(linkTarget("https://acme.atlassian.net/browse/ABC-1", false)).toBe("panel");
    expect(linkTarget("http://localhost:3000/", false)).toBe("panel");
  });

  it("sends a ⌘-clicked link to the system browser", () => {
    expect(linkTarget("https://github.com/acme/api/pull/12", true)).toBe("system");
    expect(linkTarget("https://acme.atlassian.net/browse/ABC-1", true)).toBe("system");
  });

  it("leaves other schemes to the system", () => {
    expect(linkTarget("file:///Users/me/a.txt", false)).toBe("system");
    expect(linkTarget("vscode://file/Users/me/a.ts:3", false)).toBe("system");
    expect(linkTarget("mailto:me@example.com", false)).toBe("system");
  });

  it("opens nothing for what isn't a full URL", () => {
    expect(linkTarget("not a url", false)).toBeNull();
    expect(linkTarget("docs/plans.md", false)).toBeNull();
    expect(linkTarget("#heading", true)).toBeNull();
  });
});
