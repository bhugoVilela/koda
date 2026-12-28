import { githubToken, reloadEnv, run } from "./native";
import type { ConversationComment, Person, PrKey, PrSnapshot, Review, ReviewThread } from "./types";

const API = "https://api.github.com";

let token: string | null = null;

/** Ask for the token again before the next request: signing in, or adding a scope, gives a new one. */
export const forgetToken = () => {
  token = null;
};

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** Whether a request only reads, so sending it twice is harmless: a GET, or a GraphQL query. */
function reads(path: string, init: RequestInit): boolean {
  if (!init.method || init.method === "GET") return true;
  if (path !== "/graphql") return false;
  try {
    const query: unknown = JSON.parse(String(init.body)).query;
    return typeof query === "string" && !/^\s*mutation\b/.test(query);
  } catch {
    return false;
  }
}

/** A request that never got an answer: no network, DNS, TLS, or the connection dropped. */
export const UNREACHABLE = 0;

async function request(path: string, init: RequestInit = {}, retried = false): Promise<Response> {
  token ??= await githubToken();
  let res: Response;
  try {
    res = await fetch(`${API}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...init.headers,
      },
    });
  } catch (e) {
    // Often a passing drop (waking from sleep, a VPN reconnecting): try a read once more.
    if (!retried && reads(path, init)) {
      await new Promise((r) => setTimeout(r, 2000));
      return request(path, init, true);
    }
    // WebKit says only "Load failed", whatever the reason. See whyUnreachable.
    throw new GitHubError(`Couldn't reach GitHub (${e instanceof Error ? e.message : String(e)})`, UNREACHABLE);
  }
  if (res.status === 401 && !retried) {
    // The token may have changed in the login shell since we started.
    token = null;
    await reloadEnv();
    return request(path, init, true);
  }
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      message = [
        body.message,
        ...(body.errors ?? []).map((e: unknown) => (typeof e === "string" ? e : JSON.stringify(e))),
      ]
        .filter(Boolean)
        .join(" · ");
    } catch {
      /* not json */
    }
    throw new GitHubError(`GitHub: ${message}`, res.status);
  }
  return res;
}

/**
 * Why GitHub can't be reached, asking gh: its errors name the cause (no such
 * host, i/o timeout, connection reset, a certificate), where WebKit's don't.
 */
export async function whyUnreachable(): Promise<string> {
  const out = await run("gh", ["api", "--silent", "/rate_limit"]).catch((e) => ({
    code: -1,
    stdout: "",
    stderr: String(e instanceof Error ? e.message : e),
  }));
  if (out.code === 0) {
    return "Couldn't reach GitHub, but gh reached it right after, so the connection dropped for a moment. The next check should work.";
  }
  const line = out.stderr.trim().split("\n").filter(Boolean).at(-1) ?? `gh exited with ${out.code}`;
  return `Couldn't reach GitHub. gh says: ${line}`;
}

export async function rest<T>(path: string, init: RequestInit = {}): Promise<T> {
  return (await request(path, init)).json();
}

export async function graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const body = await rest<{ data: T; errors?: { message: string }[] }>("/graphql", {
    method: "POST",
    body: JSON.stringify({ query, variables }),
  });
  if (body.errors?.length && !body.data) {
    throw new GitHubError(`GitHub: ${body.errors.map((e) => e.message).join(" · ")}`, 200);
  }
  return body.data;
}

export const prKey = (owner: string, repo: string, number: number): PrKey => `${owner}/${repo}#${number}`;

