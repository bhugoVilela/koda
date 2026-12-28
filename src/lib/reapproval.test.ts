/// <reference types="node" />
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// Run git for real: these tests build small repositories.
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
const { checkReapproval, droppedLines, mapLine } = await import("./reapproval");

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A "remote" repo with master and a PR branch, and a clone of it. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "ra-reapproval-"));
  dirs.push(root);
  const origin = join(root, "origin");
  const g = (...args: string[]) => execFileSync("git", ["-C", origin, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "master", origin]);
  g("config", "user.email", "t@example.com");
  g("config", "user.name", "t");
  const write = (file: string, text: string) => writeFileSync(join(origin, file), text);
  const commit = (msg: string) => {
    g("add", "-A");
    g("commit", "-q", "-m", msg);
    return g("rev-parse", "HEAD");
  };
  write("app.ts", "export const a = 1;\nexport const b = 2;\n");
  write("strings.json", '{\n  "title": "Title",\n  "old": "Old"\n}\n');
  commit("base");
  return { root, origin, g, write, commit };
}

/** Publish the PR branch as refs/pull/1/head, clone, and run the check. */
function check(r: ReturnType<typeof setup>, approvedSha: string) {
  r.g("update-ref", "refs/pull/1/head", r.g("rev-parse", "pr"));
  const clone = join(r.root, "clone");
  rmSync(clone, { recursive: true, force: true });
  execFileSync("git", ["clone", "-q", r.origin, clone]);
  return checkReapproval({
    key: "acme/app#1",
    number: 1,
    baseRef: "master",
    approvedSha,
    headSha: r.g("rev-parse", "pr"),
    clone,
    remote: "origin",
  });
}

describe("checkReapproval", () => {
  it("sees a merge from master as no change", async () => {
    const r = setup();
    r.g("checkout", "-q", "-b", "pr");
    r.write("app.ts", "export const a = 1;\nexport const b = 3;\n");
    const approved = r.commit("pr: b is 3");
    r.g("checkout", "-q", "master");
    r.write("other.ts", "export const c = 1;\n");
    r.commit("master moves on");
    r.g("checkout", "-q", "pr");
    r.g("merge", "-q", "--no-edit", "master");
    expect(await check(r, approved)).toEqual({ kind: "identical" });
  });

  it("sees a conflict resolved toward the approved code, and what it dropped", async () => {
    const r = setup();
    r.g("checkout", "-q", "-b", "pr");
    r.write("strings.json", '{\n  "title": "Title",\n  "new": "New"\n}\n');
    const approved = r.commit("pr: replace old with new");
    r.g("checkout", "-q", "master");
    r.write("strings.json", '{\n  "title": "Title",\n  "old": "Old",\n  "oldCount": "Count"\n}\n');
    r.write("uses.ts", 'export const k = "oldCount";\n');
    r.commit("master adds oldCount and uses it");
    r.g("checkout", "-q", "pr");
    spawnSync("git", ["-C", r.origin, "merge", "-q", "--no-edit", "master"]);
    // Resolve by keeping the PR's version.
    r.write("strings.json", '{\n  "title": "Title",\n  "new": "New"\n}\n');
    r.commit("merge master");

    const result = await check(r, approved);
    expect(result).toMatchObject({ kind: "resolved", conflicted: ["strings.json"] });
    if (result.kind !== "resolved") return;
    expect(result.dropped[0].lines.map((l) => l.trim())).toContain('"oldCount": "Count"');
    // The dropped key is still used in uses.ts: worth a look.
    expect(result.stillUsed).toContainEqual({ name: "oldCount", files: ["uses.ts"] });
  });

  it("shows only the author's new changes", async () => {
    const r = setup();
    r.g("checkout", "-q", "-b", "pr");
    r.write("app.ts", "export const a = 1;\nexport const b = 3;\n");
    const approved = r.commit("pr: b is 3");
    r.g("checkout", "-q", "master");
    r.write("other.ts", "export const c = 1;\n");
    r.commit("master moves on");
    r.g("checkout", "-q", "pr");
    r.g("merge", "-q", "--no-edit", "master");
    r.write("app.ts", "export const a = 1;\nexport const b = 4;\n");
    r.commit("chore: b is 4 now");

    const result = await check(r, approved);
    expect(result).toMatchObject({ kind: "changed", files: ["app.ts"], added: 1, removed: 1 });
    if (result.kind === "changed") {
      expect(result.diff).toContain("-export const b = 3;");
      expect(result.diff).toContain("+export const b = 4;");
      expect(result.diff).not.toContain("other.ts");
    }
  });

  it("says when the approved commit is gone", async () => {
    const r = setup();
    r.g("checkout", "-q", "-b", "pr");
    r.write("app.ts", "x\n");
    r.commit("pr");
    expect(await check(r, "0123456789abcdef0123456789abcdef01234567")).toMatchObject({ kind: "unknown" });
  });
});

