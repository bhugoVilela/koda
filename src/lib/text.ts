import type { PrKey } from "./types";

/**
 * Every PR reference in a pasted message, in order and without repeats:
 * GitHub PR links and `owner/repo#123`.
 */
export function extractPrRefs(text: string): PrKey[] {
  const re = /https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)|(?<![\w/.-])([\w.-]+)\/([\w.-]+)#(\d+)\b/g;
  const out: PrKey[] = [];
  for (const m of text.matchAll(re)) {
    const [owner, repo, num] = m[1] ? [m[1], m[2], m[3]] : [m[4], m[5], m[6]];
    const key = `${owner}/${repo}#${Number(num)}`;
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * Right-side line numbers that a review comment may target, per file, from
 * unified diff patches. GitHub refuses a whole review if one comment's line
 * is outside the diff.
 */
export function commentableLines(files: { filename: string; patch?: string }[]): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  for (const f of files) {
    const lines = new Set<number>();
    let right = 0;
    for (const row of (f.patch ?? "").split("\n")) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(row);
      if (hunk) {
        right = Number(hunk[1]);
        continue;
      }
      if (row.startsWith("-") || row.startsWith("\\")) continue;
      if (row.startsWith("+") || row.startsWith(" ") || row === "") {
        if (right > 0) lines.add(right);
        right++;
      }
    }
    out.set(f.filename, lines);
  }
  return out;
}

export function timeAgo(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** "16:18" */
export const timeOf = (iso: string): string =>
  new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** "Today", "15 Dec", or "15 Dec 2025" in another year. */
export function dayOf(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (d.toDateString() === now.toDateString()) return "Today";
  const year = d.getFullYear() === now.getFullYear() ? undefined : "numeric";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year });
}

/** When something happened, in short: "16:18" today, "15 Dec" before. */
export const whenOf = (iso: string, now = new Date()): string => {
  const day = dayOf(iso, now);
  return day === "Today" ? timeOf(iso) : day;
};

export const shortSha = (sha: string) => sha.slice(0, 7);

/**
 * The page that shows a Jira board's current sprint. A scrum board's own URL
 * opens on the active sprint, so a copied backlog or timeline link is
 * trimmed back to the board. Null when it isn't an https URL.
 */
export function jiraSprintUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  url.pathname = url.pathname.replace(/\/(backlog|timeline)\/?$/, "");
  return url.toString();
}

/** A path as a terminal types it for a dropped file: special characters escaped with a backslash. */
export function shellEscape(path: string): string {
  return path.replace(/([\s\\'"()&;$`!*?[\]{}<>|#~])/g, "\\$1");
}
