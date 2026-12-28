/**
 * Addressing review comments on my own PRs: a prompt with every comment still
 * waiting on me, handed to the plan's task Claude or to Claude Code in a
 * worktree for the stack. The rest happens in that conversation: Claude shows
 * what it would push and reply, I say go, and it posts the replies through
 * Koda (`koda pr reply`). A handoff file remembers who has them.
 */

import { groupMine } from "./classify";
import { fetchDiscussion, parseKey, type ConvThread, type Discussion } from "./github";
import { pathExists, run, runOk, storeDir, storeRead, storeWrite, terminalStartClaude } from "./native";
import { ensureClone, reviewWorktree, stackWorktreeName } from "./repos";
import { claudeTabLabel } from "./shellTerminal";
import type { PlannedPr, PrOwner } from "./stories";
import { getState, setPersisted, setRuntime, toast } from "./store";
import { goToTaskClaude, launchClaude, sendToTaskClaude, showTerminalTabIn } from "./views";
import type { Finding, PrKey, PrSnapshot, Settings } from "./types";

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Where a stack's prompt and handoff live, in the app's data folder, keyed by its bottom PR. */
export const addressDir = (bottom: PrSnapshot) => `address/${bottom.owner}-${bottom.repo}-${bottom.number}`;

/** Unresolved threads where someone else spoke last: the ones waiting on me. Bots don't count. */
export function threadsWaitingOnMe(threads: ConvThread[], me: string): ConvThread[] {
  return threads.filter((t) => {
    if (t.isResolved) return false;
    const last = t.comments.filter((c) => !c.author.isBot).at(-1);
    return !!last && !same(last.author.login, me);
  });
}

export interface PrComments {
  pr: PrSnapshot;
  threads: ConvThread[];
  /** Other people's review summaries, e.g. why they requested changes. */
  reviews: Discussion["reviews"];
}

const quote = (text: string) =>
  text
    .trim()
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");

