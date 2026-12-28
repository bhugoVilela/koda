import { pathExists, runOk } from "./native";
import { baseRef, ensureWorktree, worktreePath } from "./repos";
import type { PrSnapshot, Settings } from "./types";

export interface DiffLine {
  type: "ctx" | "add" | "del";
  /** Line number in the old file (ctx, del). */
  old: number | null;
  /** Line number in the new file (ctx, add). */
  new: number | null;
  text: string;
}

export interface Hunk {
  header: string;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  oldPath: string | null;
  status: "added" | "deleted" | "modified" | "renamed";
  binary: boolean;
  hunks: Hunk[];
  additions: number;
  deletions: number;
}

const unquote = (p: string) => (p.startsWith('"') && p.endsWith('"') ? JSON.parse(p) : p);
const strip = (p: string) => unquote(p).replace(/^[ab]\//, "");

/** Parse `git diff` output (unified, no color). */
export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  let file: FileDiff | null = null;
  let hunk: Hunk | null = null;
  let oldNo = 0;
  let newNo = 0;

  for (const raw of text.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      const m = /^diff --git (".*?"|\S+) (".*?"|\S+)$/.exec(raw);
      file = {
        path: m ? strip(m[2]) : raw.slice(11),
        oldPath: null,
        status: "modified",
        binary: false,
        hunks: [],
        additions: 0,
        deletions: 0,
      };
      files.push(file);
      hunk = null;
      continue;
    }
    if (!file) continue;
    if (!hunk) {
      if (raw.startsWith("new file mode")) file.status = "added";
      else if (raw.startsWith("deleted file mode")) file.status = "deleted";
      else if (raw.startsWith("rename from ")) {
        file.status = "renamed";
        file.oldPath = unquote(raw.slice(12));
      } else if (raw.startsWith("rename to ")) file.path = unquote(raw.slice(10));
      else if (raw.startsWith("Binary files ")) file.binary = true;
      else if (raw.startsWith("+++ ") && raw !== "+++ /dev/null") file.path = strip(raw.slice(4));
    }
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw);
    if (h) {
      oldNo = Number(h[1]);
      newNo = Number(h[2]);
      hunk = { header: raw, lines: [] };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) continue;
    if (raw.startsWith("+")) {
      hunk.lines.push({ type: "add", old: null, new: newNo++, text: raw.slice(1) });
      file.additions++;
    } else if (raw.startsWith("-")) {
      hunk.lines.push({ type: "del", old: oldNo++, new: null, text: raw.slice(1) });
      file.deletions++;
    } else if (raw.startsWith(" ")) {
      hunk.lines.push({ type: "ctx", old: oldNo++, new: newNo++, text: raw.slice(1) });
    }
    // "\ No newline at end of file" and blank separators are skipped.
  }
  return files;
}

const GENERATED = [
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|go\.sum|poetry\.lock|Gemfile\.lock|composer\.lock)$/,
  /\.min\.(js|css)$/,
  /\.map$/,
  /\.snap$/,
  /(^|\/)(dist|build|vendor|__generated__|generated)\//,
  /\.(pb|gen|generated)\.\w+$/,
];

/** Lockfiles, build output and generated code start collapsed. */
export const isGenerated = (path: string) => GENERATED.some((re) => re.test(path));

/** Diffs bigger than this start collapsed. */
export const LARGE_DIFF_LINES = 600;

/** New-side line numbers present in a file's diff. */
export const diffLines = (f: FileDiff) =>
  new Set(f.hunks.flatMap((h) => h.lines.filter((l) => l.new !== null).map((l) => l.new as number)));

async function worktreeFor(pr: PrSnapshot, settings: Settings) {
  const wt = await worktreePath(pr, settings);
  if (await pathExists(`${wt}/.git`)) return wt;
  return (await ensureWorktree(pr, settings)).worktree;
}

const diffCache = new Map<string, Promise<FileDiff[]>>();

/** The PR's diff at `sha`, as GitHub shows it: base...sha. */
export function loadDiff(pr: PrSnapshot, sha: string, settings: Settings): Promise<FileDiff[]> {
  const key = `${pr.key}@${sha}`;
  let p = diffCache.get(key);
  if (!p) {
    p = (async () => {
      const wt = await worktreeFor(pr, settings);
      const out = await runOk("git", [
        "-C",
        wt,
        "diff",
        "--no-color",
        "--no-ext-diff",
        "-M",
        `${baseRef(pr)}...${sha}`,
      ]);
      return parseDiff(out);
    })();
    p.catch(() => diffCache.delete(key));
    diffCache.set(key, p);
  }
  return p;
}

/** A whole file at `sha`. */
export async function loadFile(pr: PrSnapshot, sha: string, path: string, settings: Settings): Promise<string> {
  const wt = await worktreeFor(pr, settings);
  return runOk("git", ["-C", wt, "show", `${sha}:${path}`]);
}
