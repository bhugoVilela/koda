/** The side panel and tabs, and opening code and Claude Code sessions. */

import { openUrl, revealItemInDir } from "@tauri-apps/plugin-opener";
import {
  type Site,
  onPanelHistory,
  onPanelPage,
  onPanelTitle,
  type Pane,
  panelClose,
  panelGo,
  panelNavigate,
  panelReload,
  panelUrl,
  pathExists,
  ptyKill,
  ptyRunning,
  ptyShellLabel,
  ptyShells,
  ptyWrite,
  terminalOpenClaude,
} from "./native";
import { FLIGHT_MS } from "./flight";
import { type Needing, needing, nextNeeding, NOT_BEEN } from "./nextClaude";
import { type Jump, type JumpMove, moveJump, NO_JUMPS, STAY_MS, visit } from "./jumpList";
import { historyOf, panelMoves, siteOf, withHistory } from "./panelHistory";
import { ensureWorktree, expandHome } from "./repos";
import {
  type AppState,
  BOARD_TAB,
  getState,
  moveBefore,
  neighbour,
  type PanelItem,
  setPersisted,
  setRuntime,
  subscribe,
  type Tab,
  tabBarIds,
  tabId,
  toast,
} from "./store";
import {
  attachLaunch,
  createStory,
  drawerState,
  drawerSwitch,
  latestTask,
  openInDrawer,
  openOutsideStory,
  openPlanner,
  openStory,
  PLANNER,
  plannerSessions,
  prepareInApp,
  refreshStory,
  sessionState,
  setDrawer,
  showConversation,
  showEmptyCard,
  showFailed,
  startTask,
  storyClosed,
  ticketUrl,
  wantInDrawer,
  wantsMe,
} from "./stories";
import {
  CANCEL_RENAME,
  claudeTabLabel,
  restored,
  shellId,
  shellNumber,
  switched,
  TAB_NAME_INPUT,
  type TerminalTab,
  toggled,
  withLabel,
  withoutTab,
  withTab,
} from "./shellTerminal";
import { isAssistantOpen, setAssistantOpen } from "../assistant/ui/open";
import { linkTarget } from "./links";
import { type AddressAt, pageInFront, siteFor } from "./webAddress";
import { jiraSprintUrl } from "./text";
import { ticketProjects } from "./tickets";
import type { PrKey, PrSnapshot } from "./types";

// --- side panel and tabs ------------------------------------------------

function sameItem(a: PanelItem, b: PanelItem) {
  if (a.kind === "github") return b.kind === "github" && a.url === b.url;
  if (a.kind === "jira") return b.kind === "jira" && a.url === b.url;
  if (a.kind === "web") return b.kind === "web" && a.url === b.url;
  if (a.kind === "node") return b.kind === "node" && a.story === b.story && a.node === b.node;
  if (a.kind === "plan") return b.kind === "plan" && a.story === b.story;
  if (a.kind === "local") return b.kind === "local" && a.target.worktree === b.target.worktree;
  if (a.kind === "review") return b.kind === "review" && a.key === b.key;
  if (a.kind === "since") return b.kind === "since" && a.key === b.key && a.of === b.of;
  if (b.kind === "node" || b.kind === "plan" || b.kind === "local") return false;
  return b.kind === "code" && a.key === b.key && a.file === b.file && a.line === b.line;
}

export function pushPanel(item: PanelItem) {
  setRuntime((r) => {
    const stack = r.panel.open ? r.panel.stack : [];
    const top = stack.at(-1);
    if (top && sameItem(top, item)) return { ...r, panel: { open: true, stack } };
    return { ...r, panel: { open: true, stack: [...stack, item].slice(-20) } };
  });
}

/** Show a GitHub page in the side panel. */
export const openPanel = (url: string) => pushPanel({ kind: "github", url });

/**
 * Show a page in the side panel's Jira or web view. Opening the page the
 * panel already shows goes back to it, wherever the user went from there.
 */
function openSitePage(kind: "jira" | "web", url: string) {
  const { panel } = getState().r;
  const top = panel.open ? panel.stack.at(-1) : undefined;
  if (top?.kind === kind && top.url === url) void panelNavigate(kind, url).catch(() => null);
  else pushPanel({ kind, url });
}

/** Show a Jira page, such as a ticket, in the side panel's Jira view. */
export const openJiraPage = (url: string) => openSitePage("jira", url);

/** Show any other web page in the side panel's web view. */
export const openWebPage = (url: string) => openSitePage("web", url);

/** Show an http(s) page in the side panel, in the view for its site (see `siteFor`). */
export function openPage(url: string) {
  const site = siteFor(url, getState().p.settings.jiraBoardUrl);
  if (site === "github") openPanel(url);
  else openSitePage(site, url);
}

/** Open a link clicked in a terminal or in the app's text; `systemBrowser` with ⌘ held (see `linkTarget`). */
export function openLink(url: string, systemBrowser: boolean) {
  const to = linkTarget(url, systemBrowser);
  if (to === "panel") {
    // Web pages stay hidden while the assistant's bar is open.
    setAssistantOpen(false);
    openPage(url);
  } else if (to === "system") void openUrl(url).catch(() => null);
}

/** Edit the address of the side panel's web page or the browser tab in front, or show the field for a new page. */
export const editAddress = (at: AddressAt | "field") =>
  setRuntime((r) => ({ ...r, address: { at, asked: (r.address?.asked ?? 0) + 1 } }));

