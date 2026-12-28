/**
 * Local review: a task Claude's worktree, read before anything is pushed. The
 * checked-out branch against its base, with uncommitted and untracked files;
 * my own comments on its lines, kept on disk per worktree; and one batch of
 * them sent to the subtask's Claude, like a GitHub review.
 */

import { parseDiff, type FileDiff } from "./diff";
import { prKey } from "./github";
import { run, runOk, storeDir, storeRead, storeWrite } from "./native";
import { expandHome } from "./repos";
import { toast } from "./store";
import { sendToTaskClaude } from "./views";

/** What a Review changes button opens: a worktree, the subtask it belongs to, and the PRs it holds. */
export interface LocalTarget {
  story: string;
  node: string;
  /** As Claude recorded it: absolute or ~/… */
  worktree: string;
  /** owner/repo */
  repo: string;
  /** The PRs whose worktree this is, bottom first: their branches say which base to use. */
  prs: number[];
  /** For one PR's worktree: the PR below it in the subtask's stack, whose branch is the base while this one isn't live. */
  below?: { number?: number; worktree?: string };
}

/** The PR below the one under review: its branch on GitHub when it's live, else its worktree's. */
export interface BelowPr {
  headRef?: string;
  worktree?: string;
}

/** A live PR's branches, as GitHub has them. */
export interface PrBranches {
  number: number;
  baseRef: string;
  headRef?: string;
}

/** Where the diff starts. */
export interface LocalBase {
  /** The checked-out branch, or null when HEAD is detached. */
  branch: string | null;
  /** The base branch, e.g. "main", or the branch of the PR below. */
  name: string;
  /** The ref the diff is against, e.g. "origin/main". */
  ref: string;
  /** Where the branch forked from it. */
  sha: string;
  /**
   * "pr" when a live PR says what the base is, "below" for the branch of the
   * PR below a planned one, "default" for origin's default branch.
   */
  from: "pr" | "below" | "default";
}

export interface LocalFile extends FileDiff {
  /** Not in git yet. */
  untracked: boolean;
  /** Has changes not committed yet (staged or not). */
  uncommitted: boolean;
}

export interface LocalDiff {
  worktree: string;
  base: LocalBase;
  files: LocalFile[];
  /** Untracked files beyond the ones shown. */
  untrackedLeftOut: number;
}

/** The branches of a target's live PRs, from what the app knows of them: followed PRs first, else their states. */
export function prBranches(
  target: Pick<LocalTarget, "repo" | "prs">,
  known: Record<string, { baseRef?: string; headRef?: string }>[],
): PrBranches[] {
  const [owner, repo] = target.repo.split("/");
  return target.prs.flatMap((number) => {
    const key = prKey(owner, repo, number);
    const pr = known.map((k) => k[key]).find((x) => x?.baseRef);
    return pr?.baseRef ? [{ number, baseRef: pr.baseRef, headRef: pr.headRef }] : [];
  });
}

/**
 * The base branch for the checked-out branch: the base of the live PR on that
 * branch; else, when the worktree holds one live PR, its base; else null (use
 * the default branch).
 */
export function prBase(branch: string | null, prs: PrBranches[]): string | null {
  const onBranch = branch ? prs.find((p) => p.headRef === branch) : undefined;
  if (onBranch) return onBranch.baseRef;
  return prs.length === 1 ? prs[0].baseRef : null;
}

const git = (wt: string, ...args: string[]) => run("git", ["-C", wt, ...args]);
const gitOk = (wt: string, ...args: string[]) => runOk("git", ["-C", wt, ...args]);

