import { useSyncExternalStore } from "react";
import { storeRead, storeWrite } from "./native";
import { expandHome, reviewRoot } from "./repos";
import type { GivenRole } from "./givenContext";
import type { SetupStep } from "./setup";
import type { BrowserTabEntry, JobStatus, PersistedState, PrKey, Round, Settings, StoryEntry } from "./types";

/**
 * A new install's settings. Saved settings keep their own values: the defaults only fill in what a
 * state file doesn't have, so changing one here changes nothing for an existing install.
 */
export const DEFAULT_SETTINGS: Settings = {
  pollMinutes: 2,
  stopIdleHours: 4,
  // Blank until chosen: the setup check asks where clones live.
  codeFolder: "",
  formerWorktreeRoot: "",
  quick: { model: "sonnet", effort: "medium" },
  deep: { model: "opus", effort: "high" },
  quickFullAccess: false,
  deepFullAccess: false,
  concurrency: 1,
  autoFollowUp: false,
  extraInstructions: "",
  commentInstructions: "",
  plannerInstructions: "",
  taskInstructions: "",
  plannerCompaction: null,
  taskCompaction: null,
  assistantInstructions: "",
  assistantModel: "",
  panelWidth: 640,
  planDrawerWidth: 560,
  jiraBoardUrl: "",
  myPrsTab: true,
  plansTab: true,
  shortcuts: {},
};

function omit<T extends object>(o: T, ...keys: string[]): T {
  const copy = { ...o } as Record<string, unknown>;
  for (const key of keys) delete copy[key];
  return copy as T;
}

const EMPTY: PersistedState = {
  version: 1,
  viewer: null,
  prs: {},
  ignored: {},
  noRush: {},
  manual: [],
  rounds: {},
  drafts: {},
  posted: {},
  sentToClaude: {},
  skippedLogged: {},
  reapproval: {},
  sinceReview: {},
  pushChecks: {},
  myPrs: {},
  stories: {},
  settings: DEFAULT_SETTINGS,
  lastPollAt: null,
  feedbackReviewedAt: null,
};

/** A tab in the main area, besides the board, which is always there. */
export type Tab =
  | { kind: "review"; key: PrKey }
  | { kind: "code"; key: PrKey; file?: string; line?: number | null }
  /** `section`: scroll to it, once. */
  | { kind: "settings"; section?: import("./settingsList").SettingsSection }
  /** Read-only: everything Koda gives one of its Claudes (Settings › Instructions). */
  | { kind: "given"; role: GivenRole }
  | { kind: "story"; id: string }
  /** A web page moved from the side panel, in a native webview of its own: `url` follows its links. */
  | { kind: "browser"; id: string; url: string; title?: string };
export const BOARD_TAB = "board";
/** The fixed tab for my own PRs. */
export const MINE_TAB = "mine";
export const tabId = (t: Tab) =>
  t.kind === "settings"
    ? "settings"
    : t.kind === "story"
      ? `story:${t.id}`
      : t.kind === "given"
        ? `given:${t.role}`
        : t.kind === "browser"
          ? `browser:${t.id}`
          : `${t.kind}:${t.key}`;

/**
 * The tabs that come back after a restart: open plans (while Plans is on) and browser tabs, in the order they were
 * dragged to. Plans without a place come after, by when they were made.
 */
export function restoredTabs(
  stories: Record<string, StoryEntry>,
  plansOn: boolean,
  browserTabs: BrowserTabEntry[] = [],
): Tab[] {
  const last = Number.MAX_SAFE_INTEGER;
  const plans = Object.entries(plansOn ? stories : {})
    .filter(([, e]) => e.open)
    .map(([id, e]) => ({ order: e.tabOrder ?? last, made: e.createdAt, tab: { kind: "story", id } as Tab }));
  const pages = browserTabs.map((b) => ({
    order: b.order,
    made: "",
    tab: { kind: "browser", id: b.id, url: b.url, ...(b.title ? { title: b.title } : {}) } as Tab,
  }));
  return [...plans, ...pages].sort((a, b) => a.order - b.order || a.made.localeCompare(b.made)).map((t) => t.tab);
}

