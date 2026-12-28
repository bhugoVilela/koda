/**
 * Settings › Storage: what the native side reports (src-tauri/src/storage.rs),
 * and what the page makes of it.
 */
import type { NodeStatus } from "./stories";

export interface Size {
  bytes: number;
  /** Unix seconds. */
  at: number;
}

/** What removing a worktree would lose, or leave only in the clone. */
export interface WorktreeCheck {
  /** Files changed or new, and not committed; `files` names the first. */
  changes: number;
  files: string[];
  /** Commits on no remote. */
  unpushed: number;
  /** Of those, the ones on no branch either. */
  lost: number;
  /** The merged PR this is the last commit of; its commits then don't count as unpushed. */
  merged: number | null;
  mark: string;
  /** Why git couldn't tell. */
  error: string | null;
}

export interface StorageWorktree {
  path: string;
  name: string;
  repo: string;
  /** Null on a detached HEAD. */
  branch: string | null;
  /** Why it can't be removed now: a Claude works in it. */
  blocked: string | null;
}

export interface StorageSubtask {
  id: string;
  title: string;
  /** Null when it's no longer in the plan. */
  status: NodeStatus | null;
  prs: { repo: string; number: number; state: string | null }[];
  folder: string;
  worktrees: StorageWorktree[];
}

export interface StoragePlan {
  id: string;
  /** Null when the plan's folder is gone. */
  title: string | null;
  subtasks: StorageSubtask[];
}

export interface StorageOverview {
  plans: StoragePlan[];
  claudes: { plan: string | null; subtask: string | null; bytes: number }[];
  /** By path (a subtask's folder counts without its worktrees), or "reviews", "plans", "conversations". */
  sizes: Record<string, Size>;
  checks: Record<string, WorktreeCheck>;
  measuring: boolean;
  /** Bytes of removed worktrees still being deleted (0 when not known); null when none are. */
  freeing: number | null;
}

export interface StorageProgress {
  key: string | null;
  size: Size | null;
  check: WorktreeCheck | null;
  done: number;
  total: number;
  finished: boolean;
}

type Sizes = StorageOverview["sizes"];

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export const formatBytes = (b: number) =>
  b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : b >= 1e6 ? `${Math.round(b / 1e6)} MB` : `${Math.round(b / 1e3)} KB`;

/** What's still being deleted, as shown; empty when nothing is. */
export const freeingText = (left: number | null) =>
  left === null ? "" : left ? `Freeing ${formatBytes(left)}…` : "Freeing space…";

/** One result from the measurer, put into what's shown. */
export function withProgress(o: StorageOverview, p: StorageProgress): StorageOverview {
  if (p.finished) return { ...o, measuring: false };
  return {
    ...o,
    measuring: true,
    sizes: p.key && p.size ? { ...o.sizes, [p.key]: p.size } : o.sizes,
    checks: p.key && p.check ? { ...o.checks, [p.key]: p.check } : o.checks,
  };
}

/** The paths' size together; null while none is measured. `partial` when some aren't. */
export function sumSizes(keys: string[], sizes: Sizes): { bytes: number; partial: boolean } | null {
  const known = keys.flatMap((k) => sizes[k] ?? []);
  if (!known.length) return null;
  return { bytes: known.reduce((n, s) => n + s.bytes, 0), partial: known.length < keys.length };
}

export const subtaskPaths = (s: StorageSubtask) => [s.folder, ...s.worktrees.map((w) => w.path)];
export const planPaths = (p: StoragePlan) => p.subtasks.flatMap(subtaskPaths);

/** A size as shown: "…" while nothing is measured, "2.1 GB+" while some of it isn't. */
export function sizeText(keys: string[], sizes: Sizes): string {
  const sum = sumSizes(keys, sizes);
  return sum ? `${formatBytes(sum.bytes)}${sum.partial ? "+" : ""}` : "…";
}

/** The oldest measurement among these, in Unix seconds: the sizes are at least that fresh. */
export function measuredAt(keys: string[], sizes: Sizes): number | null {
  const times = keys.flatMap((k) => sizes[k]?.at ?? []);
  return times.length ? Math.min(...times) : null;
}

/** Below this, a subtask's folder without worktrees is only counted. */
const SMALL = 1e6;

