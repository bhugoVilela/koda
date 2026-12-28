/**
 * Settings › Updates. Koda updates by building its clone's master again:
 * every push to master is a new version, and the version is the commit
 * build.rs recorded. Checking fetches master and compares. The clone's own
 * local master can be ahead of origin's (commits not pushed yet): then it
 * offers to build that too, from its committed state, never going back.
 */

import { ptyRunning, run, type KodaBuildInfo, type RunOutput } from "./native";
import { sessionName, sessionState } from "./stories";
import { getState } from "./store";
import { shortSha } from "./text";

export interface NewCommit {
  sha: string;
  /** Unix seconds. */
  at: number;
  subject: string;
}

/** What origin/master has. */
export type OriginCheck =
  | {
      kind: "current";
      /** Koda has commits master doesn't (built from local or unpushed work). */
      ahead: boolean;
    }
  | {
      kind: "behind";
      /** The latest master. */
      latest: string;
      /** The newest few of master's commits that Koda doesn't have. */
      commits: NewCommit[];
      total: number;
      /** Koda was built from a commit that isn't on master: updating leaves it behind. */
      offMaster: boolean;
    }
  /** Couldn't fetch or read it; the local master is still checked. */
  | { kind: "failed"; error: string };

/** What the clone's local master has that origin/master doesn't tell. */
export type LocalCheck =
  | {
      /** It has all of Koda's commits and more: it can be built. */
      kind: "ahead";
      latest: string;
      /** The newest few of its commits that Koda doesn't have. */
      commits: NewCommit[];
      total: number;
      /** Of those, how many aren't on origin/master; null when there's no origin/master. */
      unpushed: number | null;
      /** Commits on origin/master it doesn't have, which building it leaves out. */
      notPulled: number;
    }
  /** Koda has everything it has, and more: building it would go back. */
  | { kind: "behind"; behind: number }
  /** It has commits Koda doesn't, but not all of Koda's: building it would drop them. */
  | { kind: "diverged"; ahead: number; behind: number }
  /** The clone doesn't have the commit Koda was built from, so it can't compare. */
  | { kind: "unknown" };

export interface UpdateCheck {
  origin: OriginCheck;
  /** Null when there's nothing to say: no local master, or origin/master has all it has. */
  local: LocalCheck | null;
}

/** How many new commits to list. */
const SHOWN = 10;

type Git = (args: string[]) => Promise<RunOutput>;

/**
 * What Koda Dev's banner says after its name: the branch and commit it was
 * built from, and whether it had uncommitted changes. `title` is the
 * banner's tooltip, with the rest.
 */
export function devBuildLabel(info: KodaBuildInfo): { detail: string; title: string } {
  // The branch tells worktrees apart; a detached one has its folder.
  const where = info.branch ?? info.worktree?.split("/").at(-1);
  const parts = [where, info.commit && shortSha(info.commit), info.changes && "uncommitted changes"].filter(
    (p): p is string => !!p,
  );
  const folder = info.worktree ?? info.clone;
  const from = info.commit
    ? [
        `Built from ${shortSha(info.commit)}`,
        info.subject && ` “${info.subject}”`,
        info.branch && ` on ${info.branch}`,
        info.changes && ", with changes that weren’t committed",
        folder && `, in ${folder.replace(/^\/Users\/[^/]+/, "~")}`,
        ".",
      ]
        .filter(Boolean)
        .join("")
    : "It wasn’t built in a git clone.";
  return {
    detail: parts.join(" · "),
    title: `Koda Dev, the development build. It keeps its own data, apart from Koda’s.\n${from}`,
  };
}

/** `git log --format=%H%x09%ct%x09%s`. */
export function parseLog(text: string): NewCommit[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, at, ...subject] = line.split("\t");
      return { sha, at: Number(at), subject: subject.join("\t") };
    });
}

const lastLine = (out: RunOutput) =>
  (out.stderr || out.stdout).trim().split("\n").filter(Boolean).at(-1) ?? `exit ${out.code}`;