async function hasRef(wt: string, ref: string) {
  return (await git(wt, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`)).code === 0;
}

async function remoteOf(wt: string): Promise<string> {
  const remotes = (await git(wt, "remote")).stdout.split("\n").filter(Boolean);
  return remotes.includes("origin") ? "origin" : (remotes[0] ?? "origin");
}

/** origin's default branch: what origin/HEAD points at, else main or master. */
async function defaultBranch(wt: string, remote: string): Promise<string> {
  const head = await git(wt, "symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`);
  const name = head.code === 0 ? head.stdout.trim().replace(`${remote}/`, "") : "";
  if (name) return name;
  for (const n of ["main", "master"]) if (await hasRef(wt, `refs/remotes/${remote}/${n}`)) return n;
  throw new Error(
    `Couldn't tell ${remote}'s default branch: run \`git remote set-head ${remote} --auto\` in the worktree.`,
  );
}

/** The branch of the PR below: GitHub's when it's live, else the one checked out in its worktree. */
async function belowBranch(below: BelowPr): Promise<string | null> {
  if (below.headRef) return below.headRef;
  if (!below.worktree) return null;
  const out = await git(await expandHome(below.worktree), "branch", "--show-current").catch(() => null);
  return (out?.code === 0 && out.stdout.trim()) || null;
}

/**
 * Where the checked-out branch forked from its base. Both the remote's and a
 * local branch of that name count: whichever fork point is newer wins, so
 * neither a stale origin/main nor unpushed commits on a lower stacked branch
 * end up in the diff.
 *
 * Without a live PR to say, a PR stacked on another is based on the branch of
 * the PR below it, weighed against the default branch by the same rule: once
 * the PR below is merged and this one rebased, the default branch wins again.
 */
export async function findBase(wt: string, prs: PrBranches[], below?: BelowPr): Promise<LocalBase> {
  const branch = (await git(wt, "branch", "--show-current")).stdout.trim() || null;
  const remote = await remoteOf(wt);
  const fromPr = prBase(branch, prs);
  const names: { name: string; from: LocalBase["from"] }[] = [];
  if (fromPr) names.push({ name: fromPr, from: "pr" });
  else {
    const under = !prs.length && below ? await belowBranch(below) : null;
    if (under && under !== branch) names.push({ name: under, from: "below" });
    const fallback = await defaultBranch(wt, remote).catch((e: unknown) => {
      if (!names.length) throw e;
      return null;
    });
    if (fallback) names.push({ name: fallback, from: "default" });
  }
  let best: { name: string; from: LocalBase["from"]; ref: string; sha: string } | null = null;
  for (const { name, from } of names) {
    for (const ref of [`${remote}/${name}`, name]) {
      const full = ref === name ? `refs/heads/${name}` : `refs/remotes/${ref}`;
      if (!(await hasRef(wt, full))) continue;
      const mb = await git(wt, "merge-base", full, "HEAD");
      const sha = mb.stdout.trim();
      if (mb.code !== 0 || !sha) continue;
      if (!best || (sha !== best.sha && (await git(wt, "merge-base", "--is-ancestor", best.sha, sha)).code === 0)) {
        best = { name, from, ref, sha };
      }
    }
  }
  if (!best) throw new Error(`No branch ${names[names.length - 1].name} here or on ${remote}: fetch it, then refresh.`);
  return { branch, name: best.name, ref: best.ref, sha: best.sha, from: best.from };
}

/** Untracked files shown at most: more is likely something that should be ignored. */
export const MAX_UNTRACKED = 200;

/** Paths `git status --porcelain -z` lists, untracked ones apart. */
export function parseStatus(z: string): { changed: Set<string>; untracked: string[] } {
  const changed = new Set<string>();
  const untracked: string[] = [];
  const parts = z.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    if (code === "??") untracked.push(path);
    else changed.add(path);
    // A rename or copy is followed by its old path.
    if (code[0] === "R" || code[0] === "C") i++;
  }
  return { changed, untracked };
}

/** The worktree's changes: committed since the base, uncommitted, and untracked. */
export async function loadLocalDiff(worktree: string, prs: PrBranches[], below?: BelowPr): Promise<LocalDiff> {
  const wt = await expandHome(worktree);
  const base = await findBase(wt, prs, below);
  // Against the fork point, the working tree: commits, staged and unstaged changes in one.
  const [tracked, status] = await Promise.all([
    gitOk(wt, "diff", "--no-color", "--no-ext-diff", "-M", base.sha),
    gitOk(wt, "status", "--porcelain", "-z", "--untracked-files=all"),
  ]);
  const { changed, untracked } = parseStatus(status);
  const shown = untracked.slice(0, MAX_UNTRACKED);
  const added = await Promise.all(
    shown.map(async (path) => {
      // Exits 1 when there's a difference, which there always is.
      const out = await git(wt, "diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", path);
      if (out.code !== 0 && out.code !== 1) throw new Error(out.stderr.trim() || `git diff failed on ${path}`);
      return out.stdout;
    }),
  );
  const files: LocalFile[] = [
    ...parseDiff(tracked).map((f) => ({ ...f, untracked: false, uncommitted: changed.has(f.path) })),
    ...parseDiff(added.join("\n")).map((f) => ({ ...f, status: "added" as const, untracked: true, uncommitted: true })),
  ];
  return { worktree: wt, base, files, untrackedLeftOut: untracked.length - shown.length };
}

