// `npm run leak-check`: stop a push that would publish something private.
//
//   npm run leak-check                what pushing this branch to origin would publish
//   npm run leak-check -- --tree      every file of the last commit, or `--tree <commit>`
//   npm run leak-check -- --install   run it before every push from this clone and its worktrees
//
// It looks at everything a push sends: each new commit's added lines, file names,
// message and people, not only what the last commit looks like. Any doubt (git
// fails, a list can't be read) stops the push: only a finished, clean check passes.
//
// How to use it, the private list and allowing a false match: docs/dev/leak-check.md.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ALLOW_FILE = ".leak-check-allow";
const HOOK_MARK = "# Koda's leak check";
const MOST_SHOWN = 40;

// ---- What counts as a leak

const TOKENS = [
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/],
  ["GitHub token", /\bgh[oprsu]_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}/],
  ["GitLab token", /\bglpat-[\w-]{20,}/],
  ["Anthropic key", /\bsk-ant-[\w-]{20,}/],
  ["OpenAI key", /\bsk-(?:proj-|svcacct-|admin-)[\w-]{20,}|\bsk-[A-Za-z0-9]{32,}/],
  ["AWS key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["Google key", /\bAIza[\w-]{35}|\bGOCSPX-[\w-]{20,}|\bya29\.[\w-]{20,}/],
  ["Slack token", /\bxox[a-z]-[\w-]{10,}|\bxapp-[\w-]{10,}|hooks\.slack\.com\/services\/\w+\/\w+\/\w+/],
  ["Stripe key", /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9]{20,}/],
  ["npm token", /\bnpm_[A-Za-z0-9]{30,}/],
  ["PyPI token", /\bpypi-[\w-]{40,}/],
  ["Atlassian token", /\bATATT3[\w=-]{20,}/],
  ["Notion token", /\bntn_[A-Za-z0-9]{30,}|\bsecret_[A-Za-z0-9]{40,}/],
  ["Linear key", /\blin_(?:api|oauth)_[A-Za-z0-9]{20,}/],
  ["Figma token", /\bfig[dou]_[\w-]{20,}/],
  ["Hugging Face token", /\bhf_[A-Za-z0-9]{30,}/],
  ["SendGrid key", /\bSG\.[\w-]{16,}\.[\w-]{16,}/],
  ["JSON web token", /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/],
  ["password in an address", /:\/\/[^\s/:@"'`<>]{1,100}:[^\s/:@"'`<>${}]{3,200}@/],
];

/** `apiKey: "…"` and the like, for keys with no format of their own. */
const ASSIGNED =
  /(?:api_?-?key|secret|token|passw(?:or)?d|credential)[\w-]{0,40}["']?\s{0,5}[:=]\s{0,5}["'`]([\w+/=.~-]{20,})["'`]/gi;

/** Files that are secrets whatever is in them. */
const SECRET_FILE =
  /(?:^|\/)(?:\.env(?!\.(?:example|sample|template)$)(?:\.[^/]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:pem|p12|pfx|p8|keychain(?:-db)?))$/i;

// The lookbehinds let a match start only where a word does, so a long line without one stays quick.
const EMAIL = /(?<![\w.%+-])[\w.%+-]+@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?\.[A-Za-z]{2,}/g;

/** /Users/name, /home/name, C:\Users\name, their escaped forms, and Claude Code's -Users-name-code. */
const HOME =
  /(?:(?:\\?\/|%2[Ff]|\\{1,2})Users(?:\\?\/|%2[Ff]|\\{1,2})|(?<![\w.~-])\\?\/home\\?\/)([A-Za-z0-9][\w.-]*)|(?<!\w)-(?:Users|home)-([A-Za-z0-9][\w.]*)/g;
const MADE_UP_USERS = new Set(
  "me meg x you someone somebody user username name yourname your_name shared runner example".split(" "),
);

/** Addresses that are nobody's: noreply ones, the reserved example domains, and `git@host` in a clone address. */
export function isHarmlessEmail(email) {
  const at = email.lastIndexOf("@");
  const name = email.slice(0, at).toLowerCase();
  const host = email.slice(at + 1).toLowerCase();
  return (
    name === "git" ||
    /^(?:no-?reply|do-?not-?reply)$/.test(name) ||
    /^(?:[\w-]+\.)*noreply\.github\.com$/.test(host) ||
    /(?:^|\.)example\.(?:com|org|net)$/.test(host) ||
    /\.(?:example|test|invalid)$/.test(host) ||
    // icon@2x.png
    /^\d+x\.(?:png|jpe?g|gif|webp)$/.test(host)
  );
}

// ---- The private list

const LETTER = /\p{L}/u;
const isLetter = (c) => !!c && LETTER.test(c);
const isUpper = (c) => isLetter(c) && c !== c.toLowerCase();
const isLower = (c) => isLetter(c) && !isUpper(c);

/** Whether a word can start or end at `i`: beside anything but a letter, or where a name's next part starts (getAcme, HTTPAcme). */
function isEdge(text, i) {
  if (!isLetter(text[i - 1]) || !isLetter(text[i])) return true;
  return isUpper(text[i]) && (isLower(text[i - 1]) || isLower(text[i + 1]));
}

/** The list's entries, each with its line number, which is all a report says of it. */
export function parseWords(text) {
  const words = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const entry = raw.trim().normalize("NFC");
    if (!entry || entry.startsWith("#")) return;
    const line = i + 1;
    const pattern = /^\/(.+)\/(i?)$/.exec(entry);
    if (pattern) {
      let regex;
      try {
        regex = new RegExp(pattern[1], `u${pattern[2]}`);
      } catch {
        // Not the error's own words: they have the entry in them.
        throw new Error(`Line ${line} of the private list isn't a valid regular expression.`);
      }
      if (regex.test("")) throw new Error(`Line ${line} of the private list matches everything.`);
      words.push({ line, matches: (t) => regex.test(t) });
      return;
    }
    const source = entry
      .split(/\s+/)
      .map((part) => part.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&"))
      .join("[\\s_.-]*");
    const regex = new RegExp(source, "giu");
    words.push({
      line,
      matches: (t) => {
        regex.lastIndex = 0;
        for (let m; (m = regex.exec(t)); regex.lastIndex = m.index + 1) {
          if (isEdge(t, m.index) && isEdge(t, m.index + m[0].length)) return true;
        }
        return false;
      },
    });
  });
  return words;
}

