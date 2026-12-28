/// <reference types="node" />
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// Run git for real: these tests build a small stack of branches.
vi.mock("./native", () => ({
  run: vi.fn(async (program: string, args: string[]) => {
    const r = spawnSync(program, args, { encoding: "utf8" });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr };
  }),
  runOk: vi.fn(async (program: string, args: string[]) => {
    const r = spawnSync(program, args, { encoding: "utf8" });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  }),
}));
vi.mock("./views", () => ({ sendToTaskClaude: vi.fn() }));
vi.mock("./store", () => ({ toast: vi.fn() }));
vi.mock("./repos", () => ({ expandHome: vi.fn(async (p: string) => p) }));
const { findBase } = await import("./localReview");

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/**
 * origin with main; a clone where feat/a (PR 1) is pushed and checked out in
 * one worktree, and feat/b (PR 2, on feat/a, not pushed) in another.
 */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "ra-local-base-"));
  dirs.push(root);
  const origin = join(root, "origin");
  const clone = join(root, "clone");
  const pr2 = join(root, "pr2");
  const git = (dir: string, ...args: string[]) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  const commit = (dir: string, file: string, msg: string) => {
    writeFileSync(join(dir, file), `${msg}\n`);
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", msg);
    return git(dir, "rev-parse", "HEAD");
  };
  const identity = (dir: string) => {
    git(dir, "config", "user.email", "t@example.com");
    git(dir, "config", "user.name", "t");
  };
  execFileSync("git", ["init", "-q", "-b", "main", origin]);
  identity(origin);
  commit(origin, "app.ts", "start");
  const main = commit(origin, "app.ts", "main moves");
  execFileSync("git", ["clone", "-q", origin, clone]);
  identity(clone);
  git(clone, "checkout", "-q", "-b", "feat/a");
  const a = commit(clone, "a.ts", "PR 1");
  git(clone, "push", "-q", "-u", "origin", "feat/a");
  git(clone, "worktree", "add", "-q", "-b", "feat/b", pr2);
  const b = commit(pr2, "b.ts", "PR 2");
  return { origin, clone, pr2, git, commit, main, a, b };
}

describe("local review's base", () => {
  it("bases a planned PR on the branch of the PR below, from its worktree or GitHub's headRef", async () => {
    const r = setup();
    expect(await findBase(r.pr2, [], { worktree: r.clone })).toMatchObject({
      branch: "feat/b",
      name: "feat/a",
      ref: "origin/feat/a",
      sha: r.a,
      from: "below",
    });
    expect(await findBase(r.pr2, [], { headRef: "feat/a" })).toMatchObject({ name: "feat/a", sha: r.a });
  });

  it("takes the local branch below when it's ahead of origin's", async () => {
    const r = setup();
    const a2 = r.commit(r.clone, "a.ts", "PR 1, not pushed");
    r.git(r.pr2, "rebase", "-q", "feat/a");
    expect(await findBase(r.pr2, [], { worktree: r.clone })).toMatchObject({ ref: "feat/a", sha: a2, from: "below" });
  });

  it("keeps the default branch without a PR below, or when its branch isn't here", async () => {
    const r = setup();
    expect(await findBase(r.clone, [])).toMatchObject({ name: "main", sha: r.main, from: "default" });
    expect(await findBase(r.pr2, [])).toMatchObject({ name: "main", from: "default" });
    expect(await findBase(r.pr2, [], { headRef: "feat/gone" })).toMatchObject({ name: "main", from: "default" });
    expect(await findBase(r.pr2, [], {})).toMatchObject({ name: "main", from: "default" });
  });

  it("keeps a live PR's base from GitHub", async () => {
    const r = setup();
    const live = [{ number: 2, baseRef: "main", headRef: "feat/b" }];
    expect(await findBase(r.pr2, live, { headRef: "feat/a" })).toMatchObject({ name: "main", from: "pr" });
  });

  it("goes back to the default branch once the PR below is merged and this one rebased", async () => {
    const r = setup();
    // Squash-merged on origin: main gets PR 1's change as a new commit.
    r.git(r.origin, "merge", "-q", "--squash", "feat/a");
    r.git(r.origin, "commit", "-q", "-m", "PR 1 (squashed)");
    r.git(r.pr2, "fetch", "-q");
    r.git(r.pr2, "rebase", "-q", "--onto", "origin/main", "feat/a");
    const merged = r.git(r.origin, "rev-parse", "HEAD");
    expect(await findBase(r.pr2, [], { headRef: "feat/a" })).toMatchObject({
      name: "main",
      sha: merged,
      from: "default",
    });
  });
});
