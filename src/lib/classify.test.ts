import { describe, expect, it } from "vitest";
import { classify, classifyMine, diffSnapshots, groupMine, myStatus, pushCheckCandidates } from "./classify";
import type { PrSnapshot, PushCheck, Review, ReviewThread } from "./types";

const me = "me";
const human = (login: string) => ({ login, isBot: false });
const bot = (login: string) => ({ login, isBot: true });

function pr(over: Partial<PrSnapshot> = {}): PrSnapshot {
  return {
    key: "acme/api#1",
    id: "PR_1",
    owner: "acme",
    repo: "api",
    number: 1,
    title: "Add thing",
    url: "https://github.com/acme/api/pull/1",
    state: "OPEN",
    isDraft: false,
    author: human("alice"),
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-02T00:00:00Z",
    headSha: "aaa",
    baseRef: "main",
    additions: 1,
    deletions: 1,
    changedFiles: 1,
    requestedUsers: [],
    myRequestAt: null,
    readyAt: null,
    myLatestReview: null,
    opinions: [],
    threads: [],
    ...over,
  };
}

function thread(starter: string, ...comments: [string, string][]): ReviewThread {
  return {
    id: Math.random().toString(),
    isResolved: false,
    isOutdated: false,
    path: "a.ts",
    line: 1,
    starter: starter.endsWith("[bot]") ? bot(starter) : human(starter),
    comments: comments.map(([login, createdAt]) => ({
      author: login.endsWith("[bot]") ? bot(login) : human(login),
      createdAt,
    })),
  };
}

const review = (login: string, state: Review["state"], submittedAt = "2026-11-02T00:00:00Z"): Review => ({
  author: login.endsWith("[bot]") ? bot(login) : human(login),
  state,
  submittedAt,
});
const T = (day: number) => `2026-11-${String(day).padStart(2, "0")}T00:00:00Z`;
/** My review is requested, on day 1, of a PR last pushed on day 1. */
const requested = (over: Partial<PrSnapshot> = {}) =>
  pr({ requestedUsers: [me], myRequestAt: T(1), headCommitAt: T(1), ...over });
/** I commented on day 3, on a PR last pushed on day 1. */
const reviewedByMe = (over: Partial<PrSnapshot> = {}) =>
  pr({ myLatestReview: review(me, "COMMENTED", T(3)), headCommitAt: T(1), threads: [thread(me, [me, T(3)])], ...over });

