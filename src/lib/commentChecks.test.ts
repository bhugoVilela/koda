import { describe, expect, it } from "vitest";
import {
  colleagueComments,
  colleaguesPrompt,
  BODY_SEPARATOR,
  commentsPrompt,
  commentStanding,
  judged,
  judgedColleagues,
  myComments,
  repliedSinceRound,
  type StandingInput,
  toCheck,
} from "./commentChecks";
import type { Discussion } from "./github";
import type { ColleagueCheck, CommentCheck, CommentOutcome, Finding, PrSnapshot, ReviewThread, Round } from "./types";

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
    reviewTexts: [],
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

describe("colleagues' comments outside the diff", () => {
  const theirs = (outcome: ColleagueCheck["outcome"], author = "bob"): ColleagueCheck => ({
    ...check("open", { id: "comment:1", where: null, note: "Asks for a changelog entry" }),
    author,
    outcome,
  });
  const read = (...colleagues: ColleagueCheck[]) => {
    const r = round(three);
    return { ...r, result: { ...r.result, colleagues } };
  };
  const said = (login: string, day: number, isBot = false) => ({ author: { login, isBot }, createdAt: T(day) });

  it("stop the suggestion while one waits on the author or is unclear, and the card says so", () => {
    expect(commentStanding(pr(), read(theirs("open")), input())).toEqual({
      text: "All 3 comments fixed, 1 open comment from a colleague",
      tone: "warn",
      approve: null,
    });
    expect(commentStanding(pr(), read(theirs("unclear")), input())).toMatchObject({
      text: "All 3 comments fixed, 1 unclear comment from a colleague",
      approve: null,
    });
    expect(toCheck(read(theirs("open")))).toEqual(["Not addressed: @bob, Please fix. Asks for a changelog entry"]);
  });

  it("don't once fixed or answered, or when they ask for nothing or a tool wrote them", () => {
    for (const o of ["changed", "answered", "nothing_asked", "automated"] as const) {
      expect(commentStanding(pr(), read(theirs(o)), input())?.approve).toBe("c2");
    }
  });

  it("stop it when written after the round, in the conversation or a review's text", () => {
    const text = "All 3 comments fixed, 1 new comment from a colleague since the follow-up";
    expect(commentStanding(pr({ conversation: [said("bob", 6)] }), read(), input())).toMatchObject({
      text,
      approve: null,
    });
    expect(commentStanding(pr({ reviewTexts: [said("bob", 6)] }), read(), input())).toMatchObject({
      text,
      approve: null,
    });
    // Read by the round, a bot's, or the author's.
    const fine = pr({ conversation: [said("bob", 5), said("ci", 6, true), said("alice", 6)] });
    expect(commentStanding(fine, read(), input())?.approve).toBe("c2");
  });

  it("don't count CI posting as a person, once the round has seen it's a tool", () => {
    const ci = pr({ conversation: [said("jenkins", 6)] });
    expect(commentStanding(ci, read(theirs("automated", "Jenkins")), input())?.approve).toBe("c2");
    expect(
      commentStanding(ci, read(theirs("automated", "jenkins"), theirs("answered", "jenkins")), input())?.approve,
    ).toBeNull();
    // So many since that a colleague's may have dropped out of the ones kept.
    const flood = pr({ conversation: Array.from({ length: 20 }, () => said("jenkins", 6)) });
    expect(commentStanding(flood, read(theirs("automated", "jenkins")), input())?.approve).toBeNull();
  });

  it("stop it in a round from before they were read", () => {
    expect(commentStanding(pr({ conversation: [said("bob", 4)] }), round(three), input())?.approve).toBeNull();
  });

  it("are named once when their author requested changes", () => {
    const opinions = [{ author: human("bob"), state: "CHANGES_REQUESTED" as const, submittedAt: T(5) }];
    expect(commentStanding(pr({ opinions }), read(theirs("open")), input())?.text).toBe(
      "All 3 comments fixed, bob requested changes",
    );
  });

  it("start a follow-up when the author writes back while one is in the way", () => {
    const answer = pr({ conversation: [said("alice", 6)] });
    expect(repliedSinceRound(answer, me, read(theirs("open")))).toBe(true);
    expect(repliedSinceRound(answer, me, read(theirs("answered")))).toBe(false);
    expect(repliedSinceRound(pr({ conversation: [said("bob", 6), said("alice", 7)] }), me, read())).toBe(true);
    expect(repliedSinceRound(pr(), me, read(theirs("open")))).toBe(false);
  });

  it("are given to the reviewer without mine, the author's, bots' or the ones on lines", () => {
    const d = {
      comments: [
        { id: 1, author: human("bob"), body: "Add a changelog entry?", createdAt: T(3) },
        { id: 2, author: human("alice"), body: "Hi", createdAt: T(3) },
        { id: 3, author: { login: "ci[bot]", isBot: true }, body: "Passed", createdAt: T(3) },
        { id: 4, author: human("Me"), body: "Mine", createdAt: T(3) },
      ],
      reviews: [{ id: 5, author: human("eve"), state: "COMMENTED", body: "Docs?", submittedAt: T(3), commitSha: "c1" }],
      threads: [{ id: "T", path: "a.ts", line: 1, comments: [{ author: human("bob"), body: "On a line" }] }],
    } as unknown as Discussion;
    const list = colleagueComments(d, me, "alice");
    expect(list.map((c) => [c.id, c.author])).toEqual([
      ["review:5:0", "eve"],
      ["comment:1", "bob"],
    ]);
    expect(colleaguesPrompt(list, [])).toContain('"from": "@bob"');
    const answers = [{ id: "C1", outcome: "automated", note: "" }];
    expect(judgedColleagues(list, answers, "c2").map((c) => [c.author, c.outcome])).toEqual([
      ["eve", "automated"],
      ["bob", "unclear"],
    ]);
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