/** `items` with the one whose key is `id` moved just before `before` (to the end when null). */
export function moveBefore<T>(items: T[], id: string, before: string | null, key: (t: T) => string): T[] {
  const moving = items.find((t) => key(t) === id);
  if (!moving || id === before) return items;
  const rest = items.filter((t) => t !== moving);
  const at = before === null ? rest.length : rest.findIndex((t) => key(t) === before);
  return at < 0 ? items : [...rest.slice(0, at), moving, ...rest.slice(at)];
}

/** The tabs in the tab bar after the fixed ones, in its order: plans' only while Plans is on. */
export const shownTabs = (tabs: Tab[], plansOn: boolean) => tabs.filter((t) => t.kind !== "story" || plansOn);

/** Every tab in the tab bar by id, in its order: Board, My PRs while it's on, then the rest. */
export const tabBarIds = (tabs: Tab[], { myPrsTab, plansTab }: Pick<Settings, "myPrsTab" | "plansTab">) => [
  BOARD_TAB,
  ...(myPrsTab ? [MINE_TAB] : []),
  ...shownTabs(tabs, plansTab).map(tabId),
];

/** The id after (1) or before (-1) `now`, going round at the ends. Null when there's no other. */
export function neighbour(ids: string[], now: string | null, delta: -1 | 1): string | null {
  const at = now === null ? -1 : ids.indexOf(now);
  const to = at < 0 ? ids.at(delta > 0 ? 0 : -1) : ids[(at + delta + ids.length) % ids.length];
  return to === undefined || to === now ? null : to;
}

/** What the side panel shows. It keeps a short history for its back button. */
export type PanelItem =
  | { kind: "github"; url: string }
  /** The Jira board, in a webview of its own that keeps its place; or a page on it, such as a ticket. */
  | { kind: "jira"; url?: string }
  /** Any other web page, opened from a link in a terminal. */
  | { kind: "web"; url: string }
  /** A subtask in a story's graph. */
  | { kind: "node"; story: string; node: string }
  /** A plan as a whole: its Claude's conversations and where its memory says it stands. */
  | { kind: "plan"; story: string }
  /** A worktree's changes before they're pushed, with my comments on its lines (Local review). */
  | { kind: "local"; target: import("./localReview").LocalTarget }
  /** What changed since my approval, or since the latest review round. */
  | { kind: "since"; key: PrKey; of: "approval" | "review" }
  | { kind: "review"; key: PrKey }
  | { kind: "code"; key: PrKey; file?: string; line?: number | null };

/**
 * Panel pages that belong to the tab they were opened from: a PR's review, its changes, what changed since, and a
 * local review. Switching tabs closes a panel that has one (see `setRuntime`). Web pages, sign-in, Jira, and a plan's
 * subtask and details pages stay.
 */
const PAGE_ITEMS = new Set<PanelItem["kind"]>(["review", "code", "since", "local"]);

/** The panel after a tab switch: closed when it shows a page that belongs to the tab being left. */
export function panelAfterTabSwitch(panel: Runtime["panel"]): Runtime["panel"] {
  return panel.open && panel.stack.some((it) => PAGE_ITEMS.has(it.kind)) ? { open: false, stack: [] } : panel;
}

export interface Toast {
  id: number;
  text: string;
  tone: "info" | "error";
  action?: { label: string; run: () => void };
  durationMs: number;
  /** Show a bar counting down to the toast closing. */
  countdown?: boolean;
  /** Runs when the toast closes by itself or with ×, not through its action. */
  onDismiss?: () => void;
}