export function parseKey(key: PrKey) {
  const m = /^([^/]+)\/([^#]+)#(\d+)$/.exec(key);
  if (!m) throw new Error(`bad PR key ${key}`);
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}

// --- queries -------------------------------------------------------------

const PERSON = `login __typename`;

const PR_FIELDS = `
  id number title url state isDraft createdAt updatedAt additions deletions changedFiles
  headRefOid headRefName baseRefName reviewDecision mergeable
  repository { name owner { login } }
  author { ${PERSON} }
  reviewRequests(first: 30) {
    nodes { requestedReviewer { __typename ... on User { login } ... on Team { combinedSlug } } }
  }
  mine: reviews(author: $me, last: 1, states: [APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED]) {
    nodes { author { ${PERSON} } state submittedAt commit { oid } }
  }
  latestOpinionatedReviews(first: 30) { nodes { author { ${PERSON} } state submittedAt commit { oid } } }
  latestReviews(first: 30) { nodes { author { ${PERSON} } state submittedAt } }
  lastCommit: commits(last: 1) { nodes { commit { committedDate } } }
  timelineItems(itemTypes: [REVIEW_REQUESTED_EVENT, READY_FOR_REVIEW_EVENT], last: 30) {
    nodes {
      __typename
      ... on ReviewRequestedEvent {
        createdAt
        requestedReviewer { ... on User { login } ... on Team { combinedSlug } }
      }
      ... on ReadyForReviewEvent { createdAt }
    }
  }
`;

const THREAD_FIELDS = `
  reviewThreads(first: 100) {
    nodes {
      id isResolved isOutdated path line
      starter: comments(first: 1) { nodes { author { ${PERSON} } } }
      comments(last: 20) { nodes { author { ${PERSON} } createdAt publishedAt originalCommit { oid } } }
    }
  }
`;

/* eslint-disable @typescript-eslint/no-explicit-any */
const person = (a: any): Person =>
  a ? { login: a.login, isBot: a.__typename === "Bot" || /\[bot\]$/.test(a.login) } : { login: "ghost", isBot: false };

const review = (r: any): Review => ({
  author: person(r.author),
  state: r.state,
  submittedAt: r.submittedAt,
  commitSha: r.commit?.oid ?? null,
});

/** `teams`: the teams I'm in, as `org/slug`; a request of one of them is a request of me. */
function toSnapshot(n: any, me: string, teams: string[] = []): PrSnapshot {
  const owner = n.repository.owner.login;
  const repo = n.repository.name;
  const events = n.timelineItems?.nodes ?? [];
  const mine = new Set(teams.map((t) => t.toLowerCase()));
  const ofMine = (r: any) =>
    !!r && (r.login === me || (typeof r.combinedSlug === "string" && mine.has(r.combinedSlug.toLowerCase())));
  const myRequests = events
    .filter((e: any) => e.__typename === "ReviewRequestedEvent" && ofMine(e.requestedReviewer))
    .map((e: any) => e.createdAt as string);
  const requested = (n.reviewRequests?.nodes ?? []).map((r: any) => r.requestedReviewer).filter(Boolean);
  const ready = events
    .filter((e: any) => e.__typename === "ReadyForReviewEvent")
    .map((e: any) => e.createdAt as string);
  return {
    key: prKey(owner, repo, n.number),
    id: n.id,
    owner,
    repo,
    number: n.number,
    title: n.title,
    url: n.url,
    state: n.state,
    isDraft: n.isDraft,
    author: person(n.author),
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    headSha: n.headRefOid,
    baseRef: n.baseRefName,
    headRef: n.headRefName,
    mergeable: n.mergeable ?? null,
    additions: n.additions,
    deletions: n.deletions,
    changedFiles: n.changedFiles,
    requestedUsers: requested.filter((r: any) => r.__typename === "User").map((r: any) => r.login),
    myTeamRequests: requested
      .filter((r: any) => r.__typename === "Team" && ofMine(r))
      .map((r: any) => r.combinedSlug as string),
    myRequestAt: myRequests.at(-1) ?? null,
    readyAt: ready.at(-1) ?? null,
    myLatestReview: n.mine?.nodes?.[0] ? review(n.mine.nodes[0]) : null,
    opinions: (n.latestOpinionatedReviews?.nodes ?? []).map(review),
    latestReviews: (n.latestReviews?.nodes ?? []).map(review),
    threads: null,
    reviewDecision: n.reviewDecision ?? null,
    headCommitAt: (n.lastCommit?.nodes?.[0]?.commit?.committedDate as string | undefined) ?? null,
  };
}

/** Asked alongside threads, for PRs on a list. Needs $me. */
const DETAIL_FIELDS = `
  myReviews: reviews(author: $me, last: 30) { nodes { id state body commit { oid } } }
  reviewTexts: reviews(last: 50, states: [APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED]) {
    nodes { author { ${PERSON} } submittedAt body }
  }
  dismissals: timelineItems(itemTypes: [REVIEW_DISMISSED_EVENT], last: 50) {
    nodes { ... on ReviewDismissedEvent { previousReviewState review { id } } }
  }
  headStatus: commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  conversation: comments(last: 20) { nodes { author { ${PERSON} } createdAt } }
`;

/**
 * The commit of my last approval, if my latest opinion was an approval.
 * Dismissed reviews count as what they were before being dismissed.
 */
export function lastApprovalSha(
  reviews: { id: string; state: string; sha: string | null }[],
  dismissed: Map<string, string>,
): string | null {
  const opinions = reviews
    .map((r) => ({ state: r.state === "DISMISSED" ? (dismissed.get(r.id) ?? "DISMISSED") : r.state, sha: r.sha }))
    .filter((r) => r.state === "APPROVED" || r.state === "CHANGES_REQUESTED");
  const last = opinions.at(-1);
  return last?.state === "APPROVED" ? last.sha : null;
}

function toDetails(n: any, me: string) {
  const dismissed = new Map<string, string>(
    (n.dismissals?.nodes ?? []).filter((d: any) => d?.review?.id).map((d: any) => [d.review.id, d.previousReviewState]),
  );
  const reviews = (n.myReviews?.nodes ?? []).map((r: any) => ({
    id: r.id,
    state: r.state,
    sha: r.commit?.oid ?? null,
  }));
  return {
    threads: toThreads(n),
    myApprovedSha: lastApprovalSha(reviews, dismissed),
    ciState: (n.headStatus?.nodes?.[0]?.commit?.statusCheckRollup?.state as string | undefined) ?? null,
    saidOutsideDiff:
      (n.myReviews?.nodes ?? []).some((r: any) => r.state !== "PENDING" && !!r.body?.trim()) ||
      (n.conversation?.nodes ?? []).some((c: any) => !!c.author && c.author.login === me),
    // Only when, and by whom: a review made of comments on lines has no text, and those are in the threads.
    reviewTexts: (n.reviewTexts?.nodes ?? [])
      .filter((r: any) => !!r.body?.trim() && !!r.submittedAt)
      .map((r: any): ConversationComment => ({ author: person(r.author), createdAt: r.submittedAt })),
    conversation: (n.conversation?.nodes ?? []).map((c: any): ConversationComment => ({
      author: person(c.author),
      createdAt: c.createdAt,
    })),
  };
}

function toThreads(n: any): ReviewThread[] {
  return (n.reviewThreads?.nodes ?? []).map((t: any) => ({
    id: t.id,
    isResolved: t.isResolved,
    isOutdated: !!t.isOutdated,
    path: t.path,
    line: t.line,
    starter: t.starter?.nodes?.[0] ? person(t.starter.nodes[0].author) : null,
    comments: (t.comments?.nodes ?? []).map((c: any) => ({
      author: person(c.author),
      // A reply drafted in a review counts from when it was sent: createdAt is when it was typed.
      createdAt: c.publishedAt ?? c.createdAt,
      commitSha: c.originalCommit?.oid ?? null,
    })),
  }));
}

export async function viewerLogin(): Promise<string> {
  const data = await graphql<any>(`
    query {
      viewer {
        login
      }
    }
  `);
  return data.viewer.login;
}

let teamsCache: { at: number; teams: string[] } | null = null;
const TEAMS_FOR = 60 * 60_000;

/**
 * The teams I'm in, as `org/slug`, read at most hourly. GitHub needs the
 * token's repo, read:org or user scope for this (a default `gh auth login`
 * has them); without, it throws, and team requests don't count as mine.
 */
export async function myTeams(): Promise<string[]> {
  if (teamsCache && Date.now() - teamsCache.at < TEAMS_FOR) return teamsCache.teams;
  const teams: string[] = [];
  for (let page = 1; ; page++) {
    const batch = await rest<{ slug: string; organization: { login: string } }[]>(
      `/user/teams?per_page=100&page=${page}`,
    );
    teams.push(...batch.map((t) => `${t.organization.login}/${t.slug}`));
    if (batch.length < 100) break;
  }
  teamsCache = { at: Date.now(), teams };
  return teams;
}

/** My teams, or none if GitHub won't list them: the Board then works as if I were in no team. */
export const myTeamsOrNone = () => myTeams().catch(() => []);

/**
 * Open PRs requesting my review (of me, or of a team I'm in), and open PRs I
 * have reviewed, plus any PRs added by hand. Threads are not included.
 */
export async function searchPrs(me: string, manual: PrKey[], teams: string[] = []): Promise<PrSnapshot[]> {
  const manualFields = manual
    .map((key, i) => {
      const { owner, repo, number } = parseKey(key);
      return `m${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) {
        pullRequest(number: ${number}) { ...Pr }
      }`;
    })
    .join("\n");
  const query = `
    query($me: String!) {
      requested: search(type: ISSUE, first: 50, query: "is:pr is:open archived:false review-requested:@me") {
        nodes { ...Pr }
      }
      reviewed: search(type: ISSUE, first: 50, query: "is:pr is:open archived:false reviewed-by:@me sort:updated-desc") {
        nodes { ...Pr }
      }
      ${manualFields}
    }
    fragment Pr on PullRequest { ${PR_FIELDS} }
  `;
  const data = await graphql<any>(query, { me });
  const nodes: any[] = [
    ...data.requested.nodes,
    ...data.reviewed.nodes,
    ...manual.map((_, i) => data[`m${i}`]?.pullRequest).filter(Boolean),
  ];
  const byKey = new Map<PrKey, PrSnapshot>();
  for (const n of nodes) {
    if (!n?.id) continue;
    const s = toSnapshot(n, me, teams);
    byKey.set(s.key, s);
  }
  return [...byKey.values()];
}

/** My own open PRs, drafts left out. Threads are not included. */
export async function searchMyPrs(me: string): Promise<PrSnapshot[]> {
  const data = await graphql<any>(
    `query($me: String!) {
      mine: search(type: ISSUE, first: 50, query: "is:pr is:open archived:false author:@me sort:updated-desc") {
        nodes { ...Pr }
      }
    }
    fragment Pr on PullRequest { ${PR_FIELDS} }`,
    { me },
  );
  return (data.mine.nodes as any[]).filter((n) => n?.id).map((n) => toSnapshot(n, me));
}

/** One PR, with its threads, or null if it doesn't exist or isn't visible. */
export async function fetchPr(
  owner: string,
  repo: string,
  number: number,
  me: string,
  teams: string[] = [],
): Promise<PrSnapshot | null> {
  const data = await graphql<any>(
    `query($me: String!, $owner: String!, $repo: String!, $n: Int!) {
      repository(owner: $owner, name: $repo) { pullRequest(number: $n) { ...Pr ${THREAD_FIELDS} ${DETAIL_FIELDS} } }
    }
    fragment Pr on PullRequest { ${PR_FIELDS} }`,
    { me, owner, repo, n: number },
  );
  const n = data.repository?.pullRequest;
  return n ? { ...toSnapshot(n, me, teams), ...toDetails(n, me) } : null;
}

/** `owner/repo#n` for a github.com pull request URL (any tab of it). */
export function prKeyFromUrl(url: string): PrKey | null {
  const m = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url);
  return m ? prKey(m[1], m[2], Number(m[3])) : null;
}

export type PrDetails = ReturnType<typeof toDetails>;

/** Review threads, my last approval and CI state for the given PRs, by node id. */
export async function fetchThreads(ids: string[], me: string): Promise<Map<string, PrDetails>> {
  const out = new Map<string, PrDetails>();
  for (let i = 0; i < ids.length; i += 20) {
    const chunk = ids.slice(i, i + 20);
    const data = await graphql<any>(
      `query($ids: [ID!]!, $me: String!) { nodes(ids: $ids) { ... on PullRequest { id ${THREAD_FIELDS} ${DETAIL_FIELDS} } } }`,
      { ids: chunk, me },
    );
    for (const n of data.nodes) if (n?.id) out.set(n.id, toDetails(n, me));
  }
  return out;
}

export async function prBody(owner: string, repo: string, number: number): Promise<string> {
  const pr = await rest<{ body: string | null }>(`/repos/${owner}/${repo}/pulls/${number}`);
  return pr.body ?? "";
}

/** Files changed between the base branch and `sha`, with their patches. */
export async function compareFiles(owner: string, repo: string, base: string, sha: string) {
  const res = await rest<{ files?: { filename: string; status: string; patch?: string }[] }>(
    `/repos/${owner}/${repo}/compare/${encodeURIComponent(base)}...${sha}`,
  );
  return res.files ?? [];
}

export interface ReviewComment {
  path: string;
  line: number;
  side: "RIGHT";
  body: string;
}

export async function postReview(
  owner: string,
  repo: string,
  number: number,
  review: { commitId: string; event: "COMMENT" | "APPROVE"; body: string; comments: ReviewComment[] },
) {
  return rest<{ id: number; html_url: string }>(`/repos/${owner}/${repo}/pulls/${number}/reviews`, {
    method: "POST",
    body: JSON.stringify({
      commit_id: review.commitId,
      event: review.event,
      body: review.body,
      comments: review.comments,
    }),
  });
}

// --- review threads with their text, for the reviewer's discussion -----------

export interface ConvComment {
  id: string;
  databaseId: number;
  url: string;
  author: Person;
  body: string;
  createdAt: string;
  /** The commit it was written on. */
  commitSha?: string | null;
  /** In a review of mine that isn't submitted: only I can see it. */
  pending?: boolean;
}

export interface ConvThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  diffHunk: string;
  comments: ConvComment[];
}