/** The first message for Claude Code: the stack, the comments, and how we work. */
export function addressPrompt(opts: {
  stack: PrSnapshot[];
  comments: PrComments[];
  me: string;
  /** A worktree Koda made on `branch`, or a plan's task Claude working where it has been (its recorded worktrees). */
  where: { kind: "worktree"; branch: string } | { kind: "task"; worktrees: string[] };
  commentInstructions: string;
}): string {
  const { stack, comments, me, where } = opts;
  const repo = `${stack[0].owner}/${stack[0].repo}`;
  const out: string[] = [];
  out.push(
    stack.length > 1
      ? `I'd like your help addressing review comments on my stack of pull requests in ${repo}.`
      : `I'd like your help addressing review comments on my pull request in ${repo}.`,
  );

  out.push("", stack.length > 1 ? "## The stack, bottom first" : "## The pull request");
  stack.forEach((pr, i) => {
    out.push(
      `${stack.length > 1 ? `${i + 1}. ` : "- "}#${pr.number} "${pr.title}": branch \`${pr.headRef}\`, based on \`${pr.baseRef}\`. ${pr.url}`,
    );
  });
  const based = stack.length > 1 ? " Each PR's branch is based on the one before it." : "";
  out.push(
    "",
    where.kind === "worktree"
      ? `This worktree is on \`${where.branch}\`, a branch of its own: my other checkouts aren't touched.` +
          (stack.length > 1 ? `${based.slice(0, -1)}; switch branches to work on another PR.` : "")
      : "Work where you've been working on these branches" +
          (where.worktrees.length ? ` (recorded: ${where.worktrees.map((w) => `\`${w}\``).join(", ")})` : "") +
          `. If one isn't checked out yet, check it out the way you've been working.${based}`,
    "First make sure each branch is up to date with the remote. If one has diverged, stop and ask me.",
  );

  out.push("", "## Comments waiting on me");
  for (const { pr, threads, reviews } of comments) {
    const others = reviews.filter((r) => !same(r.author.login, me) && !r.author.isBot);
    if (!threads.length && !others.length) continue;
    out.push("", `### #${pr.number} "${pr.title}"`);
    for (const r of others) {
      const verb =
        r.state === "CHANGES_REQUESTED" ? "requested changes" : r.state === "APPROVED" ? "approved" : "reviewed";
      out.push("", `${r.author.login} ${verb} (${r.submittedAt.slice(0, 10)}):`, quote(r.body));
    }
    for (const t of threads) {
      const where = `${t.path}${t.line ? `:${t.line}` : ""}${t.isOutdated ? " (outdated: the code has moved since)" : ""}`;
      out.push("", `Thread \`${t.id}\` on \`${where}\`, ${t.comments[0]?.url ?? ""}`);
      for (const c of t.comments) out.push(quote(`**${c.author.login}**: ${c.body}`));
    }
  }

  const n = stack.length > 1 ? "<number>" : String(stack[0].number);
  out.push(
    "",
    "## How we work",
    "Follow these steps, rather than a skill for resolving PR comments (such as gh:resolve-pr-comments).",
    "",
    "1. Read every comment and the code it's about. Then give me a short plan: for each comment, what you'd do (change the code, reply only, or push back) and in which PR. " +
      (stack.length > 1
        ? "Some fixes belong in a different PR of the stack than the one the comment is on: say so. "
        : "") +
      "Wait for me to agree before changing anything.",
    "2. Implement what we agreed, each change on the branch of the PR it belongs to." +
      (stack.length > 1 ? " After changing a lower PR, rebase the PRs above it onto it." : "") +
      " Commit with clear messages. Don't push yet.",
    "3. Show me what would go out, in one message:",
    "   - the commits on each branch, and which branches need a force-push (rebased);",
    "   - the replies, numbered: each with its thread (id and file), its text, and whether it resolves the thread. Keep replies short and specific, and mention the commit when there's a fix;",
    "   - any change to a PR's description, as a short diff.",
    '4. Wait for my go. I may say "go", skip some ("skip 3") or change a reply. Nothing leaves before that: no push, reply or description change on GitHub.',
    "5. Send what I agreed:",
    "   - push each branch (`git push --force-with-lease` for the rebased ones);",
    `   - post each reply through Koda, on the PR its thread is on, with the text on stdin; add \`--resolve\` when it resolves the thread:`,
    "",
    "     ```sh",
    `     koda pr reply ${repo}#${n} --thread <thread id> --resolve <<'EOF'`,
    "     Fixed in abc1234: …",
    "     EOF",
    "     ```",
    "",
    "   - change a description with `gh pr edit <number> --body-file <file>`;",
    `   - then \`koda pr refresh ${repo}#<number>\` for each PR you touched, so Koda shows where it stands;`,
    "   - tell me what went out, and anything that failed.",
  );
  if (opts.commentInstructions.trim()) {
    out.push("", "When writing replies, follow these instructions:", "", quote(opts.commentInstructions));
  }
  return out.join("\n");
}

/**
 * The stack's worktree, on the top PR's branch (a real branch, so commits
 * can be pushed). The stack's branches are fetched first. An existing
 * worktree is reused as it is: it may hold work in progress.
 */
export async function stackWorktree(stack: PrSnapshot[], settings: Settings) {
  const bottom = stack[0];
  const top = stack.at(-1)!;
  if (stack.some((pr) => !pr.headRef)) throw new Error("Refresh first: the app doesn't know these PRs' branches yet.");
  const worktree = await reviewWorktree(stackWorktreeName(bottom), settings);
  const clone = await ensureClone(bottom, settings);
  await runOk("git", [
    "-C",
    clone.path,
    "fetch",
    "--no-tags",
    clone.remote,
    ...stack.map((pr) => `+refs/heads/${pr.headRef}:refs/remotes/${clone.remote}/${pr.headRef}`),
  ]);
  if (await pathExists(`${worktree}/.git`)) return { worktree, branch: await currentBranch(worktree, top.headRef!) };

  await run("git", ["-C", clone.path, "worktree", "prune"]);
  const local = await run("git", ["-C", clone.path, "rev-parse", "--verify", "--quiet", `refs/heads/${top.headRef}`]);
  const args =
    local.code === 0
      ? [worktree, top.headRef!]
      : ["--track", "-b", top.headRef!, worktree, `${clone.remote}/${top.headRef}`];
  const out = await run("git", ["-C", clone.path, "worktree", "add", ...args]);
  if (out.code !== 0) {
    const elsewhere = /already (?:checked out|used by worktree) at '([^']+)'/.exec(out.stderr);
    if (elsewhere) {
      throw new Error(
        `The branch ${top.headRef} is checked out in ${elsewhere[1]}. Switch that checkout to another branch, then try again.`,
      );
    }
    throw new Error(out.stderr.trim() || `git worktree add failed (${out.code})`);
  }
  return { worktree, branch: top.headRef! };
}

