/**
 * What became of the comments I left on a PR, and whether that's enough to
 * suggest approving it. A review round gets my comments from GitHub (Koda's
 * and ones I wrote there), says for each whether the author changed code for
 * it, and the Board's card offers Approve only when all of them led to a
 * change, and no colleague's comment still waits on the author. Anything in
 * doubt means no suggestion: the card says what to check.
 */
import { authorSaid, authorWork, ciFailing, colleaguesSaid, iCommented, mySaidAt, repliesSince } from "./classify";
import type { Discussion } from "./github";
import type { ReapprovalCheck } from "./reapproval";
import type {
  ColleagueCheck,
  Column,
  CommentCheck,
  CommentOutcome,
  Finding,
  Person,
  PrSnapshot,
  PushCheck,
  Round,
} from "./types";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const later = (a: string | null | undefined, b: string | null | undefined) =>
  !!a && (!b || Date.parse(a) > Date.parse(b));

// --- comments, for the reviewer ---------------------------------------

/** A comment of mine, as the reviewer is asked about it. */
export interface MyComment {
  id: string;
  where: string | null;
  sha: string | null;
  text: string;
  /** What was said after it in its thread. */
  replies: { login: string; body: string }[];
  /** Not in a thread, so an answer is somewhere in the conversation. */
  outside: boolean;
}

/** What Koda puts between the parts of a review's text (posting.ts). */
export const BODY_SEPARATOR = "\n\n---\n\n";

/**
 * My comments: a thread I commented in counts as one, and each part of a
 * review's own text as one, since Koda puts comments outside the diff there.
 */
export function myComments(d: Discussion, me: string): MyComment[] {
  const mine = (p: { login: string }) => same(p.login, me);
  const out: MyComment[] = [];
  for (const t of d.threads) {
    const said = t.comments.filter((c) => !c.pending && !c.author.isBot);
    const first = said.findIndex((c) => mine(c.author));
    if (first < 0) continue;
    out.push({
      id: t.id,
      where: t.line ? `${t.path}:${t.line}` : t.path,
      sha: said[first].commitSha ?? null,
      text: said[first].body.trim(),
      replies: said.slice(first + 1).map((c) => ({ login: c.author.login, body: c.body.trim() })),
      outside: false,
    });
  }
  out.push(...outsideDiff(d, mine));
  return out;
}

/** A colleague's comment, as the reviewer is asked about it. */
export type ColleagueComment = MyComment & { author: string };

/** Colleagues' comments outside the diff. The ones on lines are judged by their threads (authorWork). */
export const colleagueComments = (d: Discussion, me: string, author: string): ColleagueComment[] =>
  outsideDiff(d, (p) => !p.isBot && !same(p.login, me) && !same(p.login, author));