const gitIn =
  (clone: string): Git =>
  (args) =>
    run("git", ["-C", clone, ...args]);

/** Check origin/master, then the local master: one failing doesn't stop the other. */
export async function checkForUpdates(info: KodaBuildInfo, git?: Git): Promise<UpdateCheck> {
  const { commit, clone } = info;
  if (!commit || !clone) {
    throw new Error("Koda wasn't built in a git clone, so it can't update itself. Build it once from a clone.");
  }
  const g = git ?? gitIn(clone);
  const origin = await checkOrigin(info, g).catch((e: unknown): OriginCheck => ({
    kind: "failed",
    error: e instanceof Error ? e.message : String(e),
  }));
  // A clone that's gone, isn't a repo or has no master: there's just nothing to say.
  const local = await checkLocal(commit, g).catch(() => null);
  return { origin, local };
}

/** Fetch master in the clone Koda was built from, and see what it has that Koda doesn't. */
export async function checkOrigin(info: KodaBuildInfo, git?: Git): Promise<OriginCheck> {
  const { commit, clone } = info;
  if (!commit || !clone) {
    throw new Error("Koda wasn't built in a git clone, so it can't update itself. Build it once from a clone.");
  }
  const g = git ?? gitIn(clone);
  const ok = async (args: string[], what: string) => {
    const out = await g(args);
    if (out.code !== 0) throw new Error(`${what}: ${lastLine(out)}`);
    return out.stdout.trim();
  };

  await ok(["fetch", "--quiet", "origin", "master"], `Couldn't fetch master in ${clone}`);
  const latest = await ok(["rev-parse", "refs/remotes/origin/master"], "Couldn't read master");
  if (latest === commit) return { kind: "current", ahead: false };

  // Built from a commit this clone doesn't have (it was built elsewhere): all of master is new.
  const known = (await g(["cat-file", "-e", `${commit}^{commit}`])).code === 0;
  const range = known ? `${commit}..${latest}` : latest;
  const total = Number(await ok(["rev-list", "--count", range], "Couldn't count master's commits"));
  const offMaster = !known || (await g(["merge-base", "--is-ancestor", commit, latest])).code !== 0;
  if (total === 0) return { kind: "current", ahead: offMaster };
  const log = await ok(["log", `-n${SHOWN}`, "--format=%H%x09%ct%x09%s", range], "Couldn't read master's commits");
  return { kind: "behind", latest, commits: parseLog(log), total, offMaster };
}

/** How two commits compare: `git rev-list --left-right --count a...b`. */
export interface Apart {
  /** Commits a has that b doesn't. */
  left: number;
  /** Commits b has that a doesn't. */
  right: number;
}

/** What the local master is to Koda's commit and to origin/master. */
export interface LocalFacts {
  /** The commit Koda was built from. */
  built: string;
  /** The local master; null when there isn't one. */
  local: string | null;
  /** Koda's commit against the local master; null when the clone doesn't have Koda's commit. */
  vsBuilt: Apart | null;
  /** origin/master against the local master; null when there's no origin/master. */
  vsOrigin: Apart | null;
}

/** A LocalCheck before its commits are read. */
export type LocalJudgement =
  Exclude<LocalCheck, { kind: "ahead" }> | Omit<Extract<LocalCheck, { kind: "ahead" }>, "latest" | "commits">;

/**
 * Whether the local master is worth a word, and whether it can be built:
 * only when it has every commit Koda has, so an update never goes back or
 * drops one. When origin/master has all it has, origin's check says it all.
 */
export function judgeLocal(f: LocalFacts): LocalJudgement | null {
  if (!f.local || f.local === f.built) return null;
  const onOrigin = f.vsOrigin !== null && f.vsOrigin.right === 0;
  if (!f.vsBuilt) return onOrigin ? null : { kind: "unknown" };
  const { left: behind, right: ahead } = f.vsBuilt;
  if (ahead === 0) return { kind: "behind", behind };
  if (onOrigin) return null;
  if (behind > 0) return { kind: "diverged", ahead, behind };
  return { kind: "ahead", total: ahead, unpushed: f.vsOrigin?.right ?? null, notPulled: f.vsOrigin?.left ?? 0 };
}