/** The subtasks worth a row, the biggest first, and the rest. */
export function splitSubtasks(plan: StoragePlan, sizes: Sizes) {
  const bytes = (s: StorageSubtask) => sumSizes(subtaskPaths(s), sizes)?.bytes ?? 0;
  const shown = plan.subtasks.filter((s) => s.worktrees.length || bytes(s) >= SMALL);
  return {
    shown: shown.sort((a, b) => bytes(b) - bytes(a)),
    small: plan.subtasks.filter((s) => !shown.includes(s)),
  };
}

/** Whether a worktree holds nothing that isn't on GitHub. Unknown isn't safe. */
export const isSafe = (c: WorktreeCheck | undefined) => !!c && !c.error && !c.changes && !c.unpushed;

/** A worktree's safety in a few words, for its row. */
export function checkText(c: WorktreeCheck | undefined): string {
  if (!c) return "Not checked yet";
  if (c.error) return "Can’t tell what’s in it";
  const parts = [
    ...(c.changes ? [plural(c.changes, "uncommitted file")] : []),
    ...(c.unpushed ? [plural(c.unpushed, "unpushed commit")] : []),
  ];
  if (c.merged) parts.unshift(`Merged in #${c.merged}`);
  return parts.join(" · ") || "Nothing to lose";
}

/** What removing a worktree does to the work in it, said plainly: what goes for good, a line each, and what stays. */
export function losses(w: StorageWorktree, c: WorktreeCheck): { lost: string[]; kept: string | null } {
  const lost: string[] = [];
  if (c.changes) {
    const more = c.changes - c.files.length;
    const names = [...c.files, ...(more > 0 ? [`${more} more`] : [])].join(", ");
    lost.push(`Loses ${plural(c.changes, "uncommitted file")}: ${names}`);
  }
  if (c.lost) lost.push(`Loses ${plural(c.lost, "commit")} on no branch or remote`);
  const kept = c.unpushed - c.lost;
  const where = w.branch ? `the branch ${w.branch}` : "a branch";
  return {
    lost,
    kept: kept > 0 ? `Keeps ${plural(kept, "unpushed commit")}, on ${where} in your clone` : null,
  };
}

/** What removing all of these loses for good, in one sentence; null when nothing. */
export function lossesText(checks: WorktreeCheck[]): string | null {
  const losing = checks.filter((c) => c.changes || c.lost);
  if (!losing.length) return null;
  const sum = (of: (c: WorktreeCheck) => number) => losing.reduce((n, c) => n + of(c), 0);
  const [changes, lost] = [sum((c) => c.changes), sum((c) => c.lost)];
  const parts = [
    ...(changes ? [plural(changes, "uncommitted file")] : []),
    ...(lost ? [`${plural(lost, "commit")} on no branch or remote`] : []),
  ];
  return `${plural(losing.length, "worktree")} would lose work for good: ${parts.join(" and ")}.`;
}

/** "3 PRs merged", "1 of 3 PRs merged, 1 closed"; null without PRs. */
export function prsText(prs: StorageSubtask["prs"]): string | null {
  if (!prs.length) return null;
  const count = (state: string) => prs.filter((p) => p.state === state).length;
  const [merged, closed] = [count("merged"), count("closed")];
  const unknown = prs.filter((p) => !p.state).length;
  const all = plural(prs.length, "PR");
  if (merged === prs.length) return `${all} merged`;
  if (closed === prs.length) return `${all} closed`;
  if (unknown === prs.length) return `${all}, state not known`;
  const rest = [...(closed ? [`${closed} closed`] : []), ...(unknown ? [`${unknown} not known`] : [])];
  const open = prs.length - merged - closed - unknown;
  if (open === prs.length) return `${all} open`;
  return [`${merged} of ${all} merged`, ...(open ? [`${open} open`] : []), ...rest].join(", ");
}

/** A worktree with whose it is, for the dialog that removes it. */
export interface Removal {
  worktree: StorageWorktree;
  subtask: string;
}

/** The worktrees of done subtasks. */
export const doneWorktrees = (plans: StoragePlan[]): Removal[] =>
  plans.flatMap((p) =>
    p.subtasks
      .filter((s) => s.status === "done")
      .flatMap((s) => s.worktrees.map((worktree) => ({ worktree, subtask: s.title }))),
  );

/** Whose a running Claude is. */
export const claudeName = (c: StorageOverview["claudes"][number]) =>
  c.plan ? `${c.plan} · ${c.subtask ?? "the plan’s Claude"}` : "The assistant or a review";