/** Where the private list is, and its entries: null when there is none. */
function readWords() {
  const chosen = process.env.KODA_PRIVATE_WORDS;
  const path = chosen || join(homedir(), ".config", "koda", "private-words.txt");
  // A list that was asked for by name and isn't there is a mistake, not a choice.
  if (!chosen && !existsSync(path)) return { path, words: null };
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`Can't read the private list at ${path} (${e.code ?? e}).`, { cause: e });
  }
  return { path, words: parseWords(text) };
}

// ---- Looking at one line

/** What's wrong with a line of text: `rule`, and `shown` when the match can be repeated on screen. */
export function findInLine(raw, words = []) {
  // Without the NULs, UTF-16 text reads as plain text.
  const line = raw.replaceAll("\0", "").normalize("NFC");
  const found = [];
  for (const [rule, regex] of TOKENS) if (regex.test(line)) found.push({ rule });
  if (!found.length) {
    for (const [, value] of line.matchAll(ASSIGNED)) {
      if (/\d/.test(value) && /[a-z]/i.test(value) && new Set(value).size >= 10) {
        found.push({ rule: "password or key" });
        break;
      }
    }
  }
  if (line.includes("@")) {
    // In a picture's bytes a few characters around an @ are chance.
    const least = line.includes("\uFFFD") ? 10 : 0;
    const emails = [...line.matchAll(EMAIL)].map((m) => m[0]);
    const real = emails.filter((e) => e.length >= least && !isHarmlessEmail(e));
    if (real.length) found.push({ rule: "email address", shown: real.join(", ") });
  }
  const homes = [...line.matchAll(HOME)].filter(
    // A full stop after it can be the sentence's.
    (m) => !MADE_UP_USERS.has((m[1] ?? m[2]).toLowerCase().replace(/[.-]+$/, "")),
  );
  if (homes.length) found.push({ rule: "home folder", shown: homes.map((m) => m[0]).join(", ") });
  const hits = words.filter((w) => w.matches(line)).map((w) => w.line);
  if (hits.length) found.push({ rule: "private word", shown: `line ${hits.join(", ")} of your list` });
  return found;
}

/**
 * What `.leak-check-allow` names a match by. It has the rule and the whole line, never
 * the private word: a hash of a single word could be guessed.
 */
export function fingerprint(rule, place, line) {
  return createHash("sha256").update([rule, place, line.trim()].join("\0")).digest("hex").slice(0, 16);
}

/** The allowed fingerprints: one per line, then why. */
export function parseAllowed(text) {
  const allowed = new Set();
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const m = /^([0-9a-f]{16})\s+\S/.exec(line);
    if (!m) throw new Error(`Line ${i + 1} of ${ALLOW_FILE} isn't "<16 characters>  <why>".`);
    allowed.add(m[1]);
  });
  return allowed;
}

