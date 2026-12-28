import { cancelClaude, rulesFor, runClaude } from "./claude";
import {
  colleagueComments,
  colleaguesPrompt,
  commentsPrompt,
  commentsSchema,
  judged,
  judgedColleagues,
  myComments,
  OUTCOME_LABEL,
} from "./commentChecks";
import type { Discussion } from "./github";
import { baseRef } from "./repos";
import type { Finding, ModelChoice, PrSnapshot, ReviewMode, ReviewResult, Round, RoundMeta } from "./types";

export const REVIEW_SCHEMA = {
  type: "object",
  required: ["verdict", "risk", "summary", "whereToLook", "findings", "questions"],
  properties: {
    verdict: { type: "string", enum: ["looks_good", "needs_changes", "needs_discussion"] },
    risk: { type: "string", enum: ["low", "medium", "high"] },
    summary: { type: "string", description: "What the PR does, in a few lines of markdown." },
    whereToLook: {
      type: "array",
      items: {
        type: "object",
        required: ["file", "line", "reason"],
        properties: {
          file: { type: "string" },
          line: { type: ["integer", "null"] },
          reason: { type: "string" },
        },
      },
    },
    findings: {
      type: "array",
      items: {
        type: "object",
        required: ["id", "severity", "title", "file", "line", "explanation", "suggestion", "comment", "status"],
        properties: {
          id: { type: "string", description: "Short stable id, e.g. F1. Keep the id of an earlier finding." },
          severity: { type: "string", enum: ["high", "medium", "low", "nit"] },
          title: { type: "string" },
          file: { type: ["string", "null"], description: "Path relative to the repository root." },
          line: { type: ["integer", "null"], description: "Line in the PR head version of the file." },
          explanation: { type: "string" },
          suggestion: { type: ["string", "null"] },
          comment: { type: "string", description: "The review comment to post, written to the author." },
          status: { type: "string", enum: ["new", "still_open", "fixed"] },
        },
      },
    },
    questions: { type: "array", items: { type: "string" } },
  },
};

const INSTRUCTIONS = `You are reviewing a pull request for a teammate. Another engineer reads your review before anything is posted.

How to review:
- Read the full change, not only the diff hunks: open the files around each change, find callers, and check tests.
- Read the PR description and the discussion so far, which are included below. Don't fetch them again.
- Don't repeat a point another reviewer already made in the discussion, unless you add something new; say so in the explanation.
- Follow the repository's own rules (CLAUDE.md and the rules files below) as a human reviewer on this team would.
- Report real problems: bugs, missed cases, broken contracts, security issues, missing tests for risky logic, and rule violations. Rank them honestly. Use "nit" for style and naming.
- Do not report things you have not checked. If you are unsure, say what you would need to confirm, or ask it as a question.
- Line numbers refer to the PR head version of the file, which is checked out in the current directory.
- Write each \`comment\` as you would post it on GitHub: direct, specific, kind, and short. Use markdown. No headings.
- "whereToLook" lists the few files a reviewer should read first and why.`;

const LIMITED_ACCESS =
  "You may only read: files, searches, and read-only git and gh commands. Do not edit anything. `gh pr view --comments` and `gh api` are not available.";

const FULL_ACCESS =
  "You have full access to this machine, to check your findings: install dependencies, run tests, builds and scripts, look things up. The current directory is a worktree made for this review. Don't act on the PR: no commits, pushes, comments or reviews. The other engineer decides what is posted.";

export interface RunReviewInput {
  pr: PrSnapshot;
  body: string;
  discussion: Discussion | null;
  mode: ReviewMode;
  choice: ModelChoice;
  worktree: string;
  clonePath: string;
  round: number;
  previous: Round | null;
  /** For a follow-up: the author's changes since the previous round, base-branch changes left out. */
  sinceDiff: string | null;
  /** For a follow-up: the author changed no code since the previous round, but answered comments. */
  sameCode: boolean;
  me: string;
  /** I left comments on the PR, as far as the Board knows. */
  commented: boolean;
  /** Finding ids earlier rounds used. */
  usedIds: string[];
  extraInstructions: string;
  commentInstructions: string;
  /** Run it like any other Claude, rather than reading only. */
  fullAccess: boolean;
  onProgress: (step: number, activity: string) => void;
}

