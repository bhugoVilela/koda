import { describe, expect, it } from "vitest";
import {
  checkText,
  doneWorktrees,
  freeingText,
  isSafe,
  losses,
  lossesText,
  measuredAt,
  prsText,
  sizeText,
  splitSubtasks,
  withProgress,
  type StorageOverview,
  type StorageSubtask,
  type StorageWorktree,
  type WorktreeCheck,
} from "./storage";

const check = (c: Partial<WorktreeCheck> = {}): WorktreeCheck => ({
  changes: 0,
  files: [],
  unpushed: 0,
  lost: 0,
  merged: null,
  mark: "m",
  error: null,
  ...c,
});
const tree = (path: string, w: Partial<StorageWorktree> = {}): StorageWorktree => ({
  path,
  name: "api",
  repo: "acme/api",
  branch: "feat/x",
  blocked: null,
  ...w,
});
const subtask = (id: string, s: Partial<StorageSubtask> = {}): StorageSubtask => ({
  id,
  title: id,
  status: "done",
  prs: [],
  folder: `/t/${id}`,
  worktrees: [],
  ...s,
});
const size = (bytes: number, at = 1) => ({ bytes, at });

describe("sizes", () => {
  it("says what isn't measured yet", () => {
    expect(sizeText(["/a", "/b"], {})).toBe("…");
    expect(sizeText(["/a", "/b"], { "/a": size(2e9) })).toBe("2.0 GB+");
    expect(sizeText(["/a", "/b"], { "/a": size(2e9), "/b": size(5e8) })).toBe("2.5 GB");
  });
  it("is as old as its oldest part", () => {
    expect(measuredAt(["/a", "/b"], { "/a": size(1, 20), "/b": size(1, 10) })).toBe(10);
    expect(measuredAt(["/a"], {})).toBeNull();
  });
  it("lists the big first, and folds small folders without worktrees", () => {
    const plan = {
      id: "p",
      title: "P",
      subtasks: [
        subtask("empty"),
        subtask("notes", { status: "todo" }),
        subtask("tree", { worktrees: [tree("/t/tree/api")] }),
      ],
    };
    const { shown, small } = splitSubtasks(plan, { "/t/notes": size(3e6), "/t/tree/api": size(2e9) });
    expect(shown.map((s) => s.id)).toEqual(["tree", "notes"]);
    expect(small.map((s) => s.id)).toEqual(["empty"]);
  });
  it("says what is still being deleted", () => {
    expect([null, 0, 2.1e9].map(freeingText)).toEqual(["", "Freeing space…", "Freeing 2.1 GB…"]);
  });
  it("fill in as they arrive", () => {
    const start: StorageOverview = { plans: [], claudes: [], sizes: {}, checks: {}, measuring: false, freeing: null };
    const p = { key: "/a", size: size(1), check: null, done: 1, total: 2, finished: false };
    const one = withProgress(start, p);
    expect(one).toMatchObject({ measuring: true, sizes: { "/a": size(1) }, checks: {} });
    const two = withProgress(one, { ...p, size: null, check: check() });
    expect(two.checks["/a"]).toEqual(check());
    expect(withProgress(two, { ...p, key: null, size: null, finished: true })).toEqual({ ...two, measuring: false });
  });
});

describe("safety", () => {
  it("counts the unknown as unsafe", () => {
    expect(isSafe(undefined)).toBe(false);
    expect(isSafe(check({ error: "not a git repository" }))).toBe(false);
    expect(isSafe(check({ unpushed: 1 }))).toBe(false);
    expect(isSafe(check())).toBe(true);
  });
  it("is said in a few words", () => {
    expect(checkText(check())).toBe("Nothing to lose");
    expect(checkText(check({ changes: 1, unpushed: 2 }))).toBe("1 uncommitted file · 2 unpushed commits");
    expect(checkText(check({ merged: 123 }))).toBe("Merged in #123");
    expect(checkText(check({ merged: 123, changes: 1 }))).toBe("Merged in #123 · 1 uncommitted file");
  });
  it("names what is lost, and what stays on the branch", () => {
    const c = check({ changes: 3, files: ["a.ts", "b.ts"], unpushed: 3, lost: 1 });
    expect(losses(tree("/a"), c)).toEqual({
      lost: ["Loses 3 uncommitted files: a.ts, b.ts, 1 more", "Loses 1 commit on no branch or remote"],
      kept: "Keeps 2 unpushed commits, on the branch feat/x in your clone",
    });
    expect(losses(tree("/a"), check())).toEqual({ lost: [], kept: null });
  });
  it("sums up what several lose, without what a branch keeps", () => {
    expect(lossesText([check(), check({ unpushed: 4 })])).toBeNull();
    expect(lossesText([check({ unpushed: 2, lost: 2 }), check({ unpushed: 4 })])).toBe(
      "1 worktree would lose work for good: 2 commits on no branch or remote.",
    );
    expect(lossesText([check({ changes: 1 }), check({ changes: 2, unpushed: 1, lost: 1 })])).toBe(
      "2 worktrees would lose work for good: 3 uncommitted files and 1 commit on no branch or remote.",
    );
  });
});

describe("prsText", () => {
  const prs = (...states: (string | null)[]) => states.map((state, i) => ({ repo: "acme/api", number: i + 1, state }));
  it.each([
    [prs(), null],
    [prs("merged"), "1 PR merged"],
    [prs("closed", "closed"), "2 PRs closed"],
    [prs("merged", "approved", "closed"), "1 of 3 PRs merged, 1 open, 1 closed"],
    [prs("waiting"), "1 PR open"],
    [prs(null, null), "2 PRs, state not known"],
  ])("%j", (list, text) => expect(prsText(list)).toBe(text));
});

it("offers only done subtasks' worktrees at once", () => {
  const w = (p: string) => ({ worktrees: [tree(p)] });
  const subtasks = [
    subtask("a", w("/a")),
    subtask("b", { status: "in_review", ...w("/b") }),
    subtask("gone", { status: null, ...w("/c") }),
  ];
  expect(doneWorktrees([{ id: "p", title: "P", subtasks }]).map((r) => r.worktree.path)).toEqual(["/a"]);
});