describe("classify", () => {
  it("hides closed PRs, PRs I approved, and my own PRs", () => {
    expect(classify(pr({ state: "MERGED", requestedUsers: [me] }), me).group).toBe("hidden");
    expect(classify(pr({ myLatestReview: review(me, "APPROVED") }), me).group).toBe("hidden");
    const mine = pr({ author: human(me), myLatestReview: review(me, "COMMENTED") });
    expect(classify(mine, me).group).toBe("hidden");
  });

  describe("Unblock someone", () => {
    it("takes a requested PR nobody has looked at", () => {
      const c = classify(requested(), me);
      expect(c).toMatchObject({ list: "toReview", group: "listed", column: "unblock", reason: null });
      expect(c.waitingSince).toBe(T(1));
    });

    it("takes a PR approved once that needs another approval", () => {
      const c = classify(requested({ opinions: [review("bob", "APPROVED")], reviewDecision: "REVIEW_REQUIRED" }), me);
      expect(c.column).toBe("unblock");
    });

    it("takes a PR whose coworker comments the author answered, waiting since the answer", () => {
      const replied = requested({ threads: [thread("bob", ["bob", T(2)], ["alice", T(4)])] });
      expect(classify(replied, me)).toMatchObject({ column: "unblock", reason: "Earlier feedback answered" });
      expect(classify(replied, me).waitingSince).toBe(T(4));

      // Pushing a change to the lines it's on counts as answering it.
      const t = { ...thread("bob", ["bob", T(2)]), isOutdated: true };
      expect(classify(requested({ threads: [t], headCommitAt: T(3) }), me).column).toBe("unblock");
    });

    it("doesn't date the answer from a push that only brought in the base branch", () => {
      const t = thread("bob", ["bob", T(2)], ["alice", T(3)]);
      t.comments[0].commitSha = "old";
      const rebased = requested({ headCommitAt: T(5), threads: [t] });
      const baseOnly = { old: { headSha: "aaa", kind: "baseOnly" as const, checkedAt: T(6) } };
      // The author's reply on day 3 is the answer; the rebase on day 5 isn't.
      expect(classify(rebased, me, { pushChecks: baseOnly }).waitingSince).toBe(T(3));
      const changed = { old: { headSha: "aaa", kind: "changed" as const, checkedAt: T(6) } };
      expect(classify(rebased, me, { pushChecks: changed }).waitingSince).toBe(T(5));
    });

    it("takes a PR whose change request the author pushed after", () => {
      const c = classify(requested({ opinions: [review("bob", "CHANGES_REQUESTED", T(2))], headCommitAt: T(3) }), me);
      expect(c.column).toBe("unblock");
    });

    it("doesn't count bots, the author or me as reviewers", () => {
      const c = classify(
        requested({
          opinions: [review("ci[bot]", "APPROVED")],
          latestReviews: [review("alice", "COMMENTED"), review(me, "COMMENTED")],
          threads: [thread("linter[bot]", ["linter[bot]", T(2)])],
        }),
        me,
      );
      expect(c).toMatchObject({ column: "unblock", coworkers: [] });
    });
  });

  describe("No rush", () => {
    it("takes a PR with open coworker comments the author hasn't answered", () => {
      const c = classify(requested({ threads: [thread("bob", ["bob", T(2)])] }), me);
      expect(c).toMatchObject({ column: "noRush", reason: "1 open comment for the author" });
    });

    it("takes a PR with changes requested and no push since", () => {
      const c = classify(requested({ opinions: [review("bob", "CHANGES_REQUESTED", T(2))] }), me);
      expect(c).toMatchObject({ column: "noRush", reason: "Changes requested" });
    });

    it("takes a PR GitHub considers approved", () => {
      expect(classify(requested({ reviewDecision: "APPROVED" }), me)).toMatchObject({
        column: "noRush",
        reason: "Approved",
      });
      // In repos that require no reviews, any approval other than mine.
      expect(classify(requested({ opinions: [review("bob", "APPROVED")] }), me).column).toBe("noRush");
    });

    it("takes a PR pushed to since a coworker's comment, when the push didn't touch its lines", () => {
      const c = classify(requested({ threads: [thread("bob", ["bob", T(2)])], headCommitAt: T(3) }), me);
      expect(c).toMatchObject({ column: "noRush", reason: "1 open comment for the author" });
    });

    it("wins over a re-request when the push left a coworker's comment untouched", () => {
      const untouched = reviewedByMe({
        threads: [thread(me, [me, T(3)]), thread("bob", ["bob", T(4)])],
        headCommitAt: T(5),
        requestedUsers: [me],
        myRequestAt: T(6),
      });
      expect(classify(untouched, me)).toMatchObject({ column: "noRush", reason: "1 open comment for the author" });
      const touched = { ...untouched, threads: untouched.threads!.map((t) => ({ ...t, isOutdated: true })) };
      expect(classify(touched, me)).toMatchObject({ column: "ready", reason: "Review requested again" });
    });

    it("ignores resolved threads", () => {
      const t = { ...thread("bob", ["bob", T(2)]), isResolved: true };
      expect(classify(requested({ threads: [t] }), me).column).toBe("unblock");
    });
  });

  describe("moved to No rush by me", () => {
    // Bob left a comment-only review on day 2; I moved the PR on day 3, on commit aaa.
    const commented = (over: Partial<PrSnapshot> = {}) =>
      requested({ latestReviews: [review("bob", "COMMENTED", T(2))], ...over });
    const noRush = { at: T(3), sha: "aaa" };

    it("stays in No rush, keeping when it started waiting", () => {
      expect(classify(commented(), me).column).toBe("unblock");
      const c = classify(commented(), me, { noRush });
      expect(c).toMatchObject({ column: "noRush", reason: "You moved it here", held: true });
      expect(c.waitingSince).toBe(T(1));
    });

    it("ignores bots, CI and coworkers in the conversation", () => {
      const c = classify(
        commented({
          latestReviews: [review("bob", "COMMENTED", T(2)), review("holmes[bot]", "COMMENTED", T(4))],
          conversation: [{ author: human("jenkins"), createdAt: T(4) }],
          ciState: "FAILURE",
        }),
        me,
        { noRush },
      );
      expect(c.held).toBe(true);
    });

    it("comes back when the author pushes code", () => {
      const pushed = commented({ headSha: "bbb", headCommitAt: T(4) });
      expect(classify(pushed, me, { noRush }).column).toBe("unblock");
      // Even a commit made before I moved it: the head changed.
      expect(classify(commented({ headSha: "bbb", headCommitAt: T(2) }), me, { noRush }).column).toBe("unblock");
      // Not when the push only brought in the base branch.
      const baseOnly = { aaa: { headSha: "bbb", kind: "baseOnly" as const, checkedAt: T(5) } };
      expect(classify(pushed, me, { noRush, pushChecks: baseOnly }).held).toBe(true);
    });

    it("comes back when the author replies, in the conversation or a thread", () => {
      const said = commented({ conversation: [{ author: human("alice"), createdAt: T(4) }] });
      expect(classify(said, me, { noRush }).column).toBe("unblock");
      // A thread the author answered on their own (they spoke last, so it isn't open).
      const replied = commented({ threads: [thread("bob", ["bob", T(2)], ["alice", T(4)])] });
      expect(classify(replied, me, { noRush }).column).toBe("unblock");
      // Replies from before I moved it don't count.
      const earlier = commented({ conversation: [{ author: human("alice"), createdAt: T(2) }] });
      expect(classify(earlier, me, { noRush }).held).toBe(true);
    });

    it("comes back when a coworker reviews again, or my review is requested again", () => {
      const again = commented({ latestReviews: [review("bob", "COMMENTED", T(4))] });
      expect(classify(again, me, { noRush }).column).toBe("unblock");
      expect(classify(commented({ myRequestAt: T(4) }), me, { noRush }).column).toBe("unblock");
    });

    it("doesn't change a PR that isn't in Unblock someone", () => {
      const open = commented({ threads: [thread("bob", ["bob", T(2)])] });
      expect(classify(open, me, { noRush })).toMatchObject({
        column: "noRush",
        reason: "1 open comment for the author",
      });
      expect(classify(open, me, { noRush }).held).toBeUndefined();
    });

    it("asks for a push check on the commit it was moved on", () => {
      expect(pushCheckCandidates(commented({ headSha: "bbb" }), me, noRush)).toContain("aaa");
      expect(pushCheckCandidates(commented(), me, noRush)).not.toContain("aaa");
    });
  });

  describe("Likely ready", () => {
    it("takes a PR whose author replied to me", () => {
      const c = classify(reviewedByMe({ threads: [thread(me, [me, T(3)], ["alice", T(4)])] }), me);
      expect(c).toMatchObject({ list: "waiting", column: "ready", reason: "Author replied" });
      expect(c.waitingSince).toBe(T(4));
    });

    it("sees a reply on a resolved thread", () => {
      const t = { ...thread(me, [me, T(3)], ["alice", T(4)]), isResolved: true };
      expect(classify(reviewedByMe({ threads: [t] }), me).column).toBe("ready");
    });

    it("takes a PR the author pushed to after my review", () => {
      const c = classify(reviewedByMe({ headCommitAt: T(4) }), me);
      expect(c).toMatchObject({ column: "ready", reason: "New commits since your review" });
    });

    it("takes a PR that requests my review again", () => {
      const c = classify(reviewedByMe({ requestedUsers: [me], myRequestAt: T(5) }), me);
      expect(c).toMatchObject({ list: "toReview", column: "ready", reason: "Review requested again" });
      expect(c.waitingSince).toBe(T(5));
    });

    it("moves to No rush when a coworker asks for changes after the author answered me", () => {
      const answered = reviewedByMe({ headCommitAt: T(4) });
      expect(classify(answered, me).column).toBe("ready");
      const more = { ...answered, opinions: [review("bob", "CHANGES_REQUESTED", T(5))] };
      expect(classify(more, me)).toMatchObject({ column: "noRush", reason: "Changes requested" });
    });

    it("doesn't count a coworker or a bot replying in my thread", () => {
      const coworker = reviewedByMe({ threads: [thread(me, [me, T(3)], ["bob", T(4)])] });
      expect(classify(coworker, me).column).toBe("waiting");
      const linter = reviewedByMe({ threads: [thread(me, [me, T(3)], ["linter[bot]", T(4)])] });
      expect(classify(linter, me).column).toBe("waiting");
    });
  });

  describe("Waiting on author", () => {
    it("takes a PR I reviewed that nobody answered, since my review", () => {
      const c = classify(reviewedByMe(), me);
      expect(c).toMatchObject({ list: "waiting", column: "waiting", reason: null });
      expect(c.waitingSince).toBe(T(3));
    });

    it("stays put when a coworker has open comments but the author hasn't answered me", () => {
      const c = classify(reviewedByMe({ opinions: [review("bob", "CHANGES_REQUESTED", T(4))] }), me);
      expect(c.column).toBe("waiting");
    });
  });

  describe("a push that only brought in the base branch", () => {
    // Head "aaa", pushed on day 4. Feedback was on commit "old".
    const check = (kind: PushCheck["kind"]) => ({ old: { headSha: "aaa", kind, checkedAt: T(5) } });
    const onOld = (r: Review): Review => ({ ...r, commitSha: "old" });

    it("doesn't answer my review", () => {
      const pr = reviewedByMe({ headCommitAt: T(4), myLatestReview: onOld(review(me, "COMMENTED", T(3))) });
      expect(classify(pr, me, { pushChecks: check("baseOnly") }).column).toBe("waiting");
      expect(classify(pr, me, { pushChecks: check("changed") }).column).toBe("ready");
      // Until it's checked (or with no local clone), time decides, as before.
      expect(classify(pr, me).column).toBe("ready");
      expect(classify(pr, me, { pushChecks: check("unknown") }).column).toBe("ready");
    });

    it("doesn't answer a coworker's change request", () => {
      const pr = requested({ headCommitAt: T(4), opinions: [onOld(review("bob", "CHANGES_REQUESTED", T(2)))] });
      expect(classify(pr, me, { pushChecks: check("baseOnly") })).toMatchObject({
        column: "noRush",
        reason: "Changes requested",
      });
      expect(classify(pr, me, { pushChecks: check("changed") }).column).toBe("unblock");
    });

    it("doesn't answer a coworker's open comment", () => {
      const t = { ...thread("bob", ["bob", T(2)]), isOutdated: true };
      t.comments[0].commitSha = "old";
      const pr = requested({ headCommitAt: T(4), threads: [t] });
      expect(classify(pr, me, { pushChecks: check("baseOnly") }).column).toBe("noRush");
      expect(classify(pr, me, { pushChecks: check("changed") }).column).toBe("unblock");
    });

    it("ignores a check made against an older head", () => {
      const pr = reviewedByMe({ headCommitAt: T(4), myLatestReview: onOld(review(me, "COMMENTED", T(3))) });
      const stale = { old: { headSha: "previous", kind: "baseOnly" as const, checkedAt: T(5) } };
      expect(classify(pr, me, { pushChecks: stale }).column).toBe("ready");
    });
  });

  it("checks only feedback made on an older commit than a newer head, and only outdated threads", () => {
    const t = { ...thread("bob", ["bob", T(2)]), isOutdated: true };
    t.comments[0].commitSha = "c-thread";
    const untouched = thread("cat", ["cat", T(2)]);
    untouched.comments[0].commitSha = "c-untouched";
    const pr = requested({
      headCommitAt: T(4),
      myLatestReview: { ...review(me, "COMMENTED", T(3)), commitSha: "c-mine" },
      opinions: [
        { ...review("bob", "CHANGES_REQUESTED", T(2)), commitSha: "c-changes" },
        { ...review("cat", "CHANGES_REQUESTED", T(5)), commitSha: "c-after-push" },
        { ...review("dan", "APPROVED", T(2)), commitSha: "c-approval" },
      ],
      threads: [t, untouched],
    });
    expect(pushCheckCandidates(pr, me).sort()).toEqual(["c-changes", "c-mine", "c-thread"]);
    expect(pushCheckCandidates({ ...pr, headSha: "c-mine" }, me)).not.toContain("c-mine");
  });

  it("keeps ignored PRs ignored until a new request arrives", () => {
    const base = requested();
    expect(classify(base, me, { ignoredAt: T(2) }).group).toBe("ignored");
    expect(classify({ ...base, myRequestAt: T(3) }, me, { ignoredAt: T(2) }).group).toBe("listed");
  });

  it("lists PRs added by hand until I approve them", () => {
    expect(classify(pr(), me, { manual: true })).toMatchObject({ group: "listed", column: "unblock", manual: true });
    expect(classify(pr({ myLatestReview: review(me, "APPROVED") }), me, { manual: true }).group).toBe("hidden");
  });

  it("reports where each coworker stands, an approval outranking a later comment", () => {
    const c = classify(
      requested({
        opinions: [review("bob", "APPROVED"), review("cat", "CHANGES_REQUESTED")],
        latestReviews: [review("bob", "COMMENTED"), review("dan", "COMMENTED")],
      }),
      me,
    );
    expect(c.coworkers).toEqual([
      { login: "bob", state: "approved" },
      { login: "cat", state: "changes_requested" },
      { login: "dan", state: "commented" },
    ]);
  });

  describe("requested of a team I'm in", () => {
    /** Requested of acme/backend (not of me by name) on day 1. */
    const teamRequested = (over: Partial<PrSnapshot> = {}) =>
      pr({ myTeamRequests: ["acme/backend"], myRequestAt: T(1), headCommitAt: T(1), ...over });

    it("is to review, like a request of me by name", () => {
      const c = classify(teamRequested(), me);
      expect(c).toMatchObject({ list: "toReview", group: "listed", column: "unblock", waitingSince: T(1) });
    });

    it("moves through the lists as a direct request would", () => {
      // A coworker asked for changes: No rush.
      const blocked = teamRequested({ opinions: [review("bob", "CHANGES_REQUESTED", T(2))] });
      expect(classify(blocked, me)).toMatchObject({ column: "noRush", reason: "Changes requested" });
      // I reviewed: GitHub drops the team's request, and I wait on the author.
      expect(classify(reviewedByMe(), me)).toMatchObject({ list: "waiting", column: "waiting" });
      // The team is asked again after my review: Likely ready.
      const again = reviewedByMe({ myTeamRequests: ["acme/backend"], myRequestAt: T(5) });
      expect(classify(again, me)).toMatchObject({
        list: "toReview",
        column: "ready",
        reason: "Review requested again",
        waitingSince: T(5),
      });
    });

    it("leaves once a teammate's review fulfils the team's request", () => {
      // GitHub drops the team from the requested reviewers; I never reviewed, so it's not mine any more.
      const done = pr({ myTeamRequests: [], myRequestAt: T(1), opinions: [review("bob", "APPROVED", T(2))] });
      expect(classify(done, me).group).toBe("hidden");
    });

    it("keeps an ignored PR ignored until the team is asked again", () => {
      expect(classify(teamRequested(), me, { ignoredAt: T(2) }).group).toBe("ignored");
      expect(classify(teamRequested({ myRequestAt: T(3) }), me, { ignoredAt: T(2) }).group).toBe("listed");
    });

    it("reads old snapshots without the field as no team request", () => {
      const old = pr({ myRequestAt: T(1) });
      delete old.myTeamRequests;
      expect(classify(old, me).group).toBe("hidden");
    });
  });
});