/** Stop editing an address there, if one is. */
export function closeAddress(at: AddressAt | "field") {
  if (getState().r.address?.at === at) setRuntime((r) => ({ ...r, address: null }));
}

/** ⌘L: the address of the web page in front, or with none the field for a new page. */
export function openLocation() {
  const { p, r } = getState();
  if (r.address?.at === "field") return editAddress("field");
  // The assistant makes way; a dialog keeps the window.
  if (isAssistantOpen()) setAssistantOpen(false);
  else if (r.modals > 0) return;
  editAddress(pageInFront(r, p.settings.jiraBoardUrl) ?? "field");
}

/**
 * ⏎ on a typed address: the browser tab goes there itself; the side panel in the view for that site, which goes there
 * from the page it's on, so Back returns to it, when it's the one showing.
 */
export function openAddress(url: string, from: AddressAt | "field" | "new-tab") {
  const { p, r } = getState();
  setRuntime((now) => ({ ...now, address: null }));
  if (from === "new-tab") return openBrowserTab(url);
  if (from === "tab") {
    const id = r.activeTab.replace(/^browser:/, "");
    void panelNavigate({ tab: id }, url).catch((e) => toast(`Tab: ${e}`, "error"));
    return;
  }
  const site = siteFor(url, p.settings.jiraBoardUrl);
  if (from === "panel" && siteOf(r.panel.stack.at(-1)) === site) {
    void panelNavigate(site, url).catch((e) => toast(`Side panel: ${e}`, "error"));
  } else openPage(url);
}

/** Whether the side panel shows Jira. */
export const jiraShows = () => {
  const { panel } = getState().r;
  return panel.open && panel.stack.at(-1)?.kind === "jira";
};

/**
 * The Jira button and ⌘J: show Jira in the side panel where it was left, or
 * close the panel when Jira is showing. Asks for the board in Settings the
 * first time.
 */
export function toggleJira() {
  if (!jiraSprintUrl(getState().p.settings.jiraBoardUrl)) {
    openTab({ kind: "settings" });
    toast("Add your Jira board's URL under Jira, then the button opens its current sprint.");
    return;
  }
  if (jiraShows()) closePanel();
  else pushPanel({ kind: "jira" });
}

/** ⌘N: a plan, or why there can't be one. */
export function newPlan() {
  if (getState().p.settings.plansTab) void createStory();
  else
    toast("Plans is off: turn it on in Settings, under General.", "info", {
      label: "Settings",
      run: () => openTab({ kind: "settings", section: "tabs" }),
    });
}

/**
 * ⌘W while the floating terminal has the focus is its own, as in iTerm: it closes the terminal's tab (while a tab's name
 * is being typed, it ends that, as Escape does, and keeps the tab and its shell). False when it hasn't.
 */
export function closeInTerminal(): boolean {
  if (!terminalHasFocus()) return false;
  const focused = document.activeElement;
  const { active } = getState().r.terminal;
  if (focused?.classList.contains(TAB_NAME_INPUT)) focused.dispatchEvent(new Event(CANCEL_RENAME));
  else if (active) closeTerminalTab(active);
  return true;
}

/** Show or hide the floating terminal (Ctrl-\, the title bar's button, the View menu). */
export function toggleTerminal() {
  setRuntime((r) => ({ ...r, terminal: toggled(r.terminal, () => ({ id: nextShellId() })) }));
}

/**
 * Whether the keyboard is in the floating terminal: this page has the focus
 * (not a side panel page) and it's on the terminal, its tabs or buttons.
 */
export function terminalHasFocus() {
  if (!getState().r.terminal.open || !document.hasFocus()) return false;
  return !!document.activeElement?.closest(".shell-terminal");
}

/** Whether the keyboard is in the assistant's box: this page has the focus, and it's on the box. */
export function assistantHasFocus() {
  if (!isAssistantOpen() || !document.hasFocus()) return false;
  return !!document.activeElement?.matches(".asst-field textarea");
}

// Tab ids count up from the page's load time, so they follow any tab a page before a reload opened.
let shellCount = Date.now();
const nextShellId = () => shellId(++shellCount);

/**
 * Open a new tab in the floating terminal, show it and focus it: a login
 * shell in `cwd` ($HOME without one; an absolute path or `~/…`), called
 * `label` (otherwise the foreground program or the folder), with `run` typed
 * at its prompt. Returns its id.
 */
export function openTerminalTab(opts: { cwd?: string; label?: string; run?: string } = {}) {
  const tab: TerminalTab = { id: nextShellId(), ...opts };
  setRuntime((r) => ({ ...r, terminal: withTab(r.terminal, tab) }));
  return tab.id;
}

/**
 * Start Claude Code in a new tab of the floating terminal: `start` makes the
 * launch for the tab's id (terminal_open_claude, terminal_start_claude). The
 * tab, in `tab.cwd` and called `tab.label`, is opened, shown and focused once
 * the launch is ready: the app has its shell run Claude on its first start
 * only, then stay a login shell there.
 */
export async function launchClaude(start: (tab: string) => Promise<void>, tab: { cwd: string; label: string }) {
  const opened: TerminalTab = { id: nextShellId(), ...tab };
  await start(opened.id);
  setRuntime((r) => ({ ...r, terminal: withTab(r.terminal, opened) }));
}

