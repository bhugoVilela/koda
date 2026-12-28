/**
 * Every app-wide action Koda has, in one list: the app menu, the keyboard
 * shortcuts, buttons' tooltips, and `koda app` (the assistant's way to look
 * actions up and run them) all come from it. src/lib/runActions.ts does that.
 *
 * What belongs here works from any screen. Keys that mean something on one
 * screen only (Escape in a dialog, the Board's card keys) stay there. Nothing
 * here destroys anything: no removing plans or worktrees.
 *
 * Add an action here and it's in all those places. Ids never change:
 * shortcuts are saved by them.
 */
import { isAssistantOpen, requestStartFresh, setAssistantOpen, toggleAssistant } from "../assistant/ui/open";
import { closeWindow } from "./native";
import { poll } from "./polling";
import { changeSetting, SETTINGS, SETTINGS_PLACES, type SettingsSection } from "./settingsList";
import { drawerState, latestTask, openOutsideStory, openPlanner, PLANNER, setDrawer } from "./stories";
import { BOARD_TAB, getState, MINE_TAB, setRuntime } from "./store";
import { findPlan, findSubtask } from "./planLookup";
import { jiraSprintUrl } from "./text";
import {
  activateTab,
  askGraph,
  cardImOn,
  closeInFront,
  closeInTerminal,
  goToNextNeeding,
  jiraShows,
  jumped,
  jumpTo,
  newPlan,
  openAddress,
  openInPlan,
  openLocation,
  openPage,
  openPlanDetails,
  openTab,
  openTerminalTab,
  pageGo,
  reloadPage,
  reopenDrawer,
  showPlanner,
  showSubtask,
  stepTab,
  toggleDetails,
  toggleJira,
  toggleTerminal,
} from "./views";
import { addressUrl } from "./webAddress";

/** Who runs an action: the user, by a key, the menu or a button; or a Claude (or the user) with `koda app run`. */
export interface Caller {
  from: "key" | "menu" | "button" | "assistant" | "cli";
  /** The plan `koda` was run in, if any. */
  plan?: string;
}

export interface Arg {
  name: string;
  description: string;
  optional?: true;
  /** The only values it takes; any text without them. */
  values?: () => readonly string[];
}

interface Base {
  /** As in the app menu. */
  title: string;
  /** One line on what it does: the tooltip of its button and menu item, and in `koda app list`. */
  description: string;
  /**
   * Its place in the app menu: the menu, and the group in it (a separator goes between groups). One with a shortcut that
   * has to work inside a web page needs a place: only the menu gets keys there.
   */
  menu?: { in: "app" | "file" | "view" | "window" | "help"; group: number };
  /** Its shortcut unless the user chose another (see src/lib/shortcuts.ts for how it's written). */
  shortcut?: string;
  /**
   * With the focus in the floating terminal, the shortcut goes to the program there instead. Claudes in plans' drawers
   * never keep a shortcut of Koda's: a jump opens one, and the next jump has to work from there.
   *
   * "default-shortcut": only while it has its default one. These came without a shortcut once, so one the user gave
   * them then is saved with nothing about terminals, and meant that Koda gets it.
   */
  leaveToTerminals?: true | "default-shortcut";
  /** Why `koda app run` can't run it: only the user does. */
  userOnly?: string;
  /** Why it can't be done now, if it can't; its shortcut then isn't taken from the page. */
  unavailable?: () => string | null;
}

export interface Action extends Base {
  id: string;
  /** Given in this order to `koda app run`, required ones first. */
  args: readonly Arg[];
  /** What it returns is told to whoever ran it with `koda app run`; what it throws says why it couldn't. */
  run: (args: Record<string, string | undefined>, by: Caller) => string | void | Promise<string | void>;
}

type ArgsOf<A extends readonly Arg[]> = {
  [P in A[number] as P extends { optional: true } ? never : P["name"]]: string;
} & { [P in A[number] as P extends { optional: true } ? P["name"] : never]?: string };

