/**
 * File changes as Koda's diffs (`FileDiff`, src/lib/diff.ts): from patch hunks,
 * from two versions of a text, and what an edit that's still asking would do to
 * a file. Pure, and knows nothing of Claude Code's stream-json (protocol.ts
 * turns its tool calls into these).
 */
import { structuredPatch } from "diff";
import type { DiffLine, FileDiff, Hunk } from "../lib/diff";
import type { ProposedEdit } from "./model";

/** A hunk as patches have it: where it starts on each side, and its lines with their ` `, `+` or `-`. */
export interface PatchHunk {
  oldStart: number;
  newStart: number;
  lines: string[];
}

/** Comparing two texts gives up after this long (ms): they're then shown as wholly replaced. */
const DIFF_MS = 300;

/** Between hunks: the line numbers say where each is. */
const GAP = "⋯";

function fileDiff(path: string, status: FileDiff["status"], hunks: Hunk[]): FileDiff {
  const count = (type: DiffLine["type"]) =>
    hunks.reduce((n, h) => n + h.lines.filter((l) => l.type === type).length, 0);
  return { path, oldPath: null, status, binary: false, hunks, additions: count("add"), deletions: count("del") };
}

/** A change from patch hunks. `numbered` false leaves out line numbers that mean nothing. */
export function patchChange(
  path: string,
  patch: readonly PatchHunk[],
  opts: { created?: boolean; numbered?: boolean; header?: string } = {},
): FileDiff {
  const numbered = opts.numbered ?? true;
  const hunks = patch.map((p, i): Hunk => {
    let oldNo = p.oldStart;
    let newNo = p.newStart;
    const lines: DiffLine[] = [];
    for (const raw of p.lines) {
      // "\ No newline at end of file"
      if (raw.startsWith("\\")) continue;
      const type = raw[0] === "+" ? "add" : raw[0] === "-" ? "del" : "ctx";
      const old = type === "add" ? null : oldNo++;
      const now = type === "del" ? null : newNo++;
      lines.push({ type, old: numbered ? old : null, new: numbered ? now : null, text: raw.slice(1) });
    }
    return { header: i ? GAP : (opts.header ?? ""), lines };
  });
  return fileDiff(path, opts.created ? "added" : "modified", hunks);
}

const textLines = (text: string) => {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
};

/** A change between two versions of a text; `before` null for a new file. */
export function textChange(
  path: string,
  before: string | null,
  after: string,
  opts: { numbered?: boolean; header?: string } = {},
): FileDiff {
  const created = before === null;
  if (!before) {
    const lines = textLines(after).map((l) => `+${l}`);
    return patchChange(path, lines.length ? [{ oldStart: 1, newStart: 1, lines }] : [], { ...opts, created });
  }
  const patch = structuredPatch(path, path, before, after, undefined, undefined, { context: 3, timeout: DIFF_MS });
  const hunks = patch?.hunks ?? [
    {
      oldStart: 1,
      newStart: 1,
      lines: [...textLines(before).map((l) => `-${l}`), ...textLines(after).map((l) => `+${l}`)],
    },
  ];
  return patchChange(path, hunks, opts);
}

/** A notebook cell's source now, by its id or `cell-<index>`; null when it can't be found. */
function cellSource(notebook: string, id: string): string | null {
  try {
    const { cells } = JSON.parse(notebook) as { cells?: { id?: string; source?: string | string[] }[] };
    const index = /^cell-(\d+)$/.exec(id);
    const cell = cells?.find((c) => c.id === id) ?? (index ? cells?.[Number(index[1])] : undefined);
    if (cell?.source === undefined) return null;
    return Array.isArray(cell.source) ? cell.source.join("") : cell.source;
  } catch {
    return null;
  }
}

/** What heads a notebook cell's change. */
export const cellHeader = (mode: "replace" | "insert" | "delete", id?: string) =>
  mode === "insert" ? "New cell" : `${mode === "delete" ? "Delete cell" : "Cell"}${id ? ` ${id}` : ""}`;

/** A proposed edit's change. `complete` is false when what's there now couldn't be compared, and the diff can't say so. */
export interface Preview {
  change: FileDiff;
  complete: boolean;
}

/**
 * What an edit that asks would do to its file. `current` is what the file holds
 * now: null when there's none, undefined when it couldn't be read.
 */
export function previewEdit(edit: ProposedEdit, current: string | null | undefined): Preview {
  const now = current?.replace(/\r\n/g, "\n") ?? current;
  if (edit.kind === "write") {
    // Unread, the file may lose lines this can't show.
    if (now === undefined) return { change: textChange(edit.path, "", edit.content), complete: false };
    return { change: textChange(edit.path, now, edit.content), complete: true };
  }
  if (edit.kind === "cell") {
    const header = cellHeader(edit.mode, edit.cellId);
    const before = edit.mode === "insert" ? "" : now && edit.cellId ? cellSource(now, edit.cellId) : null;
    const after = edit.mode === "delete" ? "" : edit.source;
    return { change: textChange(edit.path, before ?? "", after, { header }), complete: before !== null };
  }
  // An edit of nothing into something makes the file.
  if (!now && edit.edits.length === 1 && !edit.edits[0].old)
    return { change: textChange(edit.path, now ?? null, edit.edits[0].new), complete: now !== undefined };
  let after = now ?? "";
  for (const e of edit.edits) {
    if (!e.old || !after.includes(e.old)) {
      // Not there as written (or the file wasn't read): the edits themselves, without their place in the file.
      const parts = edit.edits.map((x) => textChange(edit.path, x.old, x.new, { numbered: false }));
      const hunks = parts.flatMap((p) => p.hunks).map((h, i) => ({ ...h, header: i ? GAP : "" }));
      return { change: fileDiff(edit.path, "modified", hunks), complete: true };
    }
    // A function, so `$&` in the new text stays as it is.
    after = e.all ? after.split(e.old).join(e.new) : after.replace(e.old, () => e.new);
  }
  return { change: textChange(edit.path, now ?? "", after), complete: true };
}

/** A change's first `max` lines, and how many it has in all. The lines are the same objects. */
export function firstLines(change: FileDiff, max: number): { change: FileDiff; total: number } {
  const total = change.hunks.reduce((n, h) => n + h.lines.length, 0);
  if (total <= max) return { change, total };
  const hunks: Hunk[] = [];
  let left = max;
  for (const h of change.hunks) {
    if (left <= 0) break;
    hunks.push(h.lines.length <= left ? h : { ...h, lines: h.lines.slice(0, left) });
    left -= h.lines.length;
  }
  return { change: { ...change, hunks }, total };
}