/** Show a tab of the floating terminal. */
export function showTerminalTab(id: string) {
  setRuntime((r) => ({ ...r, terminal: switched(r.terminal, id) }));
}

/** Close a tab of the floating terminal, ending its shell. Closing the last one hides the terminal. */
export function closeTerminalTab(id: string) {
  setRuntime((r) => ({ ...r, terminal: withoutTab(r.terminal, id) }));
  void ptyKill(id).catch(() => null);
}

/**
 * Rename a tab of the floating terminal; null goes back to its automatic
 * name. The app keeps the name with the tab's shell, so a reloaded page gets it.
 */
export function renameTerminalTab(id: string, label: string | null) {
  setRuntime((r) => ({ ...r, terminal: withLabel(r.terminal, id, label) }));
  void ptyShellLabel(id, label).catch(() => null);
}

/** After a reload, the tabs whose shells are still running come back (to reattach when shown). */
export async function restoreTerminalTabs() {
  const shells = await ptyShells().catch(() => []);
  const tabs = shells.map((s): TerminalTab => ({
    id: s.id,
    ...(s.label ? { label: s.label } : {}),
    ...(s.dir ? { cwd: s.dir } : {}),
  }));
  for (const t of tabs) shellCount = Math.max(shellCount, shellNumber(t.id) ?? 0);
  if (tabs.length) setRuntime((r) => ({ ...r, terminal: restored(r.terminal, tabs) }));
}

/** Show a PR's review in the side panel. */
export const openReviewInPanel = (key: PrKey) => pushPanel({ kind: "review", key });

/** Show a PR's changes in the side panel, optionally scrolled to a file and line. */
export const openDiff = (key: PrKey, file?: string, line?: number | null) =>
  pushPanel({ kind: "code", key, file, line });

/** The side panel's Back: a page back in the web page's own history, or to the panel page it was opened from. */
export function panelBack() {
  const { site, back } = panelMoves(getState().r);
  if (site && back === "page") {
    void panelGo(site, -1).catch(() => null);
    return;
  }
  setRuntime((r) =>
    r.panel.stack.length > 1 ? { ...r, panel: { ...r.panel, stack: r.panel.stack.slice(0, -1) } } : r,
  );
}

/** The side panel's Forward: a page forward in the web page's own history. */
export function panelForward() {
  const { site, forward } = panelMoves(getState().r);
  if (site && forward) void panelGo(site, 1).catch(() => null);
}

/** The webview of the web page in front, as ⌘L has it; null without one. */
function paneInFront(): Pane | null {
  const { p, r } = getState();
  const at = pageInFront(r, p.settings.jiraBoardUrl);
  if (at === "tab") return { tab: r.activeTab.replace(/^browser:/, "") };
  return at === "panel" ? siteOf(r.panel.stack.at(-1)) : null;
}

/** Load the web page in front again. False without one. */
export function reloadPage(): boolean {
  const pane = paneInFront();
  if (pane) void panelReload(pane).catch(() => null);
  return !!pane;
}

/** Back or Forward on what's in front: a browser tab's page, or the side panel. False when there's nowhere to go. */
export function pageGo(delta: -1 | 1): boolean {
  const { r } = getState();
  const pane = paneInFront();
  if (typeof pane === "object" && pane) {
    const history = historyOf(r.paneHistory, pane);
    if (!(delta < 0 ? history.back : history.forward)) return false;
    void panelGo(pane, delta).catch(() => null);
    return true;
  }
  const moves = panelMoves(r);
  if (!r.panel.open || !(delta < 0 ? moves.back : moves.forward)) return false;
  if (delta < 0) panelBack();
  else panelForward();
  return true;
}

export function closePanel() {
  setRuntime((r) => ({ ...r, panel: { open: false, stack: [] } }));
}

/** Close the side panel if `item` is the page it shows: after a send from that page has gone. */
export function closePanelShowing(item: PanelItem) {
  const { panel } = getState().r;
  const top = panel.open ? panel.stack.at(-1) : undefined;
  if (top && sameItem(top, item)) closePanel();
}

/**
 * ⌘W: the browser tab in front, when one is. In front of any other tab, the side panel while it's open, and then the
 * tab itself (Board and My PRs stay).
 */
export function closeInFront() {
  const { activeTab, panel, tabs } = getState().r;
  if (activeTab.startsWith("browser:")) closeTab(activeTab);
  else if (panel.open) closePanel();
  else if (tabs.some((t) => tabId(t) === activeTab)) closeTab(activeTab);
}

export function openTab(tab: Tab) {
  const id = tabId(tab);
  const isNew = !getState().r.tabs.some((t) => tabId(t) === id);
  setRuntime((r) => ({
    ...r,
    // An open tab is reused, with the new target (file and line).
    tabs: r.tabs.some((t) => tabId(t) === id) ? r.tabs.map((t) => (tabId(t) === id ? tab : t)) : [...r.tabs, tab],
    activeTab: id,
  }));
  if (isNew && (tab.kind === "story" || tab.kind === "browser")) rememberTabs();
}

/** Move a tab (dragged in the tab bar) just before another, or to the end. */
export function moveTab(id: string, before: string | null) {
  setRuntime((r) => ({ ...r, tabs: moveBefore(r.tabs, id, before, tabId) }));
  rememberTabs();
}

