import type {
  Classified,
  Column,
  CoworkerState,
  List,
  NoRushHold,
  PrKey,
  PrSnapshot,
  PushCheck,
  ReviewThread,
} from "./types";

const isHuman = (p: { isBot: boolean }) => !p.isBot;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** My review is requested, by name or of a team I'm in. */
export const requestedOfMe = (pr: PrSnapshot, me: string) =>
  pr.requestedUsers.some((u) => same(u, me)) || !!pr.myTeamRequests?.length;

const latestHuman = (t: ReviewThread) => t.comments.filter((c) => isHuman(c.author)).at(-1) ?? null;

/**
 * Where each other human reviewer stands: their latest approval or change
 * request wins; otherwise any review or review thread of theirs counts as a
 * comment. The author's own replies and bots don't count.
 */
export function coworkers(pr: PrSnapshot, me: string): { login: string; state: CoworkerState }[] {
  const out = new Map<string, CoworkerState>();
  const counts = (p: { login: string; isBot: boolean }) =>
    isHuman(p) && !same(p.login, me) && !same(p.login, pr.author.login);
  for (const r of pr.opinions) {
    if (!counts(r.author)) continue;
    if (r.state === "APPROVED") out.set(r.author.login, "approved");
    else if (r.state === "CHANGES_REQUESTED") out.set(r.author.login, "changes_requested");
  }
  for (const r of pr.latestReviews ?? []) {
    if (counts(r.author) && r.state !== "PENDING" && !out.has(r.author.login)) out.set(r.author.login, "commented");
  }
  for (const t of pr.threads ?? []) {
    if (t.starter && counts(t.starter) && !out.has(t.starter.login)) out.set(t.starter.login, "commented");
  }
  return [...out].map(([login, state]) => ({ login, state }));
}

/**
 * Whether the author pushed code changes after something said at `at`, on
 * commit `sha`. By time, the head commit is newer; but a push that only
 * brought in the base branch (a merge or rebase, maybe with conflict fixes)
 * isn't an answer. The push checks tell those apart, once they've run for
 * this commit and head; until then (or without a local clone) time decides.
 */
export function pushedSince(
  pr: PrSnapshot,
  at: string | null | undefined,
  sha: string | null | undefined,
  checks?: Record<string, PushCheck>,
): boolean {
  if (!pr.headCommitAt || !at || pr.headCommitAt <= at) return false;
  if (sha && sha === pr.headSha) return false;
  const check = sha ? checks?.[sha] : undefined;
  if (check && check.headSha === pr.headSha && check.kind !== "unknown") return check.kind === "changed";
  return true;
}

/**
 * Commits a push check would settle for this PR: feedback (my review, change
 * requests, the latest reviewer comment in open outdated threads) made on an
 * older commit, where the head is newer by time.
 */
export function pushCheckCandidates(pr: PrSnapshot, me: string, held?: NoRushHold): string[] {
  const shas = new Set<string>();
  // Moved to No rush on an older commit: a push that only brought in the base doesn't bring it back.
  if (held && held.sha !== pr.headSha) shas.add(held.sha);
  const consider = (at: string | null | undefined, sha: string | null | undefined) => {
    if (sha && sha !== pr.headSha && at && pr.headCommitAt && pr.headCommitAt > at) shas.add(sha);
  };
  consider(pr.myLatestReview?.submittedAt, pr.myLatestReview?.commitSha);
  for (const r of pr.opinions) {
    if (r.state === "CHANGES_REQUESTED" && !same(r.author.login, me)) consider(r.submittedAt, r.commitSha);
  }
  for (const t of pr.threads ?? []) {
    const last = t.isResolved || !t.isOutdated ? null : latestHuman(t);
    if (last && !same(last.author.login, pr.author.login)) consider(last.createdAt, last.commitSha);
  }
  return [...shas];
}

/**
 * What the author still has to do for other reviewers (not me): unresolved
 * threads where a reviewer spoke last, and change requests, each only while
 * the author hasn't pushed changes since. A push counts as an answer, since
 * people often fix things without replying, but for a thread only when it
 * changed the lines the thread is on (GitHub marks it outdated).
 */
