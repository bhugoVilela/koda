/// <reference types="node" />
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { KodaBuildInfo, RunOutput } from "./native";
import {
  checkForUpdates,
  checkLocal,
  checkOrigin,
  devBuildLabel,
  judgeLocal,
  parseLog,
  restartStopsList,
  type LocalFacts,
} from "./updates";

const info = (commit: string | null): KodaBuildInfo => ({
  commit,
  subject: null,
  committedAt: null,
  branch: null,
  changes: false,
  clone: "/clone",
  worktree: null,
  dev: false,
  runningFrom: null,
  installsTo: null,
});

/** A fake git: answers by the command's first words, the longest match first; anything else fails. */
function fakeGit(answers: Record<string, Partial<RunOutput>>) {
  const calls: string[] = [];
  const git = (args: string[]) => {
    const cmd = args.join(" ");
    calls.push(cmd);
    const key = Object.keys(answers)
      .sort((a, b) => b.length - a.length)
      .find((k) => cmd.startsWith(k));
    const a = key ? answers[key] : { code: 1, stderr: `unexpected: ${cmd}` };
    return Promise.resolve({ code: 0, stdout: "", stderr: "", ...a });
  };
  return { git, calls };
}

describe("devBuildLabel", () => {
  const sha = "1234abcaa8b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5";
  it("names the branch and commit, and says when there were uncommitted changes", () => {
    const { detail, title } = devBuildLabel({
      ...info(sha),
      dev: true,
      branch: "koda/dev-build-banner",
      subject: "Fix the thing",
      changes: true,
      clone: "/Users/someone/code/koda",
    });
    expect(detail).toBe("koda/dev-build-banner · 1234abc · uncommitted changes");
    expect(title).toContain(
      "Built from 1234abc “Fix the thing” on koda/dev-build-banner, with changes that weren’t committed, in ~/code/koda.",
    );
  });

  it("says which worktree it's from", () => {
    const worktree = "/Users/someone/tasks/thing";
    const { detail, title } = devBuildLabel({ ...info(sha), dev: true, worktree });
    expect(detail).toBe("thing · 1234abc");
    expect(title).toContain("in ~/tasks/thing.");
    expect(devBuildLabel({ ...info(sha), dev: true, worktree, branch: "b" }).detail).toBe("b · 1234abc");
  });

  it("leaves out what it doesn't know", () => {
    expect(devBuildLabel({ ...info(sha), dev: true }).detail).toBe("1234abc");
    const none = devBuildLabel({ ...info(null), dev: true, clone: null });
    expect(none.detail).toBe("");
    expect(none.title).toContain("wasn’t built in a git clone");
  });
});

describe("parseLog", () => {
  it("reads sha, time and subject, tabs in the subject included", () => {
    expect(parseLog("abc\t1800000000\tFix\tthe thing\ndef\t1700000000\tOther\n")).toEqual([
      { sha: "abc", at: 1_800_000_000, subject: "Fix\tthe thing" },
      { sha: "def", at: 1_700_000_000, subject: "Other" },
    ]);
  });
});

describe("checkOrigin", () => {
  it("is current when master is the built commit", async () => {
    const { git, calls } = fakeGit({ fetch: {}, "rev-parse": { stdout: "aaa\n" } });
    expect(await checkOrigin(info("aaa"), git)).toEqual({ kind: "current", ahead: false });
    expect(calls[0]).toBe("fetch --quiet origin master");
  });

  it("lists master's new commits", async () => {
    const { git, calls } = fakeGit({
      fetch: {},
      "rev-parse": { stdout: "bbb\n" },
      "cat-file": {},
      "rev-list": { stdout: "2\n" },
      "merge-base": {},
      log: { stdout: "bbb\t1800000100\tSecond\nccc\t1800000000\tFirst\n" },
    });
    expect(await checkOrigin(info("aaa"), git)).toEqual({
      kind: "behind",
      latest: "bbb",
      total: 2,
      offMaster: false,
      commits: [
        { sha: "bbb", at: 1_800_000_100, subject: "Second" },
        { sha: "ccc", at: 1_800_000_000, subject: "First" },
      ],
    });
    expect(calls).toContain("rev-list --count aaa..bbb");
  });

  it("isn't behind when it was built from work master doesn't have yet", async () => {
    const { git } = fakeGit({
      fetch: {},
      "rev-parse": { stdout: "bbb\n" },
      "cat-file": {},
      "rev-list": { stdout: "0\n" },
      "merge-base": { code: 1 },
    });
    expect(await checkOrigin(info("aaa"), git)).toEqual({ kind: "current", ahead: true });
  });

  it("counts all of master when the clone doesn't know the built commit", async () => {
    const { git, calls } = fakeGit({
      fetch: {},
      "rev-parse": { stdout: "bbb\n" },
      "cat-file": { code: 1 },
      "rev-list": { stdout: "40\n" },
      log: { stdout: "bbb\t1800000100\tLatest\n" },
    });
    const out = await checkOrigin(info("aaa"), git);
    expect(out).toMatchObject({ kind: "behind", total: 40, offMaster: true });
    expect(calls).toContain("rev-list --count bbb");
  });

  it("says why a fetch failed", async () => {
    const { git } = fakeGit({ fetch: { code: 128, stderr: "hint\nfatal: Could not read from remote repository.\n" } });
    await expect(checkOrigin(info("aaa"), git)).rejects.toThrow(
      "Couldn't fetch master in /clone: fatal: Could not read from remote repository.",
    );
  });
});

