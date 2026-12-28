import { beforeEach, expect, it, vi } from "vitest";
import * as native from "./native";
import { ensureWorktree, reviewWorktree, sweepWorktrees } from "./repos";
import { DEFAULT_SETTINGS, getState, load } from "./store";
import type { PrSnapshot } from "./types";

/** Paths that exist. */
let there: string[];
let saved: object;

vi.mock("@tauri-apps/api/path", () => ({ homeDir: async () => "/home/me/" }));
vi.mock("./native", () => ({
  storeDir: async () => "/home/me/.koda",
  storeRead: async () => JSON.stringify({ stories: {}, settings: saved }),
  storeWrite: vi.fn(async () => undefined),
  pathExists: vi.fn(async (path: string) => there.includes(path)),
  findClone: vi.fn(async () => null),
  makeCodeFolder: vi.fn(async () => undefined),
  run: vi.fn(async (_: string, args: string[]) => ({
    code: 0,
    stdout: args.includes("rev-parse") ? "/home/me/code/web/.git" : "",
    stderr: "",
  })),
  runOk: vi.fn(async () => ""),
  worktreeDelete: vi.fn(),
  worktreeDirs: vi.fn(async (root: string) =>
    there.flatMap((p) => (p.startsWith(`${root}/`) ? [p.slice(root.length + 1).replace("/.git", "")] : [])),
  ),
}));

const pr = { owner: "acme", repo: "web", number: 7, headSha: "abc", baseRef: "main" } as PrSnapshot;
const loaded = async (settings: object) => {
  saved = settings;
  await load();
  return getState().p.settings;
};

beforeEach(() => {
  there = [];
  vi.clearAllMocks();
});

it("makes one Code folder of the folders saved before, and drops them", async () => {
  const s = await loaded({ searchRoots: ["~/work", "~/b"], cloneRoot: "~/c", worktreeRoot: "~/.koda/worktrees/" });
  expect(s).toMatchObject({ codeFolder: "~/work", formerWorktreeRoot: "" });
  for (const old of ["searchRoots", "cloneRoot", "worktreeRoot"]) expect(s).not.toHaveProperty(old);
  expect((await loaded({ searchRoots: [], cloneRoot: "~/c" })).codeFolder).toBe("~/c");
  expect((await loaded({ codeFolder: "~/new", formerWorktreeRoot: "~/wt" })).formerWorktreeRoot).toBe("~/wt");
  expect((await loaded({})).codeFolder).toBe("");
});

it("drops the editor and terminal app chosen before they were fixed", async () => {
  const s = await loaded({ editor: "zed", terminal: "iterm", pollMinutes: 5 });
  expect(s.pollMinutes).toBe(5);
  for (const old of ["editor", "terminal"]) expect(s).not.toHaveProperty(old);
});

it("clones into the Code folder, and makes the review worktree in Koda's data", async () => {
  const { worktree } = await ensureWorktree(pr, { ...DEFAULT_SETTINGS, codeFolder: "~/code" });
  expect(native.findClone).toHaveBeenCalledWith("acme/web", "~/code");
  expect(native.makeCodeFolder).toHaveBeenCalledWith("~/code");
  expect(native.runOk).toHaveBeenCalledWith("gh", ["repo", "clone", "acme/web", "/home/me/code/web"]);
  expect(worktree).toBe("/home/me/.koda/worktrees/acme-web-7");
});

it("keeps using review worktrees left where they went before, and cleans up there too", async () => {
  const settings = await loaded({ cloneRoot: "~/code", worktreeRoot: "~/wt" });
  there = ["/home/me/wt/acme-web-7/.git", "/home/me/wt/acme-web-8/.git", "/home/me/.koda/worktrees/acme-web-9/.git"];
  expect(await reviewWorktree("acme-web-7", settings)).toBe("/home/me/wt/acme-web-7");
  expect(await reviewWorktree("acme-web-10", settings)).toBe("/home/me/.koda/worktrees/acme-web-10");
  expect(await sweepWorktrees([pr], settings)).toBe(2);
  const removed = vi.mocked(native.run).mock.calls.flatMap(([, a]) => (a.includes("remove") ? [a.at(-1)] : []));
  expect(removed).toEqual(["/home/me/.koda/worktrees/acme-web-9", "/home/me/wt/acme-web-8"]);
});
