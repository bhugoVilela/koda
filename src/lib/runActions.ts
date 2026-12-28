/**
 * Runs the actions of src/lib/actions.ts from everywhere they can come from:
 * the keyboard, the app menu, buttons, and `koda app`.
 */
import { SHELL_SHORTCUTS } from "../assistant/ui/keys";
import { ACTIONS, type Action, type ActionId, type Caller } from "./actions";
import { type MenuGroups, type MenuName, menuSet } from "./native";
import { SETTINGS } from "./settingsList";
import { bindings, type Binding } from "./shortcutChoices";
import { type KeyPress, matches, shortcutLabel } from "./shortcuts";
import type { ShortcutChoices } from "./types";
import { getState, subscribe, toast } from "./store";
import { assistantHasFocus, terminalHasFocus } from "./views";

const BY_ID = new Map<string, Action>(ACTIONS.map((a) => [a.id, a]));

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

let bound: { choices: ShortcutChoices; now: Map<string, Binding> } | null = null;

/** An action's shortcut now, and whether the floating terminal keeps it. Everything that needs either asks here. */
export function bindingOf(action: Action): Binding {
  const { shortcuts: choices } = getState().p.settings;
  // Every key press asks for them all.
  if (bound?.choices !== choices) bound = { choices, now: bindings(choices) };
  return bound.now.get(action.id) ?? { shortcut: null, leaveToTerminals: false };
}

/** An action's shortcut as macOS shows it ("⌘J"), or null without one. */
export function shortcutOf(id: ActionId): string | null {
  const { shortcut } = bindingOf(BY_ID.get(id)!);
  return shortcut && shortcutLabel(shortcut);
}

/** `text` with the action's shortcut after it, if it has one: "Hide (⌘B)". */
export function withShortcut(id: ActionId, text: string): string {
  const shortcut = shortcutOf(id);
  return shortcut ? `${text} (${shortcut})` : text;
}

/** The tooltip of a button that runs an action: its description and shortcut. */
export const tooltip = (id: ActionId) => withShortcut(id, BY_ID.get(id)!.description);

/** Run an action for the user. A toast says why when it couldn't. */
function runForUser(action: Action, from: "key" | "menu" | "button") {
  const why = action.unavailable?.();
  if (why) return void toast(why);
  void (async () => action.run({}, { from }))().catch((e: unknown) => toast(message(e), "error"));
}

export const runAction = (id: ActionId) => runForUser(BY_ID.get(id)!, "button");

// --- the keyboard and the menu --------------------------------------------------

/**
 * The app menu gets a key before any page does, so it runs the shortcuts it shows, wherever the focus is. The page
 * handles the rest: actions without a menu item. Should the menu get a key the page already handled, the same press
 * would run its action twice: one from the menu this soon after is that echo.
 */
export const ECHO_MS = 300;
let lastKey: { id: string; at: number } | null = null;

/**
 * What has the keyboard keeps the action's shortcut: the floating terminal one that's left to it, the assistant's box
 * its own editing keys (Ctrl-L clears there, whatever else it's for).
 */
function leftToFocus(action: Action): boolean {
  const { shortcut, leaveToTerminals } = bindingOf(action);
  if (leaveToTerminals && terminalHasFocus()) return true;
  return shortcut !== null && SHELL_SHORTCUTS.includes(shortcut) && assistantHasFocus();
}

/**
 * A key pressed anywhere in the app's page, before anything else sees it (a terminal would send it to its program).
 * True when it was a shortcut, which it then goes no further than.
 */
export function handleKey(e: KeyPress & Pick<KeyboardEvent, "repeat">, now = Date.now()): boolean {
  if (recording) return false;
  const action = ACTIONS.find((a) => {
    const { shortcut } = bindingOf(a);
    return shortcut !== null && matches(shortcut, e);
  }) as Action | undefined;
  if (!action || leftToFocus(action) || action.unavailable?.()) return false;
  if (e.repeat) return true;
  lastKey = { id: action.id, at: now };
  runForUser(action, "key");
  return true;
}

/** An action chosen in the app menu, or by its shortcut there. */
export function handleMenu(id: string, now = Date.now()) {
  const action = BY_ID.get(id);
  if (!action) return;
  if (lastKey?.id === id && now - lastKey.at <= ECHO_MS) return;
  runForUser(action, "menu");
}

/**
 * An action's place in the app menu. One that has none gets one, last under View, with a shortcut the user chose: only
 * the menu's work inside a web page, as going back a page has to.
 */
export function menuPlace(a: Action): Action["menu"] {
  const { shortcut } = bindingOf(a);
  return a.menu ?? (shortcut && shortcut !== a.shortcut ? { in: "view", group: 3 } : undefined);
}

export const inMenu = (a: Action) => !!menuPlace(a);

/** What the app menu shows, in the order of the list. A shortcut left to what has the focus isn't in it meanwhile: the menu would take the key. */
export function menus(): Record<MenuName, MenuGroups> {
  const all = { app: [], file: [], view: [], window: [], help: [] } as Record<MenuName, MenuGroups>;
  for (const a of ACTIONS as readonly Action[]) {
    const place = menuPlace(a);
    if (!place) continue;
    const { shortcut } = bindingOf(a);
    const item = {
      id: a.id,
      title: a.title,
      description: a.description,
      ...(shortcut && !leftToFocus(a) ? { accelerator: shortcut } : {}),
    };
    (all[place.in][place.group] ??= []).push(item);
  }
  return all;
}

