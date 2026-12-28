import { describe, expect, it, vi } from "vitest";
import type { Finding, PrSnapshot, Round } from "./types";

vi.mock("./native", () => ({
  collectRules: vi.fn(),
  kill: vi.fn(),
  spawn: vi.fn(),
  pathExists: vi.fn(),
  runOk: vi.fn(),
  findClone: vi.fn(),
  storeDir: vi.fn(),
}));
const { followUpPrompt, formatDiscussion, keepIdsApart } = await import("./reviewer");

const human = (login: string) => ({ login, isBot: false });
const bot = (login: string) => ({ login, isBot: true });

describe("formatDiscussion", () => {
  it("includes comments, review summaries and threads, without bots", () => {
    const text = formatDiscussion({
      comments: [
        { author: human("alice"), body: "Ready for review", createdAt: "2026-11-25T10:00:00Z" },
        { author: bot("ci[bot]"), body: "Coverage 80%", createdAt: "2026-11-25T10:01:00Z" },
      ],
      reviews: [
        { author: human("bob"), state: "CHANGES_REQUESTED", body: "Needs a test", submittedAt: "2026-11-25T11:00:00Z" },
      ],
      threads: [
        {
          id: "T1",
          isResolved: true,
          isOutdated: false,
          path: "src/a.ts",
          line: 12,
          diffHunk: "",
          comments: [
            { id: "c1", databaseId: 1, url: "", author: human("bob"), body: "Why sync?", createdAt: "x" },
            { id: "c2", databaseId: 2, url: "", author: human("alice"), body: "Fixed in abc", createdAt: "y" },
          ],
        },
      ],
    });
    expect(text).toContain("@alice (2026-11-25):\nReady for review");
    expect(text).not.toContain("Coverage");
    expect(text).toContain("@bob changes requested (2026-11-25):\nNeeds a test");
    expect(text).toContain("src/a.ts:12 (resolved)\n  @bob: Why sync?\n  @alice: Fixed in abc");
  });

  it("drops the oldest entries when it gets long", () => {
    const comments = Array.from({ length: 60 }, (_, i) => ({
      author: human("alice"),
      body: `comment ${i} ${"x".repeat(1400)}`,
      createdAt: "2026-11-25T10:00:00Z",
    }));
    const text = formatDiscussion({ comments, reviews: [], threads: [] });
    expect(text.length).toBeLessThan(42_000);
    expect(text).toContain("comment 59 ");
    expect(text).not.toContain("comment 0 ");
  });

  it("says when there is nothing yet", () => {
    expect(formatDiscussion({ comments: [], reviews: [], threads: [] })).toBe("(no discussion yet)");
  });
});

describe("followUpPrompt", () => {
  const finding = (id: string, more: Partial<Finding> = {}): Finding => ({
    id,
    severity: "low",
    title: `Title ${id}`,
    file: "a.ts",
    line: 1,
    explanation: "Why",
    suggestion: null,
    comment: "C",
    status: "new",
    ...more,
  });
  const pr = { owner: "acme", repo: "web", number: 7, title: "T", author: human("ann"), headSha: "h", baseRef: "main" };

  it("gives dismissed findings apart, with their reason, and changed ones as they now are", () => {
    const previous = {
      meta: { round: 1, sha: "old" },
      result: {
        findings: [
          finding("F1", { title: "Renamed", conversation: { was: { title: "Title F1" }, at: "t" } }),
          finding("F2", { conversation: { dismissed: { reason: "Handled upstream", at: "t" }, at: "t" } }),
        ],
      },
    } as unknown as Round;
    const text = followUpPrompt(pr as unknown as PrSnapshot, "", null, previous, null);
    const [open, dismissed] = text.split("Findings the reviewer dismissed");
    expect(open).toContain('"title": "Renamed"');
    expect(open).not.toContain("F2");
    expect(dismissed).toContain("Don't raise them again unless the new changes make them matter");
    expect(dismissed).toContain('"reason": "Handled upstream"');
    expect(
      followUpPrompt(
        pr as unknown as PrSnapshot,
        "",
        null,
        { ...previous, result: { findings: [finding("F1")] } } as unknown as Round,
        null,
      ),
    ).not.toContain("dismissed");
  });
});

describe("keepIdsApart", () => {
  const f = (id: string, status: Finding["status"]) => ({ id, status }) as Finding;
  it("renames a new finding that takes a used id, and keeps one the last round left open", () => {
    const previous = { result: { findings: [f("F1", "fixed"), f("F2", "new")] } } as unknown as Round;
    const now = [f("F1", "new"), f("F2", "new"), f("F3", "new")];
    expect(keepIdsApart(now, previous, ["F1", "F2"]).map((x) => [x.id, x.status])).toEqual([
      ["F4", "new"],
      ["F2", "still_open"],
      ["F3", "new"],
    ]);
  });
});
