import { homeDir } from "@tauri-apps/api/path";
import { findClone, makeCodeFolder, pathExists, run, runOk, storeDir, worktreeDelete, worktreeDirs } from "./native";
import type { PrSnapshot, Settings } from "./types";

let home: string | null = null;

/** Absolute path for a setting that may start with `~`. */
export async function expandHome(p: string): Promise<string> {
  if (!p.startsWith("~")) return p;
  home ??= (await homeDir()).replace(/\/$/, "");
  return home + p.slice(1);
}

export interface LocalClone {
  path: string;
  remote: string;
}

const clones = new Map<string, LocalClone>();

/** The local clone of the PR's repository if there is one; never clones. */
export async function findLocalClone(pr: PrSnapshot, settings: Settings): Promise<LocalClone | null> {
  const slug = `${pr.owner}/${pr.repo}`;
  const cached = clones.get(slug);
  if (cached && (await pathExists(cached.path))) return cached;
  const found = await findClone(slug, settings.codeFolder);
  if (found) clones.set(slug, found);
  return found;
}

/** The local clone of the PR's repository, cloning it on first use. */
export async function ensureClone(pr: PrSnapshot, settings: Settings): Promise<LocalClone> {
  const slug = `${pr.owner}/${pr.repo}`;
  const cached = clones.get(slug);
  if (cached && (await pathExists(cached.path))) return cached;

  const found = await findClone(slug, settings.codeFolder);
  if (found) {
    clones.set(slug, found);
    return found;
  }

  if (!settings.codeFolder) {
    throw new Error(`No local clone of ${slug}. Choose your code folder in Settings → Folders.`);
  }
  await makeCodeFolder(settings.codeFolder);
  // Never clone over an existing folder.
  const root = await expandHome(settings.codeFolder);
  let target = `${root}/${pr.repo}`;
  if (await pathExists(target)) target = `${root}/${pr.owner}-${pr.repo}`;
  if (await pathExists(target)) {
    throw new Error(
      `No clone of ${slug} in ${settings.codeFolder}, up to two folders deep, and ${target} is something else. Move that folder, or clone ${slug} yourself.`,
    );
  }
  await runOk("gh", ["repo", "clone", slug, target]);
  const clone = { path: target, remote: "origin" };
  clones.set(slug, clone);
  return clone;
}

export const baseRef = (pr: PrSnapshot) => `refs/review-assistant/${pr.number}/base`;
const headRef = (pr: PrSnapshot) => `refs/review-assistant/${pr.number}/head`;

/** A stack's worktree folder for addressing comments, keyed by its bottom PR (so it stays put as PRs are added on top). */
export const stackWorktreeName = (bottom: PrSnapshot) => `${bottom.owner}-${bottom.repo}-stack-${bottom.number}`;

const worktreeName = (pr: PrSnapshot) => `${pr.owner}-${pr.repo}-${pr.number}`;

/** Where review worktrees are made: in Koda's data folder, so a dev build's don't land among the installed app's. */
export const reviewRoot = async () => `${await storeDir()}/worktrees`;

/** `reviewRoot`, then the folder they went into before, if that was another. */
export async function reviewRoots(settings: Settings): Promise<string[]> {
  const former = settings.formerWorktreeRoot;
  return [await reviewRoot(), ...(former ? [await expandHome(former)] : [])];
}

/** The review worktree called `name`: where it is, or where it's to be made. */
export async function reviewWorktree(name: string, settings: Settings): Promise<string> {
  const roots = await reviewRoots(settings);
  for (const root of roots) if (await pathExists(`${root}/${name}/.git`)) return `${root}/${name}`;
  return `${roots[0]}/${name}`;
}

export const worktreePath = (pr: PrSnapshot, settings: Settings) => reviewWorktree(worktreeName(pr), settings);

/**
 * A detached worktree at the PR head, separate from the user's checkout.
 * Fetches into refs under `refs/review-assistant/` so no branch is touched.
 */
export async function ensureWorktree(pr: PrSnapshot, settings: Settings) {
  const clone = await ensureClone(pr, settings);
  await runOk("git", [
    "-C",
    clone.path,
    "fetch",
    "--no-tags",
    clone.remote,
    `+refs/pull/${pr.number}/head:${headRef(pr)}`,
    `+refs/heads/${pr.baseRef}:${baseRef(pr)}`,
  ]);
  const wt = await worktreePath(pr, settings);
  if (await pathExists(`${wt}/.git`)) {
    await runOk("git", ["-C", wt, "checkout", "--detach", "--force", pr.headSha]);
  } else {
    await runOk("git", ["-C", clone.path, "worktree", "prune"]);
    await runOk("git", ["-C", clone.path, "worktree", "add", "--detach", "--force", wt, pr.headSha]);
  }
  return { clone, worktree: wt };
}

export async function removeWorktree(pr: PrSnapshot, settings: Settings) {
  const name = worktreeName(pr);
  for (const root of await reviewRoots(settings))
    if (await pathExists(`${root}/${name}/.git`)) await removeWorktreeDir(root, name);
}

/**
 * Remove the worktree `root/name`. Git removes it from the clone it belongs
 * to (the worktree knows which), without cloning anything. If that clone is
 * gone, the folder is deleted. Returns the clone, to prune afterwards.
 */
async function removeWorktreeDir(root: string, name: string): Promise<string | null> {
  const wt = `${root}/${name}`;
  const common = await run("git", ["-C", wt, "rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const clone = common.code === 0 ? common.stdout.trim().replace(/\/\.git\/?$/, "") : null;
  const removed = clone && (await run("git", ["-C", clone, "worktree", "remove", "--force", wt])).code === 0;
  if (!removed) await worktreeDelete(root, name);
  return clone;
}

/**
 * Remove worktrees that don't belong to a PR the app still lists: ones a
 * failed removal left behind, or that were missed while the app was closed.
 * One with uncommitted changes is left alone.
 * Then prune the clones' worktree lists. Returns how many were removed.
 */
export async function sweepWorktrees(keep: PrSnapshot[], settings: Settings): Promise<number> {
  // A listed PR keeps its review worktree, and the stack worktree it may be the bottom of.
  const wanted = new Set(keep.flatMap((pr) => [worktreeName(pr), stackWorktreeName(pr)]));
  const clones = new Set<string>();
  let removed = 0;
  for (const root of await reviewRoots(settings)) {
    for (const name of await worktreeDirs(root)) {
      if (wanted.has(name)) continue;
      // Never throw away uncommitted work (say, in a stack whose bottom PR merged). Commits are safe:
      // they're on the branch, in the clone.
      const status = await run("git", ["-C", `${root}/${name}`, "status", "--porcelain"]);
      if (status.code === 0 && status.stdout.trim()) continue;
      const clone = await removeWorktreeDir(root, name).catch(() => null);
      if (clone) clones.add(clone);
      removed++;
    }
  }
  for (const clone of clones) await run("git", ["-C", clone, "worktree", "prune"]);
  return removed;
}