const MAX_BODY = 1500;
const MAX_DISCUSSION = 40_000;

const clip = (s: string, n = MAX_BODY) => {
  const t = s.trim();
  return t.length > n ? `${t.slice(0, n)}… (truncated)` : t;
};

/**
 * The PR's discussion as prompt text: conversation comments, review
 * summaries and review threads, without bots. Oldest entries are dropped
 * first when it gets long.
 */
export function formatDiscussion(d: Discussion): string {
  const human = (p: { isBot: boolean }) => !p.isBot;
  const day = (iso: string) => iso.slice(0, 10);
  const comments = d.comments
    .filter((c) => human(c.author) && c.body.trim())
    .map((c) => `@${c.author.login} (${day(c.createdAt)}):\n${clip(c.body)}`);
  const reviews = d.reviews
    .filter((r) => human(r.author))
    .map(
      (r) => `@${r.author.login} ${r.state.toLowerCase().replace("_", " ")} (${day(r.submittedAt)}):\n${clip(r.body)}`,
    );
  const threads = d.threads
    .map((t) => ({ t, cs: t.comments.filter((c) => human(c.author) && c.body.trim()) }))
    .filter(({ cs }) => cs.length)
    .map(({ t, cs }) => {
      const state = [t.isResolved && "resolved", t.isOutdated && "outdated"].filter(Boolean).join(", ");
      const head = `${t.path}${t.line ? `:${t.line}` : ""}${state ? ` (${state})` : ""}`;
      return `${head}\n${cs.map((c) => `  @${c.author.login}: ${clip(c.body).replace(/\n/g, "\n  ")}`).join("\n")}`;
    });

  const sections: [string, string[]][] = [
    ["Conversation", comments],
    ["Review summaries", reviews],
    ["Review threads", threads],
  ];
  const size = () => sections.reduce((n, [, items]) => n + items.reduce((m, x) => m + x.length + 2, 0), 0);
  // Over budget: drop the oldest item of the largest section until it fits.
  while (size() > MAX_DISCUSSION) {
    const biggest = sections.reduce((a, b) => (b[1].length > a[1].length ? b : a));
    if (!biggest[1].length) break;
    biggest[1].shift();
  }
  const parts = sections
    .filter(([, items]) => items.length)
    .map(([title, items]) => `${title}:\n\n${items.join("\n\n")}`);
  return parts.length ? parts.join("\n\n") : "(no discussion yet)";
}

function firstPrompt(pr: PrSnapshot, body: string, discussion: Discussion | null) {
  return `Review pull request ${pr.owner}/${pr.repo}#${pr.number}: "${pr.title}" by @${pr.author.login}.

The PR head (commit ${pr.headSha}) is checked out in the current directory.
The base branch \`${pr.baseRef}\` is at \`${baseRef(pr)}\`. The PR's changes are \`git diff ${baseRef(pr)}...HEAD\`.

PR description:
<description>
${body.trim() || "(none)"}
</description>

Discussion so far:
<discussion>
${discussion ? formatDiscussion(discussion) : "(couldn't be loaded)"}
</discussion>`;
}

