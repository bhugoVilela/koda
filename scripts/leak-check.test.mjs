import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { findInLine, isHarmlessEmail, parseAllowed, parseWords, readDiff } from "./leak-check.mjs";

// The planted leaks are put together here, or the check would find them in this file.
const TOKEN = "gh" + "p_" + "a1B2c3D4e5".repeat(4);
const EMAIL = ["jo.doe", "acme.co"].join("@");
const HOME = ["", "Users", "jdoe", "code"].join("/");
const WORDS = "# invented\nzorblax\nquux corp\n/\\bZX-\\d+/\n";

const rules = (line, words = "") => findInLine(line, parseWords(words)).map((f) => f.rule);

describe("one line", () => {
  test("tokens and keys, by their format", () => {
    expect(rules(`const t = "${TOKEN}"`)).toEqual(["GitHub token"]);
    expect(rules("-----BEGIN OPENSSH " + "PRIVATE KEY-----")).toEqual(["private key"]);
    expect(rules("AKI" + "AIOSFODNN7EXAMPLE")).toEqual(["AWS key"]);
    expect(rules("sk-" + "ant-api03-" + "x".repeat(30))).toEqual(["Anthropic key"]);
    expect(rules("postgres://app:" + "hunter22@db/x")).toEqual(["password in an address"]);
  });

  test("a key with no format of its own, by its name", () => {
    expect(rules(`api_key: "${"9f8e7d6c5b4a".repeat(3)}"`)).toEqual(["password or key"]);
    expect(rules('token: "a-readable-name-for-something"')).toEqual([]);
    expect(rules("const token = await readToken(path)")).toEqual([]);
  });

  test("email addresses, but not ones that are nobody's", () => {
    expect(rules(`by ${EMAIL}, thanks`)).toEqual(["email address"]);
    expect(rules(`me@example.com ${EMAIL}`)).toEqual(["email address"]);
    for (const email of [
      "me@example.com",
      "noreply@anthropic.com",
      "1+me@users.noreply.github.com",
      "git@github.com",
      "128x128@2x.png",
    ]) {
      expect(isHarmlessEmail(email), email).toBe(true);
      expect(rules(email), email).toEqual([]);
    }
    expect(isHarmlessEmail(["me", "notexample.com"].join("@"))).toBe(false);
    expect(isHarmlessEmail(["noreply.jo", "acme.co"].join("@"))).toBe(false);
  });

  test("home folders in all the ways they're written", () => {
    const user = "jdoe";
    for (const path of [
      HOME,
      `/home/${user}/x`,
      `/Users/me-${user}`,
      `C:\\Users\\${user}`,
      `C:\\\\Users\\\\${user}`,
      `\\/Users\\/${user}`,
      `%2FUsers%2F${user}`,
      `~/.claude/projects/-Users-${user}-code`,
      `file:///Users/${user}`,
    ]) {
      expect(rules(path), path).toEqual(["home folder"]);
    }
    for (const path of [
      "/Users/me/code",
      "/home/me",
      "/Users/x",
      "In /Users/me.",
      "/users/octocat",
      "/Users/<name>",
      "~/code",
      "src/home/page.ts",
    ]) {
      expect(rules(path), path).toEqual([]);
    }
  });

  test("private words: alone or in a name, not inside another word", () => {
    for (const text of [
      "Zorblax",
      "a zorblax.",
      "zorblax-api",
      "zorblax_api",
      "ZorblaxApi",
      "getZorblax",
      "ZORBLAXApi",
    ]) {
      expect(rules(text, WORDS), text).toEqual(["private word"]);
    }
    for (const text of ["zorblaxed", "azorblax", "ZORBLAXED"]) expect(rules(text, WORDS), text).toEqual([]);
    for (const text of ["Quux Corp", "quux-corp", "QuuxCorp"])
      expect(rules(text, WORDS), text).toEqual(["private word"]);
    expect(rules("ZX-12", WORDS)).toEqual(["private word"]);
    expect(rules("zx-12", WORDS)).toEqual([]);
  });

  test("text in UTF-16, and letters with accents written either way", () => {
    expect(rules([..."zorblax"].join("\0"), WORDS)).toEqual(["private word"]);
    expect(rules("Zoe\u0301", "zo\u00e9")).toEqual(["private word"]);
  });

  test("a very long line stays quick", () => {
    const start = Date.now();
    findInLine(`${"a".repeat(1_000_000)}@`, parseWords(WORDS));
    expect(Date.now() - start).toBeLessThan(2000);
  });
});