/** Comments in reviews' own texts, part by part, and in the conversation, of the people asked for. */
function outsideDiff(d: Discussion, by: (p: Person) => boolean): ColleagueComment[] {
  const out: ColleagueComment[] = [];
  d.reviews.forEach((r, i) => {
    if (!by(r.author)) return;
    const parts = r.body.replace(/\r\n/g, "\n").split(BODY_SEPARATOR);
    parts.forEach((part, n) => {
      if (!part.trim()) return;
      out.push({
        id: `review:${r.id ?? i}:${n}`,
        author: r.author.login,
        where: /^\*\*\[`([^`]+)`\]/.exec(part.trim())?.[1] ?? null,
        sha: r.commitSha ?? null,
        text: part.trim(),
        replies: [],
        outside: true,
      });
    });
  });
  d.comments.forEach((c, i) => {
    if (!by(c.author) || !c.body.trim()) return;
    out.push({
      id: `comment:${c.id ?? i}`,
      author: c.author.login,
      where: null,
      sha: null,
      text: c.body.trim(),
      replies: [],
      outside: true,
    });
  });
  return out;
}

const OUTCOMES: CommentOutcome[] = ["changed", "answered", "open", "nothing_asked", "unclear"];
const COLLEAGUE_OUTCOMES: ColleagueCheck["outcome"][] = [...OUTCOMES, "automated"];
export const OUTCOME_LABEL: Record<ColleagueCheck["outcome"], string> = {
  automated: "Automated",
  changed: "Fixed",
  answered: "Answered without a change",
  open: "Not addressed",
  nothing_asked: "Nothing asked",
  unclear: "Unclear",
};

const MAX_TEXT = 1500;
const clip = (s: string, n = MAX_TEXT) => (s.length > n ? `${s.slice(0, n)}… (truncated)` : s);
/** Many (CI posting as a person) share this much text, so the prompt stays a prompt. */
const MAX_COLLEAGUES = 40_000;
const promptId = (i: number, letter = "M") => `${letter}${i + 1}`;

const answersSchema = (whose: string, ids: string, outcomes: string[]) => ({
  type: "array",
  description: `What became of each of ${whose}, one entry per id.`,
  items: {
    type: "object",
    required: ["id", "outcome", "note"],
    properties: {
      id: { type: "string", description: ids },
      outcome: { type: "string", enum: outcomes },
      note: {
        type: "string",
        description: "One short sentence: what was changed or answered, or what the reviewer should check.",
      },
    },
  },
});

/** The review's JSON schema, with an answer for each of my comments, and each of colleagues' if there are any. */
export function commentsSchema<T extends { required: string[]; properties: object }>(schema: T, colleagues: boolean) {
  return {
    ...schema,
    required: [...schema.required, "comments", ...(colleagues ? ["colleagueComments"] : [])],
    properties: {
      ...schema.properties,
      comments: answersSchema("the reviewer's own comments", "M1, M2…", OUTCOMES),
      ...(colleagues
        ? { colleagueComments: answersSchema("the colleagues' comments", "C1, C2…", COLLEAGUE_OUTCOMES) }
        : {}),
    },
  };
}

/** The part of the prompt that asks what became of my comments. */
export function commentsPrompt(mine: MyComment[], earlier: CommentCheck[], me: string): string {
  const list = mine.map((c, i) => {
    const before = earlier.find((e) => e.id === c.id);
    return {
      id: promptId(i),
      ...(c.where ? { where: c.where } : {}),
      ...(c.sha ? { writtenOnCommit: c.sha } : {}),
      comment: clip(c.text),
      ...(c.outside
        ? { outsideTheDiff: true }
        : { repliesInItsThread: c.replies.map((r) => `@${r.login}: ${clip(r.body)}`) }),
      ...(before ? { previousRoundSaid: `${before.outcome}: ${before.note}` } : {}),
    };
  });
  return `

The engineer you review for is @${me}. These are the comments they left on this PR:
${JSON.stringify(list, null, 1)}

In \`comments\`, say what became of each, by its id:
- "changed": the author changed the code for it since, and the code now does what the comment asks. Check it in the code; a reply saying it's done isn't enough.
- "answered": the author replied (a reason, a disagreement, "later"), but no code change addresses it.
- "open": neither a change nor an answer.
- "nothing_asked": the comment asks for nothing, like thanks, praise or a summary. A question asks for something: answered without a code change, it's "answered". If you're not sure whether a comment asks for anything, it does.
- "unclear": you can't tell whether a change addresses it, it's only partly addressed, or a reply may be about another comment.
Comments outside the diff have no thread: the author usually answers them with a plain comment in the Conversation above, so match those by what they're about. When in doubt, say "unclear" and what to check. This is apart from \`findings\`: a finding settled by a reply is "fixed" there, while its comment here is "answered".`;
}

/** The part of the prompt that asks whether colleagues' comments outside the diff still wait on the author. */
export function colleaguesPrompt(theirs: ColleagueComment[], earlier: ColleagueCheck[]): string {
  const room = Math.min(MAX_TEXT, Math.floor(MAX_COLLEAGUES / theirs.length));
  const list = theirs.map((c, i) => {
    const before = earlier.find((e) => e.id === c.id);
    return {
      id: promptId(i, "C"),
      from: `@${c.author}`,
      ...(c.where ? { where: c.where } : {}),
      ...(c.sha ? { writtenOnCommit: c.sha } : {}),
      comment: clip(c.text, room),
      ...(before ? { previousRoundSaid: `${before.outcome}: ${before.note}` } : {}),
    };
  });
  return `

These are colleagues' comments on this PR that aren't on a line of the diff:
${JSON.stringify(list, null, 1)}

In \`colleagueComments\`, say for each, by its id, whether it still waits on the author. The outcomes mean the same as above, for what the colleague asks of the author, with these differences:
- "nothing_asked": also when it only answers someone, or when the colleague has since taken it back.
- "automated": a tool wrote it with a person's account, like a CI result, a coverage or deploy report, or a command for a bot. Only when that's plain from the text.
A request that's neither done nor answered is "open". When in doubt, say "unclear". They're for the reviewer to know about: don't turn them into findings.`;
}

export const judged = (mine: MyComment[], said: unknown, headSha: string): CommentCheck[] =>
  putBack(mine, said, headSha, "M", OUTCOMES);

export const judgedColleagues = (theirs: ColleagueComment[], said: unknown, headSha: string): ColleagueCheck[] =>
  putBack(theirs, said, headSha, "C", COLLEAGUE_OUTCOMES).map((c, i) => ({ ...c, author: theirs[i].author }));

/** The reviewer's answers put back on the comments. One it left out, or that can't be right, is unclear. */
function putBack<O extends string>(
  mine: MyComment[],
  said: unknown,
  headSha: string,
  letter: string,
  outcomes: O[],
): (Omit<CommentCheck, "outcome"> & { outcome: O | "unclear" })[] {
  const answers = Array.isArray(said) ? (said as { id?: unknown; outcome?: unknown; note?: unknown }[]) : [];
  return mine.map((c, i) => {
    const kept = { id: c.id, where: c.where, sha: c.sha, text: clip(c.text, 300) };
    const all = answers.filter((a) => a?.id === promptId(i, letter));
    const outcome = outcomes.find((o) => o === all[0]?.outcome);
    if (all.length !== 1 || !outcome) return { ...kept, outcome: "unclear", note: "The follow-up didn't say." };
    if (outcome === "changed" && c.sha === headSha)
      return { ...kept, outcome: "unclear", note: "No code was pushed since this comment." };
    return { ...kept, outcome, note: typeof all[0].note === "string" ? all[0].note.trim() : "" };
  });
}

// --- the card ------------------------------------------------------------

const settled = (c: CommentCheck) => c.outcome === "changed" || c.outcome === "nothing_asked";

/** The last thing said that a round read. Rounds from before it was kept: when they finished. */
const readUpTo = (round: Round) => round.meta.readUpTo ?? round.meta.finishedAt;

/** Colleagues' comments that the round found waiting on the author, or couldn't tell. */
export const colleaguesWaiting = (round: Round) =>
  (round.result.colleagues ?? []).filter((c) => c.outcome === "open" || c.outcome === "unclear");

/** `conversation` holds this many of the latest: with all of them newer than the round, there may be more. */
const CONVERSATION_KEPT = 20;

/**
 * How many comments colleagues left outside the diff that the round hasn't
 * read, so nobody knows if they ask for something. Someone whose comments
 * were all automated in the round is a tool: theirs don't count.
 */
function colleaguesUnread(pr: PrSnapshot, me: string, round: Round): number {
  const read = round.result.colleagues;
  const since = read ? readUpTo(round) : null;
  const tool = (login: string) => {
    const theirs = (read ?? []).filter((c) => same(c.author, login));
    return theirs.length > 0 && theirs.every((c) => c.outcome === "automated");
  };
  const unread = colleaguesSaid(pr, me, since).filter((c) => !tool(c.author.login)).length;
  const said = pr.conversation ?? [];
  const more = said.length >= CONVERSATION_KEPT && said.every((c) => later(c.createdAt, since));
  return unread || (more ? 1 : 0);
}

/**
 * The author answered since the round read the discussion: me, or a colleague
 * whose comment holds the suggestion back. Not me when the round found my
 * comments all fixed in the code: a "done" after that changes nothing.
 */
export function repliedSinceRound(pr: PrSnapshot, me: string, round: Round): boolean {
  if (!iCommented(pr, me)) return false;
  const held = round.result.comments && (colleaguesWaiting(round).length || colleaguesUnread(pr, me, round));
  if (held && authorSaid(pr, readUpTo(round)).length) return true;
  if (!repliesSince(pr, me, readUpTo(round)).length) return false;
  const done = !!round.result.comments && round.result.comments.every(settled);
  return !done || later(mySaidAt(pr, me), readUpTo(round));
}

/** The findings I left out when I posted a review, from `skippedLogged`'s `round:id`. */
export const skippedIds = (logged: string[] | undefined) => (logged ?? []).map((k) => k.slice(k.indexOf(":") + 1));

/** How my comments stand, for the card and the review page. */
export interface Standing {
  text: string;
  tone: "ok" | "warn";
  /** The commit to approve, checked by the round; null when approving isn't suggested. */
  approve: string | null;
}

export interface StandingInput {
  me: string;
  column: Column | null;
  posted: string[] | undefined;
  skippedLogged: string[] | undefined;
  /** What changed since the round, when the head moved (sinceReviewOf). */
  since: ReapprovalCheck | null | undefined;
  pushChecks: Record<string, PushCheck> | undefined;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const kinds = (findings: Finding[]) =>
  (["high", "medium", "low", "nit"] as const)
    .map((s) => ({ s, n: findings.filter((f) => f.severity === s).length }))
    .filter(({ n }) => n);

/**
 * How my comments stand at the PR's head, or null when there's nothing to say:
 * no round checked them, the author pushed code since, or I've said more since.
 */
export function commentStanding(pr: PrSnapshot, round: Round | undefined, input: StandingInput): Standing | null {
  const { me, since } = input;
  if (!round || round.result.comments === undefined || same(pr.author.login, me)) return null;
  const atHead = round.meta.sha === pr.headSha;
  // Only the base branch came in: what the round found still holds, as for Re-approve.
  const result = since?.result;
  if (!atHead && result?.kind !== "identical" && result?.kind !== "resolved") return null;
  if (later(mySaidAt(pr, me), readUpTo(round))) return null;
  if (round.result.comments === null) {
    return { text: "Couldn't check all your comments", tone: "warn", approve: null };
  }

  // A fix can't be one if the background check found that only the base came in since the comment.
  const outcome = (c: CommentCheck): CommentOutcome => {
    const check = c.sha ? input.pushChecks?.[c.sha] : undefined;
    const noCode = check?.headSha === pr.headSha && check.kind === "baseOnly";
    return c.outcome === "changed" && noCode ? "unclear" : c.outcome;
  };
  const outcomes = round.result.comments.map(outcome).filter((o) => o !== "nothing_asked");
  if (!outcomes.length) return null;
  const count = (o: CommentOutcome) => outcomes.filter((x) => x === o).length;
  const fixed = count("changed");
  const allFixed = fixed === outcomes.length;

  const posted = new Set(input.posted);
  const skipped = new Set(skippedIds(input.skippedLogged));
  const open = round.result.findings.filter((f) => f.status !== "fixed" && !f.conversation?.dismissed);
  const undecided = open.filter((f) => !posted.has(f.id) && !skipped.has(f.id));
  const serious = undecided.filter((f) => f.severity === "high" || f.severity === "medium");
  const small = undecided.filter((f) => f.status === "new" && !serious.includes(f));
  // The reviewer says a comment led to a fix, but that what it was about is still there.
  const disputed = allFixed ? open.filter((f) => posted.has(f.id)) : [];

  const word = (s: string) => (s === "nit" ? "nit" : `${s} finding`);
  const parts = [
    allFixed ? (fixed === 1 ? "Your comment is fixed" : `All ${fixed} comments fixed`) : fixed && `${fixed} fixed`,
    count("answered") && `${count("answered")} answered without a change`,
    count("open") && `${count("open")} not addressed`,
    count("unclear") && `${count("unclear")} unclear`,
    ...kinds(serious.filter((f) => f.status === "new")).map(({ s, n }) => plural(n, `new ${word(s)}`)),
    ...kinds(serious.filter((f) => f.status !== "new")).map(
      ({ s, n }) => `${plural(n, word(s))} you haven't looked at`,
    ),
    disputed.length && `${plural(disputed.length, "posted finding")} still open`,
    ...kinds(small).map(({ s, n }) => plural(n, `new ${word(s)}`)),
  ].filter(Boolean);

  const good = allFixed && !serious.length && !disputed.length;
  // All that's left is someone else's: say it, so a missing Approve is never a mystery.
  const work = authorWork(pr, me, input.pushChecks);
  // Who requested changes is named already: what they wrote with it isn't another thing to wait for.
  const waiting = colleaguesWaiting(round).filter((c) => !work.changesRequestedBy.some((l) => same(l, c.author)));
  const openComments = work.openThreads + waiting.filter((c) => c.outcome === "open").length;
  const unclear = waiting.filter((c) => c.outcome === "unclear").length;
  const unread = colleaguesUnread(pr, me, round);
  const inTheWay = good
    ? [
        work.changesRequestedBy.length && `${work.changesRequestedBy.join(", ")} requested changes`,
        openComments && `${plural(openComments, "open comment")} from a colleague`,
        unclear && `${plural(unclear, "unclear comment")} from a colleague`,
        unread && `${plural(unread, "new comment")} from a colleague since the follow-up`,
        ciFailing(pr) && "CI failing",
      ].filter(Boolean)
    : [];
  const approve = good && !inTheWay.length && input.column !== "waiting";
  return {
    text: [...parts, ...inTheWay].join(", "),
    tone: good && !inTheWay.length ? "ok" : "warn",
    approve: approve ? pr.headSha : null,
  };
}

/** My comments a round didn't find fixed, and colleagues' that wait on the author, a line each, for the card's tooltip. */
export const toCheck = (round: Round): string[] =>
  [...(round.result.comments ?? []).filter((c) => !settled(c)), ...colleaguesWaiting(round)].map(
    (c) =>
      `${OUTCOME_LABEL[c.outcome]}: ${"author" in c ? `@${c.author}, ` : ""}${c.where ?? clip(c.text, 60)}${c.note ? `. ${c.note}` : ""}`,
  );
