import { describe, expect, it } from "vitest";
import {
  addressMessage,
  addressPrompt,
  DEFAULT_FINDINGS_PROMPT,
  findingsLine,
  findingsMessage,
  handoffHolds,
  newestFeedback,
  parseHandoff,
  stackOf,
  threadsWaitingOnMe,
} from "./address";
import type { ConvThread } from "./github";
import type { Finding, PrSnapshot } from "./types";

const person = (login: string) => ({ login, isBot: login.endsWith("[bot]") });
const thread = (id: string, ...comments: [string, string][]): ConvThread => ({
  id,
  isResolved: false,
  isOutdated: false,
  path: "src/a.ts",
  line: 12,
  diffHunk: "",
  comments: comments.map(([login, body], i) => ({
    id: `${id}-${i}`,
    databaseId: i,
    url: `https://github.com/acme/web/pull/1#discussion_r${i}`,
    author: person(login),
    body,
    createdAt: `2026-11-0${i + 1}T00:00:00Z`,
  })),
});
const pr = (number: number, headRef: string, baseRef: string) =>
  ({
    key: `acme/web#${number}`,
    owner: "acme",
    repo: "web",
    number,
    title: `PR ${number}`,
    url: `https://github.com/acme/web/pull/${number}`,
    headRef,
    baseRef,
  }) as PrSnapshot;

describe("threadsWaitingOnMe", () => {
  it("keeps unresolved threads where someone else spoke last, bots aside", () => {
    const waiting = thread("T1", ["bob", "rename this?"]);
    const answered = thread("T2", ["bob", "why?"], ["me", "because"]);
    const botLast = thread("T3", ["bob", "fix"], ["linter[bot]", "lint"]);
    const resolved = { ...thread("T4", ["bob", "nit"]), isResolved: true };
    expect(threadsWaitingOnMe([waiting, answered, botLast, resolved], "me").map((t) => t.id)).toEqual(["T1", "T3"]);
  });
});

describe("addressPrompt for a plan's task Claude", () => {
  const stack = [pr(1, "types", "main"), pr(2, "table", "types")];
  const prompt = addressPrompt({
    stack,
    comments: [{ pr: stack[1], threads: [thread("PRRT_1", ["bob", "Use a Map here"])], reviews: [] }],
    me: "me",
    where: { kind: "task", worktrees: ["/w/web-table"] },
    commentInstructions: "",
  });

  it("works where it has been, not in a worktree of Koda's", () => {
    expect(prompt).not.toContain("This worktree is on");
    expect(prompt).toContain("Work where you've been working on these branches (recorded: `/w/web-table`)");
    expect(prompt).toContain("Each PR's branch is based on the one before it.");
  });

  it("has the same steps: show what would go out, wait for my go, then send through Koda", () => {
    expect(prompt).toContain("3. Show me what would go out, in one message:");
    expect(prompt).toContain("4. Wait for my go.");
    expect(prompt).toContain("koda pr reply acme/web#<number> --thread <thread id> --resolve <<'EOF'");
    expect(prompt).not.toContain("replies.json");
  });

  it("is asked for in one line", () => {
    expect(addressMessage(stack, "/data/p.md")).toBe(
      "Review comments are waiting on the stack #1, #2 (bottom first): read /data/p.md and follow it.",
    );
    expect(addressMessage([stack[0]], "/data/p.md")).toBe(
      'Review comments are waiting on #1 "PR 1": read /data/p.md and follow it.',
    );
  });
});

describe("addressPrompt", () => {
  const stack = [pr(1, "types", "main"), pr(2, "table", "types")];
  const prompt = addressPrompt({
    stack,
    comments: [
      { pr: stack[0], threads: [], reviews: [] },
      {
        pr: stack[1],
        threads: [thread("PRRT_1", ["bob", "Use a Map here"])],
        reviews: [
          {
            author: person("bob"),
            state: "CHANGES_REQUESTED",
            body: "Close, a few things.",
            submittedAt: "2026-11-02",
          },
          { author: person("me"), state: "COMMENTED", body: "my own note", submittedAt: "2026-11-02" },
        ],
      },
    ],
    me: "me",
    where: { kind: "worktree", branch: "table" },
    commentInstructions: "Be brief.",
  });

  it("lists the stack bottom-up with branches, and the branch it's on", () => {
    expect(prompt).toContain('1. #1 "PR 1": branch `types`, based on `main`');
    expect(prompt).toContain('2. #2 "PR 2": branch `table`, based on `types`');
    expect(prompt).toContain("This worktree is on `table`");
    expect(prompt).toContain("rebase the PRs above it");
  });

  it("includes the waiting threads with their ids, and others' review summaries", () => {
    expect(prompt).toContain("Thread `PRRT_1` on `src/a.ts:12`");
    expect(prompt).toContain("> **bob**: Use a Map here");
    expect(prompt).toContain("bob requested changes");
    expect(prompt).not.toContain("my own note");
    expect(prompt).not.toContain('### #1 "PR 1"'); // nothing waiting there
  });

  it("shows what would go out and waits for my go before anything leaves", () => {
    expect(prompt).toContain("Don't push yet.");
    expect(prompt).toContain("which branches need a force-push (rebased)");
    expect(prompt).toContain(
      "the replies, numbered: each with its thread (id and file), its text, and whether it resolves",
    );
    expect(prompt).toContain("any change to a PR's description, as a short diff");
    expect(prompt).toContain(
      '4. Wait for my go. I may say "go", skip some ("skip 3") or change a reply. Nothing leaves before that',
    );
  });

  it("then pushes, replies through Koda, and refreshes the PRs", () => {
    expect(prompt).toContain("`git push --force-with-lease` for the rebased ones");
    expect(prompt).toContain("koda pr reply acme/web#<number> --thread <thread id> --resolve");
    expect(prompt).toContain("`gh pr edit <number> --body-file <file>`");
    expect(prompt).toContain("`koda pr refresh acme/web#<number>` for each PR you touched");
    expect(prompt).toContain("rather than a skill for resolving PR comments (such as gh:resolve-pr-comments)");
    expect(prompt).not.toContain("replies.json");
  });

  it("follows my comment instructions in the replies", () => {
    expect(prompt).toContain("> Be brief.");
  });
});

