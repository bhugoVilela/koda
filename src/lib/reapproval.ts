import { run, runOk } from "./native";
import type { PrKey } from "./types";

/**
 * What changed in a PR since a commit I approved or reviewed.
 *
 * The question is not "what's the diff between the two commits" (that
 * includes everything merged from the base branch) but: if the approved
 * changes are replayed onto today's base, do we get today's PR?
 */
export type ReapprovalResult =
  /** Replaying the approved changes onto today's base gives today's head. */
  | { kind: "identical"; lines?: LineMap }
  /**
   * Same, once conflicts are resolved by keeping the approved code. Lists
   * what that resolution dropped from the base branch, and dropped names
   * still used elsewhere in the PR head.
   */
  | {
      kind: "resolved";
      lines?: LineMap;
      conflicted: string[];
      dropped: { file: string; lines: string[] }[];
      stillUsed: { name: string; files: string[] }[];
    }
  /** The author changed things since the approval: the diff of just those changes. */
  | { kind: "changed"; files: string[]; added: number; removed: number; diff: string }
  /** Couldn't tell, e.g. the approved commit is gone after a force-push. */
  | { kind: "unknown"; reason: string };

/**
 * Where `file:line` at the compared commit is at the head: a line number,
 * or null when that line itself changed. Only for lines asked about.
 */
export type LineMap = Record<string, number | null>;

/** A check from one commit (an approval, or a review round) to the PR head. */
export interface ReapprovalCheck {
  /** The commit compared from: the one I approved, or the one a review covered. */
  approvedSha: string;
  headSha: string;
  checkedAt: string;
  result: ReapprovalResult;
}

export interface CheckInput {
  key: PrKey;
  number: number;
  baseRef: string;
  approvedSha: string;
  headSha: string;
  /** A local clone of the repository. */
  clone: string;
  remote: string;
  /** Lines to follow to the head (e.g. findings), when the PR's own code didn't change. */
  track?: { file: string; line: number }[];
}

/**
 * Move a line through a `git diff -U0` of one file: its new number, or null
 * when the line itself was changed or removed.
 */
export function mapLine(diffU0: string, line: number): number | null {
  let shift = 0;
  for (const m of diffU0.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const oldStart = Number(m[1]);
    const oldCount = m[2] === undefined ? 1 : Number(m[2]);
    const newCount = m[4] === undefined ? 1 : Number(m[4]);
    if (oldCount === 0) {
      // Pure insertion after oldStart.
      if (line > oldStart) shift += newCount;
      else break;
    } else if (line < oldStart) {
      break;
    } else if (line < oldStart + oldCount) {
      return null;
    } else {
      shift += newCount - oldCount;
    }
  }
  return line + shift;
}

async function mapLines(clone: string, from: string, to: string, track: { file: string; line: number }[]) {
  const out: LineMap = {};
  const byFile = new Map<string, number[]>();
  for (const t of track) byFile.set(t.file, [...(byFile.get(t.file) ?? []), t.line]);
  for (const [file, lines] of byFile) {
    const diff = await git(clone, ["diff", "-U0", "--no-color", from, to, "--", file]).catch(() => null);
    for (const l of lines) out[`${file}:${l}`] = diff === null ? null : mapLine(diff, l);
  }
  return out;
}

const MAX_DIFF = 100_000;

async function git(clone: string, args: string[]) {
  return runOk("git", ["-C", clone, ...args]);
}

async function hasCommit(clone: string, sha: string) {
  const out = await run("git", ["-C", clone, "cat-file", "-e", `${sha}^{commit}`]);
  return out.code === 0;
}

/** `git merge-tree --write-tree`: the tree, conflicted files, and whether it was clean. */
async function mergeTree(clone: string, mergeBase: string, ours: string, theirs: string, preferTheirs: boolean) {
  const args = ["-C", clone, "merge-tree", "--write-tree", "--name-only", "--no-messages"];
  if (preferTheirs) args.push("-X", "theirs");
  args.push(`--merge-base=${mergeBase}`, ours, theirs);
  const out = await run("git", args);
  if (out.code !== 0 && out.code !== 1) throw new Error(`git merge-tree failed: ${out.stderr.trim()}`);
  const lines = out.stdout.split("\n").filter(Boolean);
  return { tree: lines[0], clean: out.code === 0, conflicted: lines.slice(1) };
}

/**
 * Base-branch lines that a conflict resolution dropped: the base side of
 * each conflict (from the conflicted merge) that is missing from the head.
 */
export function droppedLines(conflictedText: string, headText: string): string[] {
  const head = new Set(headText.split("\n").map((l) => l.trim()));
  const dropped: string[] = [];
  let side: "none" | "base" | "approved" = "none";
  for (const line of conflictedText.split("\n")) {
    if (line.startsWith("<<<<<<< ")) side = "base";
    else if (line === "=======" && side === "base") side = "approved";
    else if (line.startsWith(">>>>>>> ")) side = "none";
    else if (side === "base" && line.trim() && !head.has(line.trim())) dropped.push(line);
  }
  return dropped;
}