export interface Runtime {
  ready: boolean;
  /** Results of the setup check; null until it has run. */
  setup: SetupStep[] | null;
  /** A new install is being set up: the setup screen stays, saying Koda is ready, until the user opens the Board. */
  settingUp: boolean;
  checking: boolean;
  /** The user's Claude Code, as last asked for its version (src/lib/claudeCode.ts); null until then. */
  claudeCode: import("./claudeCode").ClaudeCode | null;
  polling: boolean;
  /** The last check's error, and when it failed. Cleared by a check that works. */
  pollError: { message: string; at: string } | null;
  jobs: Record<PrKey, JobStatus>;
  /** Posts in flight or in their Undo window, by `review:<key>`. */
  posting: Record<string, boolean>;
  /** The review summary being written, per PR. Kept while you move around; put back if a post is undone. */
  summaries: Record<PrKey, string>;
  /** On my own PR's Review page: what to ask Claude with the ticked findings, as edited. */
  findingPrompts: Record<PrKey, string>;
  /** Who has each stack's comments since Address comments, by the stack's bottom PR. Read from its handoff file. */
  handoffs: Record<PrKey, import("./address").Handoff | null>;
  /** Open stories' files, as last read from their folders. */
  storyFiles: Record<string, import("./stories").LoadedStory>;
  /** Stories' PRs the app doesn't otherwise follow (merged, closed, others'), by key. */
  storyPrs: Record<PrKey, import("./github").PrState>;
  /** A card for its plan's graph to center on, once it's drawn (see openInPlan). `onThere`: the view was on it already, so nothing flies. */
  graphFocus: { story: string; node: string; onThere?: () => void } | null;
  /**
   * A jump from one tab to a card in the plan `to`, until it lands (ui/useCrosser). `turn` tells one from the next;
   * `drawer` is there while the plan's drawer switches to the card's Claude, and settles when it has; `down` once the plan's graph is up.
   */
  crossing: { from: string; to: string; turn: number; drawer: Promise<unknown> | null; down?: boolean } | null;
  /** What an action asked of a plan's graph, until the graph has done it. */
  graphAsked: { story: string; what: "fit" | "tidy" } | null;
  /** The cards selected in the graph in front, by flow id. */
  graphSelected: { story: string; cards: string[] } | null;
  /** The subtask a jump key is flying to, whose Claude opens on landing: its card has the open one's halo already. */
  claudeOpening: { story: string; node: string } | null;
  /** Graphs of plans whose tab is closed, by plan id, for which plan owns a PR (see refreshPlanGraphs). */
  planGraphs: Record<string, import("./stories").Graph>;
  /** Each open plan's drawer: the conversation it shows, and which view. */
  planDrawer: Record<string, import("./stories").DrawerState>;
  /** Latest round per PR, loaded from disk. */
  latest: Record<PrKey, Round>;
  tabs: Tab[];
  activeTab: string;
  panel: { open: boolean; stack: PanelItem[] };
  /** Where each web page's webview can go back or forward to (src/lib/panelHistory.ts). */
  paneHistory: Record<string, import("./native").PaneHistory>;
  /** While a dialog is open the native side panel is hidden, or it would cover it. */
  modals: number;
  /** Open menus (Dropdown): a browser tab's native webview hides while one is open, or it would cover it. */
  menus: number;
  /**
   * The address being typed (⌘L): of the web page in the side panel or the browser tab in front, or in the field in
   * the middle of the window. `asked` goes up with each ⌘L, which selects it all again.
   */
  address: { at: import("./webAddress").AddressAt | "field"; asked: number } | null;
  toasts: Toast[];
  showIgnored: boolean;
  /** The Add PRs dialog is open. */
  addingPrs: boolean;
  /** Help › Keyboard Shortcuts is open. */
  showingKeys: boolean;
  /** The floating terminal (src/lib/shellTerminal.ts). */
  terminal: import("./shellTerminal").ShellTerminalState;
}

export interface AppState {
  p: PersistedState;
  r: Runtime;
}

let state: AppState = {
  p: EMPTY,
  r: {
    ready: false,
    setup: null,
    settingUp: false,
    checking: false,
    claudeCode: null,
    polling: false,
    pollError: null,
    jobs: {},
    posting: {},
    summaries: {},
    findingPrompts: {},
    handoffs: {},
    storyFiles: {},
    storyPrs: {},
    planGraphs: {},
    graphFocus: null,
    crossing: null,
    graphAsked: null,
    graphSelected: null,
    claudeOpening: null,
    planDrawer: {},
    latest: {},
    tabs: [],
    activeTab: BOARD_TAB,
    panel: { open: false, stack: [] },
    paneHistory: {},
    modals: 0,
    menus: 0,
    address: null,
    toasts: [],
    showIgnored: false,
    addingPrs: false,
    showingKeys: false,
    terminal: { open: false, tabs: [], active: null },
  },
};

