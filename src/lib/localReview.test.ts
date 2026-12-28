import { describe, expect, it, vi } from "vitest";

vi.mock("./native", () => ({
  run: vi.fn(),
  runOk: vi.fn(),
  storeRead: vi.fn(async () => null),
  storeWrite: vi.fn(async () => undefined),
  storeDir: vi.fn(async () => "/data"),
}));
vi.mock("./views", () => ({ sendToTaskClaude: vi.fn(async () => true) }));
vi.mock("./repos", () => ({ expandHome: vi.fn(async (p: string) => p.replace("~", "/home/me")) }));

(globalThis as unknown as { window: unknown }).window = globalThis;

const native = await import("./native");
const views = await import("./views");
const {
  localCommentsLine,
  localCommentsMessage,
  localReviewDir,
  parseComments,
  parseStatus,
  prBase,
  prBranches,
  sendLocalComments,
} = await import("./localReview");

const comment = (file: string, line: number, text: string, side: "new" | "old" = "new") => ({
  id: `${file}:${line}`,
  file,
  line,
  side,
  text,
  at: "2026-12-18T10:00:00.000Z",
});

describe("local review", () => {
  it("bases the branch on its live PR's base, else the worktree's one PR, else the default branch", () => {
    const stack = [
      { number: 1, baseRef: "main", headRef: "feat/a" },
      { number: 2, baseRef: "feat/a", headRef: "feat/b" },
    ];
    expect(prBase("feat/b", stack)).toBe("feat/a");
    expect(prBase("feat/a", stack)).toBe("main");
    expect(prBase("feat/c", stack)).toBeNull();
    expect(prBase("feat/c", [stack[1]])).toBe("feat/a");
    expect(prBase(null, [])).toBeNull();
  });

  it("takes PRs' branches from followed PRs, else from their states", () => {
    const target = { repo: "acme/web", prs: [1, 2, 3] };
    const followed = { "acme/web#1": { baseRef: "main", headRef: "feat/a" } };
    const states = { "acme/web#2": { baseRef: "feat/a", headRef: "feat/b" }, "acme/web#3": {} };
    expect(prBranches(target, [followed, states])).toEqual([
      { number: 1, baseRef: "main", headRef: "feat/a" },
      { number: 2, baseRef: "feat/a", headRef: "feat/b" },
    ]);
  });

  it("reads which files are uncommitted and which untracked from git status", () => {
    const z = [" M src/a.ts", "A  src/new.ts", "R  src/to.ts", "src/from.ts", "?? notes.md", "?? dir/x.ts", ""].join(
      "\0",
    );
    const { changed, untracked } = parseStatus(z);
    expect([...changed]).toEqual(["src/a.ts", "src/new.ts", "src/to.ts"]);
    expect(untracked).toEqual(["notes.md", "dir/x.ts"]);
  });

  it("keeps a worktree's comments in a folder named after its path", () => {
    expect(localReviewDir("~/code/worktrees/web-feat")).toBe("local-review/code-worktrees-web-feat");
    expect(localReviewDir("/Users/me/w t/web")).toBe("local-review/Users-me-w-t-web");
  });

  it("reads saved comments, leaving out broken ones", () => {
    const ok = comment("a.ts", 3, "Rename this");
    expect(parseComments(JSON.stringify({ comments: [ok, { id: "x", file: "b.ts" }] }))).toEqual([ok]);
    expect(parseComments("not json")).toEqual([]);
    expect(parseComments(null)).toEqual([]);
  });

  it("sends the prompt and each comment's file:line and text, nothing else", () => {
    const msg = localCommentsMessage("  Fix these please. ", [
      comment("src/a.ts", 12, "Use the helper.\n"),
      comment("src/b.ts", 4, "Why remove this?", "old"),
    ]);
    expect(msg).toBe(
      [
        "Fix these please.",
        "",
        "1. `src/a.ts:12`",
        "",
        "Use the helper.",
        "",
        "2. `src/b.ts:4` (a removed line: its number in the base)",
        "",
        "Why remove this?",
      ].join("\n"),
    );
    expect(localCommentsMessage("", [comment("a", 1, "x")]).split("\n")[0]).toBe(
      "Please address these review comments.",
    );
    expect(localCommentsLine("Fix\nthese", 2, "~/wt", "/data/f.md")).toBe(
      "Fix these My 2 review comments on your changes in ~/wt are in /data/f.md.",
    );
  });

  it("writes the message to a file and points the subtask's Claude to it", async () => {
    const target = { story: "s1", node: "n1", worktree: "~/wt", repo: "acme/web", prs: [] };
    expect(await sendLocalComments(target, "Go.", [comment("a.ts", 1, "Hm")])).toBe(true);
    const [name, body] = vi.mocked(native.storeWrite).mock.calls[0];
    expect(name).toMatch(/^local-review\/wt\/sent\/.*\.md$/);
    expect(body).toBe("Go.\n\n1. `a.ts:1`\n\nHm");
    expect(views.sendToTaskClaude).toHaveBeenCalledWith(
      "s1",
      "n1",
      `Go. My review comment on your changes in ~/wt is in /data/${name}.`,
      "Send to Claude",
    );
  });
});