/** Every review thread on a PR with its comments, and the commit of my last review. */
export async function fetchConversation(owner: string, repo: string, number: number, me: string) {
  const data = await graphql<any>(
    `query($owner: String!, $repo: String!, $n: Int!, $me: String!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $n) {
          mine: reviews(author: $me, last: 1, states: [APPROVED, CHANGES_REQUESTED, COMMENTED, DISMISSED]) {
            nodes { commit { oid } }
          }
          reviewThreads(first: 100) {
            nodes {
              id isResolved isOutdated path line originalLine
              comments(first: 50) {
                nodes { id databaseId url body state createdAt publishedAt originalCommit { oid } diffHunk author { ${PERSON} } }
              }
            }
          }
        }
      }
    }`,
    { owner, repo, n: number, me },
  );
  const pr = data.repository.pullRequest;
  const threads: ConvThread[] = (pr.reviewThreads?.nodes ?? []).map((t: any) => ({
    id: t.id,
    isResolved: t.isResolved,
    isOutdated: t.isOutdated,
    path: t.path,
    line: t.line ?? t.originalLine ?? null,
    diffHunk: t.comments?.nodes?.[0]?.diffHunk ?? "",
    comments: (t.comments?.nodes ?? []).map((c: any) => ({
      id: c.id,
      databaseId: c.databaseId,
      url: c.url,
      author: person(c.author),
      body: c.body,
      createdAt: c.publishedAt ?? c.createdAt,
      commitSha: c.originalCommit?.oid ?? null,
      ...(c.state === "PENDING" ? { pending: true } : {}),
    })),
  }));
  return { myReviewSha: (pr.mine?.nodes?.[0]?.commit?.oid as string | undefined) ?? null, threads };
}