test("a list that can't be read is an error that doesn't repeat it", () => {
  expect(() => parseWords("ok\n/zorblax(/")).toThrow(/^Line 2 of the private list isn't a valid regular expression\.$/);
  expect(() => parseWords("/x*/")).toThrow("matches everything");
  expect(() => parseAllowed("zorblax is fine")).toThrow("Line 1");
});

test("in a merge's diff, only lines that none of its parents have", () => {
  const diff = ["commit c1", "diff --combined a.ts", "@@@ -1,1 -1,1 +1,3 @@@", "+ theirs", " +ours", "++new", "- gone"];
  const lines = [...readDiff(diff)].filter((it) => it.kind === "line");
  expect(lines).toEqual([{ kind: "line", commit: "c1", path: "a.ts", number: 3, text: "new" }]);
});

// Each runs git and node many times, slow while Rust compiles beside it.
describe("a push from a clone with the check on", { timeout: 30_000 }, () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), "leak-check.mjs");
  let root, repo, env;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "leak-check-")));
    repo = join(root, "repo");
    env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
    Object.assign(env, {
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
      KODA_PRIVATE_WORDS: join(root, "words.txt"),
    });
    for (const who of ["AUTHOR", "COMMITTER"]) {
      env[`GIT_${who}_NAME`] = "me";
      env[`GIT_${who}_EMAIL`] = "me@example.com";
    }
    writeFileSync(join(root, "words.txt"), WORDS);
    git(root, "init", "-q", "--bare", "remote.git");
    git(root, "init", "-q", "-b", "master", "repo");
    mkdirSync(join(repo, "scripts"));
    copyFileSync(script, join(repo, "scripts/leak-check.mjs"));
    git(repo, "remote", "add", "origin", join(root, "remote.git"));
    commit("start");
    check("--install");
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, stdio: "pipe" }).toString().trim();
  const write = (path, text) => writeFileSync(join(repo, path), text);
  function commit(message) {
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "--allow-empty", "-m", message);
  }
  function check(...args) {
    const run = spawnSync("node", ["scripts/leak-check.mjs", ...args], { cwd: repo, env, encoding: "utf8" });
    return { ok: run.status === 0, said: run.stdout + run.stderr };
  }
  function push(cwd = repo, ...args) {
    const run = spawnSync("git", ["push", "origin", ...(args.length ? args : ["HEAD"])], {
      cwd,
      env,
      encoding: "utf8",
    });
    return { ok: run.status === 0, said: run.stderr };
  }
  const stopped = (...says) => {
    const { ok, said } = push();
    expect(ok, said).toBe(false);
    for (const part of says) expect(said).toContain(part);
    return said;
  };

  test("a clean one goes through, and so does the next, and deleting a branch", () => {
    write("a.txt", "/Users/me me@example.com\n");
    commit("clean");
    expect(push()).toMatchObject({ ok: true });
    commit("more");
    const { ok, said } = push();
    expect(ok).toBe(true);
    expect(said).toContain("nothing found in the 1 commit being pushed");
    expect(push(repo, "HEAD:refs/heads/other").ok).toBe(true);
    expect(push(repo, ":other").ok).toBe(true);
  });

  test("a token, an email, a home folder and a private word in a file, with file, line and rule", () => {
    write("a.txt", `fine\n${TOKEN}\n${EMAIL}\n${HOME}\nthe Zorblax\n`);
    commit("planted");
    const said = stopped("a.txt:2", "GitHub token", "a.txt:3", "email address", "a.txt:4", "home folder", "a.txt:5");
    expect(said).toContain("line 2 of your list");
    expect(said).not.toContain(TOKEN);
    expect(said).not.toMatch(/zorblax/i);
  });

  test("a word in a commit message", () => {
    commit("fine\n\nFor zorblax");
    stopped("message, line 3", "private word");
  });

  test("a word in an earlier commit that a later one takes out", () => {
    write("a.txt", "zorblax\n");
    commit("in");
    write("a.txt", "nothing\n");
    commit("out");
    expect(check("--tree").ok).toBe(true);
    stopped("a.txt:1 (commit ", "private word");
  });

  test("an author's or committer's email", () => {
    env.GIT_AUTHOR_EMAIL = ["jo", "jos-mac.local"].join("@");
    commit("mine");
    stopped("author", "email address");
  });

  test("file names, with odd characters too, and files for secrets", () => {
    write('zorblax "é" x.txt', "");
    write(".env", "");
    commit("names");
    stopped('the file name zorblax "é" x.txt', "the file name .env", "file for secrets");
  });

  test("files that git shows as binary or that an attribute hides", () => {
    write("a.bin", Buffer.concat([Buffer.from([0, 255, 10]), Buffer.from("zorblax\n")]));
    write("b.txt", "zorblax\n");
    write(".gitattributes", "b.txt -diff\n");
    commit("hidden");
    stopped("a.bin:2", "b.txt:1");
  });

  test("a line added while merging", () => {
    git(repo, "checkout", "-q", "-b", "side");
    write("a.txt", "side\n");
    commit("side");
    git(repo, "checkout", "-q", "master");
    commit("other");
    git(repo, "merge", "-q", "--no-commit", "--no-ff", "side");
    write("a.txt", "side\nzorblax\n");
    commit("merge");
    stopped("a.txt:2");
  });

  test("a branch's name, and a tag's message", () => {
    expect(push(repo, "HEAD:refs/heads/zorblax-fix").said).toContain("the name zorblax-fix");
    git(repo, "tag", "-a", "v1", "-m", "for zorblax");
    expect(push(repo, "v1")).toMatchObject({ ok: false, said: expect.stringContaining("message, line 1") });
  });

  test("what an old remote had doesn't count as published on a new one", () => {
    write("a.txt", "zorblax\n");
    commit("private then");
    git(repo, "push", "-q", "--no-verify", "origin", "master");
    commit("next");
    expect(push().ok).toBe(true);
    git(root, "init", "-q", "--bare", "new.git");
    git(repo, "remote", "set-url", "origin", join(root, "new.git"));
    commit("and next");
    stopped("a.txt:1");
  });

  test("a false match allowed by its code, once that's committed", () => {
    write("a.txt", "zorblax\n");
    commit("harmless");
    const [, code] = /\[([0-9a-f]{16})\]/.exec(stopped("private word"));
    write(".leak-check-allow", `${code}  a word in general use\n`);
    stopped("private word");
    commit("allow it");
    expect(push()).toMatchObject({ ok: true });
    // Only that line of that file.
    appendFileSync(join(repo, "a.txt"), "zorblax again\n");
    commit("another");
    stopped("a.txt:2");
  });

  test("no private list: says so, and the rest is still checked", () => {
    delete env.KODA_PRIVATE_WORDS;
    env.HOME = root;
    write("a.txt", "zorblax\n");
    commit("word");
    expect(push()).toMatchObject({ ok: true, said: expect.stringContaining("no private list at") });
    write("a.txt", `${EMAIL}\n`);
    commit("email");
    stopped("email address");
  });

  test("anything that goes wrong stops it", () => {
    writeFileSync(join(root, "words.txt"), "/(/\n");
    stopped("isn't a valid regular expression");
    rmSync(join(root, "words.txt"));
    stopped("Can't read the private list");
    writeFileSync(join(root, "words.txt"), WORDS);
    write(".leak-check-allow", "whatever\n");
    commit("bad allow");
    stopped("Line 1 of .leak-check-allow");
    write("scripts/leak-check.mjs", "syntax error(");
    expect(push().ok).toBe(false);
  });

  test("from a worktree too, and a branch without the script can't be pushed", () => {
    const tree = join(root, "tree");
    git(repo, "worktree", "add", "-q", tree, "-b", "work");
    expect(push(tree).ok).toBe(true);
    writeFileSync(join(tree, "a.txt"), "zorblax\n");
    git(tree, "add", "-A");
    git(tree, "commit", "-q", "-m", "x");
    expect(push(tree)).toMatchObject({ ok: false, said: expect.stringContaining("a.txt:1") });
    rmSync(join(tree, "scripts"), { recursive: true });
    expect(push(tree)).toMatchObject({ ok: false, said: expect.stringContaining("before the leak check") });
  });

  test("turning it on leaves another hook, and hooks kept elsewhere, alone", () => {
    const hook = join(repo, ".git/hooks/pre-push");
    expect(check("--install").ok).toBe(true);
    writeFileSync(hook, "#!/bin/sh\n");
    expect(check("--install")).toMatchObject({ ok: false, said: expect.stringContaining("already another") });
    expect(readFileSync(hook, "utf8")).toBe("#!/bin/sh\n");
    git(repo, "config", "core.hooksPath", join(root, "shared-hooks"));
    expect(check("--install")).toMatchObject({ ok: false, said: expect.stringContaining("core.hooksPath") });
  });

  test("by hand: what origin doesn't have, and the whole tree", () => {
    write("a.txt", "zorblax\n");
    commit("word");
    expect(check()).toMatchObject({
      ok: false,
      said: expect.stringContaining("the 2 commits that origin doesn't have"),
    });
    expect(check("--tree")).toMatchObject({ ok: false, said: expect.stringContaining("a.txt:1") });
    expect(check("--tre").ok).toBe(false);
  });
});
