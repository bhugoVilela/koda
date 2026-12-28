/**
 * The shortcuts the user chose, over the ones src/lib/actions.ts gives: what
 * each action has now, and what a change to one saves. Settings › Shortcuts
 * makes the changes. Pure functions, but for the list of actions.
 */
import { ACTIONS, type Action } from "./actions";
import { isShortcut, shortcutLabel } from "./shortcuts";
import type { ShortcutChoices } from "./types";

export interface Binding {
  shortcut: string | null;
  /** With the focus in the floating terminal, the shortcut goes to the program there. */
  leaveToTerminals: boolean;
}

/** The actions a key can run: the others need to be told something, like which plan. */
export const BINDABLE: readonly Action[] = ACTIONS.filter((a: Action) => a.args.every((arg) => arg.optional));

const defaultOf = (a: Action) => a.shortcut ?? null;

/** Whether an action leaves `shortcut` to the terminal when nothing is saved about that. */
const leavesByDefault = (a: Action, shortcut: string | null) =>
  a.leaveToTerminals === "default-shortcut" ? shortcut === defaultOf(a) : !!a.leaveToTerminals;

/**
 * Every action's shortcut, by id. What the user chose comes first: a default they gave to another action is that one's
 * alone, and comes back once it's free. So no two have the same, whatever is saved or a later Koda gives by default.
 */
export function bindings(choices: ShortcutChoices): Map<string, Binding> {
  const taken = new Set<string>();
  const shortcuts = new Map<string, string | null>();
  const take = (id: string, shortcut: string | null) => {
    const free = shortcut !== null && !taken.has(shortcut);
    if (free) taken.add(shortcut);
    shortcuts.set(id, free ? shortcut : null);
  };
  // One that doesn't read (edited by hand, say) counts as not chosen: the menu would refuse it, and show nothing at all.
  const chosen = (a: Action) => {
    const s = choices[a.id]?.shortcut;
    return s === null || (typeof s === "string" && isShortcut(s)) ? s : undefined;
  };
  for (const a of BINDABLE) {
    const s = chosen(a);
    if (s !== undefined) take(a.id, s);
  }
  for (const a of BINDABLE) if (chosen(a) === undefined) take(a.id, defaultOf(a));
  return new Map(
    BINDABLE.map((a) => {
      const own = chosen(a);
      const leave = choices[a.id]?.leaveToTerminals ?? leavesByDefault(a, own === undefined ? defaultOf(a) : own);
      return [a.id, { shortcut: shortcuts.get(a.id) ?? null, leaveToTerminals: leave }];
    }),
  );
}

/** Whether an action's shortcut or its "Leave to terminals" isn't the default. */
export function isChanged(choices: ShortcutChoices, a: Action): boolean {
  const now = bindings(choices).get(a.id)!;
  return now.shortcut !== defaultOf(a) || now.leaveToTerminals !== leavesByDefault(a, defaultOf(a));
}

/** The action that has a shortcut now, other than `id`. */
export function holderOf(choices: ShortcutChoices, shortcut: string | null, id: string): Action | undefined {
  if (shortcut === null) return undefined;
  const now = bindings(choices);
  return BINDABLE.find((a) => a.id !== id && now.get(a.id)!.shortcut === shortcut);
}

/** `choices` with only what differs from the defaults kept for an action. */
function put(choices: ShortcutChoices, a: Action, shortcut: string | null, leave: boolean): ShortcutChoices {
  const { [a.id]: _, ...rest } = choices;
  const choice = {
    ...(shortcut !== defaultOf(a) ? { shortcut } : {}),
    ...(leave !== leavesByDefault(a, shortcut) ? { leaveToTerminals: leave } : {}),
  };
  return Object.keys(choice).length ? { ...rest, [a.id]: choice } : rest;
}

/** Give an action a shortcut, or none. An action that had it is left without one. */
export function withShortcutFor(choices: ShortcutChoices, a: Action, shortcut: string | null): ShortcutChoices {
  const now = bindings(choices);
  const holder = holderOf(choices, shortcut, a.id);
  // When it's the holder's default, this action choosing it is enough to take it (see `bindings`), and gives it back
  // once this one has another.
  const freed =
    holder && defaultOf(holder) !== shortcut
      ? put(choices, holder, null, now.get(holder.id)!.leaveToTerminals)
      : choices;
  return put(freed, a, shortcut, now.get(a.id)!.leaveToTerminals);
}

export const withLeaveToTerminals = (choices: ShortcutChoices, a: Action, leave: boolean): ShortcutChoices => {
  const saved = choices[a.id]?.shortcut;
  return put(choices, a, saved === undefined ? defaultOf(a) : saved, leave);
};

/** Back to an action's defaults; one that has its shortcut is left without. */
export const withDefaults = (choices: ShortcutChoices, a: Action): ShortcutChoices =>
  withLeaveToTerminals(withShortcutFor(choices, a, defaultOf(a)), a, leavesByDefault(a, defaultOf(a)));

/** Shortcuts that do something else in every app or everywhere in Koda, and what. */
const RESERVED: Record<string, string> = {
  "Cmd+Q": "quits Koda",
  "Cmd+H": "hides Koda",
  "Alt+Cmd+H": "hides the other apps",
  "Cmd+M": "minimizes the window",
  "Ctrl+Cmd+F": "is macOS's full screen",
  "Cmd+C": "copies",
  "Cmd+X": "cuts",
  "Cmd+V": "pastes",
  "Cmd+A": "selects everything",
  "Cmd+Z": "undoes",
  "Shift+Cmd+Z": "redoes",
  "Cmd+Enter": "sends or finishes what you're typing",
  "Ctrl+C": "stops what runs in a terminal, a Claude too",
  "Cmd+Tab": "is macOS's, to switch apps",
  "Shift+Cmd+Tab": "is macOS's, to switch apps",
  "Cmd+Space": "is macOS's Spotlight",
  "Alt+Cmd+Space": "is macOS's Finder search",
  "Ctrl+Space": "is macOS's, to switch keyboards",
  "Alt+Ctrl+Space": "is macOS's, to switch keyboards",
  "Ctrl+Cmd+Space": "is macOS's emoji picker",
  "Cmd+`": "is macOS's, to switch windows",
  "Shift+Cmd+`": "is macOS's, to switch windows",
  "Ctrl+Cmd+Q": "locks the screen",
  "Shift+Cmd+Q": "logs you out of macOS",
  "Shift+Cmd+3": "takes a screenshot",
  "Shift+Cmd+4": "takes a screenshot",
  "Shift+Cmd+5": "takes a screenshot",
  "Shift+Cmd+6": "takes a screenshot",
};

/** Why Koda can't have a shortcut, as a sentence; null when it can. */
export function refusal(shortcut: string): string | null {
  const label = shortcutLabel(shortcut);
  const reserved = RESERVED[shortcut];
  if (reserved) return `${label} ${reserved}.`;
  const parts = shortcut.split("+");
  const key = parts[parts.length - 1];
  const strong = parts.includes("Cmd") || parts.includes("Ctrl");
  if (["Up", "Down", "Left", "Right"].includes(key) && !parts.includes("Ctrl"))
    return `${label} moves around in text and lists.`;
  if (!strong && !/^F\d+$/.test(key)) return `${label} is for typing: add ⌘ or ⌃.`;
  return null;
}
