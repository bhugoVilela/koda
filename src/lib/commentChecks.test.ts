import { describe, expect, it } from "vitest";
import {
  BODY_SEPARATOR,
  commentsPrompt,
  commentStanding,
  judged,
  myComments,
  repliedSinceRound,
  type StandingInput,
  toCheck,
} from "./commentChecks";
import type { Discussion } from "./github";
import type { CommentCheck, CommentOutcome, Finding, PrSnapshot, ReviewThread, Round } from "./types";

const me = "me";
const human = (login: string) => ({ login, isBot: false });
const T = (day: number) => `2026-11-${String(day).padStart(2, "0")}T00:00:00Z`;

/** I commented on day 3 on commit c1; the author pushed c2 on day 4; the round read everything up to day 5. */
const pr = (over: Partial<PrSnapshot> = {}) =>
  ({
    key: "acme/api#1",
    author: human("alice"),
    headSha: "c2",
    headCommitAt: T(4),
    requestedUsers: [],
    myLatestReview: { author: human(me), state: "COMMENTED", submittedAt: T(3), commitSha: "c1" },
    opinions: [],
    threads: [],
    conversation: [],
    saidOutsideDiff: true,
    ciState: "SUCCESS",
    ...over,
  }) as unknown as PrSnapshot;

const check = (outcome: CommentOutcome, over: Partial<CommentCheck> = {}): CommentCheck => ({
  id: "t",
  where: "a.ts:1",
  text: "Please fix",
  sha: "c1",
  outcome,
  note: "",
  ...over,
});
const finding = (severity: Finding["severity"], over: Partial<Finding> = {}) =>
  ({ id: "F9", severity, title: "x", status: "new", ...over }) as Finding;
const round = (comments: CommentCheck[] | null | undefined, findings: Finding[] = []) =>
  ({
    meta: { round: 2, sha: "c2", readUpTo: T(5), finishedAt: T(5) },
    result: { findings, comments },
  }) as unknown as Round;
const input = (over: Partial<StandingInput> = {}): StandingInput => ({
  me,
  column: "ready",
  posted: [],
  skippedLogged: [],
  since: null,
  pushChecks: {},
  ...over,
});
const three = [check("changed"), check("changed"), check("changed")];

describe("commentStanding", () => {
  it("suggests approving the checked commit when every comment was fixed", () => {
    expect(commentStanding(pr(), round(three), input())).toEqual({
      text: "All 3 comments fixed",
      tone: "ok",
      approve: "c2",
    });
    expect(commentStanding(pr(), round([check("changed")]), input())?.text).toBe("Your comment is fixed");
  });

  it("doesn't when one was answered without a change, left open or unclear, and says so", () => {
    const answered = round([check("changed"), check("changed"), check("answered", { note: "Says it's intended" })]);
    expect(commentStanding(pr(), answered, input())).toMatchObject({
      text: "2 fixed, 1 answered without a change",
      approve: null,
    });
    expect(toCheck(answered)).toEqual(["Answered without a change: a.ts:1. Says it's intended"]);
    expect(commentStanding(pr(), round([check("open"), check("unclear")]), input())).toMatchObject({
      text: "1 not addressed, 1 unclear",
      approve: null,
    });
  });

  it("leaves out comments that ask for nothing, and says nothing when no other is left", () => {
    expect(commentStanding(pr(), round([...three, check("nothing_asked")]), input())?.approve).toBe("c2");
    expect(commentStanding(pr(), round([check("nothing_asked")]), input())).toBeNull();
  });

  it("is stopped by a medium or high finding, but only mentions a low or a nit", () => {
    expect(commentStanding(pr(), round(three, [finding("medium")]), input())).toMatchObject({
      text: "All 3 comments fixed, 1 new medium finding",
      approve: null,
    });
    expect(commentStanding(pr(), round(three, [finding("nit")]), input())).toMatchObject({
      text: "All 3 comments fixed, 1 new nit",
      tone: "ok",
      approve: "c2",
    });
  });

  it("is stopped by an earlier finding I never decided on, not by one I left out or dismissed", () => {
    const old = finding("medium", { id: "F2", status: "still_open" });
    expect(commentStanding(pr(), round(three, [old]), input())).toMatchObject({
      text: "All 3 comments fixed, 1 medium finding you haven't looked at",
      approve: null,
    });
    expect(commentStanding(pr(), round(three, [old]), input({ skippedLogged: ["1:F2"] }))?.approve).toBe("c2");
    const dismissed = { ...old, conversation: { dismissed: { reason: "no", at: T(5) }, at: T(5) } };
    expect(commentStanding(pr(), round(three, [dismissed]), input())?.approve).toBe("c2");
  });

  it("is stopped when a posted finding is still open although its comment is called fixed", () => {
    const old = finding("low", { id: "F1", status: "still_open" });
    expect(commentStanding(pr(), round(three, [old]), input({ posted: ["F1"] }))).toMatchObject({
      text: "All 3 comments fixed, 1 posted finding still open",
      approve: null,
    });
  });

  it("names a colleague's open feedback and failing CI as the reason", () => {
    const theirs = {
      isResolved: false,
      isOutdated: false,
      starter: human("bob"),
      comments: [{ author: human("bob"), createdAt: T(4) }],
    } as unknown as ReviewThread;
    expect(commentStanding(pr({ threads: [theirs] }), round(three), input())).toMatchObject({
      text: "All 3 comments fixed, 1 open comment from a colleague",
      approve: null,
    });
    const opinions = [{ author: human("bob"), state: "CHANGES_REQUESTED" as const, submittedAt: T(5) }];
    expect(commentStanding(pr({ opinions }), round(three), input())).toMatchObject({
      text: "All 3 comments fixed, bob requested changes",
      approve: null,
    });
    expect(commentStanding(pr({ ciState: "FAILURE" }), round(three), input())).toMatchObject({
      text: "All 3 comments fixed, CI failing",
      approve: null,
    });
  });

  it("goes away when the author pushes code, but not when only the base came in", () => {
    const moved = pr({ headSha: "c3" });
    const since = (result: object) => ({ approvedSha: "c2", headSha: "c3", checkedAt: T(6), result }) as never;
    expect(commentStanding(moved, round(three), input({ since: undefined }))).toBeNull();
    expect(commentStanding(moved, round(three), input({ since: since({ kind: "changed" }) }))).toBeNull();
    expect(commentStanding(moved, round(three), input({ since: since({ kind: "identical" }) }))?.approve).toBe("c3");
  });

  it("goes away when I say something more, and in rounds that checked no comments", () => {
    const again = pr({ conversation: [{ author: human(me), createdAt: T(6) }] });
    expect(commentStanding(again, round(three), input())).toBeNull();
    expect(commentStanding(pr(), round(undefined), input())).toBeNull();
    expect(commentStanding(pr(), round(null), input())).toMatchObject({ tone: "warn", approve: null });
  });

  it("doesn't believe a fix when only the base came in since the comment", () => {
    const pushChecks = { c1: { headSha: "c2", kind: "baseOnly" as const, checkedAt: T(5) } };
    expect(commentStanding(pr(), round([check("changed")]), input({ pushChecks }))).toMatchObject({
      text: "1 unclear",
      approve: null,
    });
  });
});

