/**
 * Keyboard shortcuts as text, like "Cmd+Shift+K" or "Ctrl+\\": modifiers, then
 * one key. The same text is the native menu's accelerator, and what a shortcut
 * is saved as. Pure functions; src/lib/actions.ts says which action has which.
 */

export type KeyPress = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

/** In the order macOS writes them. */
const MODIFIERS = [
  ["Ctrl", "⌃", "ctrlKey"],
  ["Alt", "⌥", "altKey"],
  ["Shift", "⇧", "shiftKey"],
  ["Cmd", "⌘", "metaKey"],
] as const;

/** Keys that aren't letters or digits: the place (`code`) each is at on a US keyboard, and how it's shown. */
const NAMED: Record<string, { codes: string[]; symbol?: string }> = {
  "\\": { codes: ["Backslash"] },
  ",": { codes: ["Comma"] },
  ".": { codes: ["Period"] },
  "/": { codes: ["Slash"] },
  ";": { codes: ["Semicolon"] },
  "'": { codes: ["Quote"] },
  "[": { codes: ["BracketLeft"] },
  "]": { codes: ["BracketRight"] },
  "`": { codes: ["Backquote"] },
  "-": { codes: ["Minus"] },
  "=": { codes: ["Equal"] },
  Enter: { codes: ["Enter"], symbol: "⏎" },
  Space: { codes: ["Space"] },
  Tab: { codes: ["Tab"], symbol: "⇥" },
  Up: { codes: ["ArrowUp"], symbol: "↑" },
  Down: { codes: ["ArrowDown"], symbol: "↓" },
  Left: { codes: ["ArrowLeft"], symbol: "←" },
  Right: { codes: ["ArrowRight"], symbol: "→" },
};

function split(shortcut: string) {
  const parts = shortcut.split("+");
  return { key: parts[parts.length - 1], modifiers: new Set(parts.slice(0, -1)) };
}

/** Whether a shortcut reads: known modifiers, each once, and a key it can be matched by. */
export function isShortcut(shortcut: string): boolean {
  const { key, modifiers } = split(shortcut);
  const known = MODIFIERS.filter(([name]) => modifiers.has(name)).length;
  return known === shortcut.split("+").length - 1 && (/^[A-Z0-9]$/.test(key) || /^F\d{1,2}$/.test(key) || key in NAMED);
}

/**
 * Whether a key press is this shortcut, with exactly its modifiers. A letter
 * goes by the character, and by the key's place on keyboards whose letters
 * aren't Latin; other keys by either, so other layouts work too.
 */
export function matches(shortcut: string, e: KeyPress): boolean {
  const { key, modifiers } = split(shortcut);
  if (MODIFIERS.some(([name, , flag]) => e[flag] !== modifiers.has(name))) return false;
  if (/^[A-Z]$/.test(key)) {
    return /^[a-z]$/i.test(e.key) ? e.key.toUpperCase() === key : e.code === `Key${key}`;
  }
  if (/^\d$/.test(key)) return e.key === key || e.code === `Digit${key}`;
  return e.key === key || (NAMED[key]?.codes.includes(e.code) ?? false);
}

/** The shortcut a key press is, as `matches` would find it; null for a modifier alone, or a key that can't be one. */
export function shortcutFrom(e: KeyPress): string | null {
  const key = /^[a-z]$/i.test(e.key)
    ? e.key.toUpperCase()
    : (/^Key([A-Z])$/.exec(e.code)?.[1] ??
      /^Digit(\d)$/.exec(e.code)?.[1] ??
      (/^F\d{1,2}$/.test(e.key) ? e.key : null) ??
      (e.key in NAMED ? e.key : null) ??
      Object.keys(NAMED).find((name) => NAMED[name].codes.includes(e.code)));
  if (!key) return null;
  return [...MODIFIERS.filter(([, , flag]) => e[flag]).map(([name]) => name), key].join("+");
}

/** As macOS shows it: "⇧⌘K". */
export function shortcutLabel(shortcut: string): string {
  const { key, modifiers } = split(shortcut);
  const symbols = MODIFIERS.filter(([name]) => modifiers.has(name)).map(([, symbol]) => symbol);
  return symbols.join("") + (NAMED[key]?.symbol ?? key);
}