export function authorWork(
  pr: PrSnapshot,
  me: string,
  checks?: Record<string, PushCheck>,
): { openThreads: number; changesRequestedBy: string[] } {
  const other = (p: { login: string; isBot: boolean }) =>
    isHuman(p) && !same(p.login, me) && !same(p.login, pr.author.login);
  const openThreads = (pr.threads ?? []).filter((t) => {
    if (t.isResolved || !t.starter || !other(t.starter)) return false;
    const last = latestHuman(t);
    return (
      !!last &&
      !same(last.author.login, pr.author.login) &&
      !(t.isOutdated && pushedSince(pr, last.createdAt, last.commitSha, checks))
    );
  }).length;
  const changesRequestedBy = pr.opinions
    .filter(
      (r) => r.state === "CHANGES_REQUESTED" && other(r.author) && !pushedSince(pr, r.submittedAt, r.commitSha, checks),
    )
    .map((r) => r.author.login);
  return { openThreads, changesRequestedBy };
}

/**
 * Approved enough to merge, by GitHub's own verdict (it counts required
 * approvals and code owners). In repos that require no reviews, any human
 * approval other than mine.
 */
export function isApproved(pr: PrSnapshot, me: string): boolean {
  if (pr.reviewDecision) return pr.reviewDecision === "APPROVED";
  return pr.opinions.some((r) => r.state === "APPROVED" && isHuman(r.author) && !same(r.author.login, me));
}

const mineIn = (t: ReviewThread, me: string) =>
  (!!t.starter && same(t.starter.login, me)) || t.comments.some((c) => same(c.author.login, me));

/** I left comments on someone's PR: on its lines, in a review's own text, or in the conversation. */
export const iCommented = (pr: PrSnapshot, me: string) =>
  !same(pr.author.login, me) && (!!pr.saidOutsideDiff || (pr.threads ?? []).some((t) => mineIn(t, me)));

/**
 * When the author answered my comments after `since`: in threads I commented
 * in, where they spoke last, and in the conversation when I said something
 * outside the diff, since that's where answers to it go.
 */
export function repliesSince(pr: PrSnapshot, me: string, since: string | null): string[] {
  const after = (at: string) => !since || Date.parse(at) > Date.parse(since);
  const out: string[] = [];
  for (const t of pr.threads ?? []) {
    if (!mineIn(t, me)) continue;
    const last = latestHuman(t);
    if (last && same(last.author.login, pr.author.login) && after(last.createdAt)) out.push(last.createdAt);
  }
  if (pr.saidOutsideDiff) {
    for (const c of pr.conversation ?? []) {
      if (isHuman(c.author) && same(c.author.login, pr.author.login) && after(c.createdAt)) out.push(c.createdAt);
    }
  }
  return out;
}

/**
 * What colleagues said outside the diff after `since`: who and when. A tool
 * posting with a person's account is in it too; bots aren't.
 */
export const colleaguesSaid = (pr: PrSnapshot, me: string, since: string | null) =>
  [...(pr.reviewTexts ?? []), ...(pr.conversation ?? [])].filter(
    (c) =>
      isHuman(c.author) &&
      !same(c.author.login, me) &&
      !same(c.author.login, pr.author.login) &&
      (!since || Date.parse(c.createdAt) > Date.parse(since)),
  );

/** When the author wrote in the conversation after `since`: maybe an answer to a colleague. */
export const authorSaid = (pr: PrSnapshot, since: string | null): string[] =>
  (pr.conversation ?? [])
    .filter((c) => same(c.author.login, pr.author.login) && (!since || Date.parse(c.createdAt) > Date.parse(since)))
    .map((c) => c.createdAt);

/** When I last said something on the PR: a review, or a comment anywhere. */
export function mySaidAt(pr: PrSnapshot, me: string): string | null {
  const times = [
    pr.myLatestReview?.submittedAt,
    ...(pr.threads ?? []).flatMap((t) => t.comments.filter((c) => same(c.author.login, me)).map((c) => c.createdAt)),
    ...(pr.conversation ?? []).filter((c) => same(c.author.login, me)).map((c) => c.createdAt),
  ].filter((t): t is string => !!t);
  return times.sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
}