let recording = false;
let updating: Promise<void> = Promise.resolve();

/** Bring the app menu up to date. One at a time, so the last asked for is what it ends on. */
export function updateMenu(): Promise<void> {
  updating = updating.catch(() => undefined).then(() => menuSet(menus(), recording));
  return updating;
}

/** While a shortcut is recorded, no key runs an action, nor anything in the menu: ⌘Q would quit Koda. */
export function recordKeys(on: boolean): Promise<void> {
  recording = on;
  return updateMenu();
}

/** Update the menu each time the floating terminal or the assistant's box gets or loses the keyboard. Returns how to stop. */
export function followFocus(failed: (e: unknown) => void): () => void {
  const holder = () => (terminalHasFocus() ? "terminal" : assistantHasFocus() ? "assistant" : null);
  let had = holder();
  const check = () => {
    const has = holder();
    if (has === had) return;
    had = has;
    void updateMenu().catch(failed);
  };
  // While the focus moves, it's on nothing: look once it has arrived.
  const soon = () => void setTimeout(check);
  const events = ["focusin", "focusout", "focus", "blur"];
  for (const e of events) window.addEventListener(e, soon);
  // Closing the last tab takes the terminal away without a focus event.
  const unsubscribe = subscribe(soon);
  return () => {
    for (const e of events) window.removeEventListener(e, soon);
    unsubscribe();
  };
}

// --- koda app -------------------------------------------------------------------

/** An action as `koda app list` gets it. */
export interface ListedAction {
  id: string;
  title: string;
  description: string;
  shortcut: string | null;
  userOnly?: string;
  args: { name: string; description: string; optional: boolean; values?: readonly string[] }[];
}

/** A setting as `koda app list change-setting` gets it. */
export interface ListedSetting {
  id: string;
  description: string;
  value: string;
  values?: readonly string[];
  takes?: string;
}

function known(id: string): Action {
  const action = BY_ID.get(id);
  if (!action) throw new Error(`Koda has no action "${id}": \`koda app list\` has them all.`);
  return action;
}

const listed = (a: Action): ListedAction => ({
  id: a.id,
  title: a.title.replace(/…$/, ""),
  description: a.description,
  shortcut: shortcutOf(a.id as ActionId),
  ...(a.userOnly ? { userOnly: a.userOnly } : {}),
  args: a.args.map((arg) => ({
    name: arg.name,
    description: arg.description,
    optional: !!arg.optional,
    ...(arg.values ? { values: arg.values() } : {}),
  })),
});

/** Every action, or just `id`; with the settings for the one that changes them. */
export async function listActions(id?: string): Promise<{ actions: ListedAction[]; settings?: ListedSetting[] }> {
  if (!id) return { actions: ACTIONS.map(listed) };
  const actions = [listed(known(id))];
  if (id !== "change-setting") return { actions };
  const now = getState().p.settings;
  const settings = await Promise.all(
    SETTINGS.map(async (s) => ({
      id: s.id,
      description: s.description,
      value: s.read(now),
      ...(s.values ? { values: await s.values() } : { takes: s.takes }),
    })),
  );
  return { actions, settings };
}

const usage = (a: Action) =>
  ["koda app run", a.id, ...a.args.map((arg) => (arg.optional ? `[${arg.name}]` : `<${arg.name}>`))].join(" ");

/** `words` as the action's arguments: in their order, or as `name=value`. Throws what's wrong with them. */
export function parseArgs(action: Action, words: readonly string[]): Record<string, string> {
  const args: Record<string, string> = {};
  const wrong = (why: string) => new Error(`${why} Usage: ${usage(action)}`);
  for (const word of words) {
    const named = action.args.find((a) => word.startsWith(`${a.name}=`) && !(a.name in args));
    const arg = named ?? action.args.find((a) => !(a.name in args));
    if (!arg) throw wrong(`${action.id} doesn't take "${word}".`);
    const value = named ? word.slice(named.name.length + 1) : word;
    const values = arg.values?.();
    if (values && !values.includes(value)) {
      throw wrong(`"${value}" isn't a ${arg.name}: it's one of ${values.join(", ")}.`);
    }
    args[arg.name] = value;
  }
  const missing = action.args.filter((a) => !a.optional && !args[a.name]?.trim());
  if (missing.length) throw wrong(`${action.id} needs its ${missing.map((a) => a.name).join(" and ")}.`);
  return args;
}

/** `koda app run`: what it did. Throws why it couldn't. */
export async function runAsked(id: string, words: readonly string[], by: Caller): Promise<string> {
  const action = known(id);
  if (action.userOnly) {
    const { shortcut } = bindingOf(action);
    const how = shortcut ? ` (${shortcutLabel(shortcut)})` : "";
    throw new Error(`Only the user can run ${id}${how}: ${action.userOnly}.`);
  }
  const args = parseArgs(action, words);
  const why = action.unavailable?.();
  if (why) throw new Error(why);
  return (await action.run(args, by)) || `Done: ${action.title.replace(/…$/, "")}`;
}