// ---- Asking git

/** Git, as what's really stored: no replaced objects. An error or a cut-off answer throws. */
function git(args, input) {
  return execFileSync("git", ["--no-replace-objects", "-c", "core.quotePath=false", ...args], {
    input: input ?? "",
    maxBuffer: 1024 ** 3,
    stdio: ["pipe", "pipe", "pipe"],
  });
}
const gitText = (args, input) => git(args, input).toString("utf8").trim();

/** Every line of a buffer. Not one big string: a first push can be larger than a string can. */
function* linesOf(buffer) {
  for (let at = 0; at < buffer.length;) {
    let end = buffer.indexOf(10, at);
    if (end < 0) end = buffer.length;
    yield buffer.toString("utf8", at, end);
    at = end + 1;
  }
}

// Each says no to a setting or attribute that could hide lines: --text for files marked binary or -diff.
const DIFF = [
  "--patch",
  "--unified=0",
  "--text",
  "--no-prefix",
  "--no-renames",
  "--no-ext-diff",
  "--no-textconv",
  "--no-color",
  "--submodule=short",
  "--ignore-submodules=none",
];

const ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };

/** A path as git prints it: in quotes, with escapes, when it has odd characters. */
function unquote(path) {
  if (!path.startsWith('"')) return path;
  return path
    .slice(1, -1)
    .replace(/\\([0-7]{3}|.)/g, (_, c) => String.fromCharCode(c.length === 3 ? parseInt(c, 8) : ESCAPES[c]));
}

/**
 * The added lines and file names in git's diffs. In a merge's (combined) diff only lines
 * that are in none of its parents count: the others came with a parent, which is checked
 * itself or already published.
 */
export function* readDiff(lines) {
  let commit = null;
  let path = null;
  let columns = 0;
  let number = 0;
  for (const line of lines) {
    if (line.startsWith("commit ")) {
      commit = line.slice(7);
      yield { kind: "commit", commit };
    } else if (line.startsWith("diff --")) {
      // Without prefixes or renames "diff --git" has the same path twice.
      const both = /^diff --git (.*)$/.exec(line);
      path = unquote(both ? both[1].slice(0, (both[1].length - 1) / 2) : line.replace(/^diff --\w+ /, ""));
      columns = 0;
      yield { kind: "file", commit, path };
    } else if (line.startsWith("@@")) {
      const m = /^(@@+) .*?\+(\d+)(?:,\d+)? @@/.exec(line);
      if (!m) throw new Error(`Can't read git's diff of ${path}.`);
      columns = m[1].length - 1;
      number = Number(m[2]);
    } else if (columns && /^[+ -]/.test(line)) {
      const marks = line.slice(0, columns);
      if (marks.includes("-")) continue;
      if (!marks.includes(" ")) yield { kind: "line", commit, path, number, text: line.slice(columns) };
      number++;
    }
  }
}

// ---- The check

/** Collects matches, each once however many commits have it. */
class Check {
  constructor(words) {
    this.words = words;
    this.found = new Map();
    this.commits = 0;
  }

  /** `place` is the file, or what part of a commit it is; `where` is how to find it. */
  text(text, place, where) {
    for (const { rule, shown } of findInLine(text, this.words)) this.add(rule, shown, text, place, where);
  }

  add(rule, shown, text, place, where) {
    const id = fingerprint(rule, place, text);
    const seen = this.found.get(id);
    if (seen) seen.more++;
    else this.found.set(id, { id, rule, shown, where, more: 0 });
  }

  diff(buffer) {
    let commits = 0;
    const names = new Set();
    for (const it of readDiff(linesOf(buffer))) {
      const inCommit = it.commit ? ` (commit ${it.commit.slice(0, 9)})` : "";
      if (it.kind === "commit") commits++;
      else if (it.kind === "line") this.text(it.text, it.path, `${it.path}:${it.number}${inCommit}`);
      else if (!names.has(it.path)) {
        names.add(it.path);
        const where = `the file name ${it.path}${inCommit}`;
        this.text(it.path, "file name", where);
        if (SECRET_FILE.test(it.path)) this.add("file for secrets", undefined, it.path, "file name", where);
      }
    }
    return commits;
  }