describe("diffSnapshots", () => {
  const entry = (p: PrSnapshot) => [p.key, { pr: p, c: classify(p, me) }] as const;

  it("reports new requests, new commits and removals", () => {
    const a = pr({ requestedUsers: [me], myRequestAt: "r1" });
    const b = pr({ key: "acme/api#2", number: 2, requestedUsers: [me], myRequestAt: "r1" });
    const prev = new Map([entry(a)]);
    const next = new Map([entry({ ...a, headSha: "bbb" }), entry(b)]);
    expect(diffSnapshots(prev, next, me)).toEqual([
      { kind: "newCommits", key: a.key, from: "aaa", to: "bbb" },
      { kind: "requested", key: b.key },
    ]);
    expect(diffSnapshots(next, new Map(), me)).toEqual([
      { kind: "gone", key: a.key },
      { kind: "gone", key: b.key },
    ]);
  });

  it("reports a re-request", () => {
    const a = pr({ requestedUsers: [me], myRequestAt: "r1" });
    const prev = new Map([entry(a)]);
    const next = new Map([entry({ ...a, myRequestAt: "r2" })]);
    expect(diffSnapshots(prev, next, me)).toEqual([{ kind: "reRequested", key: a.key }]);
  });
  it("reports a PR becoming likely ready, but not twice for a re-request", () => {
    const waiting = reviewedByMe();
    const prev = new Map([entry(waiting)]);
    expect(diffSnapshots(prev, new Map([entry({ ...waiting, headCommitAt: T(4) })]), me)).toContainEqual({
      kind: "ready",
      key: waiting.key,
      reason: "New commits since your review",
    });
    const asked = diffSnapshots(prev, new Map([entry({ ...waiting, requestedUsers: [me], myRequestAt: T(5) })]), me);
    expect(asked.map((e) => e.kind)).toEqual(["requested"]);
  });

  it("says the author is back when they push or answer me, and only where I commented", () => {
    const kinds = (a: PrSnapshot, b: PrSnapshot) =>
      diffSnapshots(new Map([entry(a)]), new Map([entry(b)]), me).map((e) => e.kind);
    const mine = reviewedByMe();
    expect(kinds(mine, { ...mine, headSha: "bbb" })).toContain("authorBack");
    const said = [{ author: human("alice"), createdAt: T(4) }];
    expect(kinds(mine, { ...mine, threads: [thread(me, [me, T(3)], ["alice", T(4)])] })).toContain("authorBack");
    // A conversation comment answers me only when I said something outside the diff.
    expect(kinds(mine, { ...mine, conversation: said })).toEqual([]);
    const outside = reviewedByMe({ threads: [], saidOutsideDiff: true });
    expect(kinds(outside, { ...outside, conversation: said })).toEqual(["authorBack", "ready"]);
    expect(kinds(requested(), requested({ headSha: "bbb" }))).toEqual(["newCommits"]);
    // The author may be answering a colleague, whose comment holds back my approval. The column stays.
    const bob = { ...mine, reviewTexts: [{ author: human("bob"), createdAt: T(3) }] };
    expect(kinds(bob, { ...bob, conversation: said })).toEqual(["authorBack"]);
  });
});