export function followUpPrompt(
  pr: PrSnapshot,
  body: string,
  discussion: Discussion | null,
  previous: Round,
  sinceDiff: string | null,
  sameCode = false,
) {
  // Dismissed in the review's conversation: gone. Changed ones go as they now are.
  const prior = previous.result.findings
    .filter((f) => f.status !== "fixed" && !f.conversation?.dismissed)
    .map(({ id, severity, title, file, line, explanation }) => ({ id, severity, title, file, line, explanation }));
  const dismissed = previous.result.findings
    .filter((f) => f.status !== "fixed" && f.conversation?.dismissed)
    .map(({ id, severity, title, file, line, conversation }) => ({
      id,
      severity,
      title,
      file,
      line,
      reason: conversation!.dismissed!.reason,
    }));
  const dismissedText = dismissed.length
    ? `

Findings the reviewer dismissed after the previous round, with why. Don't raise them again unless the new changes make them matter; then report it as a new finding and say why it matters now. New findings' ids don't collide with these either:
${JSON.stringify(dismissed, null, 1)}`
    : "";
  return `${firstPrompt(pr, body, discussion)}

This is a follow-up review (round ${previous.meta.round + 1}). The previous round reviewed commit ${previous.meta.sha}.
${
  sameCode
    ? `The author has changed no code since then, but has replied: read what they say in the discussion above. Don't review the code again.`
    : sinceDiff
      ? `These are the author's changes since then. Changes merged in from \`${pr.baseRef}\` are left out, so don't review those:
<changes-since-previous-round>
${sinceDiff}
</changes-since-previous-round>
Focus on these changes; read the surrounding code as needed.`
      : `Focus on what changed since then: \`git diff ${previous.meta.sha}..HEAD\` (if that commit is gone after a force-push, compare against the whole PR). Ignore changes that came from merging \`${pr.baseRef}\`.`
}
Also read the replies in the discussion above: an author's answer can settle a finding without a code change.

Findings still open after the previous round:
${JSON.stringify(prior, null, 1)}

For each of those, return it with the same id and status "fixed" or "still_open" (update its line if it moved).
New problems get status "new" and ids that don't collide with the ones above.${dismissedText}`;
}

/** One part of a review's system prompt: Koda's own text, what it may do, the user's (from Settings), or the repo's rules. */
export interface ReviewSystemPart {
  from: "koda" | "access" | "reviewer" | "comments" | "rules";
  text: string;
}

/**
 * A review's system prompt, part by part, in order; parts with nothing to say
 * are left out. Settings' "See what Koda gives it" shows these with the rules
 * as a placeholder.
 */
export function reviewSystemParts(
  extra: string,
  commentStyle: string,
  rules: string,
  fullAccess: boolean,
): ReviewSystemPart[] {
  const parts: ReviewSystemPart[] = [
    { from: "koda", text: INSTRUCTIONS },
    { from: "access", text: fullAccess ? FULL_ACCESS : LIMITED_ACCESS },
  ];
  if (extra.trim()) parts.push({ from: "reviewer", text: `Extra instructions from the reviewer:\n${extra.trim()}` });
  if (commentStyle.trim())
    parts.push({ from: "comments", text: commentStyleBlock(commentStyle, "each finding's `comment`") });
  if (rules) parts.push({ from: "rules", text: rules });
  return parts;
}

async function systemPrompt(clonePath: string, repo: string, extra: string, commentStyle: string, fullAccess: boolean) {
  const rules = await rulesFor(clonePath, repo);
  const text = reviewSystemParts(extra, commentStyle, rules.text, fullAccess)
    .map((p) => p.text)
    .join("\n\n");
  return { text, rulesRead: rules.paths };
}

/** The learned comment instructions, for any prompt that writes comments. */
export const commentStyleBlock = (style: string, what: string) =>
  `How to write ${what}. These come from comparing earlier drafts with what the reviewer actually posted; follow them:\n${style.trim()}`;

export { Cancelled as ReviewCancelled } from "./claude";

const jobId = (key: string) => `review:${key}`;
export const cancelReview = (key: string) => cancelClaude(jobId(key));