// Dev only: this module holds app-wide state (store, timers, running
// processes). Hot-swapping it would leave the UI on a fresh, empty copy
// while the old one keeps running, so reload the page instead.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());

/** Reply in a review thread. */
export async function replyToThread(threadId: string, body: string): Promise<void> {
  await graphql(
    `
      mutation ($id: ID!, $body: String!) {
        addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $id, body: $body }) {
          comment {
            id
          }
        }
      }
    `,
    { id: threadId, body },
  );
}

export async function resolveThread(threadId: string): Promise<void> {
  await graphql(
    `
      mutation ($id: ID!) {
        resolveReviewThread(input: { threadId: $id }) {
          thread {
            id
            isResolved
          }
        }
      }
    `,
    { id: threadId },
  );
}

// --- the PR's discussion, for the reviewer's prompt -------------------------

export interface Discussion {
  /** Comments on the PR's conversation tab, oldest first. */
  comments: { id?: number; author: Person; body: string; createdAt: string }[];
  /** Submitted reviews with a summary body, oldest first. */
  reviews: {
    id?: number;
    author: Person;
    state: string;
    body: string;
    submittedAt: string;
    commitSha?: string | null;
  }[];
  threads: ConvThread[];
  /** The time of the last thing said, by GitHub's clock. */
  upTo?: string | null;
  /** Long enough that GitHub left some of it out. */
  cut?: boolean;
}