const listeners = new Set<() => void>();
let saveTimer: number | undefined;

export const getState = () => state;

export function setPersisted(fn: (p: PersistedState) => PersistedState) {
  state = { ...state, p: fn(state.p) };
  emit();
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void flush(), 300);
}

export function setRuntime(fn: (r: Runtime) => Runtime) {
  const before = state.r;
  let r = fn(before);
  if (r.activeTab !== before.activeTab && !panelHeld) r = { ...r, panel: panelAfterTabSwitch(r.panel) };
  state = { ...state, r };
  emit();
}

let panelHeld = 0;

/**
 * Run `fn` with tab switches leaving the side panel open: a send from a panel page that brings the receiving plan to
 * the front, so the page is still there when sending fails (the Claude was waiting on a question, say).
 */
export async function keepingPanel<T>(fn: () => Promise<T>): Promise<T> {
  panelHeld++;
  try {
    return await fn();
  } finally {
    panelHeld--;
  }
}

function emit() {
  for (const l of listeners) l();
}

export async function flush() {
  clearTimeout(saveTimer);
  await storeWrite("state.json", JSON.stringify(state.p, null, 1));
}

/** The folder settings from before there was one Code folder. */
interface OldFolders {
  searchRoots?: string[];
  cloneRoot?: string;
  worktreeRoot?: string;
}

/** The Code folder of settings saved before there was one, and where their review worktrees went. */
async function fromOldFolders({ searchRoots = [], cloneRoot = "", worktreeRoot = "" }: OldFolders) {
  const out: Partial<Settings> = {};
  const folder = [...searchRoots, cloneRoot].map((f) => f.trim()).find(Boolean);
  if (folder) out.codeFolder = folder;
  const old = worktreeRoot.trim().replace(/(.)\/+$/, "$1");
  if (old && (await expandHome(old)) !== (await reviewRoot())) out.formerWorktreeRoot = old;
  return out;
}

export async function load() {
  const raw = await storeRead("state.json");
  if (raw) {
    const saved = JSON.parse(raw) as PersistedState;
    state = {
      ...state,
      // `replies` was the removed reply-drafting feature; drop it from older files. My PRs and Plans
      // were experimental, off unless turned on: as features they start on, whatever the old switch said.
      p: {
        ...EMPTY,
        ...omit(saved, "replies"),
        settings: {
          ...DEFAULT_SETTINGS,
          ...(await fromOldFolders(saved.settings as OldFolders)),
          ...omit(
            saved.settings,
            "experimentalMyPrs",
            "experimentalPlans",
            "searchRoots",
            "cloneRoot",
            "worktreeRoot",
            "editor",
            "terminal",
          ),
        },
      },
    };
    const open = restoredTabs(state.p.stories, state.p.settings.plansTab, state.p.browserTabs);
    state = { ...state, r: { ...state.r, tabs: open } };
  }
  emit();
}

/** Call `fn` after every state change. Returns an unsubscribe function. */
export function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function useStore<T>(select: (s: AppState) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => select(state),
  );
}

let toastId = 0;
export function toast(
  text: string,
  tone: Toast["tone"] = "info",
  action?: Toast["action"],
  opts: { durationMs?: number; countdown?: boolean; onDismiss?: () => void } = {},
): number {
  const id = ++toastId;
  const durationMs = opts.durationMs ?? (tone === "error" ? 12000 : 6000);
  setRuntime((r) => ({
    ...r,
    toasts: [...r.toasts, { id, text, tone, action, durationMs, countdown: opts.countdown, onDismiss: opts.onDismiss }],
  }));
  setTimeout(() => dismissToast(id), durationMs);
  return id;
}

/** Close a toast. Its `onDismiss` runs unless it closed through its action. */
export function dismissToast(id: number, via: "action" | "close" = "close") {
  const t = state.r.toasts.find((x) => x.id === id);
  if (!t) return;
  setRuntime((r) => ({ ...r, toasts: r.toasts.filter((x) => x.id !== id) }));
  if (via === "close") t.onDismiss?.();
}

// Dev only: this module holds app-wide state (store, timers, running
// processes). Hot-swapping it would leave the UI on a fresh, empty copy
// while the old one keeps running, so reload the page instead.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
