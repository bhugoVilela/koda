/**
 * A subtask's part of the plan's journal (log.jsonl, written by
 * src-tauri/koda-plans/src/journal.rs), in words that fit its own page: the
 * journal's lines name the subtask and its statuses as the CLI does.
 */

import { isObject, STATUS_LABEL, type NodeStatus } from "./stories";

export interface JournalLine {
  id: string;
  at: string;
  text: string;
  /** Short SHAs of the commits it's about. */
  commits: string[];
  /** The now line it set, to date the one that shows. */
  now?: string;
}

interface Entry {
  id: string;
  at: string;
  kind: string;
  text: string;
  role: string;
}

/** What's in the journal about a subtask, latest first. Lines that don't read are left out. */
export function subtaskJournal(log: string, node: string): JournalLine[] {
  const out: JournalLine[] = [];
  // The whole plan's journal can be long: only the lines that name the subtask are parsed.
  const name = JSON.stringify(node);
  for (const line of log.split("\n")) {
    if (!line.includes(name)) continue;
    try {
      const e: unknown = JSON.parse(line);
      if (!isObject(e) || e.subtask !== node || typeof e.at !== "string" || typeof e.text !== "string") continue;
      const role = isObject(e.by) && typeof e.by.role === "string" ? e.by.role : "";
      const kind = typeof e.kind === "string" ? e.kind : "";
      const id = typeof e.id === "string" ? e.id : `${e.at}-${out.length}`;
      out.push({ id, at: e.at, ...inWords({ id, at: e.at, kind, text: e.text, role }) });
    } catch {
      // A line cut short by a crash.
    }
  }
  return out.reverse();
}

const WHO: Record<string, string> = {
  user: "You",
  plan: "Planner",
  task: "Its Claude",
  assistant: "Assistant",
  outside: "Another Claude",
  github: "GitHub",
  koda: "Koda",
};

const FOR_PLANNER: Record<string, string> = {
  decision: "Decision",
  gotcha: "Gotcha",
  question: "Question",
  note: "Note",
  progress: "Progress",
};

/** Its first letter in upper case, but not a repo's (owner/repo#1). */
const capital = (s: string) => (/^\S+\//.test(s) ? s : s.charAt(0).toUpperCase() + s.slice(1));

function inWords({ kind, text, role }: Entry): Pick<JournalLine, "text" | "commits" | "now"> {
  const who = WHO[role] ?? "Claude";
  const plain = (t: string) => ({ text: t, commits: [] });
  if (kind === "message") {
    const m = /^→ (.+?): ([\s\S]*)$/.exec(text);
    if (!m) return plain(text);
    if (role !== "task") return plain(`${who}: ${m[2]}`);
    return plain(`To ${m[1] === "the plan's Claude" ? "the planner" : m[1]}: ${m[2]}`);
  }
  if (kind === "spec") return plain(`${who} wrote the spec`);
  if (kind === "memory") return plain(text.replace(/^Wrote its memory/, `${who} wrote its memory`));
  if (kind === "notes.left") return plain(text.replace(/^Left a note/, `${who} left a note`));
  if (kind === "subtask.added") return plain(`Added to the plan${role === "user" ? " by you" : ""}`);
  // `koda log` ones are for the planner.
  if (FOR_PLANNER[kind] && role !== "user") return plain(`${FOR_PLANNER[kind]}: ${text}`);
  return changes(text, role);
}

/** A change to the subtask: `"Title": todo → in_progress; step 1 "Build" done, abc1234; now: Testing`. */
function changes(text: string, role: string): Pick<JournalLine, "text" | "commits" | "now"> {
  const said = text.replace(/^"[\s\S]*?": (?=\w+ → |step |PR |now |now: |renamed )/, "");
  // The now line comes last, and may have a "; " of its own.
  const last = /(?:^|; )(?:now: ([\s\S]*)|now line cleared)$/.exec(said);
  const now = last?.[1];
  const parts = (last ? said.slice(0, last.index) : said).split(/; (?=step |PR |renamed )/).filter(Boolean);
  const commits: string[] = [];
  let nowSaid = false;
  const words = parts.map((part) => {
    const status = /^\w+ → (\w+)$/.exec(part);
    if (status) {
      const label = STATUS_LABEL[status[1] as NodeStatus] ?? status[1];
      if (now) {
        nowSaid = true;
        return `${label}: ${now}`;
      }
      const by = role === "plan" ? " by the planner" : role === "user" ? " by you" : "";
      return by ? `Marked ${label.toLowerCase()}${by}` : label;
    }
    const step =
      /^step (\d+) "([\s\S]*)" (todo|in_progress|done|blocked)(?: \(waiting on (.*)\))?(?:, ([0-9a-f, ]+))?$/.exec(
        part,
      );
    if (step) {
      if (step[5]) commits.push(...step[5].split(", "));
      const label = STATUS_LABEL[step[3] as NodeStatus].toLowerCase();
      return `Step ${step[1]} ${label}${step[4] ? ` on ${step[4]}` : ""}: ${step[2]}`;
    }
    const commit = /^step (\d+) "([\s\S]*)": ([0-9a-f, ]+)$/.exec(part);
    if (commit) {
      commits.push(...commit[3].split(", "));
      return `Step ${commit[1]} committed: ${commit[2]}`;
    }
    const added = /^step (\d+) added: "([\s\S]*)"(?: \(\w+\))?$/.exec(part);
    return added ? `Step ${added[1]} added: ${added[2]}` : capital(part);
  });
  if (now && !nowSaid) words.push(`Now: ${now}`);
  return {
    text: words.join("; ") || (last ? "Now line cleared" : capital(said)),
    commits,
    ...(now && { now }),
  };
}

/** Journal lines by day, as they come. */
export function byDay(lines: JournalLine[], day: (iso: string) => string): { day: string; lines: JournalLine[] }[] {
  const out: { day: string; lines: JournalLine[] }[] = [];
  for (const line of lines) {
    const d = day(line.at);
    if (out.at(-1)?.day !== d) out.push({ day: d, lines: [] });
    out.at(-1)!.lines.push(line);
  }
  return out;
}
