/**
 * The shell's editing keys in the bar's input: Ctrl-W, Ctrl-U, Ctrl-L, and
 * Ctrl-← / Ctrl-→ by a word. (macOS gives text boxes Ctrl-A, E, K, H and D
 * itself.) Which key and what it deletes are pure rules, tested; `editWith`
 * applies them to the box.
 */

/** An edit or a move in the box, or `clear`: the view (AssistantBar.tsx does it). */
export type ShellKey = "word" | "line" | "clear" | "left" | "right" | "select-left" | "select-right";

type Key = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

/** Which of the shell's keys this is, if any: Control and the key alone, or with ⇧ for the arrows (Caps Lock doesn't matter). */
export function shellKey(e: Key): ShellKey | null {
  if (!e.ctrlKey || e.metaKey || e.altKey) return null;
  if (e.key === "ArrowLeft") return e.shiftKey ? "select-left" : "left";
  if (e.key === "ArrowRight") return e.shiftKey ? "select-right" : "right";
  if (e.shiftKey) return null;
  const key = e.key.toLowerCase();
  return key === "w" ? "word" : key === "u" ? "line" : key === "l" ? "clear" : null;
}

/** The same keys as shortcuts are written (src/lib/shortcuts.ts): Koda's own leave them to the box while it has the focus. */
export const SHELL_SHORTCUTS: readonly string[] = [
  "Ctrl+W",
  "Ctrl+U",
  "Ctrl+L",
  "Ctrl+Left",
  "Ctrl+Right",
  "Ctrl+Shift+Left",
  "Ctrl+Shift+Right",
];

/**
 * What Ctrl-W ("word") or Ctrl-U ("line") deletes, as a range of `text`; null
 * when there's nothing to. A selection is deleted as it is. A word is what's
 * between whitespace (line breaks too), as in the shell: `src/a.ts` is one. A
 * line is one the user made with ⇧⏎, however many rows it wraps to.
 */
export function deletion(key: "word" | "line", text: string, start: number, end: number): [number, number] | null {
  if (start !== end) return [start, end];
  const before = text.slice(0, start);
  const from = key === "word" ? before.search(/\S*\s*$/) : before.lastIndexOf("\n") + 1;
  return from < start ? [from, start] : null;
}

/** Apply a key to the box, which has the focus: as the user's own edits, so ⌘Z undoes each. */
export function editWith(key: Exclude<ShellKey, "clear">, box: HTMLTextAreaElement) {
  if (key === "word" || key === "line") {
    const cut = deletion(key, box.value, box.selectionStart, box.selectionEnd);
    if (!cut) return;
    box.setSelectionRange(...cut);
    document.execCommand("delete");
    return;
  }
  // The same moves as ⌥← and ⌥→, so a word is macOS's here (`src/a.ts` is several).
  const select = key.startsWith("select");
  document.getSelection()?.modify(select ? "extend" : "move", key.endsWith("left") ? "left" : "right", "word");
}