  /** A commit or tag as it's stored: who made it, and its message. */
  object(sha, type, raw) {
    const name = `${type} ${sha.slice(0, 9)}`;
    const split = raw.indexOf("\n\n");
    const head = split < 0 ? raw : raw.slice(0, split);
    const message = split < 0 ? "" : raw.slice(split + 2);
    let signature = false;
    for (const line of head.split("\n")) {
      signature = line.startsWith("gpgsig") || (signature && line.startsWith(" "));
      if (signature) continue;
      const person = /^(author|committer|tagger) (.*?) ?<(.*)> \d+ [+-]\d+$/.exec(line);
      if (!person) {
        this.text(line, `${type} header`, `${name}'s header`);
        continue;
      }
      const [, role, who, email] = person;
      this.text(who, role, `${name}'s ${role} name`);
      // Stricter than in a file: git makes one up from the user's and the Mac's name when no email is set.
      if (!isHarmlessEmail(email)) this.add("email address", email, email, role, `${name}'s ${role}`);
      else this.text(email, role, `${name}'s ${role}`);
    }
    message.split("\n").forEach((line, i) => this.text(line, `${type} message`, `${name}'s message, line ${i + 1}`));
  }

  /** Every commit that's in `tips` and not in `known`. */
  history(tips, known) {
    const revisions = [...tips, ...known.map((sha) => `^${sha}`)].join("\n") + "\n";
    const commits = gitText(["rev-list", "--stdin"], revisions).split("\n").filter(Boolean);
    if (!commits.length) return;
    const raw = git(["cat-file", "--batch"], commits.join("\n") + "\n");
    let at = 0;
    for (const sha of commits) {
      const end = raw.indexOf(10, at);
      const [name, type, size] = raw.toString("utf8", at, end).split(" ");
      if (name !== sha || type !== "commit") throw new Error(`Can't read commit ${sha}.`);
      this.object(sha, type, raw.toString("utf8", end + 1, end + 1 + Number(size)));
      at = end + 1 + Number(size) + 1;
    }
    const log = ["log", "--stdin", "--format=commit %H", "--no-show-signature", "--diff-merges=combined"];
    const read = this.diff(git([...log, ...DIFF], revisions));
    if (read !== commits.length) throw new Error(`Git showed ${read} of ${commits.length} commits.`);
    this.commits += commits.length;
  }

  tree(revision) {
    const empty = gitText(["hash-object", "-t", "tree", "--stdin"]);
    this.diff(git(["diff", ...DIFF, empty, revision]));
  }

  /** What's left after the allowed ones. */
  left(allowed) {
    return [...this.found.values()].filter((f) => !allowed.has(f.id));
  }
}

/** The allowed matches as they are in a commit, so that allowing one shows in what's pushed. */
function allowedIn(commit) {
  if (!gitText(["ls-tree", commit, "--", ALLOW_FILE])) return new Set();
  return parseAllowed(git(["show", `${commit}:${ALLOW_FILE}`]).toString("utf8"));
}

/** The commits and tags this clone has, of the ones named. */
function present(shas) {
  if (!shas.length) return [];
  const answers = gitText(["cat-file", "--batch-check"], shas.join("\n") + "\n").split("\n");
  return answers.filter((a) => / (?:commit|tag) \d+$/.test(a)).map((a) => a.split(" ")[0]);
}

/**
 * What the remote has now, asked of the remote itself. The clone's own origin/… can't
 * say: after origin is pointed at another repo they're still the old one's.
 */
function published(url) {
  const listed = gitText(["ls-remote", "--", url]).split("\n").filter(Boolean);
  return present([...new Set(listed.map((l) => l.split("\t")[0]))]);
}

/** Check a push, given as git gives it to a pre-push hook: "local ref, sha, remote ref, sha" lines. */
function checkPush(url, pushed, words) {
  const updates = pushed
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split(" "))
    .filter(([, sha]) => !/^0+$/.test(sha)); // Deleting a branch publishes nothing.
  if (!updates.length) return { left: [], commits: 0 };
  const known = published(url);
  const left = new Map();
  let commits = 0;
  for (const [, sha, ref] of updates) {
    const check = new Check(words);
    const name = ref.replace(/^refs\/(?:heads|tags)\//, "");
    check.text(name, "branch or tag name", `the name ${name}`);
    let tip = sha;
    for (let type; (type = gitText(["cat-file", "-t", tip])) !== "commit";) {
      if (type !== "tag") throw new Error(`${name} is a ${type}, which this can't check.`);
      const raw = git(["cat-file", "tag", tip]).toString("utf8");
      check.object(tip, "tag", raw);
      tip = /^object (\w+)/.exec(raw)[1];
    }
    check.history([tip], known);
    commits += check.commits;
    for (const f of check.left(allowedIn(tip))) left.set(f.id, f);
  }
  return { left: [...left.values()], commits };
}

// ---- Turning it on