describe("judgeLocal", () => {
  const facts = (f: Partial<LocalFacts>): LocalFacts => ({
    built: "aaa",
    local: "lll",
    vsBuilt: { left: 0, right: 3 },
    vsOrigin: { left: 0, right: 2 },
    ...f,
  });

  it("can build a local master that has all of Koda's commits and some origin doesn't", () => {
    expect(judgeLocal(facts({}))).toEqual({ kind: "ahead", total: 3, unpushed: 2, notPulled: 0 });
    // origin/master has moved on too: building local leaves those out.
    expect(judgeLocal(facts({ vsOrigin: { left: 4, right: 2 } }))).toMatchObject({ kind: "ahead", notPulled: 4 });
    // No origin/master at all: all of it is unpushed, as far as anyone can tell.
    expect(judgeLocal(facts({ vsOrigin: null }))).toEqual({ kind: "ahead", total: 3, unpushed: null, notPulled: 0 });
  });

  it("says nothing when there's no local master, it's Koda's commit, or origin has all of it", () => {
    expect(judgeLocal(facts({ local: null }))).toBeNull();
    expect(judgeLocal(facts({ local: "aaa" }))).toBeNull();
    expect(judgeLocal(facts({ vsOrigin: { left: 5, right: 0 } }))).toBeNull();
    expect(judgeLocal(facts({ vsBuilt: { left: 1, right: 3 }, vsOrigin: { left: 5, right: 0 } }))).toBeNull();
    expect(judgeLocal(facts({ vsBuilt: null, vsOrigin: { left: 0, right: 0 } }))).toBeNull();
  });

  it("never offers to go back or drop Koda's commits", () => {
    // Behind: Koda was updated from origin, and the local master wasn't pulled.
    expect(judgeLocal(facts({ vsBuilt: { left: 4, right: 0 }, vsOrigin: { left: 4, right: 0 } }))).toEqual({
      kind: "behind",
      behind: 4,
    });
    // Diverged: committed on a local master that didn't have Koda's commits.
    expect(judgeLocal(facts({ vsBuilt: { left: 4, right: 1 }, vsOrigin: { left: 4, right: 1 } }))).toEqual({
      kind: "diverged",
      ahead: 1,
      behind: 4,
    });
    // The clone doesn't know Koda's commit, and local has work origin doesn't.
    expect(judgeLocal(facts({ vsBuilt: null }))).toEqual({ kind: "unknown" });
  });
});