const restPerson = (u: any): Person =>
  u ? { login: u.login, isBot: u.type === "Bot" || /\[bot\]$/.test(u.login) } : { login: "ghost", isBot: false };

/**
 * Everything said on a PR so far. Uses REST and our own GraphQL, which need
 * only the repo scope; `gh pr view --comments` also needs read:org.
 */
export async function fetchDiscussion(owner: string, repo: string, number: number, me: string): Promise<Discussion> {
  const [comments, reviews, conv] = await Promise.all([
    rest<any[]>(`/repos/${owner}/${repo}/issues/${number}/comments?per_page=100`),
    rest<any[]>(`/repos/${owner}/${repo}/pulls/${number}/reviews?per_page=100`),
    fetchConversation(owner, repo, number, me),
  ]);
  const times = [
    ...comments.map((c) => c.created_at),
    ...reviews.map((r) => r.submitted_at),
    ...conv.threads.flatMap((t) => t.comments.filter((c) => !c.pending).map((c) => c.createdAt)),
  ].filter((t): t is string => !!t);
  return {
    upTo: times.sort().at(-1) ?? null,
    cut:
      comments.length >= 100 ||
      reviews.length >= 100 ||
      conv.threads.length >= 100 ||
      conv.threads.some((t) => t.comments.length >= 50),
    comments: comments.map((c) => ({
      id: c.id,
      author: restPerson(c.user),
      body: c.body ?? "",
      createdAt: c.created_at,
    })),
    reviews: reviews
      .filter((r) => r.state !== "PENDING" && (r.body ?? "").trim())
      .map((r) => ({
        id: r.id,
        author: restPerson(r.user),
        state: r.state,
        body: r.body,
        submittedAt: r.submitted_at,
        commitSha: r.commit_id ?? null,
      })),
    threads: conv.threads,
  };
}