/** The open plans' and browser tabs come back after a restart, in this order (see restoredTabs). */
function rememberTabs() {
  const { tabs } = getState().r;
  const browserTabs = tabs.flatMap((t, order) =>
    t.kind === "browser" ? [{ id: t.id, url: t.url, ...(t.title ? { title: t.title } : {}), order }] : [],
  );
  setPersisted((p) => {
    const stories = { ...p.stories };
    tabs.forEach((t, i) => {
      if (t.kind === "story" && stories[t.id] && stories[t.id].tabOrder !== i)
        stories[t.id] = { ...stories[t.id], tabOrder: i };
    });
    return { ...p, stories, browserTabs };
  });
}

export function closeTab(id: string) {
  const closing = getState().r.tabs.find((t) => tabId(t) === id);
  setRuntime((r) => {
    const i = r.tabs.findIndex((t) => tabId(t) === id);
    if (i < 0) return r;
    const tabs = r.tabs.filter((_, j) => j !== i);
    let activeTab = r.activeTab;
    if (activeTab === id) activeTab = tabs[i - 1] ? tabId(tabs[i - 1]) : tabs[0] ? tabId(tabs[0]) : BOARD_TAB;
    return { ...r, tabs, activeTab };
  });
  if (closing?.kind === "story") queueMicrotask(() => storyClosed(closing.id));
  if (closing?.kind === "browser") {
    void panelClose({ tab: closing.id }).catch(() => null);
    rememberTabs();
  }
}

/**
 * "Open in tab" on a web page in the side panel: the page the panel is on goes into a new browser tab, in front, and
 * the side panel closes.
 */
export async function moveWebToTab(site: Site, fallback: string) {
  const url = (await panelUrl(site).catch(() => null)) ?? fallback;
  openBrowserTab(url);
  closePanel();
}

