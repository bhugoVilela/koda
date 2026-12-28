import { describe, expect, it } from "vitest";
import { commentableLines, extractPrRefs, jiraSprintUrl, shellEscape } from "./text";

describe("extractPrRefs", () => {
  it("finds links and short refs in order, once each", () => {
    const msg = `Stack for review, bottom up:
1. https://github.com/acme/api/pull/12
2. https://github.com/acme/api/pull/13/files
3. acme/web#7 (and again https://github.com/acme/api/pull/12)`;
    expect(extractPrRefs(msg)).toEqual(["acme/api#12", "acme/api#13", "acme/web#7"]);
  });

  it("ignores issue links and paths", () => {
    expect(extractPrRefs("https://github.com/acme/api/issues/3 src/a/b#4")).toEqual([]);
  });
});

describe("commentableLines", () => {
  it("collects right-side lines from hunks", () => {
    const patch = ["@@ -10,3 +10,4 @@ fn x", " ctx", "-old", "+new", "+added", " ctx2", "@@ -50 +51 @@", "+solo"].join(
      "\n",
    );
    const lines = commentableLines([{ filename: "a.ts", patch }]).get("a.ts")!;
    expect([...lines]).toEqual([10, 11, 12, 13, 51]);
  });
});

describe("jiraSprintUrl", () => {
  it("opens the board itself, trimming backlog and timeline links", () => {
    const board = "https://acme.atlassian.net/jira/software/c/projects/ABC/boards/12";
    expect(jiraSprintUrl(` ${board} `)).toBe(board);
    expect(jiraSprintUrl(`${board}/backlog`)).toBe(board);
    expect(jiraSprintUrl(`${board}/timeline/`)).toBe(board);
    expect(jiraSprintUrl(`${board}?quickFilter=3`)).toBe(`${board}?quickFilter=3`);
  });

  it("refuses anything that isn't an https URL", () => {
    expect(jiraSprintUrl("")).toBeNull();
    expect(jiraSprintUrl("acme.atlassian.net")).toBeNull();
    expect(jiraSprintUrl("http://acme.atlassian.net/jira")).toBeNull();
  });
});

describe("shellEscape", () => {
  it("escapes a dropped path the way a terminal does", () => {
    expect(shellEscape("/Users/me/Desktop/Screen Shot (2).png")).toBe("/Users/me/Desktop/Screen\\ Shot\\ \\(2\\).png");
    expect(shellEscape("/tmp/plain.png")).toBe("/tmp/plain.png");
  });
});