/** One hook for the clone and all its worktrees. It runs the script of the worktree that pushes. */
const HOOK = `#!/bin/sh
${HOOK_MARK}: scripts/leak-check.mjs, turned on with \`npm run leak-check -- --install\`.
# Delete this file to turn it off.
script="$(git rev-parse --show-toplevel)/scripts/leak-check.mjs"
if [ ! -f "$script" ]; then
  echo "Push stopped: this branch is from before the leak check, so it can't be checked. Rebase it onto master." >&2
  exit 1
fi
if ! command -v node >/dev/null; then
  echo "Push stopped: the leak check needs node, which isn't on this shell's PATH." >&2
  exit 1
fi
exec node "$script" --pre-push "$@"
`;

function install() {
  const common = realpathSync(resolve(gitText(["rev-parse", "--git-common-dir"])));
  const folder = resolve(gitText(["rev-parse", "--git-path", "hooks"]));
  mkdirSync(folder, { recursive: true });
  // core.hooksPath can point at hooks that other repos share, or at a folder that's in the repo.
  if (!realpathSync(folder).startsWith(common + sep)) {
    throw new Error(
      `This clone's hooks are in ${folder} (core.hooksPath), so nothing was changed. ` +
        `Call "node scripts/leak-check.mjs --pre-push" with the hook's arguments and input from the pre-push hook there.`,
    );
  }
  const hook = join(folder, "pre-push");
  if (existsSync(hook) && !readFileSync(hook, "utf8").includes(HOOK_MARK)) {
    throw new Error(`There is already another pre-push hook, so nothing was changed: ${hook}`);
  }
  writeFileSync(hook, HOOK);
  chmodSync(hook, 0o755);
  console.log("On: every push from this clone and its worktrees is checked first.");
  console.log(`To turn it off, delete ${hook}`);
  const { path, words } = readWords();
  if (!words) console.log(`You have no private list yet: put one at ${path} (see docs/dev/leak-check.md).`);
}

// ---- The command

function report(left, what, { path, words }) {
  if (!words) console.error(`Leak check: no private list at ${path}, so private words weren't looked for.`);
  else if (!words.length) console.error(`Leak check: the private list at ${path} is empty.`);
  if (!left.length) {
    console.error(`Leak check: nothing found in ${what}.`);
    return true;
  }
  console.error(`\nLeak check: ${left.length} ${left.length === 1 ? "match" : "matches"} in ${what}.\n`);
  for (const f of left.slice(0, MOST_SHOWN)) {
    console.error(`  ${f.where}${f.more ? `, and ${f.more} more` : ""}`);
    console.error(`    ${f.rule}${f.shown ? `: ${f.shown}` : ""}   [${f.id}]`);
  }
  if (left.length > MOST_SHOWN) console.error(`  … and ${left.length - MOST_SHOWN} more`);
  console.error(`
A commit is published as it is: to take something out, change the commit that has it
(git commit --amend, git rebase), as removing it in a later one leaves it readable.
Not a leak? Add its [code] and why to ${ALLOW_FILE}, and commit that.
`);
  return false;
}

const count = (n) => `${n} ${n === 1 ? "commit" : "commits"}`;

function main([mode, ...args]) {
  if (mode === "--install") {
    install();
    return true;
  }
  const list = readWords();
  const words = list.words ?? [];
  if (mode === "--pre-push") {
    if (!args[1]) throw new Error("--pre-push is for git's hook, which gives it the remote.");
    const { left, commits } = checkPush(args[1], readFileSync(0, "utf8"), words);
    return report(left, `the ${count(commits)} being pushed`, list);
  }
  if (mode === "--tree") {
    const commit = gitText(["rev-parse", "--verify", "--end-of-options", `${args[0] ?? "HEAD"}^{commit}`]);
    const check = new Check(words);
    check.tree(commit);
    return report(check.left(allowedIn(commit)), `the files of commit ${commit.slice(0, 9)}`, list);
  }
  if (mode) throw new Error(`Unknown option ${mode}. There are --tree and --install.`);
  const url = gitText(["remote", "get-url", "--push", "origin"]);
  const head = gitText(["rev-parse", "HEAD"]);
  const branch = gitText(["rev-parse", "--abbrev-ref", "HEAD"]);
  const { left, commits } = checkPush(url, `HEAD ${head} refs/heads/${branch} 0\n`, words);
  return report(left, `the ${count(commits)} that origin doesn't have`, list);
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
  try {
    process.exitCode = main(process.argv.slice(2)) ? 0 : 1;
  } catch (e) {
    console.error(`\nLeak check stopped, so nothing counts as checked: ${e.stderr?.toString().trim() || e.message}\n`);
    process.exitCode = 1;
  }
}
