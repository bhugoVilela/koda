import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrSnapshot, Round } from "./types";

vi.mock("./native", () => ({
  storeRead: vi.fn(async () => null),
  storeWrite: vi.fn(async () => undefined),
  storeAppend: vi.fn(async () => undefined),
  storeDir: vi.fn(async () => "/home/me/.review-assistant-app"),
  pathExists: vi.fn(async () => true),
  run: vi.fn(),
  runOk: vi.fn(),
  findClone: vi.fn(),
  collectRules: vi.fn(),
  kill: vi.fn(),
  spawn: vi.fn(),
}));
vi.mock("./github", async (importOriginal) => ({
  parseKey: (await importOriginal<typeof import("./github")>()).parseKey,
  prKeyFromUrl: (await importOriginal<typeof import("./github")>()).prKeyFromUrl,
  GitHubError: (await importOriginal<typeof import("./github")>()).GitHubError,
  UNREACHABLE: 0,
  whyUnreachable: vi.fn(async () => "Couldn't reach GitHub."),
  fetchPr: vi.fn(),
  compareFiles: vi.fn(async () => [{ filename: "a.ts", patch: "@@ -1 +1,2 @@\n x\n+y" }]),
  postReview: vi.fn(),
  searchPrs: vi.fn(),
  myTeamsOrNone: vi.fn(async () => []),
  searchMyPrs: vi.fn(async () => []),
  fetchThreads: vi.fn(async () => new Map()),
  viewerLogin: vi.fn(async () => "me"),
  prBody: vi.fn(),
}));
vi.mock("./repos", () => ({
  ensureWorktree: vi.fn(),
  removeWorktree: vi.fn(async () => undefined),
  worktreePath: vi.fn(),
}));
vi.mock("./setup", () => ({ runChecks: vi.fn(async () => []), blocking: () => false }));
vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(async () => true),
  requestPermission: vi.fn(),
  sendNotification: vi.fn(),
}));

(globalThis as unknown as { window: unknown }).window = globalThis;

const github = await import("./github");
const native = await import("./native");
const {
  post,
  approveSuggested,
  poll,
  classifyAll,
  openReviewInPanel,
  openPanel,
  closePanel,
  watchPanel,
  reviewMine,
  clearOverridesForTests,
  UNDO_MS,
} = await import("./app");
const { getState, setPersisted, setRuntime, dismissToast } = await import("./store");

const KEY = "acme/api#1";
const pr: PrSnapshot = {
  key: KEY,
  id: "PR_1",
  owner: "acme",
  repo: "api",
  number: 1,
  title: "t",
  url: "https://github.com/acme/api/pull/1",
  state: "OPEN",
  isDraft: false,
  author: { login: "alice", isBot: false },
  createdAt: "2026-11-01T00:00:00Z",
  updatedAt: "2026-11-01T00:00:00Z",
  headSha: "sha1",
  baseRef: "main",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  requestedUsers: ["me"],
  myRequestAt: "2026-11-01T00:00:00Z",
  readyAt: null,
  myLatestReview: null,
  opinions: [],
  latestReviews: [],
  threads: [],
};
const round = {
  meta: { round: 1, sha: "sha1", model: "sonnet", mode: "quick" },
  result: {
    verdict: "needs_changes",
    risk: "low",
    summary: "",
    whereToLook: [],
    questions: [],
    findings: [
      {
        id: "F1",
        severity: "medium",
        title: "a",
        file: "a.ts",
        line: 2,
        explanation: "",
        suggestion: null,
        comment: "fix",
        status: "new",
      },
      {
        id: "F2",
        severity: "nit",
        title: "b",
        file: "a.ts",
        line: 1,
        explanation: "",
        suggestion: null,
        comment: "nit",
        status: "new",
      },
    ],
  },
} as unknown as Round;