/** Open a web page in a new browser tab, in front. */
function openBrowserTab(url: string) {
  const id = `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  openTab({ kind: "browser", id, url });
}

/** Follow where the side panel's and tabs' web pages can go back and forward to. */
export const listenForPaneHistory = () =>
  onPanelHistory(({ site, ...history }) =>
    setRuntime((r) => ({ ...r, paneHistory: withHistory(r.paneHistory, site, history) })),
  );

const tabOf = (pane: Pane) => (typeof pane === "object" ? pane.tab : null);

/** Change a browser tab's address or title, and keep it for after a restart. */
function updateBrowserTab(id: string, change: { url?: string; title?: string }) {
  const tab = getState().r.tabs.find((t) => t.kind === "browser" && t.id === id);
  if (!tab || tab.kind !== "browser") return;
  const next = { ...tab, ...change };
  if (next.url === tab.url && next.title === tab.title) return;
  setRuntime((r) => ({ ...r, tabs: r.tabs.map((t) => (t === tab ? next : t)) }));
  rememberTabs();
}

/**
 * Browser tabs follow their pages: the address on every page load, and the title as it changes. Sites that move by
 * `pushState` (GitHub) fire no page load, but change the title, so a title change asks for the address too.
 */
export function listenForBrowserTabs() {
  const pages = onPanelPage(({ site, url }) => {
    const id = tabOf(site);
    if (id) updateBrowserTab(id, { url });
  });
  const titles = onPanelTitle(({ site, title }) => {
    const id = tabOf(site);
    if (!id) return;
    updateBrowserTab(id, { title: title.trim() || undefined });
    void panelUrl(site).then(
      (url) => url && updateBrowserTab(id, { url }),
      () => null,
    );
  });
  return Promise.all([pages, titles]).then((offs) => () => offs.forEach((off) => off()));
}

export const activateTab = (id: string) => setRuntime((r) => ({ ...r, activeTab: id }));

/**
 * Next Tab and Previous Tab: the floating terminal's tabs while it's shown, with the focus or without, or else the tab
 * bar's. False when there's no other tab to go to.
 */
export function stepTab(delta: -1 | 1): boolean {
  const { p, r } = getState();
  const { open, tabs, active } = r.terminal;
  const to = open
    ? neighbour(
        tabs.map((t) => t.id),
        active,
        delta,
      )
    : neighbour(tabBarIds(r.tabs, p.settings), r.activeTab, delta);
  if (to === null) return false;
  if (open) showTerminalTab(to);
  else activateTab(to);
  return true;
}

/** Show a story's subtask in the side panel. */
export const openNode = (story: string, node: string) => pushPanel({ kind: "node", story, node });

/** The card an open drawer is on, a subtask's or PLANNER: whose Claude it shows, or could start. */
function nodeInDrawer(story: string): string | null {
  const { hidden, launch, card } = drawerState(story);
  if (hidden) return null;
  if (!launch) return card ?? null;
  const { sessions } = getState().r.storyFiles[story] ?? {};
  const shown = sessions?.find((s) => s.id === launch.session);
  return shown ? (shown.kind === "task" ? (shown.node ?? null) : PLANNER) : null;
}

/** The same, when the conversation it shows is one that has something for me. */
function needingInDrawer(story: string): string | null {
  const loaded = getState().r.storyFiles[story];
  const { launch } = drawerState(story);
  return loaded && launch && wantsMe(sessionState(loaded, launch.session)) ? nodeInDrawer(story) : null;
}

/** The subtask of the plan in front that I'm on: the one whose Claude is in the drawer, or else the one card selected. */
function subtaskInFront(story: string): string | null {
  const { storyFiles, graphSelected } = getState().r;
  const loaded = storyFiles[story];
  const selected = graphSelected?.story === story && graphSelected.cards.length === 1 ? graphSelected.cards[0] : null;
  const there = (node: string | null) => (loaded?.graph.nodes.some((n) => n.id === node) ? node : null);
  return there(nodeInDrawer(story)) ?? there(selected);
}

/**
 * Show or hide the page of the subtask I'm on in a plan. While the page of another shows, this one's takes its place;
 * with none to show, a page that's open closes. False when there's neither.
 */
export function toggleDetails(story: string, state?: string): boolean {
  const { panel } = getState().r;
  const top = panel.open ? panel.stack.at(-1) : undefined;
  const showing = top?.kind === "node" && top.story === story ? top.node : null;
  const node = subtaskInFront(story);
  if (state === "hide" || (state !== "show" && showing !== null && (node === null || node === showing))) {
    if (showing !== null) closePanel();
    return true;
  }
  if (node === null) return false;
  openNode(story, node);
  return true;
}

/** Have the graph of a plan in front fit its cards in view, or tidy them up. */
export const askGraph = (story: string, what: "fit" | "tidy") =>
  setRuntime((r) => ({ ...r, graphAsked: { story, what } }));

/** Show a plan's details in the side panel. */
export const openPlanDetails = (story: string) => pushPanel({ kind: "plan", story });

/** Review a worktree's changes before they're pushed (Local review). */
export const openLocalReview = (target: import("./localReview").LocalTarget) => pushPanel({ kind: "local", target });

let turns = 0;
/**
 * Before a jump to a card switches to its plan's tab: the camera then flies there from the tab in front (lib/crossing).
 * In that plan already, or on the way to it, there's nothing to cross. Returns whether there is.
 */
function setOff(story: string): boolean {
  const from = getState().r.activeTab;
  if (from === `story:${story}`) return false;
  setRuntime((r) => ({ ...r, crossing: { from, to: story, turn: ++turns, drawer: null } }));
  return true;
}

/** No flight to `story` any more: it's over, or there's nothing to fly to. */
export const landed = (story: string) => setRuntime((r) => (r.crossing?.to === story ? { ...r, crossing: null } : r));

/** The flight to another plan sets off once its drawer has switched, so nothing starts up on the way. */
function withDrawer(story: string, drawer: Promise<unknown>) {
  setRuntime((r) => (r.crossing?.to === story ? { ...r, crossing: { ...r.crossing, drawer } } : r));
  const shown = () =>
    setRuntime((r) => (r.crossing?.drawer === drawer ? { ...r, crossing: { ...r.crossing, drawer: null } } : r));
  void drawer.then(shown, shown);
  return drawer;
}

/**
 * Show a subtask's card: its plan's tab, with the graph centered on the card. When its conversation is to show too,
 * the drawer opens first, so the card is centered in the room that's left however long the conversation takes.
 */
async function showCard(story: string, node: string, openDrawer = false, from = cardImOn()) {
  jumped(story, node, from);
  setOff(story);
  await openStory(story);
  if (openDrawer) setDrawer(story, { hidden: false });
  setRuntime((r) => ({ ...r, graphFocus: { story, node } }));
}

/**
 * Go to a subtask in its plan and open its Claude, as a click on its card does:
 * the graph centered on the card, its conversation in the drawer. `from`: as for `jumped`.
 */
export async function openInPlan(story: string, node: string, from = cardImOn()) {
  await showCard(story, node, true, from);
  await withDrawer(story, openTaskClaude(story, node));
}

/** A subtask's latest task conversation, in a loaded plan. */
function latestTaskSession(story: string, node: string) {
  const loaded = getState().r.storyFiles[story];
  if (!loaded) throw new Error("Couldn't read the plan.");
  return { loaded, latest: latestTask(loaded.sessions, node) };
}

/**
 * Open a subtask's Claude in its plan's drawer (a click on its card): its latest task conversation, attached to
 * while it runs and resumed when it doesn't, or a first one started. A toast and the drawer say why it couldn't.
 */
export async function openTaskClaude(story: string, node: string) {
  const still = wantInDrawer(story, node);
  try {
    const { latest } = latestTaskSession(story, node);
    if (!latest) return await startTask(story, node);
    const launch = await prepareInApp(story, { resume: latest.id });
    if (still()) showConversation(story, launch);
  } catch (e) {
    if (still()) showFailed(story, e, () => void openTaskClaude(story, node), node);
    else toast(`Couldn't open Claude Code: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
}

/**
 * Show a subtask, or PLANNER, from outside its plan (`koda open <subtask>`, a toast's Show): only its card, so a
 * closed drawer stays closed. An open one switches to its conversation, or says it has none. `closeAssistant` when the
 * assistant asked: its bar would cover the card.
 */
export async function showSubtask(story: string, node: string, closeAssistant: boolean) {
  const from = cardImOn();
  setOff(story);
  try {
    await openOutsideStory(story);
  } catch (e) {
    landed(story);
    throw e;
  }
  const has = () => node === PLANNER || getState().r.storyFiles[story]?.graph.nodes.some((n) => n.id === node);
  // Added a moment ago: the read that just ended may have started before it was.
  if (!has()) await refreshStory(story);
  if (!has()) {
    landed(story);
    throw new Error(`Koda has no subtask "${node}" in that plan.`);
  }
  if (closeAssistant) setAssistantOpen(false);
  jumped(story, node, from);
  setRuntime((r) => ({ ...r, graphFocus: { story, node } }));
  await withDrawer(story, switchDrawer(story, node));
}