describe("repliedSinceRound", () => {
  const replied = pr({ conversation: [{ author: human("alice"), createdAt: T(6) }] });
  it("is for replies the round hasn't read, while a comment isn't settled", () => {
    expect(repliedSinceRound(replied, me, round([check("open")]))).toBe(true);
    expect(repliedSinceRound(replied, me, round(undefined))).toBe(true);
    expect(repliedSinceRound(replied, me, round(three))).toBe(false);
    const read = pr({ conversation: [{ author: human("alice"), createdAt: T(5) }] });
    expect(repliedSinceRound(read, me, round([check("open")]))).toBe(false);
  });
});

describe("my comments for the reviewer", () => {
  const link = "**[`b.ts:9`](https://github.com/acme/api/blob/c1/b.ts#L9)**";
  const d = {
    comments: [
      { id: 5, author: human("alice"), body: "On b.ts: that's intended", createdAt: T(4) },
      { id: 6, author: human(me), body: "And the docs?", createdAt: T(3) },
    ],
    reviews: [
      {
        id: 7,
        author: human(me),
        state: "COMMENTED",
        body: ["Two things", `${link}\n\nHandle null`].join(BODY_SEPARATOR),
        submittedAt: T(3),
        commitSha: "c1",
      },
    ],
    threads: [
      {
        id: "T1",
        path: "a.ts",
        line: 3,
        comments: [
          { author: human(me), body: "Rename this", commitSha: "c1" },
          { author: human("alice"), body: "Done" },
        ],
      },
      { id: "T2", path: "a.ts", line: 4, comments: [{ author: human("bob"), body: "Hm" }] },
      { id: "T3", path: "a.ts", line: 5, comments: [{ author: human(me), body: "Unsent", pending: true }] },
    ],
  } as unknown as Discussion;
  const mine = myComments(d, me);

  it("finds them in threads, in a review's text and in the conversation", () => {
    expect(mine.map((c) => [c.id, c.where, c.outside])).toEqual([
      ["T1", "a.ts:3", false],
      ["review:7:0", null, true],
      ["review:7:1", "b.ts:9", true],
      ["comment:6", null, true],
    ]);
  });

  it("asks about each, with its replies and what the previous round said", () => {
    const text = commentsPrompt(mine, [check("answered", { id: "review:7:1", note: "Intended" })], me);
    expect(text).toContain('"@alice: Done"');
    expect(text).toContain('"previousRoundSaid": "answered: Intended"');
    expect(text).toContain("answers them with a plain comment in the Conversation");
  });

  it("takes an answer that's missing, given twice or impossible as unclear", () => {
    const said = [
      { id: "M1", outcome: "changed", note: "Renamed" },
      { id: "M2", outcome: "nothing_asked", note: "" },
      { id: "M3", outcome: "answered", note: "Intended" },
      { id: "M3", outcome: "changed", note: "" },
    ];
    expect(judged(mine, said, "c2").map((c) => c.outcome)).toEqual(["changed", "nothing_asked", "unclear", "unclear"]);
    // Written on the commit that's still the head: nothing can have been changed for it.
    expect(judged(mine, said, "c1")[0].outcome).toBe("unclear");
    expect(judged(mine, undefined, "c2").every((c) => c.outcome === "unclear")).toBe(true);
  });
});