// --- my comments ---------------------------------------------------------------

export interface LocalComment {
  id: string;
  file: string;
  /** The line's number on its side: the new file for added and unchanged lines, the base for removed ones. */
  line: number;
  side: "new" | "old";
  text: string;
  at: string;
}

/** A worktree review's folder in the app's data: one per worktree path. */
export const localReviewDir = (worktree: string) =>
  `local-review/${
    worktree
      .replace(/^~?\/+/, "")
      .replace(/[^\w.-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "worktree"
  }`;

export function parseComments(text: string | null): LocalComment[] {
  let data: unknown;
  try {
    data = JSON.parse(text ?? "");
  } catch {
    return [];
  }
  const list = (data as { comments?: unknown } | null)?.comments;
  if (!Array.isArray(list)) return [];
  return list.filter(
    (c): c is LocalComment =>
      !!c &&
      typeof c.id === "string" &&
      typeof c.file === "string" &&
      typeof c.line === "number" &&
      (c.side === "new" || c.side === "old") &&
      typeof c.text === "string",
  );
}

export async function readComments(worktree: string): Promise<LocalComment[]> {
  return parseComments(await storeRead(`${localReviewDir(worktree)}/comments.json`).catch(() => null));
}

export async function writeComments(worktree: string, comments: LocalComment[]) {
  await storeWrite(`${localReviewDir(worktree)}/comments.json`, JSON.stringify({ comments }, null, 2) + "\n");
}

// --- sending them ------------------------------------------------------------------

export const DEFAULT_LOCAL_PROMPT = "Please address these review comments.";

export const commentPlace = (c: Pick<LocalComment, "file" | "line" | "side">) =>
  `\`${c.file}:${c.line}\`${c.side === "old" ? " (a removed line: its number in the base)" : ""}`;

/** The message: my prompt, then each comment with its file:line. Nothing else. */
export function localCommentsMessage(prompt: string, comments: LocalComment[]): string {
  const out = [prompt.trim() || DEFAULT_LOCAL_PROMPT];
  comments.forEach((c, i) => out.push("", `${i + 1}. ${commentPlace(c)}`, "", c.text.trim()));
  return out.join("\n");
}

/** The one line typed to the Claude: my prompt, and where the comments are. */
export function localCommentsLine(prompt: string, n: number, worktree: string, file: string) {
  const ask = (prompt.trim() || DEFAULT_LOCAL_PROMPT).replace(/\s+/g, " ");
  const mine = n === 1 ? "My review comment on your changes" : `My ${n} review comments on your changes`;
  return `${ask} ${mine} in ${worktree} ${n === 1 ? "is" : "are"} in ${file}.`;
}

/**
 * Send comments to the subtask's Claude (started or resumed if it isn't
 * running). The message goes to a file of its own, a line points to it.
 * True when the Claude has it.
 */
export async function sendLocalComments(target: LocalTarget, prompt: string, comments: LocalComment[]) {
  const name = `${localReviewDir(target.worktree)}/sent/${new Date().toISOString().replace(/[:.]/g, "-")}.md`;
  const n = `${comments.length} comment${comments.length === 1 ? "" : "s"}`;
  try {
    await storeWrite(name, localCommentsMessage(prompt, comments));
    const file = `${await storeDir()}/${name}`;
    const line = localCommentsLine(prompt, comments.length, target.worktree, file);
    if (!(await sendToTaskClaude(target.story, target.node, line, "Send to Claude"))) return false;
  } catch (e) {
    toast(`Couldn't send the comments: ${e instanceof Error ? e.message : String(e)}`, "error");
    return false;
  }
  toast(`Sent ${n} to the subtask's Claude.`);
  return true;
}