/** Identifier-like names in some lines, for checking whether dropped code is still used. */
export function namesIn(lines: string[]): string[] {
  const names = new Set<string>();
  for (const l of lines) for (const m of l.matchAll(/[A-Za-z_$][A-Za-z0-9_$]{3,}/g)) names.add(m[0]);
  // Words every language and config file has say nothing.
  for (const common of [
    "import",
    "export",
    "from",
    "const",
    "return",
    "true",
    "false",
    "null",
    "type",
    "interface",
    "function",
    "string",
    "number",
  ]) {
    names.delete(common);
  }
  return [...names];
}

export async function checkReapproval(input: CheckInput): Promise<ReapprovalResult> {
  const { clone, remote, number, baseRef, approvedSha, headSha } = input;
  const base = `refs/review-assistant/${number}/base`;
  const head = `refs/review-assistant/${number}/head`;
  await git(clone, [
    "fetch",
    "--no-tags",
    remote,
    `+refs/pull/${number}/head:${head}`,
    `+refs/heads/${baseRef}:${base}`,
  ]);
  if (!(await hasCommit(clone, approvedSha))) {
    // Often still on GitHub after a force-push, just not on any branch.
    await run("git", ["-C", clone, "fetch", "--no-tags", remote, approvedSha]);
    if (!(await hasCommit(clone, approvedSha))) {
      return { kind: "unknown", reason: "The approved commit is no longer available (force-pushed away)." };
    }
  }
  if (!(await hasCommit(clone, headSha))) return { kind: "unknown", reason: "The PR head isn't available locally." };

  const [mbApproved, mbHead, headTree] = await Promise.all([
    git(clone, ["merge-base", base, approvedSha]).then((s) => s.trim()),
    git(clone, ["merge-base", base, headSha]).then((s) => s.trim()),
    git(clone, ["rev-parse", `${headSha}^{tree}`]).then((s) => s.trim()),
  ]);

  // Replay the approved changes (mbApproved → approved) onto today's base (mbHead).
  const plain = await mergeTree(clone, mbApproved, mbHead, approvedSha, false);
  const track = () =>
    input.track?.length ? mapLines(clone, approvedSha, headSha, input.track) : Promise.resolve(undefined);
  if (plain.clean && plain.tree === headTree) return { kind: "identical", lines: await track() };

  const preferApproved = plain.clean ? plain : await mergeTree(clone, mbApproved, mbHead, approvedSha, true);
  if (!plain.clean && preferApproved.tree === headTree) {
    const dropped: { file: string; lines: string[] }[] = [];
    for (const file of plain.conflicted) {
      const [conflictedText, headText] = await Promise.all([
        git(clone, ["cat-file", "-p", `${plain.tree}:${file}`]).catch(() => ""),
        git(clone, ["cat-file", "-p", `${headSha}:${file}`]).catch(() => ""),
      ]);
      const lines = droppedLines(conflictedText, headText);
      if (lines.length) dropped.push({ file, lines });
    }
    // A dropped name that's gone from its own file but still used elsewhere is worth a look.
    const stillUsed: { name: string; files: string[] }[] = [];
    for (const { file, lines } of dropped) {
      const headText = await git(clone, ["cat-file", "-p", `${headSha}:${file}`]).catch(() => "");
      for (const name of namesIn(lines)) {
        if (headText.includes(name)) continue;
        const out = await run("git", ["-C", clone, "grep", "-l", "-w", "-F", name, headSha, "--"]);
        const files = out.stdout
          .split("\n")
          .filter(Boolean)
          .map((l) => l.replace(`${headSha}:`, ""));
        if (files.length) stillUsed.push({ name, files: files.slice(0, 5) });
      }
    }
    return { kind: "resolved", lines: await track(), conflicted: plain.conflicted, dropped, stillUsed };
  }

  // Something differs: show what the author changed relative to the approved code.
  const [diff, numstat] = await Promise.all([
    git(clone, ["diff", "--no-color", "--no-ext-diff", preferApproved.tree, headTree]),
    git(clone, ["diff", "--numstat", preferApproved.tree, headTree]),
  ]);
  let added = 0;
  let removed = 0;
  const files: string[] = [];
  for (const row of numstat.split("\n").filter(Boolean)) {
    const [a, r, f] = row.split("\t");
    added += Number(a) || 0;
    removed += Number(r) || 0;
    files.push(f);
  }
  return {
    kind: "changed",
    files,
    added,
    removed,
    diff: diff.length > MAX_DIFF ? `${diff.slice(0, MAX_DIFF)}\n… (truncated)` : diff,
  };
}
