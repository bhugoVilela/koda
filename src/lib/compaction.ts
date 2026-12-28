/**
 * What the summary of a compacted conversation keeps, by role: Koda's text,
 * or the user's from Settings › Instructions. The hook that gives it to Claude
 * Code reads the saved setting itself (src-tauri/koda-plans/src/compaction.rs).
 */

import PLANNER_TEXT from "../../plan-files/compact/planner.md?raw";
import TASK_TEXT from "../../plan-files/compact/task.md?raw";
import type { Settings } from "./types";

export type CompactionKey = "plannerCompaction" | "taskCompaction";

export const KODA_COMPACTION: Record<CompactionKey, string> = {
  plannerCompaction: PLANNER_TEXT.trim(),
  taskCompaction: TASK_TEXT.trim(),
};

/** Claude Code takes this many characters from a hook, and leaves out the rest without a word. */
export const COMPACTION_LIMIT = 10_000;

/** The text in use: the user's, else Koda's. */
export const compactionText = (key: CompactionKey, settings: Pick<Settings, CompactionKey>) =>
  settings[key] ?? KODA_COMPACTION[key];

/**
 * What to save for a text as edited: null when it's Koda's, so Koda's newer
 * ones still arrive; "" when it was emptied, for no text at all.
 */
export function editedCompaction(key: CompactionKey, text: string): string | null {
  if (!text.trim()) return "";
  return text.trim() === KODA_COMPACTION[key] ? null : text;
}

/** How many characters are over what Claude Code takes; 0 when it fits. */
export const overLimit = (text: string) => Math.max(0, [...text].length - COMPACTION_LIMIT);