/** A PR's state, light: for PRs a story names that the app doesn't otherwise follow (merged, closed, others'). */
export interface PrState {
  key: PrKey;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  approved: boolean;
  /** A reviewer asked for changes, and that still stands. */
  changesRequested: boolean;
  ciState: string | null;
  /** Its branches: Local review bases a worktree's branch on the PR's base. */
  baseRef?: string;
  headRef?: string;
  /** Its last commit. */
  headSha?: string;
}

const PR_STATE_FIELDS = `number title url state isDraft reviewDecision baseRefName headRefName headRefOid
  latestOpinionatedReviews(first: 20) { nodes { state } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;

/** One query for many PRs: a repository per repo, a pull request per number, by alias. */
export function prStatesQuery(refs: { owner: string; repo: string; number: number }[]): string {
  const repos = new Map<string, { owner: string; repo: string; numbers: Set<number> }>();
  for (const r of refs) {
    const slug = `${r.owner}/${r.repo}`;
    const entry = repos.get(slug) ?? { owner: r.owner, repo: r.repo, numbers: new Set() };
    entry.numbers.add(r.number);
    repos.set(slug, entry);
  }
  const parts = [...repos.values()].map(
    (r, i) =>
      `r${i}: repository(owner: ${JSON.stringify(r.owner)}, name: ${JSON.stringify(r.repo)}) { ${[...r.numbers]
        .map((n) => `p${n}: pullRequest(number: ${n}) { ...S }`)
        .join(" ")} }`,
  );
  return `query { ${parts.join(" ")} } fragment S on PullRequest { ${PR_STATE_FIELDS} }`;
}

export function toPrState(owner: string, repo: string, n: any): PrState {
  const opinions: string[] = (n.latestOpinionatedReviews?.nodes ?? []).map((r: any) => r.state);
  return {
    key: prKey(owner, repo, n.number),
    title: n.title,
    url: n.url,
    state: n.state,
    isDraft: !!n.isDraft,
    approved:
      n.reviewDecision === "APPROVED" ||
      (!n.reviewDecision && opinions.includes("APPROVED") && !opinions.includes("CHANGES_REQUESTED")),
    changesRequested:
      n.reviewDecision === "CHANGES_REQUESTED" || (!n.reviewDecision && opinions.includes("CHANGES_REQUESTED")),
    ciState: (n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state as string | undefined) ?? null,
    ...(n.baseRefName ? { baseRef: n.baseRefName as string } : {}),
    ...(n.headRefName ? { headRef: n.headRefName as string } : {}),
    ...(n.headRefOid ? { headSha: n.headRefOid as string } : {}),
  };
}

/** The state of each PR, by key. A PR that doesn't exist or can't be seen is left out. */
export async function fetchPrStates(refs: { owner: string; repo: string; number: number }[]): Promise<PrState[]> {
  const out: PrState[] = [];
  for (let i = 0; i < refs.length; i += 60) {
    const chunk = refs.slice(i, i + 60);
    const data = await graphql<any>(prStatesQuery(chunk));
    const slugs = [...new Map(chunk.map((r) => [`${r.owner}/${r.repo}`, r])).values()];
    slugs.forEach((r, j) => {
      const repo = data?.[`r${j}`];
      for (const n of Object.values(repo ?? {})) if (n) out.push(toPrState(r.owner, r.repo, n));
    });
  }
  return out;
}