async function currentBranch(worktree: string, fallback: string) {
  const out = await run("git", ["-C", worktree, "branch", "--show-current"]);
  return out.stdout.trim() || fallback;
}

/** What's waiting on me on each PR of a stack. */
function stackComments(stack: PrSnapshot[], me: string): Promise<PrComments[]> {
  return Promise.all(
    stack.map(async (pr) => {
      const d = await fetchDiscussion(pr.owner, pr.repo, pr.number, me);
      return { pr, threads: threadsWaitingOnMe(d.threads, me), reviews: d.reviews };
    }),
  );
}

const stackLabel = (stack: PrSnapshot[]) =>
  stack.length > 1 ? `the stack from #${stack[0].number}` : `#${stack[0].number}`;

/**
 * The one line sent to a plan's task Claude: the comments are in `file`.
 * Typing a long message into a terminal is fragile; a line reads well in the conversation.
 */
export function addressMessage(stack: PrSnapshot[], file: string): string {
  const prs =
    stack.length > 1
      ? `the stack ${stack.map((pr) => `#${pr.number}`).join(", ")} (bottom first)`
      : `#${stack[0].number} "${stack[0].title}"`;
  return `Review comments are waiting on ${prs}: read ${file} and follow it.`;
}

/**
 * Address comments on a PR or stack a plan owns: the comments go to a file,
 * and the subtask's Claude is asked to read it (see sendToTaskClaude).
 */