const action = <const Id extends string, const A extends readonly Arg[] = readonly []>(
  a: Base & { id: Id; args?: A; run: (args: ArgsOf<A>, by: Caller) => string | void | Promise<string | void> },
) => ({ ...a, args: a.args ?? [] }) as unknown as Action & { id: Id };

/** Run with `koda app run`, so there's someone to tell. */
const asked = (by: Caller) => by.from === "cli" || by.from === "assistant";

/** What's shown would be under the assistant's bar, web pages above all: the bar closes. */
const makeWay = () => setAssistantOpen(false);

const plansOff = () =>
  getState().p.settings.plansTab
    ? null
    : "Plans is off in Koda: turn it on in Settings › General, or set plans-tab to on.";

const planInFront = () => {
  const { activeTab } = getState().r;
  return activeTab.startsWith("story:") ? activeTab.slice("story:".length) : null;
};

const noPlanInFront = () => (planInFront() ? null : "No plan is in front.");

/** For Fit the Graph and Tidy Up. */
const askGraphInFront = (what: "fit" | "tidy", by: Caller) => {
  const plan = planInFront();
  if (!plan) return;
  if (asked(by)) makeWay();
  askGraph(plan, what);
};

/** For what's shown or hidden: a Claude can't see which it is, so it says which it wants. */
const SHOW = {
  name: "state",
  description: "show or hide; the other of what it is now when left out",
  optional: true,
  values: () => ["show", "hide"],
} as const;
const toggles = (state: string | undefined, shown: boolean, toggle: () => void) => {
  if (!state || (state === "show") !== shown) toggle();
};

const PLAN = { name: "plan", description: "Its id, or its title or part of it" } as const;
const PLAN_OF = {
  name: "plan",
  description: "The plan's id or title; the plan you're in, or the one in front, when left out",
  optional: true,
} as const;
const SUBTASK = {
  name: "subtask",
  description: "Its id, or its title or part of it; planner for the plan's own",
} as const;

/** The plan and subtask meant by an action's arguments. */
async function subtaskOf(args: { subtask: string; plan?: string }, by: Caller) {
  const given = args.plan ?? by.plan ?? planInFront();
  if (!given) throw new Error("Say which plan it's in: no plan is in front.");
  const plan = await findPlan(given);
  const node = /^(the )?plan(ner)?$/i.test(args.subtask)
    ? { id: PLANNER, title: "The planner" }
    : await findSubtask(plan.id, args.subtask);
  return { plan, node };
}

/** An action that does nothing without somewhere to go: the user sees that, a Claude is told. */
const moved = (did: boolean, by: Caller, none: string) => {
  if (!did && asked(by)) throw new Error(none);
};

