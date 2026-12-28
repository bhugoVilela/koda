/**
 * The floating terminal: tabs of the user's own shells for the whole app,
 * shown and hidden with Ctrl-\ or its title-bar button. Pure rules, tested;
 * its state lives in the store's runtime (`r.terminal`), the actions in
 * src/lib/views.ts and the view in src/ui/ShellTerminal.tsx.
 */

/** A tab: one login shell, its PTY keyed by `id`. */
export interface TerminalTab {
  /** `shell-<n>`, n increasing: never a Claude session id (those are hex). */
  id: string;
  /** Shown instead of the foreground program or folder: given when opened, or typed in its tab. */
  label?: string;
  /** The folder its shell starts in; $HOME without one. */
  cwd?: string;
  /** Typed at its first shell's prompt, once: not again in a new shell, or after a reload. */
  run?: string;
}

export interface ShellTerminalState {
  /** Shown. Hidden, every tab's shell keeps running and keeps its scrollback. */
  open: boolean;
  /** Oldest first. A tab's shell starts the first time it's shown. */
  tabs: TerminalTab[];
  /** The tab shown; null only without tabs. */
  active: string | null;
}

export const CLOSED_TERMINAL: ShellTerminalState = { open: false, tabs: [], active: null };

const SHELL_PREFIX = "shell-";

export const shellId = (n: number) => `${SHELL_PREFIX}${n}`;

/** The number in a tab's id, or null when it isn't one. */
export function shellNumber(id: string) {
  const m = /^shell-(\d{1,19})$/.exec(id);
  return m ? Number(m[1]) : null;
}

/** Show or hide; showing without tabs opens a new one (`fresh`). */
export function toggled(s: ShellTerminalState, fresh: () => TerminalTab): ShellTerminalState {
  if (s.open) return { ...s, open: false };
  if (!s.tabs.length) return withTab(s, fresh());
  const active = s.tabs.some((t) => t.id === s.active) ? s.active : s.tabs[0].id;
  return { ...s, open: true, active };
}

/** A new tab, last, shown and active. */
export function withTab(s: ShellTerminalState, tab: TerminalTab): ShellTerminalState {
  return { open: true, tabs: [...s.tabs.filter((t) => t.id !== tab.id), tab], active: tab.id };
}

/** Show a tab. */
export function switched(s: ShellTerminalState, id: string): ShellTerminalState {
  return s.tabs.some((t) => t.id === id) ? { ...s, open: true, active: id } : s;
}

/**
 * Without tab `id`. Closing the active tab makes the one after it active, or
 * the one before when it was last; closing the last tab hides the terminal.
 */
export function withoutTab(s: ShellTerminalState, id: string): ShellTerminalState {
  const at = s.tabs.findIndex((t) => t.id === id);
  if (at < 0) return s;
  const tabs = s.tabs.filter((t) => t.id !== id);
  if (!tabs.length) return { ...s, open: false, tabs, active: null };
  const active = s.active === id ? tabs[Math.min(at, tabs.length - 1)].id : s.active;
  return { ...s, tabs, active };
}

/**
 * After a reload: the tabs whose shells the app still has (oldest first),
 * with any opened since the page loaded.
 */
export function restored(s: ShellTerminalState, existing: TerminalTab[]): ShellTerminalState {
  const known = new Set(existing.map((t) => t.id));
  const tabs = [...existing, ...s.tabs.filter((t) => !known.has(t.id))].sort(
    (a, b) => (shellNumber(a.id) ?? 0) - (shellNumber(b.id) ?? 0),
  );
  const active = tabs.some((t) => t.id === s.active) ? s.active : (tabs.at(-1)?.id ?? null);
  return { ...s, tabs, active };
}

/** Tab `id` renamed to `label`; null goes back to the automatic name. */
export function withLabel(s: ShellTerminalState, id: string, label: string | null): ShellTerminalState {
  if (!s.tabs.some((t) => t.id === id)) return s;
  const tabs = s.tabs.map((t) => {
    if (t.id !== id) return t;
    const { label: _old, ...rest } = t;
    return label ? { ...rest, label } : rest;
  });
  return { ...s, tabs };
}

/**
 * A tab's name as edited in its tab (`shown` is the name it showed): the
 * new label, trimmed; null to go back to the automatic name when it was
 * emptied; or no change (`undefined`) when the name is the same, or emptied
 * without a label to clear.
 */
export function editedLabel(tab: TerminalTab, shown: string, text: string): string | null | undefined {
  const label = text.trim();
  if (!label) return tab.label ? null : undefined;
  return label === shown.trim() || label === tab.label ? undefined : label;
}

/** What a tab is called: its own label, or the program in the foreground, or its folder's name. */
export function tabLabel(tab: TerminalTab, live?: { cwd: string | null; program: string | null }) {
  if (tab.label) return tab.label;
  if (live?.program) return live.program;
  const cwd = live?.cwd ?? tab.cwd;
  if (!cwd) return "shell";
  const name = cwd.replace(/\/+$/, "").split("/").at(-1);
  return name || "/";
}

/** The class of the input a tab's name is edited in. */
export const TAB_NAME_INPUT = "shell-tab-input";

/** Sent to that input to end the edit without saving (⌘W while it has the focus). */
export const CANCEL_RENAME = "koda-cancel-rename";

/** The smallest height, and the room always left above the terminal in the main area. */
export const TERMINAL_HEIGHT = { min: 140, gap: 40 };

/** A dragged height, kept within the area the terminal floats in. */
export function clampHeight(height: number, area: number) {
  return Math.round(Math.max(TERMINAL_HEIGHT.min, Math.min(height, area - TERMINAL_HEIGHT.gap)));
}

// --- a Claude's tab -------------------------------------------------------------

/**
 * A Claude tab's name: the PR's short repo name and number
 * (`web#317`), and for a stack, how many PRs are above the bottom one.
 */
export function claudeTabLabel(prs: { repo: string; number: number }[]) {
  const [bottom] = prs;
  if (!bottom) return "claude";
  return `${bottom.repo}#${bottom.number}${prs.length > 1 ? ` +${prs.length - 1}` : ""}`;
}