/** Run one review round with `claude -p`. */
export async function runReview(input: RunReviewInput): Promise<Round> {
  const { pr, mode, choice, worktree } = input;
  const system = await systemPrompt(
    input.clonePath,
    pr.repo,
    input.extraInstructions,
    input.commentInstructions,
    input.fullAccess,
  );
  // What I asked for on GitHub, for the reviewer to say what became of each. Null: couldn't all be read.
  const { discussion } = input;
  const mine = discussion && !discussion.cut ? myComments(discussion, input.me) : null;
  const ask = !!mine?.length && input.me.toLowerCase() !== pr.author.login.toLowerCase();
  const theirs = ask && discussion ? colleagueComments(discussion, input.me, pr.author.login) : [];
  const prompt =
    (input.previous
      ? followUpPrompt(pr, input.body, discussion, input.previous, input.sinceDiff, input.sameCode)
      : firstPrompt(pr, input.body, discussion)) +
    (ask ? commentsPrompt(mine, input.previous?.result.comments ?? [], input.me) : "") +
    (theirs.length ? colleaguesPrompt(theirs, input.previous?.result.colleagues ?? []) : "");
  const run = await runClaude<ReviewResult & { comments?: unknown; colleagueComments?: unknown }>({
    jobId: jobId(pr.key),
    prompt,
    system: system.text,
    schema: ask ? commentsSchema(REVIEW_SCHEMA, theirs.length > 0) : REVIEW_SCHEMA,
    choice,
    cwd: worktree,
    fullAccess: input.fullAccess,
    onProgress: input.onProgress,
  });
  const meta: RoundMeta = {
    round: input.round,
    sha: pr.headSha,
    sessionId: run.sessionId,
    mode,
    model: choice.model,
    effort: choice.effort,
    costUsd: run.costUsd,
    durationMs: run.durationMs,
    turns: run.turns,
    finishedAt: new Date().toISOString(),
    readUpTo: discussion?.upTo ?? null,
    rulesRead: system.rulesRead,
    worktree,
  };
  const { comments: said, colleagueComments: saidOfTheirs, ...output } = run.output;
  const result = normalize(output);
  result.findings = keepIdsApart(result.findings, input.previous, input.usedIds);
  if (ask) {
    result.comments = judged(mine, said, pr.headSha);
    result.colleagues = judgedColleagues(theirs, saidOfTheirs, pr.headSha);
  } else if (!mine && input.commented) result.comments = null;
  return { meta, result };
}

function normalize(r: ReviewResult): ReviewResult {
  return {
    ...r,
    whereToLook: r.whereToLook ?? [],
    questions: r.questions ?? [],
    findings: (r.findings ?? []).map((f, i) => ({ ...f, id: f.id || `F${i + 1}`, status: f.status ?? "new" })),
  };
}

/**
 * A new finding never takes an id used before: what I posted or left out is
 * kept by id, so it would count as decided. One the previous round left open
 * isn't new, whatever the reviewer calls it.
 */
export function keepIdsApart(findings: Finding[], previous: Round | null, usedIds: string[]): Finding[] {
  const open = new Set(
    (previous?.result.findings ?? [])
      .filter((f) => f.status !== "fixed" && !f.conversation?.dismissed)
      .map((f) => f.id),
  );
  const taken = new Set([...usedIds, ...findings.map((f) => f.id)]);
  const used = new Set(usedIds);
  let n = 1;
  return findings.map((f) => {
    if (f.status !== "new" || !used.has(f.id)) return f;
    if (open.has(f.id)) return { ...f, status: "still_open" };
    while (taken.has(`F${n}`)) n++;
    taken.add(`F${n}`);
    return { ...f, id: `F${n}` };
  });
}

export function rundown(pr: PrSnapshot, round: Round): string {
  const r = round.result;
  const open = r.findings.filter((f) => f.status !== "fixed" && !f.conversation?.dismissed);
  const lines = [
    `# ${pr.owner}/${pr.repo}#${pr.number}: ${pr.title}`,
    "",
    `**Verdict:** ${r.verdict.replace("_", " ")} · **Risk:** ${r.risk} · round ${round.meta.round} at ${round.meta.sha.slice(0, 7)}`,
    "",
    "## What it does",
    r.summary,
    "",
    "## Where to look",
    ...r.whereToLook.map((w) => `- \`${w.file}${w.line ? `:${w.line}` : ""}\`: ${w.reason}`),
    "",
    "## Findings",
    ...open.map(
      (f) => `- **[${f.severity}] ${f.title}** (\`${f.file ?? ""}${f.line ? `:${f.line}` : ""}\`)\n  ${f.explanation}`,
    ),
  ];
  if (r.comments?.length) {
    lines.push("", "## Your comments");
    lines.push(...r.comments.map((c) => `- ${OUTCOME_LABEL[c.outcome]}: ${c.where ?? c.text} ${c.note}`.trimEnd()));
  }
  if (r.questions.length) lines.push("", "## Questions", ...r.questions.map((q) => `- ${q}`));
  return lines.join("\n");
}