describe("the handoff", () => {
  const at = "2026-11-05T10:00:00.500Z";
  const handoff = { at, to: { kind: "task" as const, story: "abc", node: "x" } };
  const snap = (threads: [string, string][][], opinions: PrSnapshot["opinions"] = []) =>
    ({
      ...pr(1, "a", "main"),
      opinions,
      threads: threads.map((comments, i) => ({
        id: `T${i}`,
        isResolved: false,
        isOutdated: false,
        path: "a.ts",
        line: 1,
        starter: null,
        comments: comments.map(([login, createdAt]) => ({ author: person(login), createdAt })),
      })),
    }) as PrSnapshot;

  it("holds until someone comments after it", () => {
    const before = snap([[["bob", "2026-11-05T10:00:00Z"]]]);
    expect(newestFeedback([before], "me")).toBe("2026-11-05T10:00:00Z");
    expect(handoffHolds(handoff, [before], "me")).toBe(true);
    const after = snap([[["bob", "2026-11-05T10:00:00Z"]], [["carol", "2026-11-05T10:00:01Z"]]]);
    expect(handoffHolds(handoff, [snap([]), after], "me")).toBe(false);
    // My own replies and bots don't count.
    const mine = snap([
      [
        ["bob", "2026-11-05T09:00:00Z"],
        ["me", "2026-11-05T11:00:00Z"],
      ],
    ]);
    expect(newestFeedback([mine], "me")).toBeNull();
    expect(handoffHolds(handoff, [snap([[["ci[bot]", "2026-11-06T00:00:00Z"]]])], "me")).toBe(true);
  });

  it("gives way to a request for changes made after it", () => {
    const review = (submittedAt: string) =>
      [{ author: person("bob"), state: "CHANGES_REQUESTED", submittedAt }] as PrSnapshot["opinions"];
    expect(handoffHolds(handoff, [snap([], review("2026-11-05T09:00:00Z"))], "me")).toBe(true);
    expect(handoffHolds(handoff, [snap([], review("2026-11-05T11:00:00Z"))], "me")).toBe(false);
  });

  it("isn't there without a handoff", () => {
    expect(handoffHolds(null, [snap([])], "me")).toBe(false);
  });

  it("reads the handoff file, or nothing", () => {
    expect(parseHandoff(JSON.stringify(handoff))).toEqual(handoff);
    const terminal = { at, to: { kind: "terminal", worktree: "/w/web" } };
    expect(parseHandoff(JSON.stringify(terminal))).toEqual(terminal);
    expect(parseHandoff(JSON.stringify({ at, to: { kind: "task", story: "abc" } }))).toBeNull();
    expect(parseHandoff("{ nope")).toBeNull();
    expect(parseHandoff(null)).toBeNull();
  });
});

describe("findings sent to Claude from my own PR", () => {
  const finding = (id: string, over: Partial<Finding> = {}): Finding => ({
    id,
    severity: "high",
    title: `Finding ${id}`,
    file: "src/a.ts",
    line: 12,
    explanation: "why",
    suggestion: null,
    comment: `Claude's comment on ${id}`,
    status: "new",
    ...over,
  });
  const mine = pr(7, "feat/x", "main");

  it("is my prompt, then each finding with where, severity, title and its text as edited, and nothing else", () => {
    const message = findingsMessage({
      pr: mine,
      sha: "abcdef1234",
      prompt: "Fix the ones you agree with.\nAsk me about the rest.",
      findings: [
        { finding: finding("F1"), text: "My edited text" },
        { finding: finding("F2", { severity: "nit", file: null, line: null }), text: "" },
      ],
    });
    expect(message).toBe(
      [
        "Fix the ones you agree with.",
        "Ask me about the rest.",
        "",
        '## Findings from a review of #7 "PR 7" in acme/web, branch `feat/x` (reviewed at abcdef1)',
        "https://github.com/acme/web/pull/7",
        "",
        "### 1. Finding F1",
        "high · `src/a.ts:12`",
        "",
        "My edited text",
        "",
        "### 2. Finding F2",
        "nit",
        "",
        "Claude's comment on F2",
      ].join("\n"),
    );
    expect(message).not.toMatch(/push|reply|koda/i);
  });

  it("falls back to the default prompt when it's cleared", () => {
    const message = findingsMessage({ pr: mine, sha: "abc", prompt: "  ", findings: [] });
    expect(message.startsWith(DEFAULT_FINDINGS_PROMPT)).toBe(true);
  });

  it("sends a running Claude one line: the prompt and where the findings are", () => {
    expect(findingsLine("Fix these.\nThanks", mine, "/data/f.md")).toBe(
      'Fix these. Thanks The findings from my review of #7 "PR 7" are in /data/f.md.',
    );
  });

  it("finds the PR's stack as My PRs shows it, so the worktree is Address comments' one", () => {
    const a = pr(1, "types", "main");
    const b = pr(2, "table", "types");
    const other = pr(3, "else", "main");
    const prs = { [a.key]: a, [b.key]: b, [other.key]: other };
    expect(stackOf(b, prs).map((x) => x.number)).toEqual([1, 2]);
    expect(stackOf(other, prs).map((x) => x.number)).toEqual([3]);
    expect(stackOf(mine, prs).map((x) => x.number)).toEqual([7]);
  });
});