describe("droppedLines", () => {
  it("returns base-side conflict lines missing from the result", () => {
    const conflicted = ["a", "<<<<<<< base", "keep", "gone", "=======", "keep", ">>>>>>> pr", "z"].join("\n");
    expect(droppedLines(conflicted, "a\nkeep\nz\n")).toEqual(["gone"]);
  });
});

describe("mapLine", () => {
  // Old file: 10 lines. Insert 2 after line 2; change line 5 into 3 lines; delete line 8.
  const diff = ["@@ -2,0 +3,2 @@", "+a", "+b", "@@ -5 +7,3 @@", "-x", "+y", "+y", "+y", "@@ -8 +11,0 @@", "-z"].join(
    "\n",
  );
  it("shifts lines past insertions and changes", () => {
    expect(mapLine(diff, 1)).toBe(1);
    expect(mapLine(diff, 2)).toBe(2);
    expect(mapLine(diff, 3)).toBe(5);
    expect(mapLine(diff, 6)).toBe(10);
    expect(mapLine(diff, 9)).toBe(12);
  });
  it("gives null for lines that were changed or removed", () => {
    expect(mapLine(diff, 5)).toBeNull();
    expect(mapLine(diff, 8)).toBeNull();
  });
  it("leaves lines alone when nothing changed", () => {
    expect(mapLine("", 42)).toBe(42);
  });
});

describe("checkReapproval line tracking", () => {
  it("follows a finding's line when master adds lines above it", async () => {
    const r = setup();
    r.g("checkout", "-q", "-b", "pr");
    r.write("app.ts", "export const a = 1;\nexport const b = 3;\n");
    const reviewed = r.commit("pr: b is 3");
    r.g("checkout", "-q", "master");
    r.write("other.ts", "x\n");
    r.commit("master: unrelated");
    r.g("checkout", "-q", "pr");
    r.g("merge", "-q", "--no-edit", "master");
    // The PR then gets master's header line in app.ts via another merge.
    r.g("checkout", "-q", "master");
    r.write("app.ts", "// header\nexport const a = 1;\nexport const b = 2;\n");
    r.commit("master: header");
    r.g("checkout", "-q", "pr");
    r.g("merge", "-q", "--no-edit", "master"); // clean: header from master, b = 3 from the PR

    r.g("update-ref", "refs/pull/1/head", r.g("rev-parse", "pr"));
    const clone = join(r.root, "clone");
    execFileSync("git", ["clone", "-q", r.origin, clone]);
    const result = await checkReapproval({
      key: "acme/app#1",
      number: 1,
      baseRef: "master",
      approvedSha: reviewed,
      headSha: r.g("rev-parse", "pr"),
      clone,
      remote: "origin",
      track: [{ file: "app.ts", line: 2 }],
    });
    expect(result.kind === "identical" || result.kind === "resolved").toBe(true);
    if (result.kind === "identical" || result.kind === "resolved") expect(result.lines).toEqual({ "app.ts:2": 3 });
  });
});