// Which list the PR is on: toReview, waiting (on the author) or hidden.
const group = () => classifyAll(getState().p.prs).get(KEY)?.c.list;
const lastToast = () => getState().r.toasts.at(-1);
/** Let pending promises (the mocked GitHub calls) run. */
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => {
  clearOverridesForTests();
  vi.useFakeTimers();
  vi.mocked(native.storeAppend).mockClear();
  vi.mocked(github.postReview).mockReset();
  vi.mocked(github.searchPrs).mockResolvedValue([]);
  setPersisted((s) => ({
    ...s,
    viewer: "me",
    prs: { [KEY]: pr },
    drafts: { [KEY]: { F1: { checked: true, text: "please fix" } } },
    posted: {},
    skippedLogged: {},
    sinceReview: {},
    pushChecks: {},
    reapproval: {},
    lastPollAt: null,
  }));
  setRuntime((r) => ({
    ...r,
    latest: { [KEY]: round },
    setup: [],
    posting: {},
    summaries: {},
    handoffs: {},
    toasts: [],
    polling: false,
    panel: { open: false, stack: [] },
    tabs: [],
  }));
});
afterEach(() => vi.useRealTimers());

describe("post", () => {
  it("hides the PR and closes its views at once, then sends after the undo window", async () => {
    openReviewInPanel(KEY);
    vi.mocked(github.postReview).mockResolvedValue({ id: 1, html_url: "x" });

    expect(post(KEY, "APPROVE", "")).toBe(true);
    expect(group()).toBe("hidden");
    expect(getState().r.panel.open).toBe(false);
    expect(lastToast()).toMatchObject({ text: "Approved api#1", action: { label: "Undo" }, countdown: true });
    // Nothing is sent, and the drafts stay, during the undo window.
    expect(github.postReview).not.toHaveBeenCalled();
    expect(getState().p.drafts[KEY]).toEqual({ F1: { checked: true, text: "please fix" } });

    await vi.advanceTimersByTimeAsync(UNDO_MS);
    await settle();
    expect(github.postReview).toHaveBeenCalledTimes(1);
    expect(getState().p.posted[KEY]).toEqual(["F1"]);
    expect(getState().p.drafts[KEY]).toEqual({});
    const lines = vi.mocked(native.storeAppend).mock.calls.map((c) => JSON.parse(c[1] as string));
    expect(lines.map((l) => [l.findingId, l.outcome])).toEqual([
      ["F1", "posted"],
      ["F2", "skipped"],
    ]);
    // Success is silent: no toast besides the expired undo one.
    expect(getState().r.toasts).toEqual([]);
  });

  it("Undo puts everything back and sends nothing", async () => {
    openReviewInPanel(KEY);
    post(KEY, "COMMENT", "my summary");
    expect(group()).toBe("waiting");

    const t = lastToast()!;
    t.action!.run();
    dismissToast(t.id, "action");
    await vi.advanceTimersByTimeAsync(UNDO_MS * 2);

    expect(github.postReview).not.toHaveBeenCalled();
    expect(group()).toBe("toReview");
    expect(getState().r.panel).toMatchObject({ open: true, stack: [{ kind: "review", key: KEY }] });
    expect(getState().r.posting).toEqual({});
  });

  it("closing the toast sends right away", async () => {
    vi.mocked(github.postReview).mockResolvedValue({ id: 1, html_url: "x" });
    post(KEY, "APPROVE", "");
    dismissToast(lastToast()!.id);
    await settle();
    expect(github.postReview).toHaveBeenCalledTimes(1);
  });

  it("a failure puts the PR back and says so; drafts were never removed", async () => {
    vi.mocked(github.postReview).mockRejectedValue(new Error("GitHub: Validation Failed"));
    post(KEY, "APPROVE", "");
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    await settle();

    expect(group()).toBe("toReview");
    expect(getState().p.posted[KEY] ?? []).toEqual([]);
    expect(getState().p.drafts[KEY]).toEqual({ F1: { checked: true, text: "please fix" } });
    expect(native.storeAppend).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({ tone: "error", action: { label: "Open" } });
    expect(lastToast()!.text).toMatch(/Couldn't approve api#1: GitHub: Validation Failed/);
  });

  it("keeps the PR hidden when a poll lands before GitHub has it", async () => {
    vi.mocked(github.searchPrs).mockResolvedValue([pr]);
    post(KEY, "APPROVE", "");
    await poll();
    expect(group()).toBe("hidden");
    // Leave nothing pending for later tests.
    const t = lastToast()!;
    t.action!.run();
    dismissToast(t.id, "action");
  });

  it("posts on the latest commit, with lines moved, when the review is still current", async () => {
    // Reviewed sha1; the head is sha2 and only master came in, which moved line 2 to 5.
    setPersisted((s) => ({
      ...s,
      prs: { [KEY]: { ...pr, headSha: "sha2" } },
      sinceReview: {
        [KEY]: {
          approvedSha: "sha1",
          headSha: "sha2",
          checkedAt: "x",
          result: { kind: "identical", lines: { "a.ts:2": 5 } },
        },
      },
    }));
    vi.mocked(github.compareFiles).mockResolvedValueOnce([
      { filename: "a.ts", status: "modified", patch: "@@ -3,0 +4,2 @@\n+x\n+y" },
    ]);
    vi.mocked(github.postReview).mockResolvedValue({ id: 1, html_url: "x" });

    post(KEY, "COMMENT", "");
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    await settle();
    expect(github.compareFiles).toHaveBeenLastCalledWith("acme", "api", "main", "sha2");
    expect(github.postReview).toHaveBeenCalledWith(
      "acme",
      "api",
      1,
      expect.objectContaining({
        commitId: "sha2",
        comments: [{ path: "a.ts", line: 5, side: "RIGHT", body: "please fix" }],
      }),
    );
  });

  it("posts on the reviewed commit when the author changed code since", async () => {
    setPersisted((s) => ({
      ...s,
      prs: { [KEY]: { ...pr, headSha: "sha2" } },
      sinceReview: {
        [KEY]: {
          approvedSha: "sha1",
          headSha: "sha2",
          checkedAt: "x",
          result: { kind: "changed", files: ["a.ts"], added: 3, removed: 1, diff: "" },
        },
      },
    }));
    vi.mocked(github.postReview).mockResolvedValue({ id: 1, html_url: "x" });
    post(KEY, "APPROVE", "");
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    await settle();
    expect(github.postReview).toHaveBeenCalledWith("acme", "api", 1, expect.objectContaining({ commitId: "sha1" }));
  });

  it("approves as suggested at the commit the round checked, and not once the author pushed", async () => {
    vi.mocked(github.postReview).mockResolvedValue({ id: 1, html_url: "x" });
    const comments = [{ id: "t", where: "a.ts:1", text: "x", sha: "sha0", outcome: "changed", note: "" }];
    const checked = {
      meta: { ...round.meta, readUpTo: "2026-11-02T00:00:00Z" },
      result: { ...round.result, findings: [], comments },
    } as unknown as Round;
    setRuntime((r) => ({ ...r, latest: { [KEY]: checked } }));
    setPersisted((s) => ({ ...s, prs: { [KEY]: { ...pr, headSha: "sha2" } } }));
    expect(approveSuggested(KEY)).toBe(false);
    setPersisted((s) => ({ ...s, prs: { [KEY]: pr } }));
    expect(approveSuggested(KEY)).toBe(true);
    await vi.advanceTimersByTimeAsync(UNDO_MS);
    await settle();
    expect(github.postReview).toHaveBeenCalledWith(
      "acme",
      "api",
      1,
      expect.objectContaining({ commitId: "sha1", event: "APPROVE", comments: [] }),
    );
  });

  it("refuses an empty comment without touching anything", () => {
    setPersisted((s) => ({ ...s, drafts: { [KEY]: {} } }));
    expect(post(KEY, "COMMENT", "  ")).toBe(false);
    expect(group()).toBe("toReview");
  });
});

describe("refreshing a PR when its GitHub page leaves the panel", () => {
  it("drops a PR approved on GitHub, and only then", async () => {
    vi.useRealTimers();
    watchPanel();
    const approved = {
      ...pr,
      requestedUsers: [],
      myLatestReview: { author: { login: "me", isBot: false }, state: "APPROVED" as const, submittedAt: "x" },
    };
    vi.mocked(github.fetchPr).mockResolvedValue(approved);

    openPanel(`${pr.url}/files`);
    openReviewInPanel(KEY); // a review on top of it: the GitHub page left the top
    await new Promise((r) => setTimeout(r, 0));
    expect(github.fetchPr).toHaveBeenCalledWith("acme", "api", 1, "me", []);
    expect(getState().p.prs[KEY]).toBeUndefined();

    vi.mocked(github.fetchPr).mockClear();
    closePanel();
    await new Promise((r) => setTimeout(r, 0));
    expect(github.fetchPr).not.toHaveBeenCalled();
  });

  it("keeps one of my draft PRs (stacks often have them on top)", async () => {
    vi.useRealTimers();
    watchPanel();
    const draft = {
      ...pr,
      key: "acme/api#2",
      number: 2,
      url: "https://github.com/acme/api/pull/2",
      author: { login: "me", isBot: false },
      isDraft: true,
    };
    setPersisted((s) => ({ ...s, myPrs: { [draft.key]: draft } }));
    vi.mocked(github.fetchPr).mockResolvedValue(draft);
    openPanel(draft.url);
    closePanel();
    await new Promise((r) => setTimeout(r, 0));
    expect(github.fetchPr).toHaveBeenCalledWith("acme", "api", 2, "me");
    expect(getState().p.myPrs[draft.key]).toBeDefined();
  });

  it("keeps a PR that still needs me, with the coworker's approval", async () => {
    vi.useRealTimers();
    watchPanel();
    const coworker = {
      ...pr,
      opinions: [{ author: { login: "bob", isBot: false }, state: "APPROVED" as const, submittedAt: "x" }],
    };
    vi.mocked(github.fetchPr).mockResolvedValue(coworker);
    openPanel(pr.url);
    closePanel();
    await new Promise((r) => setTimeout(r, 0));
    // GitHub's verdict isn't APPROVED (the snapshot has none), so a lone approval is enough: No rush.
    expect(classifyAll(getState().p.prs).get(KEY)?.c.column).toBe("noRush");
  });
});

describe("reviewing one of my PRs from My PRs", () => {
  it("puts it on the board as if added by hand, and starts its review", async () => {
    vi.useRealTimers();
    const mine: PrSnapshot = {
      ...pr,
      key: "acme/api#3",
      number: 3,
      url: "https://github.com/acme/api/pull/3",
      author: { login: "me", isBot: false },
      requestedUsers: [],
      myRequestAt: null,
    };
    // The review itself fails here (no worktree) and says so.
    vi.stubGlobal("document", { hasFocus: () => true });
    setPersisted((s) => ({ ...s, myPrs: { [mine.key]: mine }, manual: [] }));
    expect(reviewMine(mine.key, "quick")).toBe(true);
    expect(getState().p.prs[mine.key]).toEqual(mine);
    expect(getState().p.manual).toEqual([mine.key]);
    expect(classifyAll(getState().p.prs).get(mine.key)?.c.list).toBe("toReview");
    expect(getState().r.jobs[mine.key]).toBeDefined();
    // The next poll keeps it, like any PR added by hand.
    vi.mocked(github.searchPrs).mockResolvedValue([pr, mine]);
    await poll();
    expect(getState().p.prs[mine.key]).toBeDefined();
    expect(getState().p.manual).toEqual([mine.key]);
    await vi.waitFor(() => expect(getState().r.jobs[mine.key]?.kind).toBe("failed"));
    vi.unstubAllGlobals();
    setPersisted((s) => ({ ...s, myPrs: {}, manual: [] }));
  });

  it("does nothing for a PR it doesn't know", () => {
    expect(reviewMine("acme/api#99", "quick")).toBe(false);
    expect(getState().p.prs["acme/api#99"]).toBeUndefined();
  });
});