export async function addressInPlan(stack: PrSnapshot[], owner: PrOwner) {
  const { p, r } = getState();
  const me = p.viewer ?? "";
  toast(`Getting ${stackLabel(stack)} ready…`);
  try {
    const comments = await stackComments(stack, me);
    const node = (r.storyFiles[owner.story]?.graph ?? r.planGraphs[owner.story])?.nodes.find(
      (n) => n.id === owner.node,
    );
    const ours = (pr: PrSnapshot) => (x: PlannedPr) => same(x.repo, `${pr.owner}/${pr.repo}`) && x.number === pr.number;
    const worktrees = [
      ...new Set(
        stack.flatMap((pr) => node?.prs.filter(ours(pr)).flatMap((x) => (x.worktree ? [x.worktree] : [])) ?? []),
      ),
    ];
    const dir = addressDir(stack[0]);
    const prompt = addressPrompt({
      stack,
      comments,
      me,
      where: { kind: "task", worktrees },
      commentInstructions: p.settings.commentInstructions,
    });
    await storeWrite(`${dir}/prompt.md`, prompt);
    const file = `${await storeDir()}/${dir}/prompt.md`;
    if (await sendToTaskClaude(owner.story, owner.node, addressMessage(stack, file), "Address comments")) {
      await writeHandoff(stack[0], { kind: "task", story: owner.story, node: owner.node });
    }
  } catch (e) {
    toast(`Couldn't ask the subtask's Claude: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
}

/** Comments, worktree, prompt, Claude Code: the whole start of addressing a PR or a stack. */
export async function addressComments(stack: PrSnapshot[]) {
  const { p } = getState();
  const me = p.viewer ?? "";
  toast(`Getting ${stackLabel(stack)} ready…`);
  try {
    const [comments, { worktree, branch }] = await Promise.all([
      stackComments(stack, me),
      stackWorktree(stack, p.settings),
    ]);
    const dir = addressDir(stack[0]);
    const prompt = addressPrompt({
      stack,
      comments,
      me,
      where: { kind: "worktree", branch },
      commentInstructions: p.settings.commentInstructions,
    });
    await storeWrite(`${dir}/prompt.md`, prompt);
    await launchClaude((tab) => terminalStartClaude(worktree, `${dir}/prompt.md`, tab), {
      cwd: worktree,
      label: claudeTabLabel(stack),
    });
    await writeHandoff(stack[0], { kind: "terminal", worktree });
    const waiting = comments.reduce((n, c) => n + c.threads.length, 0);
    toast(`Claude Code is open in ${worktree.split("/").at(-1)} with ${waiting} thread${waiting === 1 ? "" : "s"}.`);
  } catch (e) {
    toast(`Couldn't start: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
}

// --- review findings on my own PR -------------------------------------------

/** What the bar on my own PR's Review page starts with, to send to Claude with the ticked findings. */
export const DEFAULT_FINDINGS_PROMPT = "Please review these findings and address the ones you agree with.";

/** A finding as it goes to Claude: with its comment as edited in the draft. */
export interface SentFinding {
  finding: Finding;
  text: string;
}

/**
 * The whole message for Claude: my prompt, then the findings. Nothing else:
 * no procedure about planning, pushing or replying.
 */
export function findingsMessage(opts: { pr: PrSnapshot; sha: string; prompt: string; findings: SentFinding[] }) {
  const { pr, sha, prompt, findings } = opts;
  const out = [prompt.trim() || DEFAULT_FINDINGS_PROMPT, ""];
  out.push(
    `## Findings from a review of #${pr.number} "${pr.title}" in ${pr.owner}/${pr.repo}` +
      (pr.headRef ? `, branch \`${pr.headRef}\`` : "") +
      ` (reviewed at ${sha.slice(0, 7)})`,
    pr.url,
  );
  findings.forEach(({ finding: f, text }, i) => {
    const where = f.file ? ` · \`${f.file}${f.line ? `:${f.line}` : ""}\`` : "";
    out.push("", `### ${i + 1}. ${f.title}`, `${f.severity}${where}`, "", text.trim() || f.comment);
  });
  return out.join("\n");
}

/** The one line for a running task Claude: my prompt, and where the findings are. */
export function findingsLine(prompt: string, pr: PrSnapshot, file: string) {
  const ask = (prompt.trim() || DEFAULT_FINDINGS_PROMPT).replace(/\s+/g, " ");
  return `${ask} The findings from my review of #${pr.number} "${pr.title}" are in ${file}.`;
}

/** My PR's stack as My PRs shows it, bottom first: Address comments works on the same worktree. */
export function stackOf(pr: PrSnapshot, mine: Record<PrKey, PrSnapshot>): PrSnapshot[] {
  const all = mine[pr.key] ? Object.values(mine) : [...Object.values(mine), pr];
  return (
    groupMine(all)
      .flatMap((r) => r.groups)
      .find((g) => g.some((x) => x.key === pr.key)) ?? [pr]
  );
}

/**
 * Send ticked findings on my own PR to Claude, routed like Address comments:
 * to the Claude of the subtask that owns the PR (`owner`), or to a new Claude
 * in a worktree for its stack. Marks them sent when it gets there.
 */
export async function sendFindings(opts: {
  pr: PrSnapshot;
  sha: string;
  prompt: string;
  findings: SentFinding[];
  owner: PrOwner | null;
}): Promise<boolean> {
  const { pr, findings, owner } = opts;
  const { p } = getState();
  const message = findingsMessage(opts);
  const dir = `${addressDir(pr)}/findings`;
  // A file per send: a busy Claude may read it later, after another send.
  const name = `${dir}/${new Date().toISOString().replace(/[:.]/g, "-")}.md`;
  const n = `${findings.length} finding${findings.length === 1 ? "" : "s"}`;
  try {
    await storeWrite(name, message);
    if (owner) {
      const file = `${await storeDir()}/${name}`;
      if (!(await sendToTaskClaude(owner.story, owner.node, findingsLine(opts.prompt, pr, file), "Send to Claude")))
        return false;
      toast(`Sent ${n} to the Claude for ${owner.title}.`);
    } else {
      const stack = stackOf(pr, p.myPrs);
      const { worktree } = await stackWorktree(stack, p.settings);
      await launchClaude((tab) => terminalStartClaude(worktree, name, tab), {
        cwd: worktree,
        label: claudeTabLabel(stack),
      });
      toast(`Claude Code is open in ${worktree.split("/").at(-1)} with ${n}.`);
    }
  } catch (e) {
    toast(`Couldn't send the findings: ${e instanceof Error ? e.message : String(e)}`, "error");
    return false;
  }
  markSent(
    pr.key,
    findings.map((f) => f.finding.id),
  );
  return true;
}

/** Findings sent to Claude leave the review: they show as sent, and can't be ticked again. */
export function markSent(key: PrKey, ids: string[]) {
  setPersisted((s) => {
    const drafts = { ...(s.drafts[key] ?? {}) };
    for (const id of ids) if (drafts[id]) drafts[id] = { ...drafts[id], checked: false };
    const sent = s.sentToClaude[key] ?? [];
    return {
      ...s,
      drafts: { ...s.drafts, [key]: drafts },
      sentToClaude: { ...s.sentToClaude, [key]: [...sent, ...ids.filter((id) => !sent.includes(id))] },
    };
  });
}

// --- the handoff -------------------------------------------------------------

/** Who has a stack's comments, since when: written on Address comments. */
export interface Handoff {
  at: string;
  to: { kind: "task"; story: string; node: string } | { kind: "terminal"; worktree: string };
}

const handoffPath = (bottomKey: PrKey) => {
  const { owner, repo, number } = parseKey(bottomKey);
  return `address/${owner}-${repo}-${number}/handoff.json`;
};

export function parseHandoff(text: string | null): Handoff | null {
  let data: unknown;
  try {
    data = JSON.parse(text ?? "");
  } catch {
    return null;
  }
  const h = data as Partial<Handoff> | null;
  const to = h?.to as Record<string, unknown> | undefined;
  if (typeof h?.at !== "string" || !to) return null;
  if (to.kind === "task" && typeof to.story === "string" && typeof to.node === "string") {
    return { at: h.at, to: { kind: "task", story: to.story, node: to.node } };
  }
  if (to.kind === "terminal" && typeof to.worktree === "string") {
    return { at: h.at, to: { kind: "terminal", worktree: to.worktree } };
  }
  return null;
}

async function writeHandoff(bottom: PrSnapshot, to: Handoff["to"]) {
  const handoff: Handoff = { at: new Date().toISOString(), to };
  setRuntime((r) => ({ ...r, handoffs: { ...r.handoffs, [bottom.key]: handoff } }));
  await storeWrite(handoffPath(bottom.key), JSON.stringify(handoff, null, 2) + "\n");
}

/** Read the handoffs of stacks not read yet. Only Koda writes them, so once is enough. */
export async function loadHandoffs(bottomKeys: PrKey[]) {
  const known = getState().r.handoffs;
  const missing = bottomKeys.filter((k) => !(k in known));
  if (!missing.length) return;
  const read = await Promise.all(
    missing.map(async (k) => [k, parseHandoff(await storeRead(handoffPath(k)).catch(() => null))] as const),
  );
  setRuntime((r) => ({ ...r, handoffs: { ...Object.fromEntries(read), ...r.handoffs } }));
}

/**
 * When the newest feedback waiting on me arrived, across a stack: the latest
 * comment by someone else in a thread waiting on me, or a request for changes.
 */
export function newestFeedback(stack: PrSnapshot[], me: string): string | null {
  const times = stack.flatMap((pr) => [
    ...(pr.threads ?? [])
      .filter((t) => !t.isResolved)
      .map((t) => t.comments.filter((c) => !c.author.isBot).at(-1))
      .filter((c) => !!c && !same(c.author.login, me))
      .map((c) => c!.createdAt),
    ...pr.opinions
      .filter((r) => r.state === "CHANGES_REQUESTED" && !r.author.isBot && !same(r.author.login, me))
      .map((r) => r.submittedAt ?? ""),
  ]);
  return (
    times
      .filter(Boolean)
      .sort((a, b) => Date.parse(a) - Date.parse(b))
      .at(-1) ?? null
  );
}

/** The handoff still holds: nothing waiting on me is newer than it. */
export function handoffHolds(handoff: Handoff | null | undefined, stack: PrSnapshot[], me: string) {
  if (!handoff) return false;
  const newest = newestFeedback(stack, me);
  return !newest || Date.parse(newest) <= Date.parse(handoff.at);
}

/** Go to the Claude that has the comments. */
export async function goToHandoff(handoff: Handoff) {
  const { to } = handoff;
  if (to.kind === "task") {
    await goToTaskClaude(to.story, to.node).catch((e: unknown) =>
      toast(`Couldn't open the subtask: ${e instanceof Error ? e.message : String(e)}`, "error"),
    );
  } else if (!showTerminalTabIn(to.worktree)) {
    toast(`Claude Code was started in ${to.worktree}. Its terminal tab is closed.`);
  }
}
