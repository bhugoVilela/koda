/**
 * Every action and key of Koda, to look up: what Help › Keyboard Shortcuts shows, with the user's own shortcuts, and
 * docs/keys-and-actions.md, with the defaults. Actions come from src/lib/actions.ts; the keys that work on one screen
 * only are written by hand here, so change them here when they change there.
 */
import { ACTIONS, type Action } from "./actions";
import { bindingOf, menuPlace } from "./runActions";
import { BINDABLE } from "./shortcutChoices";
import { shortcutLabel } from "./shortcuts";

export interface KeyRow {
  /** The action's id, or for a key of one screen its text. */
  id: string;
  title: string;
  description: string;
  /** As macOS shows it, or null without one. */
  shortcut: string | null;
  /** What else it can be searched by: "Cmd+J" for ⌘J. */
  also?: string;
  leaveToTerminals?: boolean;
}

export interface KeyGroup {
  title: string;
  rows: KeyRow[];
}

const titleOf = (a: Action) => a.title.replace(/…$/, "");

const PLACES = [
  ["app", "Koda menu"],
  ["file", "File menu"],
  ["view", "View menu"],
  ["window", "Window menu"],
  ["help", "Help menu"],
  [undefined, "Not in the menu"],
] as const;

/** The actions a key can run, by the menu they're in, with their shortcuts now. */
export function actionGroups(): KeyGroup[] {
  const row = (a: Action): KeyRow => {
    const { shortcut, leaveToTerminals } = bindingOf(a);
    return {
      id: a.id,
      title: titleOf(a),
      description: a.description,
      shortcut: shortcut && shortcutLabel(shortcut),
      ...(shortcut ? { also: shortcut, leaveToTerminals } : {}),
    };
  };
  return PLACES.map(([place, title]) => ({
    title,
    rows: BINDABLE.filter((a) => menuPlace(a)?.in === place).map(row),
  })).filter((g) => g.rows.length);
}

const here = (title: string, keys: [key: string, does: string][]): KeyGroup => ({
  title,
  rows: keys.map(([key, does]) => ({ id: `${title} ${key}`, title: does, description: "", shortcut: key })),
});

/** The keys that mean something on one screen only, by screen. They can't be changed. */
export const LOCAL_KEYS: readonly KeyGroup[] = [
  here("Board and My PRs", [
    ["↑ ↓ ← →", "Move between the cards"],
    ["⏎", "Open the card you're on"],
    ["Esc", "Leave the card"],
  ]),
  here("A plan's graph", [
    ["↑ ↓ ← →", "Go to the next card that way, and open it"],
    ["⏎", "Open the card you're on"],
    ["G", "Group the selected subtasks as a series"],
    ["A", "Frame the selected cards as an area"],
    ["Esc", "Clear the selection"],
  ]),
  here("Side panel, dialogs and menus", [["Esc", "Close it (a web page that has the keyboard gets Esc itself)"]]),
  here("Address field", [
    ["⏎", "Open it in the side panel; editing a page's address, go there in its place"],
    ["⌘⏎", "Open it in a new tab"],
    ["Esc", "Leave it"],
  ]),
  here("Writing a comment or a title", [
    ["⌘⏎", "Finish the comment, or send the review or reply"],
    ["⏎", "Save a title"],
    ["Esc", "Finish a comment you're editing; leave a title as it was"],
  ]),
  here("The assistant", [
    ["⏎", "Send; with nothing typed, allow what it asks or pick the answer you're on"],
    ["⇧⏎", "New line"],
    ["/", "Commands, at the start of a message"],
    ["↑ ↓", "Move between a question's answers, or the commands"],
    ["1 – 9", "Go to an answer by its number, or tick it"],
    ["Space", "Tick the answer you're on, when you can pick several"],
    ["←", "Go back a question"],
    ["⌃W", "Delete the word before the cursor"],
    ["⌃U", "Delete to the start of the line"],
    ["⌃L", "Clear what's shown"],
    ["⌃← ⌃→", "Move by a word (with ⇧, select)"],
    ["⌫", "At the start of the box, take off the last attachment"],
    ["Esc", "Close it"],
  ]),
  here("A Claude's conversation", [
    ["⇧⏎", "New line"],
    ["⌘C", "Copy the selection"],
    ["⌘V", "Paste text or an image"],
  ]),
];

/** The rows with every word of `query` in them, or in their group's title; groups left empty go. */
export function searchKeys(groups: readonly KeyGroup[], query: string): KeyGroup[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return groups
    .map((g) => ({
      ...g,
      rows: g.rows.filter((r) => {
        const text = [g.title, r.title, r.description, r.shortcut, r.also].join(" ").toLowerCase();
        return words.every((w) => text.includes(w));
      }),
    }))
    .filter((g) => g.rows.length);
}

/** A cell of a Markdown table. */
const cell = (text: string) => text.replace(/\|/g, "\\|");
const table = (head: string[], rows: string[][]) =>
  [head, head.map(() => "---"), ...rows].map((r) => `| ${r.map(cell).join(" | ")} |`).join("\n");

/** docs/keys-and-actions.md. keys.test.ts checks the file against it, and writes it with `npm run docs:keys`. */
export function keysDoc(): string {
  const all = ACTIONS as readonly Action[];
  const args = (a: Action) => a.args.map((arg) => (arg.optional ? `[${arg.name}]` : `<${arg.name}>`));
  const left = BINDABLE.flatMap((a) => (a.shortcut && a.leaveToTerminals ? [shortcutLabel(a.shortcut)] : []));
  const userOnly = all.filter((a) => a.userOnly).map(titleOf);
  return `${[
    "<!-- Generated from src/lib/actions.ts and src/lib/keys.ts by `npm run docs:keys`. Don't edit it by hand. -->",
    "# Keys and actions",
    "Everything Koda can do from any screen, and the shortcuts it comes with. **Help › Keyboard Shortcuts** shows this list in the app with your own shortcuts; change them, or give one to an action without, in **Settings › Shortcuts**.",
    `While the floating terminal has the keyboard, ${left.join(", ")} go to the program in it instead. "In a terminal" in Settings › Shortcuts sets that for each action.`,
    "## Actions",
    ...actionGroups().flatMap((g) => [
      `### ${g.title}`,
      table(
        ["Action", "What it does", "Shortcut"],
        g.rows.map((r) => [r.title, r.description, r.shortcut ?? ""]),
      ),
    ]),
    "## What the assistant can do",
    `The assistant (⌘K) runs the actions above when you ask it to, except ${userOnly.join(" and ")}. It also does these, which need to be told something, such as which plan, so they have no shortcut. In a terminal, \`koda app run <id>\` does the same.`,
    table(
      ["Action", "What it does", "Command"],
      all
        .filter((a) => !BINDABLE.includes(a))
        .map((a) => [titleOf(a), a.description, `\`${["koda app run", a.id, ...args(a)].join(" ")}\``]),
    ),
    "## Keys on one screen",
    "These work only where they're listed, and can't be changed.",
    ...LOCAL_KEYS.flatMap((g) => [
      `### ${g.title}`,
      table(
        ["Key", "What it does"],
        g.rows.map((r) => [r.shortcut!, r.title]),
      ),
    ]),
  ].join("\n\n")}\n`;
}