const parseApart = (text: string): Apart | null => {
  const [left, right] = text.trim().split(/\s+/).map(Number);
  return Number.isInteger(left) && Number.isInteger(right) ? { left, right } : null;
};

/**
 * Compare the clone's local master (its branch, not whatever is checked out
 * or changed in its working tree) with Koda's commit and origin/master.
 * Doesn't fetch: origin/master is as checkOrigin left it.
 */
export async function checkLocal(built: string, git: Git): Promise<LocalCheck | null> {
  const sha = async (ref: string) => {
    const out = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    return out.code === 0 ? out.stdout.trim() || null : null;
  };
  const apart = async (a: string, b: string) => {
    const out = await git(["rev-list", "--left-right", "--count", `${a}...${b}`]);
    return out.code === 0 ? parseApart(out.stdout) : null;
  };
  const local = await sha("refs/heads/master");
  if (!local || local === built) return null;
  const origin = await sha("refs/remotes/origin/master");
  const known = (await git(["cat-file", "-e", `${built}^{commit}`])).code === 0;
  const judged = judgeLocal({
    built,
    local,
    vsBuilt: known ? await apart(built, local) : null,
    vsOrigin: origin ? await apart(origin, local) : null,
  });
  if (judged?.kind !== "ahead") return judged;
  const log = await git(["log", `-n${SHOWN}`, "--format=%H%x09%ct%x09%s", `${built}..${local}`]);
  if (log.code !== 0) return null;
  return { ...judged, latest: local, commits: parseLog(log.stdout) };
}

/** A plan's Claudes running in Koda: how many, and the names of those working. */
export interface PlanRunning {
  plan: string;
  running: number;
  working: string[];
}

/** How many working Claudes a line names; the rest are counted. */
const NAMED = 3;

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * The restart dialog's list, kept short however many Claudes run: a line per
 * plan with its count, naming only the ones working, then the rest.
 */
export function restartStopsList(plans: PlanRunning[], others: number, reviews: number): string[] {
  const out = plans.map(({ plan, running, working }) => {
    const line = `${plan} · ${plural(running, "Claude")}`;
    if (!working.length) return line;
    const named = working.slice(0, NAMED);
    const more = working.length - named.length;
    const names = [...named, ...(more ? [`${more} more`] : [])].join(", ");
    return running === working.length && running === 1
      ? `${line}, working: ${names}`
      : `${line}, ${working.length} working: ${names}`;
  });
  if (others) out.push(plural(others, "other Claude conversation"));
  if (reviews) out.push(`${plural(reviews, "review")} in progress`);
  return out;
}

/**
 * What restarting Koda would stop: Claudes running in it (they can be
 * resumed) and reviews in progress.
 */
export async function whatRestartStops(): Promise<string[]> {
  const running = await ptyRunning().catch(() => [] as string[]);
  const { storyFiles, jobs } = getState().r;
  const plans: PlanRunning[] = [];
  const named = new Set<string>();
  for (const loaded of Object.values(storyFiles)) {
    const mine = loaded.sessions.filter((s) => running.includes(s.id));
    if (!mine.length) continue;
    mine.forEach((s) => named.add(s.id));
    plans.push({
      plan: loaded.story.title ?? "A plan",
      running: mine.length,
      working: mine.filter((s) => sessionState(loaded, s.id) === "working").map((s) => sessionName(s, loaded)),
    });
  }
  const others = running.filter((id) => !named.has(id)).length;
  const reviews = Object.values(jobs).filter((j) => j.kind === "running" || j.kind === "queued").length;
  return restartStopsList(plans, others, reviews);
}