/**
 * How the author answered my latest review, oldest first: their replies to me
 * (the author's own, not a coworker's) and a push after it.
 */
function answersToMe(
  pr: PrSnapshot,
  me: string,
  since: string,
  checks?: Record<string, PushCheck>,
): { what: string; at: string }[] {
  const out = repliesSince(pr, me, since).map((at) => ({ what: "Author replied", at }));
  if (pushedSince(pr, since, pr.myLatestReview?.commitSha, checks)) {
    out.push({ what: "New commits since your review", at: pr.headCommitAt! });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * Whether anything happened since I moved the PR to No rush: the author
 * pushed code (a push that only brought in the base doesn't count) or
 * replied, in a thread or the conversation; a coworker reviewed or commented
 * in a thread; or my review was requested again. Bots don't count, and
 * coworkers' conversation comments don't either: CI posts there as a user.
 */
export function changedSince(
  pr: PrSnapshot,
  me: string,
  held: NoRushHold,
  checks?: Record<string, PushCheck>,
): boolean {
  const { at, sha } = held;
  if (pr.headSha !== sha) {
    const check = checks?.[sha];
    if (!(check && check.headSha === pr.headSha && check.kind === "baseOnly")) return true;
  }
  if (pr.myRequestAt && pr.myRequestAt > at) return true;
  const author = (p: { login: string }) => same(p.login, pr.author.login);
  const coworker = (p: { login: string; isBot: boolean }) => isHuman(p) && !same(p.login, me) && !author(p);
  if ((pr.conversation ?? []).some((c) => author(c.author) && c.createdAt > at)) return true;
  for (const t of pr.threads ?? []) {
    if (t.comments.some((c) => (author(c.author) || coworker(c.author)) && c.createdAt > at)) return true;
  }
  const reviews = [...pr.opinions, ...(pr.latestReviews ?? [])];
  return reviews.some((r) => coworker(r.author) && !!r.submittedAt && r.submittedAt > at);
}

/** Which list a PR is on, checked in this order: the first that fits. */
export function listOf(pr: PrSnapshot, me: string): List {
  // My own PRs are on My PRs. Replying in their threads counts as a review
  // on GitHub, which would otherwise list them here.
  if (pr.state !== "OPEN" || same(pr.author.login, me)) return "hidden";
  if (requestedOfMe(pr, me)) return "toReview";
  const mine = pr.myLatestReview?.state;
  if (mine === "COMMENTED" || mine === "CHANGES_REQUESTED") return "waiting";
  return "hidden";
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Which column a PR goes in, by whose move it is:
 *
 * - waiting: I've reviewed and the author hasn't answered me.
 * - noRush: the author has work for someone else (open comments, or changes
 *   requested without a push since), or it's approved already. This wins
 *   over ready: a coworker asking for changes after the author answered me
 *   means more work first.
 * - ready: the author answered my review (replied, pushed, or asked me again).
 * - unblock: my review is requested and nothing else is in the way.
 */
export function classify(
  pr: PrSnapshot,
  me: string,
  opts: { ignoredAt?: string; noRush?: NoRushHold; manual?: boolean; pushChecks?: Record<string, PushCheck> } = {},
): Classified {
  let list = listOf(pr, me);
  const manual = !!opts.manual;
  // A PR added by hand stays listed until I approve it or it closes.
  if (list === "hidden" && manual && pr.state === "OPEN" && pr.myLatestReview?.state !== "APPROVED") {
    list = "toReview";
  }
  const others = list === "hidden" ? [] : coworkers(pr, me);
  if (list === "hidden") {
    return { list, group: "hidden", column: null, coworkers: others, reason: null, waitingSince: pr.updatedAt, manual };
  }

  const myAt = pr.myLatestReview?.submittedAt ?? null;
  const requestedAt = pr.myRequestAt ?? pr.readyAt ?? pr.createdAt;
  // Asked again after my review: the author says they've addressed it. GitHub
  // clears my request when I review, so a request standing after one is new.
  const requested = requestedOfMe(pr, me);
  const reRequested = requested && !!myAt && (!pr.myRequestAt || pr.myRequestAt > myAt);
  // I've had my say and haven't been asked again.
  const reviewed = !!myAt && !reRequested;
  const answers = reviewed ? answersToMe(pr, me, myAt, opts.pushChecks) : [];
  const work = authorWork(pr, me, opts.pushChecks);
  const approved = isApproved(pr, me);

  let column: Column;
  let reason: string | null = null;
  let waitingSince: string;
  let held = false;
  if (reviewed && !answers.length) {
    column = "waiting";
    waitingSince = myAt;
  } else if (work.openThreads || work.changesRequestedBy.length || approved) {
    column = "noRush";
    reason = work.changesRequestedBy.length
      ? "Changes requested"
      : work.openThreads
        ? `${plural(work.openThreads, "open comment")} for the author`
        : "Approved";
    waitingSince = reviewed ? answers[0].at : requestedAt;
  } else if (reRequested || reviewed) {
    column = "ready";
    reason = reRequested ? "Review requested again" : answers[0].what;
    waitingSince = reRequested ? (pr.myRequestAt ?? myAt!) : answers[0].at;
  } else {
    column = "unblock";
    // Back to me after a coworker's feedback was answered: waiting since then.
    const answered = others.length ? latestAuthorActivity(pr, me, opts.pushChecks) : null;
    reason = answered && answered > requestedAt ? "Earlier feedback answered" : null;
    waitingSince = reason ? answered! : requestedAt;
    // I moved it to No rush (a comment that might block, say) and nothing has happened since.
    if (opts.noRush && !changedSince(pr, me, opts.noRush, opts.pushChecks)) {
      column = "noRush";
      reason = "You moved it here";
      held = true;
    }
  }

  // Ignoring holds until a new review request arrives after it.
  const ignored = !!opts.ignoredAt && !(pr.myRequestAt && pr.myRequestAt > opts.ignoredAt);
  return {
    list,
    group: ignored ? "ignored" : "listed",
    column,
    coworkers: others,
    reason,
    waitingSince,
    manual,
    ...(held ? { held } : {}),
  };
}

/**
 * The author's latest answer to coworkers: a comment in a review thread, or
 * a push that changed code after some coworker feedback. A push that only
 * brought in the base branch doesn't count (see pushedSince).
 */
function latestAuthorActivity(pr: PrSnapshot, me: string, checks?: Record<string, PushCheck>): string | null {
  const coworker = (p: { login: string; isBot: boolean }) =>
    isHuman(p) && !same(p.login, me) && !same(p.login, pr.author.login);
  const feedback: { at: string | null | undefined; sha: string | null | undefined }[] = [
    ...pr.opinions.filter((r) => coworker(r.author)).map((r) => ({ at: r.submittedAt, sha: r.commitSha })),
    ...(pr.threads ?? []).flatMap((t) =>
      t.comments.filter((c) => coworker(c.author)).map((c) => ({ at: c.createdAt, sha: c.commitSha })),
    ),
  ];
  const pushed = feedback.some((f) => pushedSince(pr, f.at, f.sha, checks));
  let latest = pushed ? (pr.headCommitAt ?? null) : null;
  for (const t of pr.threads ?? []) {
    for (const c of t.comments) {
      if (same(c.author.login, pr.author.login) && (!latest || c.createdAt > latest)) latest = c.createdAt;
    }
  }
  return latest;
}

/** Oldest first: the PR that has waited longest is the one to unblock. */
export const byWaitingSince = (a: { c: Classified }, b: { c: Classified }) =>
  a.c.waitingSince.localeCompare(b.c.waitingSince);

export type PrEvent =
  | { kind: "requested"; key: PrKey }
  | { kind: "reRequested"; key: PrKey }
  | { kind: "newCommits"; key: PrKey; from: string; to: string }
  /** I left comments, and the author pushed, or answered me or a colleague, since the last check. */
  | { kind: "authorBack"; key: PrKey }
  /** Moved to Likely ready, other than by a re-request (which has its own event). */
  | { kind: "ready"; key: PrKey; reason: string | null }
  | { kind: "gone"; key: PrKey };

/** What changed between two polls. */
export function diffSnapshots(
  prev: Map<PrKey, { pr: PrSnapshot; c: Classified }>,
  next: Map<PrKey, { pr: PrSnapshot; c: Classified }>,
  me: string,
): PrEvent[] {
  const events: PrEvent[] = [];
  for (const [key, n] of next) {
    const p = prev.get(key);
    const nowListed = n.c.group !== "hidden";
    const wasListed = !!p && p.c.group !== "hidden";
    if (!nowListed) {
      if (wasListed) events.push({ kind: "gone", key });
      continue;
    }
    if (n.c.group === "ignored") continue;
    if (!p || (p.c.list !== "toReview" && n.c.list === "toReview")) {
      events.push({
        kind: p && p.pr.myRequestAt && p.pr.myRequestAt !== n.pr.myRequestAt ? "reRequested" : "requested",
        key,
      });
    } else if (n.pr.myRequestAt && p.pr.myRequestAt && n.pr.myRequestAt > p.pr.myRequestAt) {
      events.push({ kind: "reRequested", key });
    }
    if (p && p.pr.headSha !== n.pr.headSha)
      events.push({ kind: "newCommits", key, from: p.pr.headSha, to: n.pr.headSha });
    if (p && iCommented(n.pr, me)) {
      const lastReply = (pr: PrSnapshot) => {
        const toColleagues = colleaguesSaid(pr, me, null).length ? authorSaid(pr, null) : [];
        return Math.max(0, ...[...repliesSince(pr, me, null), ...toColleagues].map((t) => Date.parse(t)));
      };
      if (p.pr.headSha !== n.pr.headSha || lastReply(n.pr) > lastReply(p.pr)) events.push({ kind: "authorBack", key });
    }
    const reRequest = events.some((e) => e.key === key && (e.kind === "reRequested" || e.kind === "requested"));
    if (p && p.c.column !== "ready" && n.c.column === "ready" && !reRequest) {
      events.push({ kind: "ready", key, reason: n.c.reason });
    }
  }
  for (const [key, p] of prev) {
    if (!next.has(key) && p.c.group !== "hidden") events.push({ kind: "gone", key });
  }
  return events;
}

// --- my own PRs ------------------------------------------------------------

export type MyColumn = "needsYou" | "waiting" | "approved";

export interface MyClassified {
  column: MyColumn;
  /** Unresolved threads where someone else wrote the latest comment. */
  unaddressed: number;
  /** For oldest-first sorting: the oldest unanswered comment, approval, or ready time. */
  since: string;
  approvedBy: string[];
  changesRequestedBy: string[];
  /** Requested reviewers (people, not teams) who haven't reviewed yet. */
  pending: string[];
}

/**
 * Where one of my PRs stands. Needs you: an unresolved thread where someone
 * else spoke last. Approved: GitHub says so, or (in repos that require no
 * reviews) someone approved and nobody asked for changes. Otherwise it's
 * waiting on reviewers.
 */
export function classifyMine(pr: PrSnapshot, me: string): MyClassified {
  const unanswered = (pr.threads ?? [])
    .filter((t) => !t.isResolved)
    .map(latestHuman)
    .filter((c): c is NonNullable<typeof c> => !!c && !same(c.author.login, me));
  const others = (state: string) =>
    pr.opinions.filter((r) => r.state === state && isHuman(r.author) && !same(r.author.login, me));
  const approvals = others("APPROVED");
  const changesRequestedBy = others("CHANGES_REQUESTED").map((r) => r.author.login);
  const approved =
    pr.reviewDecision === "APPROVED" || (!pr.reviewDecision && approvals.length > 0 && !changesRequestedBy.length);
  const reviewed = new Set(pr.opinions.map((r) => r.author.login.toLowerCase()));
  const pending = pr.requestedUsers.filter((u) => !same(u, me) && !reviewed.has(u.toLowerCase()));

  const earliest = (times: (string | null | undefined)[]) => times.filter((t): t is string => !!t).sort()[0];
  let column: MyColumn;
  let since: string;
  if (unanswered.length) {
    column = "needsYou";
    since = earliest(unanswered.map((c) => c.createdAt)) ?? pr.updatedAt;
  } else if (approved) {
    column = "approved";
    since =
      approvals
        .map((r) => r.submittedAt)
        .filter((t): t is string => !!t)
        .sort()
        .at(-1) ?? pr.updatedAt;
  } else {
    column = "waiting";
    since = pr.readyAt ?? pr.createdAt;
  }
  return {
    column,
    unaddressed: unanswered.length,
    since,
    approvedBy: approvals.map((r) => r.author.login),
    changesRequestedBy,
    pending,
  };
}

// --- my PRs by repo and stack ------------------------------------------------

export interface RepoPrs {
  /** `owner/repo` */
  repo: string;
  /** Stacks and single PRs. Each group runs bottom-up: the PR on the base branch first. */
  groups: PrSnapshot[][];
}

/**
 * My open PRs by repository, with stacks grouped. A PR whose base branch is
 * another of my open PRs' branch sits on top of it; that's how both tool-made
 * and hand-made stacks link. A stack that forks is walked depth-first, lower
 * numbers first. Repos with more PRs come first.
 */
export function groupMine(prs: PrSnapshot[]): RepoPrs[] {
  const byRepo = new Map<string, PrSnapshot[]>();
  for (const pr of prs) {
    const repo = `${pr.owner}/${pr.repo}`;
    byRepo.set(repo, [...(byRepo.get(repo) ?? []), pr]);
  }
  const out: RepoPrs[] = [];
  for (const [repo, list] of byRepo) {
    const sorted = [...list].sort((a, b) => a.number - b.number);
    const byHead = new Map(sorted.filter((pr) => pr.headRef).map((pr) => [pr.headRef!, pr]));
    const parentOf = (pr: PrSnapshot) => {
      const parent = byHead.get(pr.baseRef);
      return parent && parent !== pr ? parent : null;
    };
    const children = new Map<PrSnapshot, PrSnapshot[]>();
    for (const pr of sorted) {
      const parent = parentOf(pr);
      if (parent) children.set(parent, [...(children.get(parent) ?? []), pr]);
    }
    const seen = new Set<PrSnapshot>();
    const walk = (pr: PrSnapshot, into: PrSnapshot[]) => {
      if (seen.has(pr)) return;
      seen.add(pr);
      into.push(pr);
      for (const child of children.get(pr) ?? []) walk(child, into);
    };
    const groups: PrSnapshot[][] = [];
    for (const pr of sorted) {
      if (parentOf(pr)) continue;
      const group: PrSnapshot[] = [];
      walk(pr, group);
      groups.push(group);
    }
    // Branches that point at each other in a loop have no bottom: list them anyway.
    for (const pr of sorted) if (!seen.has(pr)) groups.push([pr]);
    out.push({ repo, groups });
  }
  return out.sort((a, b) => count(b) - count(a) || a.repo.localeCompare(b.repo));
}

const count = (r: RepoPrs) => r.groups.reduce((n, g) => n + g.length, 0);

export type MyStatus =
  | { kind: "toAnswer"; count: number }
  | { kind: "changesRequested" }
  | { kind: "draft" }
  | { kind: "readyToMerge" }
  | { kind: "approved" }
  | { kind: "reviewRequired" };

const CI_FAILING = new Set(["FAILURE", "ERROR"]);

/**
 * One state per PR, in GitHub's words, the most pressing first: comments to
 * answer, changes requested, draft, then approved (ready to merge once CI
 * isn't failing or running and there are no conflicts), else review required.
 */
export function myStatus(pr: PrSnapshot, c: MyClassified): MyStatus {
  if (c.unaddressed > 0) return { kind: "toAnswer", count: c.unaddressed };
  if (c.changesRequestedBy.length) return { kind: "changesRequested" };
  if (pr.isDraft) return { kind: "draft" };
  if (c.column === "approved") {
    const ciOk = !pr.ciState || !(CI_FAILING.has(pr.ciState) || pr.ciState === "PENDING" || pr.ciState === "EXPECTED");
    return ciOk && pr.mergeable === "MERGEABLE" ? { kind: "readyToMerge" } : { kind: "approved" };
  }
  return { kind: "reviewRequired" };
}

/** CI failing, for the mark after the status. */
export const ciFailing = (pr: PrSnapshot) => !!pr.ciState && CI_FAILING.has(pr.ciState);