describe("classifyMine", () => {
  const mine = (over: Partial<PrSnapshot> = {}) => pr({ author: human(me), requestedUsers: ["bob", "cat"], ...over });
  const review = (login: string, state: "APPROVED" | "CHANGES_REQUESTED", at = "t9") => ({
    author: human(login),
    state,
    submittedAt: at,
  });

  it("needs me when someone else spoke last in an unresolved thread", () => {
    const c = classifyMine(
      mine({ threads: [thread("bob", ["bob", "t1"]), thread("cat", ["cat", "t2"], [me, "t3"])] }),
      me,
    );
    expect(c).toMatchObject({ column: "needsYou", unaddressed: 1, since: "t1" });
  });

  it("ignores resolved threads and bot comments", () => {
    const resolved = { ...thread("bob", ["bob", "t1"]), isResolved: true };
    const c = classifyMine(mine({ threads: [resolved, thread("lint[bot]", ["lint[bot]", "t2"])] }), me);
    expect(c.column).toBe("waiting");
  });

  it("is approved when GitHub says so, even with others still requested", () => {
    const c = classifyMine(mine({ reviewDecision: "APPROVED", opinions: [review("bob", "APPROVED", "t5")] }), me);
    expect(c).toMatchObject({ column: "approved", approvedBy: ["bob"], pending: ["cat"], since: "t5" });
  });

  it("without required reviews: approved when someone approved and nobody asked for changes", () => {
    expect(classifyMine(mine({ reviewDecision: null, opinions: [review("bob", "APPROVED")] }), me).column).toBe(
      "approved",
    );
    const blocked = mine({
      reviewDecision: null,
      opinions: [review("bob", "APPROVED"), review("cat", "CHANGES_REQUESTED")],
    });
    expect(classifyMine(blocked, me)).toMatchObject({ column: "waiting", changesRequestedBy: ["cat"] });
  });

  it("is not approved when approvals are still required", () => {
    const c = classifyMine(mine({ reviewDecision: "REVIEW_REQUIRED", opinions: [review("bob", "APPROVED")] }), me);
    expect(c.column).toBe("waiting");
  });

  it("unanswered comments outrank an approval", () => {
    const c = classifyMine(mine({ reviewDecision: "APPROVED", threads: [thread("bob", ["bob", "t1"])] }), me);
    expect(c.column).toBe("needsYou");
  });
});