/** Go to a subtask's card, or PLANNER's: Show on a "Claude replied" toast, or on the subtask's page. */
export const goToSubtask = (story: string, node: string) =>
  void showSubtask(story, node, false).catch((e: unknown) =>
    toast(`Couldn't show it: ${e instanceof Error ? e.message : String(e)}`, "error"),
  );

/** From Settings: go to a subtask's card, or to a plan's tab without `node`, and close Settings. A failed one keeps it. */
export async function leaveSettingsFor(story: string, node: string | null) {
  try {
    await (node === null ? openOutsideStory(story) : showSubtask(story, node, false));
    closeTab(tabId({ kind: "settings" }));
  } catch (e) {
    toast(`Couldn't show it: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
}

// --- the jump list (lib/jumpList) ---------------------------------------------

let jumps = NO_JUMPS;
/** Counts jumps, so what an earlier one still has to do is dropped. */
let jumpTurn = 0;
/** The last conversation being opened: the next waits for it, so the last one asked for is the one that stays. */
let jumpOpening: Promise<unknown> = Promise.resolve();
function setClaudeOpening(claudeOpening: Jump | null) {
  if (getState().r.claudeOpening !== claudeOpening) setRuntime((r) => ({ ...r, claudeOpening }));
}

/** The card I last went to in each plan. */
const lastCard = new Map<string, string>();
/** The tab I'm on, or a jump is taking me to, and since when. */
let onTab = { id: getState().r.activeTab, since: Date.now() };

/** The card I'm on in a tab: the one I last went to there, or before any, the one its drawer came back on. */
function cardIn(tab: string): Jump | null {
  if (!tab.startsWith("story:")) return null;
  const story = tab.slice("story:".length);
  const node = lastCard.get(story) ?? nodeInDrawer(story);
  return node === null ? null : { story, node };
}

/** The card I'm on, if any: there's none on the Board, say. */
export const cardImOn = () => cardIn(onTab.id);

const stayed = () => Date.now() - onTab.since >= STAY_MS;

/** I'm on this card from now on. */
function arrived({ story, node }: Jump) {
  lastCard.set(story, node);
  onTab = { id: `story:${story}`, since: Date.now() };
}

// However the tab in front changes (a click, a key, one closed, a plan opened), the card I leave counts once I've
// stayed there. A jump to another plan has said so already (`arrived`), so its change of tab isn't a second move.
let inFront = onTab.id;
subscribe(() => {
  const { activeTab } = getState().r;
  if (activeTab === inFront) return;
  inFront = activeTab;
  if (activeTab === onTab.id) return;
  const left = cardImOn();
  if (left && stayed()) jumps = visit(jumps, left);
  onTab = { id: activeTab, since: Date.now() };
});

/**
 * I went to a card (a subtask's, or PLANNER): the jump keys can come back to it, and to the one I left, however short
 * my stay. `from` is that one, for a jump that has switched tabs before it gets here.
 */
export function jumped(story: string, node: string, from = cardImOn()) {
  if (from) jumps = visit(jumps, from);
  jumps = visit(jumps, { story, node });
  arrived({ story, node });
  jumpTurn++;
  setClaudeOpening(null);
}

/** Open a plan's closed drawer where it was left. That may be another card's Claude than the one I went to since. */
export function reopenDrawer(story: string) {
  setDrawer(story, { hidden: false });
  const node = nodeInDrawer(story);
  if (node !== null) jumped(story, node);
}

/** Whether a card is still there, as far as Koda has read: a closed plan's graph may not have been. */
function cardExists({ story, node }: Jump) {
  const { p, r } = getState();
  if (!p.stories[story]) return false;
  const graph = r.storyFiles[story]?.graph ?? r.planGraphs[story];
  return node === PLANNER || !graph || graph.nodes.some((n) => n.id === node);
}

/** Ctrl-O, Ctrl-I and Ctrl-P. False, and nothing happens, when there's no card that way. */
export function jumpTo(move: JumpMove): boolean {
  if (!getState().p.settings.plansTab) return false;
  // The card I'm on goes in first, so that I can come back to it.
  const here = cardImOn();
  const next = moveJump(here ? visit(jumps, here, !stayed()) : jumps, move, cardExists, !here);
  if (!next) return false;
  jumps = next;
  arrived(next.entries[next.at]);
  void goToCard(next.entries[next.at]).catch((e: unknown) =>
    toast(`Couldn't open the plan: ${e instanceof Error ? e.message : String(e)}`, "error"),
  );
  return true;
}

/**
 * Go to a card as a click on it would: its plan's tab, the camera, and its Claude in the drawer. Unlike a click, it
 * doesn't start a first Claude for a card without one; the drawer then offers to, and stays closed if it was.
 */
async function goToCard({ story, node }: Jump) {
  const turn = ++jumpTurn;
  setClaudeOpening(null);
  // The assistant's bar would cover the card.
  setAssistantOpen(false);
  const { activeTab, storyFiles } = getState().r;
  const crosses = setOff(story);
  if (activeTab !== `story:${story}` || !storyFiles[story]) {
    const opened = openStory(story);
    // With its files read, the graph is there already: no need to wait for them to be read again.
    if (storyFiles[story]) opened.catch(() => null);
    else {
      try {
        await opened;
      } catch (e) {
        landed(story);
        throw e;
      }
    }
    if (turn !== jumpTurn) return;
  }
  const sessions = getState().r.storyFiles[story]?.sessions ?? [];
  const hasClaude = node === PLANNER ? plannerSessions(sessions).length > 0 : !!latestTask(sessions, node);
  // The halo goes to the card now: put on as its Claude opens, it would look like a second ripple.
  setClaudeOpening(hasClaude && node !== PLANNER ? { story, node } : null);
  // From now on, one still getting ready for the card I left doesn't take the drawer.
  wantInDrawer(story, node);
  if (hasClaude) setDrawer(story, { hidden: false });
  if (!hasClaude) {
    showEmptyCard(story, node);
    return setRuntime((r) => ({ ...r, graphFocus: { story, node } }));
  }
  // Within the plan, as the camera lands: a terminal starting on the way would make it stutter, and a key pressed
  // meanwhile goes on without opening this one. At once when the view is on the card already. To another plan, the
  // camera waits for the drawer instead, so I can type while it flies.
  let opened = false;
  const open = () => {
    if (opened) return;
    opened = true;
    jumpOpening = jumpOpening
      .then(() => {
        if (turn !== jumpTurn) return;
        // Coming from another plan, its Claude is often the one that drawer was left on: its terminal stays then.
        if (crosses && !drawerSwitch(sessions, node, drawerState(story))) return;
        return node === PLANNER ? openPlanner(story) : openTaskClaude(story, node);
      })
      .catch(() => null)
      .then(() => {
        if (turn === jumpTurn) setClaudeOpening(null);
      });
  };
  if (crosses) {
    open();
    setRuntime((r) => ({ ...r, graphFocus: { story, node } }));
    void withDrawer(story, jumpOpening);
    return;
  }
  window.setTimeout(open, FLIGHT_MS);
  setRuntime((r) => ({ ...r, graphFocus: { story, node, onThere: open } }));
}

/** To a card of an open plan whose files are read, or PLANNER's: its tab, and the camera, straight away. */
function flyToCard(story: string, node: string) {
  // The assistant's bar would cover the card.
  setAssistantOpen(false);
  jumped(story, node);
  if (setOff(story)) void openStory(story).catch(() => null);
  setRuntime((r) => ({ ...r, graphFocus: { story, node } }));
}

/** Show the Planner: its card in the plan in front, as its pin does. An open drawer switches to its conversation. */
export function showPlanner(story: string) {
  flyToCard(story, PLANNER);
  void switchDrawer(story, PLANNER);
}

let been = NOT_BEEN;

/**
 * Next Claude Needing You: go to the next card with something for me, as a click on its edge arrow does, in the plan
 * in front or else another open one. Returns the card, or null, and nothing moves, when there's none.
 */
export function goToNextNeeding(): Needing | null {
  const { tabs, activeTab, storyFiles } = getState().r;
  const open = tabs.flatMap((t) => (t.kind === "story" ? [t.id] : []));
  const front = open.find((id) => activeTab === `story:${id}`);
  const plans = front ? [front, ...open.filter((id) => id !== front)] : open;
  const now = Date.now();
  const cards = plans.flatMap((id) => (storyFiles[id] ? needing(id, storyFiles[id], now) : []));
  const next = nextNeeding(cards, been, front ? { story: front, node: needingInDrawer(front) } : null);
  if (!next) return null;
  been = next.been;
  goToNeeding(next.card);
  return next.card;
}

/** To a card with something for me, in any open plan. An open drawer switches to its Claude; with several, in a series, it stays as it is. */
export function goToNeeding({ story, claudes }: Needing) {
  flyToCard(story, claudes[0]);
  if (claudes.length === 1) void withDrawer(story, switchDrawer(story, claudes[0], true));
}

/**
 * An open drawer switches to a card's conversation (PLANNER: the plan's own), or says it has none; a closed one stays closed.
 * `needing` when it's for what the card has for me: of the plan's own conversations, the drawer then goes to that one.
 */
export async function switchDrawer(story: string, node: string, needing = false) {
  const sessions = getState().r.storyFiles[story]?.sessions ?? [];
  wantInDrawer(story, node);
  if (needing && node === PLANNER && !drawerState(story).hidden && needingInDrawer(story) !== PLANNER) {
    const loaded = getState().r.storyFiles[story];
    const its = plannerSessions(sessions).find((s) => wantsMe(sessionState(loaded, s.id)));
    if (its) return openInDrawer(story, { resume: its.id });
  }
  if (node === PLANNER ? !plannerSessions(sessions).length : !latestTask(sessions, node)) {
    if (!drawerState(story).hidden) showEmptyCard(story, node);
  } else if (drawerSwitch(sessions, node, drawerState(story))) {
    await (node === PLANNER ? openPlanner(story) : openTaskClaude(story, node));
  }
}

/** Go to a subtask's Claude: its card in its plan, with its conversation in the drawer while it runs. */
export async function goToTaskClaude(story: string, node: string) {
  await showCard(story, node);
  const { latest } = latestTaskSession(story, node);
  if (latest && (await ptyRunning().catch(() => [] as string[])).includes(latest.id)) {
    showConversation(story, attachLaunch(latest));
  }
}

/** Show the floating terminal's latest tab in `cwd`. False when there's none: it was closed. */
export function showTerminalTabIn(cwd: string): boolean {
  const tab = getState().r.terminal.tabs.findLast((t) => t.cwd === cwd);
  if (tab) showTerminalTab(tab.id);
  return !!tab;
}

/**
 * Ask a subtask's Claude something, from outside its plan: its card in its
 * plan, with its latest task conversation in the drawer. Running in
 * Koda, the message is typed in (Claude Code queues it mid-turn), but not
 * while it waits on a question or permission: typing would answer it. Not
 * running, it's resumed with the message. Without one, a task Claude starts
 * with the message as its task. False when it couldn't be given the message.
 */
export async function sendToTaskClaude(
  story: string,
  node: string,
  message: string,
  /** The button to press again once the Claude is free, for the toast when it's waiting. */
  again: string,
): Promise<boolean> {
  await showCard(story, node, true);
  wantInDrawer(story, node);
  const { loaded, latest } = latestTaskSession(story, node);
  if (!latest) {
    await startTask(story, node, message);
    return true;
  }
  const running = (await ptyRunning().catch(() => [] as string[])).includes(latest.id);
  if (!running) {
    // An exited one is still kept for its last screen: clear it, or the terminal would attach to it.
    await ptyKill(latest.id).catch(() => null);
    const launch = await prepareInApp(story, { resume: latest.id });
    showConversation(story, { ...launch, prompt: message, resume: true });
    return true;
  }
  showConversation(story, attachLaunch(latest));
  if (sessionState(loaded, latest.id) === "waiting") {
    toast(`The subtask's Claude is waiting for you: answer it, then ${again} again.`, "error");
    return false;
  }
  await ptyWrite(latest.id, message);
  await new Promise((r) => setTimeout(r, 150));
  await ptyWrite(latest.id, "\r");
  return true;
}

/** The Jira projects whose ticket keys are links in terminals and the app's text (see `ticketProjects`). */
export function knownTicketProjects({ p, r }: AppState = getState()): string[] {
  const graphs = [...Object.values(r.storyFiles).map((s) => s.graph), ...Object.values(r.planGraphs)];
  return ticketProjects(p.settings.jiraBoardUrl, p.stories, graphs);
}

/** Open a ticket clicked in text: in the side panel's Jira site, or in the browser with ⌘ held. */
export function openTicket(key: string, systemBrowser: boolean) {
  const url = ticketUrl(key);
  if (!url) return;
  if (systemBrowser) return void openUrl(url).catch(() => null);
  // Web pages stay hidden while the assistant's bar is open.
  setAssistantOpen(false);
  openJiraPage(url);
}

/** Move a review or diff from the side panel into its own tab. */
export function moveToTab(item: Extract<PanelItem, { kind: "review" | "code" }>) {
  openTab(item);
  setRuntime((r) => {
    const stack = r.panel.stack.filter((it) => !(it.kind === item.kind && "key" in it && it.key === item.key));
    return { ...r, panel: stack.length ? { open: true, stack } : { open: false, stack: [] } };
  });
}

export const moveReviewToTab = (key: PrKey) => moveToTab({ kind: "review", key });

// --- opening code ----------------------------------------------------------

/**
 * Resume the latest review round's Claude Code session in a tab of Koda's
 * terminal named for the PR, in the PR's worktree (checked out again if it
 * was removed).
 */
export async function openInClaudeCode(key: PrKey) {
  const { p, r } = getState();
  const pr = p.prs[key];
  const round = r.latest[key];
  if (!pr || !round) return;
  try {
    let worktree = round.meta.worktree;
    if (!(await pathExists(`${worktree}/.git`))) {
      toast(`Checking out ${pr.repo}#${pr.number}…`);
      worktree = (await ensureWorktree(pr, p.settings)).worktree;
    }
    // It's told how to change the findings the page shows (`koda review`).
    await launchClaude((tab) => terminalOpenClaude(worktree, round.meta.sessionId, tab, key), {
      cwd: worktree,
      label: claudeTabLabel([pr]),
    });
  } catch (e) {
    toast(`Couldn't open Claude Code: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
}

/** Show a worktree Claude recorded on a plan's PR in Finder. */
export async function openWorktree(path: string) {
  try {
    const full = await expandHome(path);
    if (!(await pathExists(full))) return toast(`The worktree isn't there any more: ${path}`, "error");
    await revealItemInDir(full);
  } catch (e) {
    toast(`Couldn't open ${path}: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
}

/** Copy the full path of a worktree recorded on a plan's PR (which may start with `~`). */
export async function copyWorktreePath(path: string) {
  try {
    await navigator.clipboard.writeText(await expandHome(path));
    toast("Worktree path copied");
  } catch (e) {
    toast(`Couldn't copy the path: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
}

/** Show a file in Finder. */
export async function openFile(path: string) {
  try {
    await revealItemInDir(path);
  } catch (e) {
    toast(`Couldn't open ${path}: ${e instanceof Error ? e.message : String(e)}`, "error");
  }
}

export const blobUrl = (pr: PrSnapshot, sha: string, file: string, line?: number | null) =>
  `https://github.com/${pr.owner}/${pr.repo}/blob/${sha}/${file.split("/").map(encodeURIComponent).join("/")}${line ? `#L${line}` : ""}`;

// Dev only: this module holds app-wide state (timers, queues, posts in
// flight). Hot-swapping it would leave the UI on a fresh copy while the
// old one keeps running, so reload the page instead.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