describe("checkLocal", () => {
  it("reads the local master's new commits", async () => {
    const { git, calls } = fakeGit({
      "rev-parse --verify --quiet refs/heads/master": { stdout: "lll\n" },
      "rev-parse --verify --quiet refs/remotes/origin/master": { stdout: "ooo\n" },
      "cat-file": {},
      "rev-list --left-right --count aaa...lll": { stdout: "0\t2\n" },
      "rev-list --left-right --count ooo...lll": { stdout: "0\t1\n" },
      log: { stdout: "lll\t1800000100\tNot pushed\nooo\t1800000000\tPushed\n" },
    });
    expect(await checkLocal("aaa", git)).toEqual({
      kind: "ahead",
      latest: "lll",
      total: 2,
      unpushed: 1,
      notPulled: 0,
      commits: [
        { sha: "lll", at: 1_800_000_100, subject: "Not pushed" },
        { sha: "ooo", at: 1_800_000_000, subject: "Pushed" },
      ],
    });
    expect(calls).toContain("log -n10 --format=%H%x09%ct%x09%s aaa..lll");
    // Never the working tree or HEAD: the branch only.
    expect(calls.some((c) => c.includes("HEAD") || c.startsWith("status"))).toBe(false);
  });

  it("is quiet without a local master", async () => {
    const { git, calls } = fakeGit({ "rev-parse --verify --quiet refs/heads/master": { code: 1 } });
    expect(await checkLocal("aaa", git)).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("can't compare when the clone doesn't have Koda's commit", async () => {
    const { git } = fakeGit({
      "rev-parse --verify --quiet refs/heads/master": { stdout: "lll\n" },
      "rev-parse --verify --quiet refs/remotes/origin/master": { stdout: "ooo\n" },
      "cat-file": { code: 1 },
      "rev-list --left-right --count ooo...lll": { stdout: "3\t1\n" },
    });
    expect(await checkLocal("aaa", git)).toEqual({ kind: "unknown" });
  });
});

describe("checkForUpdates", () => {
  it("still checks the local master when origin can't be fetched", async () => {
    const { git } = fakeGit({
      fetch: { code: 128, stderr: "fatal: Could not read from remote repository.\n" },
      "rev-parse --verify --quiet refs/heads/master": { stdout: "lll\n" },
      "rev-parse --verify --quiet refs/remotes/origin/master": { code: 1 },
      "cat-file": {},
      "rev-list --left-right --count aaa...lll": { stdout: "0\t1\n" },
      log: { stdout: "lll\t1800000100\tLocal\n" },
    });
    expect(await checkForUpdates(info("aaa"), git)).toEqual({
      origin: {
        kind: "failed",
        error: "Couldn't fetch master in /clone: fatal: Could not read from remote repository.",
      },
      local: {
        kind: "ahead",
        latest: "lll",
        total: 1,
        unpushed: null,
        notPulled: 0,
        commits: [{ sha: "lll", at: 1_800_000_100, subject: "Local" }],
      },
    });
  });

  it("checks origin when the clone has no local master", async () => {
    const { git } = fakeGit({ fetch: {}, "rev-parse refs/remotes": { stdout: "aaa\n" } });
    expect(await checkForUpdates(info("aaa"), git)).toEqual({
      origin: { kind: "current", ahead: false },
      local: null,
    });
  });

  it("needs to know its commit", async () => {
    await expect(checkForUpdates(info(null))).rejects.toThrow("wasn't built in a git clone");
  });
});

describe("checkForUpdates with git", () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

  it("offers the local master's unpushed commits, without looking at the working tree", async () => {
    const root = mkdtempSync(join(tmpdir(), "koda-updates-"));
    dirs.push(root);
    const remote = join(root, "remote");
    const clone = join(root, "clone");
    const git = (dir: string, ...args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
    const commit = (dir: string, msg: string) => {
      writeFileSync(join(dir, "f.txt"), msg);
      git(dir, "add", "-A");
      git(dir, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", msg);
      return git(dir, "rev-parse", "HEAD");
    };
    execFileSync("git", ["init", "-q", "-b", "master", remote]);
    const built = commit(remote, "Built");
    execFileSync("git", ["clone", "-q", remote, clone]);
    const local = commit(clone, "Not pushed");
    const pushed = commit(remote, "Pushed elsewhere");
    // A detached HEAD and uncommitted changes in the clone don't matter: only its master does.
    git(clone, "checkout", "-q", "--detach", built);
    writeFileSync(join(clone, "f.txt"), "uncommitted");
    const run = (args: string[]) => {
      const r = spawnSync("git", ["-C", clone, ...args], { encoding: "utf8" });
      return Promise.resolve({ code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr });
    };

    const out = await checkForUpdates({ ...info(built), clone }, run);
    expect(out.origin).toMatchObject({ kind: "behind", latest: pushed, total: 1, offMaster: false });
    expect(out.local).toMatchObject({ kind: "ahead", latest: local, total: 1, unpushed: 1, notPulled: 1 });
    expect(git(clone, "status", "--porcelain")).toBe("M f.txt");

    // Built from the local master: nothing new there, and origin has a commit it doesn't.
    const fromLocal = await checkForUpdates({ ...info(local), clone }, run);
    expect(fromLocal.local).toBeNull();
    expect(fromLocal.origin).toMatchObject({ kind: "behind", offMaster: true });

    // Updated from origin, local master never pulled: it has diverged from what Koda was built from.
    expect((await checkForUpdates({ ...info(pushed), clone }, run)).local).toEqual({
      kind: "diverged",
      ahead: 1,
      behind: 1,
    });
  });
});

describe("restartStopsList", () => {
  it("counts each plan's Claudes and names only those working", () => {
    expect(
      restartStopsList(
        [
          { plan: "Invoice drawer", running: 12, working: ["API: invoice endpoint · 2", "Lines table"] },
          { plan: "Search", running: 6, working: [] },
          { plan: "Koda", running: 1, working: ["Local review"] },
        ],
        0,
        0,
      ),
    ).toEqual([
      "Invoice drawer · 12 Claudes, 2 working: API: invoice endpoint · 2, Lines table",
      "Search · 6 Claudes",
      "Koda · 1 Claude, working: Local review",
    ]);
  });

  it("names a few working Claudes and counts the rest", () => {
    expect(restartStopsList([{ plan: "P", running: 9, working: ["a", "b", "c", "d", "e"] }], 0, 0)).toEqual([
      "P · 9 Claudes, 5 working: a, b, c, 2 more",
    ]);
  });

  it("adds other conversations and reviews in progress", () => {
    expect(restartStopsList([], 1, 2)).toEqual(["1 other Claude conversation", "2 reviews in progress"]);
    expect(restartStopsList([], 3, 1)).toEqual(["3 other Claude conversations", "1 review in progress"]);
    expect(restartStopsList([], 0, 0)).toEqual([]);
  });
});