describe("groupMine", () => {
  const mine = (repo: string, number: number, headRef: string, baseRef = "main") =>
    pr({ key: `acme/${repo}#${number}`, repo, number, headRef, baseRef });
  const keys = (groups: PrSnapshot[][]) => groups.map((g) => g.map((p) => p.number));

  it("groups by repo, more PRs first, and links stacks bottom-up by branch", () => {
    const result = groupMine([
      mine("web", 7421, "table", "types"),
      mine("api", 1, "fix"),
      mine("web", 7419, "types"),
      mine("web", 7424, "timeouts"),
      mine("web", 7430, "polish", "table"),
    ]);
    expect(result.map((r) => r.repo)).toEqual(["acme/web", "acme/api"]);
    expect(keys(result[0].groups)).toEqual([[7419, 7421, 7430], [7424]]);
    expect(keys(result[1].groups)).toEqual([[1]]);
  });

  it("walks a forked stack depth-first", () => {
    const result = groupMine([
      mine("web", 3, "c", "a"),
      mine("web", 1, "a"),
      mine("web", 2, "b", "a"),
      mine("web", 4, "d", "b"),
    ]);
    expect(keys(result[0].groups)).toEqual([[1, 2, 4, 3]]);
  });

  it("keeps a PR whose base is someone else's branch on its own, and survives a loop", () => {
    expect(keys(groupMine([mine("web", 1, "a", "someone-elses")])[0].groups)).toEqual([[1]]);
    const loop = groupMine([mine("web", 1, "a", "b"), mine("web", 2, "b", "a")]);
    expect(keys(loop[0].groups)).toEqual([[1], [2]]);
  });
});