export const ACTIONS = [
  // --- the app
  action({
    id: "open-settings",
    title: "Settings…",
    description: "Open Koda's settings",
    menu: { in: "app", group: 0 },
    shortcut: "Cmd+,",
    args: [
      {
        name: "section",
        description: "The section to go to",
        optional: true,
        values: () => SETTINGS_PLACES,
      },
    ],
    run: ({ section }) => openTab({ kind: "settings", ...(section ? { section: section as SettingsSection } : {}) }),
  }),
  action({
    id: "change-setting",
    title: "Change a Setting",
    description: "Change one of Koda's settings",
    args: [
      { name: "setting", description: "Which one", values: () => SETTINGS.map((s) => s.id) },
      { name: "value", description: "What to set it to" },
    ],
    run: async ({ setting, value }) => `${setting} is now ${await changeSetting(setting, value)}.`,
  }),

  // --- opening things
  action({
    id: "new-plan",
    title: "New Plan",
    description: "Plan a piece of work with Claude",
    menu: { in: "file", group: 0 },
    shortcut: "Cmd+N",
    run: (_, by) => {
      const off = asked(by) && plansOff();
      if (off) throw new Error(off);
      newPlan();
    },
  }),
  action({
    id: "open-location",
    title: "Open Location…",
    description: "Type an address or a search to open, or edit the address of the web page in front",
    menu: { in: "file", group: 0 },
    shortcut: "Cmd+L",
    run: () => openLocation(),
  }),
  action({
    id: "open-web-page",
    title: "Open a Web Page",
    description: "Open a web page in the side panel, or in a tab",
    args: [
      { name: "address", description: "Its address; anything else is searched for" },
      {
        name: "in",
        description: "Where; the side panel when left out",
        optional: true,
        values: () => ["panel", "tab"],
      },
    ],
    run: ({ address, in: where }) => {
      const url = addressUrl(address);
      if (!url) throw new Error("The address is empty.");
      makeWay();
      if (where === "tab") openAddress(url, "new-tab");
      else openPage(url);
      return `Opened ${url}`;
    },
  }),
  action({
    id: "open-plan",
    title: "Open a Plan",
    description: "Open a plan in its tab",
    args: [PLAN],
    unavailable: plansOff,
    run: async (args) => {
      const plan = await findPlan(args.plan);
      await openOutsideStory(plan.id);
      return `Opened ${plan.title}`;
    },
  }),
  action({
    id: "open-plan-details",
    title: "Open a Plan's Details",
    description: "Open a plan's details in the side panel: its conversations and where it stands",
    args: [PLAN],
    unavailable: plansOff,
    run: async (args) => {
      const plan = await findPlan(args.plan);
      await openOutsideStory(plan.id);
      openPlanDetails(plan.id);
      return `Opened the details of ${plan.title}`;
    },
  }),
  action({
    id: "open-subtask",
    title: "Show a Subtask",
    description: "Show a subtask's card in its plan's graph",
    args: [SUBTASK, PLAN_OF],
    unavailable: plansOff,
    run: async (args, by) => {
      const { plan, node } = await subtaskOf(args, by);
      await showSubtask(plan.id, node.id, by.from === "assistant");
      return `Showing ${node.title}, in ${plan.title}`;
    },
  }),
  action({
    id: "open-claude",
    title: "Open a Subtask's Claude",
    description: "Open the conversation of a subtask's Claude, or a plan's planner, in the plan's drawer",
    args: [SUBTASK, PLAN_OF],
    unavailable: plansOff,
    run: async (args, by) => {
      const { plan, node } = await subtaskOf(args, by);
      const from = cardImOn();
      await openOutsideStory(plan.id);
      if (node.id === PLANNER) {
        jumped(plan.id, PLANNER, from);
        await openPlanner(plan.id);
      } else {
        // Opening one that isn't there would start it, which is for the user or the planner to decide.
        if (!latestTask(getState().r.storyFiles[plan.id]?.sessions ?? [], node.id))
          throw new Error(`${node.title} has no Claude yet.`);
        await openInPlan(plan.id, node.id, from);
      }
      makeWay();
      return `Opened the Claude of ${node.title}, in ${plan.title}`;
    },
  }),
  action({
    id: "add-prs",
    title: "Add PRs…",
    description: "Add PRs by link and review them",
    run: () => {
      makeWay();
      setRuntime((r) => ({ ...r, addingPrs: true }));
    },
  }),

  // --- tabs and what's shown
  action({
    id: "show-board",
    title: "Board",
    description: "PRs waiting on your review",
    run: () => activateTab(BOARD_TAB),
  }),
  action({
    id: "show-my-prs",
    title: "My PRs",
    description: "Your own open PRs, by repo and stack",
    unavailable: () =>
      getState().p.settings.myPrsTab ? null : "My PRs is off in Koda: set my-prs-tab to on, or use Settings › General.",
    run: () => activateTab(MINE_TAB),
  }),
  action({
    id: "close-panel-or-tab",
    title: "Close Side Panel or Tab",
    description: "Close the web page or side panel in front, or else the tab",
    menu: { in: "view", group: 0 },
    shortcut: "Cmd+W",
    run: (_, by) => {
      // A Claude running in the terminal would end its own shell.
      if (asked(by) || !closeInTerminal()) closeInFront();
    },
  }),
  action({
    id: "next-tab",
    title: "Next Tab",
    description: "Go to the next tab, or the terminal's next tab while it's open",
    menu: { in: "view", group: 0 },
    shortcut: "Ctrl+L",
    leaveToTerminals: "default-shortcut",
    run: (_, by) => moved(stepTab(1), by, "There's no other tab to go to."),
  }),
  action({
    id: "previous-tab",
    title: "Previous Tab",
    description: "Go to the previous tab, or the terminal's previous tab while it's open",
    menu: { in: "view", group: 0 },
    shortcut: "Ctrl+H",
    leaveToTerminals: "default-shortcut",
    run: (_, by) => moved(stepTab(-1), by, "There's no other tab to go to."),
  }),
  action({
    id: "toggle-jira",
    title: "Show or Hide Jira",
    description: "Show or hide Jira in the side panel, where you left it",
    menu: { in: "view", group: 0 },
    shortcut: "Cmd+J",
    args: [SHOW],
    run: ({ state }, by) => {
      if (asked(by) && !jiraSprintUrl(getState().p.settings.jiraBoardUrl))
        throw new Error("Koda has no Jira board yet: set jira-board to its address.");
      toggles(state, jiraShows(), toggleJira);
      if (asked(by) && jiraShows()) makeWay();
    },
  }),
  action({
    id: "toggle-terminal",
    title: "Show or Hide Terminal",
    description: "Show or hide the terminal: your shell, over any page",
    menu: { in: "view", group: 0 },
    // Control, not ⌘, as in other apps' terminals.
    shortcut: "Ctrl+\\",
    args: [SHOW],
    run: ({ state }) => toggles(state, getState().r.terminal.open, toggleTerminal),
  }),
  action({
    id: "new-terminal-tab",
    title: "New Terminal Tab",
    description: "Open a new tab in the terminal",
    menu: { in: "view", group: 3 },
    shortcut: "Cmd+T",
    run: () => void openTerminalTab(),
  }),
  action({
    id: "toggle-claude",
    title: "Show or Hide the Plan's Claude",
    description: "Show or hide the Claude drawer of the plan in front",
    shortcut: "Cmd+B",
    args: [SHOW],
    unavailable: noPlanInFront,
    run: ({ state }) => {
      const plan = planInFront();
      if (!plan) return;
      const { hidden } = drawerState(plan);
      toggles(state, !hidden, () => (hidden ? reopenDrawer(plan) : setDrawer(plan, { hidden: true })));
    },
  }),
  action({
    id: "toggle-subtask-details",
    title: "Show or Hide Subtask Details",
    description: "Show or hide the page of the subtask whose Claude is in the drawer, or else of the selected card",
    args: [SHOW],
    unavailable: noPlanInFront,
    run: ({ state }, by) => {
      moved(
        toggleDetails(planInFront()!, state),
        by,
        "No subtask's Claude is in the drawer, and no single card is selected.",
      );
      if (asked(by) && state !== "hide") makeWay();
    },
  }),
  action({
    id: "next-claude-needing-you",
    title: "Next Claude Needing You",
    description: "Go to the next subtask whose Claude waits for you, stopped on an error or replied, in any open plan",
    menu: { in: "view", group: 3 },
    shortcut: "Ctrl+N",
    leaveToTerminals: "default-shortcut",
    unavailable: plansOff,
    run: (_, by) => {
      const card = goToNextNeeding();
      moved(!!card, by, "No Claude needs you in the open plans.");
      return card
        ? `Showing ${card.title}, in ${getState().p.stories[card.story]?.title ?? "its plan"}: ${card.why}`
        : undefined;
    },
  }),
  action({
    id: "show-planner",
    title: "Show the Planner",
    description: "Go to the Planner's card in the plan in front, and to its conversation if the drawer is open",
    menu: { in: "view", group: 3 },
    shortcut: "Ctrl+.",
    unavailable: noPlanInFront,
    run: () => showPlanner(planInFront()!),
  }),
  action({
    id: "fit-graph",
    title: "Fit the Graph",
    description: "Zoom the graph of the plan in front so all its cards are in view",
    unavailable: noPlanInFront,
    run: (_, by) => askGraphInFront("fit", by),
  }),
  action({
    id: "tidy-up",
    title: "Tidy Up",
    description: "Fix the spacing in the graph of the plan in front, keeping the order of its cards and areas",
    menu: { in: "view", group: 3 },
    shortcut: "Cmd+F",
    unavailable: noPlanInFront,
    run: (_, by) => askGraphInFront("tidy", by),
  }),
  action({
    id: "toggle-ignored",
    title: "Show or Hide Ignored PRs",
    description: "Show or hide the PRs you ignored, under the Board",
    args: [SHOW],
    run: ({ state }) => {
      const { showIgnored } = getState().r;
      toggles(state, showIgnored, () => setRuntime((r) => ({ ...r, showIgnored: !showIgnored })));
    },
  }),
  action({
    id: "check-github",
    title: "Check GitHub Now",
    description: "Check GitHub for changes to your PRs now",
    run: () => void poll(),
  }),

  // --- the assistant
  action({
    id: "toggle-assistant",
    title: "Show or Hide Assistant",
    description: "Ask the assistant, or tell it what to do",
    menu: { in: "view", group: 1 },
    shortcut: "Cmd+K",
    args: [SHOW],
    run: ({ state }) => toggles(state, isAssistantOpen(), toggleAssistant),
  }),
  action({
    id: "assistant-start-fresh",
    title: "Assistant: Start Fresh",
    description: "Start a new conversation with the assistant",
    menu: { in: "view", group: 1 },
    shortcut: "Shift+Cmd+K",
    userOnly: "it clears the user's conversation with the assistant",
    run: () => requestStartFresh(),
  }),

  // --- going back and forward: the cards visited (src/lib/jumpList.ts, on vim's keys), and web pages
  action({
    id: "jump-back",
    title: "Back to Card",
    description: "Go back to the card you were on before, in any plan",
    menu: { in: "view", group: 2 },
    shortcut: "Ctrl+O",
    leaveToTerminals: true,
    run: (_, by) => moved(jumpTo("back"), by, "There's no card to go back to."),
  }),
  action({
    id: "jump-forward",
    title: "Forward to Card",
    description: "Go forward again to the card you came back from",
    menu: { in: "view", group: 2 },
    shortcut: "Ctrl+I",
    leaveToTerminals: true,
    run: (_, by) => moved(jumpTo("forward"), by, "There's no card to go forward to."),
  }),
  action({
    id: "jump-alternate",
    title: "Previous Card, or Back Again",
    description: "Switch between this card and the one before it",
    menu: { in: "view", group: 2 },
    shortcut: "Ctrl+P",
    leaveToTerminals: true,
    run: (_, by) => moved(jumpTo("alternate"), by, "There's no other card to go to."),
  }),
  action({
    id: "page-back",
    title: "Page Back",
    description: "Go back a page in the web page or side panel in front",
    run: (_, by) => moved(pageGo(-1), by, "There's no page to go back to."),
  }),
  action({
    id: "page-forward",
    title: "Page Forward",
    description: "Go forward a page in the web page in front",
    run: (_, by) => moved(pageGo(1), by, "There's no page to go forward to."),
  }),
  action({
    id: "reload-page",
    title: "Reload Page",
    description: "Load the web page in front again",
    menu: { in: "view", group: 3 },
    shortcut: "Cmd+R",
    run: (_, by) => moved(reloadPage(), by, "No web page is in front."),
  }),

  // --- the window
  action({
    id: "close-window",
    title: "Close Window",
    description: "Close Koda's window, which quits Koda",
    menu: { in: "window", group: 0 },
    // ⌘W closes the side panel or the tab in front.
    shortcut: "Shift+Cmd+W",
    userOnly: "it quits Koda, and the Claudes running in it",
    run: () => void closeWindow(),
  }),

  // --- help
  action({
    id: "keyboard-shortcuts",
    title: "Keyboard Shortcuts",
    description: "Look up every shortcut, and what Koda can do",
    menu: { in: "help", group: 0 },
    shortcut: "Cmd+/",
    run: () => {
      makeWay();
      setRuntime((r) => ({ ...r, showingKeys: true, address: null }));
    },
  }),
] as const;

export type ActionId = (typeof ACTIONS)[number]["id"];
