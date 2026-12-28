import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrSnapshot, Round } from "./types";

vi.mock("./native", () => ({
  storeRead: vi.fn(async () => null),
  storeWrite: vi.fn(async () => undefined),
  storeAppend: vi.fn(async () => undefined),
}));
vi.mock("./github", () => ({
  fetchDiscussion: vi.fn(async () => ({ comments: [], reviews: [], threads: [], upTo: null })),
  prBody: vi.fn(async () => ""),
}));
vi.mock("./repos", () => ({
  ensureWorktree: vi.fn(async () => ({ clone: { path: "/c", remote: "origin" }, worktree: "/w" })),
}));
vi.mock("./polling", () => ({ notify: vi.fn() }));
vi.mock("./checks", async () => ({
  checkSinceReview: vi.fn(),
  sinceReviewOf: () => undefined,
  stillCurrent: (c: { result: { kind: string } }) => c.result.kind === "identical",
}));
vi.mock("./reviewer", async () => ({
  runReview: vi.fn(),
  rundown: () => "",
  cancelReview: vi.fn(),
  ReviewCancelled: class extends Error {},
}));
(globalThis as unknown as { window: unknown }).window = globalThis;

const { checkSinceReview } = await import("./checks");
const { runReview } = await import("./reviewer");
const { followUpWhenQuiet, nextFollowUpIn, QUIET_MS, runDueFollowUps } = await import("./reviewQueue");
const { getState, setPersisted, setRuntime } = await import("./store");

const KEY = "acme/api#1";
const human = (login: string) => ({ login, isBot: false });
const pr = {
  key: KEY,
  repo: "api",
  number: 1,
  baseRef: "main",
  author: human("alice"),
  headSha: "c2",
  threads: [],
  saidOutsideDiff: true,
  conversation: [],
  myLatestReview: { author: human("me"), state: "COMMENTED", submittedAt: "2026-11-03T00:00:00Z" },
} as unknown as PrSnapshot;
const round = (sha: string) =>
  ({ meta: { round: 1, sha, finishedAt: "2026-11-02T00:00:00Z" }, result: { findings: [] } }) as unknown as Round;
const since = (kind: string) =>
  vi.mocked(checkSinceReview).mockResolvedValue({ result: { kind, diff: "the diff" } } as never);

const setUp = (over: Partial<PrSnapshot>, sha: string, on = true) => {
  setPersisted((s) => ({
    ...s,
    viewer: "me",
    prs: { [KEY]: { ...pr, ...over } },
    followUpDue: {},
    settings: { ...s.settings, autoFollowUp: on },
  }));
  setRuntime((r) => ({ ...r, latest: { [KEY]: round(sha) }, jobs: {} }));
};
const reply = { conversation: [{ author: human("alice"), createdAt: "2026-11-04T00:00:00Z" }] };

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(runReview).mockReset();
  vi.mocked(runReview).mockResolvedValue({
    meta: { round: 2, sha: "c2" },
    result: { findings: [], verdict: "looks_good" },
  } as never);
});
afterEach(() => vi.useRealTimers());

const quiet = async () => {
  await vi.advanceTimersByTimeAsync(QUIET_MS);
  await runDueFollowUps();
  await vi.advanceTimersByTimeAsync(10);
};

describe("automatic follow-ups", () => {
  it("run once after a burst, when the author has been quiet", async () => {
    setUp({}, "c1");
    since("changed");
    followUpWhenQuiet(KEY);
    await vi.advanceTimersByTimeAsync(QUIET_MS - 1000);
    followUpWhenQuiet(KEY);
    await runDueFollowUps();
    await vi.advanceTimersByTimeAsync(2000);
    await runDueFollowUps();
    expect(runReview).not.toHaveBeenCalled();
    expect(nextFollowUpIn()).toBeLessThan(QUIET_MS);
    await quiet();
    await quiet();
    expect(runReview).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runReview).mock.calls[0][0]).toMatchObject({ sinceDiff: "the diff", sameCode: false });
    expect(nextFollowUpIn()).toBe(Infinity);
  });

  it("run for a reply without a push, on top of the last round", async () => {
    setUp(reply, "c2");
    followUpWhenQuiet(KEY);
    await quiet();
    expect(vi.mocked(runReview).mock.calls[0][0]).toMatchObject({ sameCode: true, previous: { meta: { sha: "c2" } } });
  });

  it("run for a reply that came with only the base branch, but not for the base alone", async () => {
    since("identical");
    setUp({}, "c1");
    followUpWhenQuiet(KEY);
    await quiet();
    expect(runReview).not.toHaveBeenCalled();
    setUp(reply, "c1");
    followUpWhenQuiet(KEY);
    await quiet();
    expect(vi.mocked(runReview).mock.calls[0][0]).toMatchObject({ sameCode: true });
  });

  it("wait for a running review, and don't run with the setting off", async () => {
    setUp(reply, "c2");
    setRuntime((r) => ({ ...r, jobs: { [KEY]: { kind: "queued", mode: "quick" } } }));
    followUpWhenQuiet(KEY);
    await quiet();
    expect(runReview).not.toHaveBeenCalled();
    expect(getState().p.followUpDue?.[KEY]).toBeDefined();
    setUp(reply, "c2", false);
    followUpWhenQuiet(KEY);
    await quiet();
    expect(runReview).not.toHaveBeenCalled();
  });
});