describe("myStatus", () => {
  const status = (over: Partial<PrSnapshot>) => {
    const p = pr({ author: human(me), ...over });
    return myStatus(p, classifyMine(p, me)).kind;
  };
  const approval = { author: human("bob"), state: "APPROVED" as const, submittedAt: "t" };

  it("puts comments to answer first, even on a draft", () => {
    expect(status({ isDraft: true, threads: [thread("bob", ["bob", "t1"])] })).toBe("toAnswer");
  });

  it("then changes requested, then draft", () => {
    const changes = { author: human("bob"), state: "CHANGES_REQUESTED" as const, submittedAt: "t" };
    expect(status({ isDraft: true, opinions: [changes] })).toBe("changesRequested");
    expect(status({ isDraft: true })).toBe("draft");
  });

  it("says ready to merge only when approved, CI isn't failing or running, and there are no conflicts", () => {
    const approved = { opinions: [approval], reviewDecision: "APPROVED" };
    expect(status({ ...approved, mergeable: "MERGEABLE", ciState: "SUCCESS" })).toBe("readyToMerge");
    expect(status({ ...approved, mergeable: "MERGEABLE", ciState: null })).toBe("readyToMerge");
    expect(status({ ...approved, mergeable: "MERGEABLE", ciState: "FAILURE" })).toBe("approved");
    expect(status({ ...approved, mergeable: "MERGEABLE", ciState: "PENDING" })).toBe("approved");
    expect(status({ ...approved, mergeable: "CONFLICTING", ciState: "SUCCESS" })).toBe("approved");
  });

  it("otherwise needs review", () => {
    expect(status({})).toBe("reviewRequired");
  });
});

describe("an answer to a comment outside the diff", () => {
  const said = (login: string, day: number) => ({ author: human(login), createdAt: T(day) });
  it("moves the PR to Likely ready", () => {
    const p = reviewedByMe({ threads: [], saidOutsideDiff: true });
    expect(classify({ ...p, conversation: [said("alice", 4)] }, me)).toMatchObject({
      column: "ready",
      reason: "Author replied",
      waitingSince: T(4),
    });
    expect(classify({ ...p, conversation: [said("alice", 2), said("bob", 4)] }, me).column).toBe("waiting");
    expect(classify({ ...p, saidOutsideDiff: false, conversation: [said("alice", 4)] }, me).column).toBe("waiting");
  });
});
