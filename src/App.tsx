import { useCallback, useEffect, useRef, useState } from "react";
import {
  activateTab,
  addPrs,
  classifyAll,
  closeTab,
  editAddress,
  listenForBrowserTabs,
  listenForCli,
  listenForPaneHistory,
  moveTab,
  start,
} from "./lib/app";
import { listenForPlanFiles } from "./lib/planWatch";
import {
  BOARD_TAB,
  dismissToast,
  MINE_TAB,
  setRuntime,
  shownTabs,
  tabId,
  toast,
  useStore,
  type Tab,
} from "./lib/store";
import { extractPrRefs, jiraSprintUrl, timeAgo } from "./lib/text";
import { Board } from "./ui/Board";
import { MyPrs } from "./ui/MyPrs";
import { classifyMine } from "./lib/classify";
import { ClaudeStatus, Dropdown, Modal, SplitButton, type MenuItem } from "./ui/common";
import { useOpenPlansWatch, usePlanPrJournal } from "./ui/storyHooks";
import { closedStories, createStory, graphActivity, graphErrors, openStory, renameStory } from "./lib/stories";
import { StoryPage } from "./ui/StoryPage";
import { reducedMotion } from "./ui/useFlight";
import { DiffView } from "./ui/DiffView";
import { ReviewPage } from "./ui/ReviewPage";
import { Settings } from "./ui/Settings";
import { GivenContext } from "./ui/GivenContext";
import { ROLE_NAMES } from "./lib/givenContext";
import { AddressField } from "./ui/AddressField";
import { KeyboardShortcuts } from "./ui/KeyboardShortcuts";
import { SidePanel } from "./ui/SidePanel";
import { BrowserTabPage, browserTabLabel } from "./ui/BrowserTab";
import { SetupScreen } from "./ui/Setup";
import { ShellTerminal } from "./ui/ShellTerminal";
import {
  followTerminalFocus,
  handleKey,
  handleMenu,
  runAction,
  tooltip,
  updateMenu,
  withShortcut,
} from "./lib/runActions";
import { setupShows } from "./lib/setup";
import { clipboardText, kodaBuildInfo, onMenu, type KodaBuildInfo } from "./lib/native";
import { devBuildLabel } from "./lib/updates";
import { ClaudeNotice } from "./ui/ClaudeNotice";
import { AssistantBar, AssistantButton } from "./assistant/ui/AssistantBar";
import "./App.css";

const menuFailed = (e: unknown) => toast(`Couldn't fill the app menu: ${String(e)}`, "error");

export default function App() {
  const ready = useStore((s) => s.r.ready);
  const setup = useStore((s) => s.r.setup);
  const settingUp = useStore((s) => setupShows(s.r));
  const tabs = useStore((s) => s.r.tabs);
  const activeTab = useStore((s) => s.r.activeTab);
  const active = tabs.find((t) => tabId(t) === activeTab);
  const myPrsOn = useStore((s) => s.p.settings.myPrsTab);
  const plansOn = useStore((s) => s.p.settings.plansTab);
  // A page a jump leaves for a plan stays up until the camera comes down there.
  const crossing = useStore((s) => (`story:${s.r.crossing?.to}` === s.r.activeTab ? s.r.crossing : null));
  const pane = (tab: string) => {
    const leaving = crossing?.from === tab && !reducedMotion();
    return {
      className: `tab-pane ${leaving ? "leaving" : ""} ${leaving && crossing.down ? "down" : ""}`,
      hidden: activeTab !== tab && !leaving,
    };
  };
  const [startError, setStartError] = useState<string | null>(null);

  useEffect(() => {
    start().catch((e) => setStartError(String(e)));
  }, []);

  // Read here, at the top, so that every tooltip with a shortcut in it is drawn again when one changes.
  const shortcuts = useStore((s) => s.p.settings.shortcuts);
  useEffect(() => void updateMenu().catch(menuFailed), [shortcuts]);
  useEffect(() => {
    const stopFollowing = followTerminalFocus(menuFailed);
    const off = onMenu(handleMenu);
    return () => {
      stopFollowing();
      void off.then((unlisten) => unlisten());
    };
  }, []);

  useEffect(() => {
    const off = listenForCli();
    return () => void off.then((unlisten) => unlisten());
  }, []);

  useEffect(() => {
    const off = listenForPlanFiles();
    return () => void off.then((unlisten) => unlisten());
  }, []);

  useEffect(() => {
    const off = listenForBrowserTabs();
    return () => void off.then((unlisten) => unlisten());
  }, []);

  useEffect(() => {
    const off = listenForPaneHistory();
    return () => void off.then((unlisten) => unlisten());
  }, []);

  // Koda's shortcuts that aren't in the app menu (which gets its own first), wherever the focus is in this page and
  // before anything else sees the key: a terminal would send it to its program.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!handleKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <div className="app">
      <TitleBar />
      <ClaudeNotice />
      <div className="main-row">
        <div className="main-col">
          <main className="main">
            {startError && <div className="notice error">Could not start: {startError}</div>}
            {(!ready || !setup) && !startError && <div className="pad dim">Checking your setup…</div>}
            {ready && settingUp && (activeTab === BOARD_TAB || (activeTab === MINE_TAB && myPrsOn)) && <SetupScreen />}
            {/* The board stays mounted so it keeps its scroll position. */}
            {ready && setup && !settingUp && (
              <div {...pane(BOARD_TAB)}>
                <Board />
              </div>
            )}
            {ready && setup && !settingUp && myPrsOn && (
              <div {...pane(MINE_TAB)}>
                <MyPrs />
              </div>
            )}
            {ready && active?.kind === "review" && <ReviewPage key={active.key} prKey={active.key} placement="tab" />}
            {ready && active?.kind === "code" && (
              <div className="page wide">
                <DiffView
                  key={`${active.key}:${active.file}:${active.line}`}
                  prKey={active.key}
                  file={active.file}
                  line={active.line}
                />
              </div>
            )}
            {ready && active?.kind === "settings" && <Settings section={active.section} />}
            {ready && active?.kind === "given" && <GivenContext key={active.role} role={active.role} />}
            {ready && active?.kind === "story" && plansOn && <StoryPage id={active.id} />}
            {ready && active?.kind === "browser" && <BrowserTabPage key={active.id} tab={active} />}
          </main>
        </div>
        <ShellTerminal />
        <SidePanel />
      </div>
      <Toasts />
      <AssistantBar />
      <AddressField />
      <KeyboardShortcuts />
    </div>
  );
}

/** The whole error, when it happened, and when GitHub last answered. */
function pollErrorTitle(error: { message: string; at: string }, lastPollAt: string | null) {
  const when = new Date(error.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const last = lastPollAt ? ` The last check that worked was ${timeAgo(lastPollAt)}.` : "";
  return `${error.message}\n\nFailed at ${when}.${last}`;
}

/**
 * The window's title bar: tabs on the left beside the window buttons, status
 * and app actions on the right. Its empty space drags the window.
 */
function TitleBar() {
  const polling = useStore((s) => s.r.polling);
  const pollError = useStore((s) => s.r.pollError);
  const lastPollAt = useStore((s) => s.p.lastPollAt);
  const viewer = useStore((s) => s.p.viewer);
  const activeTab = useStore((s) => s.r.activeTab);
  const showIgnored = useStore((s) => s.r.showIgnored);
  const prs = useStore((s) => s.p.prs);
  // classifyAll reads these from the store too: re-render when they change.
  useStore((s) => s.p.ignored);
  useStore((s) => s.p.noRush);
  useStore((s) => s.p.manual);
  useStore((s) => s.p.pushChecks);
  const terminalOpen = useStore((s) => s.r.terminal.open);
  const adding = useStore((s) => s.r.addingPrs);
  const board = [...classifyAll(prs).values()];
  const ignored = board.filter((e) => e.c.group === "ignored").length;
  // Re-render the "checked … ago" label every 30 s.
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, []);

  return (
    <header className="titlebar" data-tauri-drag-region>
      <DevBanner />
      <Tabs
        waiting={
          board.filter((e) => e.c.group === "listed" && (e.c.column === "unblock" || e.c.column === "ready")).length
        }
      />
      <span className="spacer" data-tauri-drag-region />
      {activeTab === BOARD_TAB && ignored > 0 && (
        <button
          className={`bar-button ${showIgnored ? "on" : ""}`}
          title={tooltip("toggle-ignored")}
          onClick={() => runAction("toggle-ignored")}
        >
          <Icon name="eyeOff" /> {ignored} ignored
        </button>
      )}
      {pollError ? (
        <span className="error small bar-status" title={pollErrorTitle(pollError, lastPollAt)}>
          GitHub: {pollError.message.replace(/^GitHub: /, "").slice(0, 60)}
        </span>
      ) : (
        <span className="dim small bar-status" data-tauri-drag-region>
          {polling ? "Checking GitHub…" : lastPollAt ? `Checked ${timeAgo(lastPollAt)}` : ""}
          {viewer ? ` · @${viewer}` : ""}
        </span>
      )}
      <button
        className="bar-icon"
        title={tooltip("check-github")}
        aria-label="Refresh"
        onClick={() => runAction("check-github")}
        disabled={polling}
      >
        <Icon name="refresh" spin={polling} />
      </button>
      <button className="bar-button" title={tooltip("add-prs")} onClick={() => runAction("add-prs")}>
        <Icon name="plus" /> Add PRs
      </button>
      <AssistantButton />
      <button
        className={`bar-icon ${terminalOpen ? "on" : ""}`}
        title={tooltip("toggle-terminal")}
        aria-label="Terminal"
        aria-pressed={terminalOpen}
        onClick={() => runAction("toggle-terminal")}
      >
        <Icon name="terminal" />
      </button>
      <button
        className="bar-icon"
        title={tooltip("open-settings")}
        aria-label="Settings"
        onClick={() => runAction("open-settings")}
      >
        <Icon name="settings" />
      </button>
      {adding && <AddPrsDialog onClose={() => setRuntime((r) => ({ ...r, addingPrs: false }))} />}
    </header>
  );
}

/**
 * Koda Dev's mark, so it's never mistaken for the installed Koda: a stripe
 * along the top of the window, and its name and what it was built from by
 * the window buttons. The installed app shows neither.
 */
function DevBanner() {
  const [info, setInfo] = useState<KodaBuildInfo | null>(null);
  useEffect(() => {
    kodaBuildInfo()
      .then(setInfo)
      .catch(() => null);
  }, []);
  if (!info?.dev) return null;
  const { detail, title } = devBuildLabel(info);
  return (
    <>
      <span className="dev-stripe" aria-hidden="true" />
      <span className="dev-badge" title={title} data-tauri-drag-region>
        <span className="dev-name" data-tauri-drag-region>
          Koda Dev
        </span>
        {detail && (
          <span className="dev-detail" data-tauri-drag-region>
            {detail}
          </span>
        )}
      </span>
    </>
  );
}

const ICONS = {
  refresh: (
    <>
      <path d="M13 8a5 5 0 1 1-1.46-3.54" />
      <path d="M13 2.5v3h-3" />
    </>
  ),
  plus: <path d="M8 3v10M3 8h10" />,
  terminal: (
    <>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <path d="M5 6.5 7 8.5 5 10.5M8.5 10.5h2.5" />
    </>
  ),
  settings: (
    <>
      <path d="M2 4.5h7.5M12.5 4.5H14M2 8h1.5M6.5 8H14M2 11.5h8.5M13.5 11.5H14" />
      <circle cx="11" cy="4.5" r="1.5" />
      <circle cx="5" cy="8" r="1.5" />
      <circle cx="12" cy="11.5" r="1.5" />
    </>
  ),
  eyeOff: (
    <>
      <path d="M2 8s2.2-4 6-4 6 4 6 4-2.2 4-6 4-6-4-6-4z" />
      <circle cx="8" cy="8" r="1.7" />
      <path d="M3 13 13 3" />
    </>
  ),
};

function Icon({ name, spin }: { name: keyof typeof ICONS; spin?: boolean }) {
  return (
    <svg
      className={`ui-icon ${spin ? "spinning" : ""}`}
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {ICONS[name]}
    </svg>
  );
}

function Tabs({ waiting }: { waiting: number }) {
  const tabs = useStore((s) => s.r.tabs);
  const activeTab = useStore((s) => s.r.activeTab);
  const prs = useStore((s) => s.p.prs);
  const myPrs = useStore((s) => s.p.myPrs);
  const me = useStore((s) => s.p.viewer) ?? "";
  const needsMe = Object.values(myPrs).filter((pr) => classifyMine(pr, me).column === "needsYou").length;
  const myPrsOn = useStore((s) => s.p.settings.myPrsTab);
  // Turned off while it's open: back to the board.
  useEffect(() => {
    if (!myPrsOn && activeTab === MINE_TAB) activateTab(BOARD_TAB);
  }, [myPrsOn, activeTab]);
  const jiraSet = useStore((s) => !!jiraSprintUrl(s.p.settings.jiraBoardUrl));
  const jiraOpen = useStore((s) => s.r.panel.open && s.r.panel.stack.at(-1)?.kind === "jira");
  const stories = useStore((s) => s.p.stories);
  const plansOn = useStore((s) => s.p.settings.plansTab);
  // The plan tab whose title is being edited.
  const [renaming, setRenaming] = useState<string | null>(null);
  const nav = useRef<HTMLElement>(null);
  const { drag, startDrag, justDragged } = useTabDrag(nav);
  const label = (t: Tab) => {
    if (t.kind === "settings") return { text: "Settings", title: "Settings" };
    if (t.kind === "given")
      return { text: `Given to ${ROLE_NAMES[t.role]}`, title: `Everything Koda gives ${ROLE_NAMES[t.role]}` };
    if (t.kind === "browser") return browserTabLabel(t);
    if (t.kind === "story") {
      const e = stories[t.id];
      // The ticket is metadata: it goes in the tooltip, and only names
      // the tab while the plan has no title yet.
      const title = e?.title ?? e?.ticket ?? "New plan";
      const ticket = e?.ticket && e.title ? ` · ${e.ticket}` : "";
      return {
        text: title,
        title: `Plan: ${title}${ticket} · double-click to rename`,
        plan: t.id,
      };
    }
    const pr = prs[t.key];
    const name = pr ? `${pr.repo}#${pr.number}` : t.key;
    return { text: t.kind === "code" ? `Changes · ${name}` : `Review · ${name}`, title: pr?.title ?? t.key };
  };
  return (
    <nav className="tabs" data-tauri-drag-region ref={nav}>
      <button
        className={`tab jira ${jiraOpen ? "on" : ""}`}
        title={jiraSet ? tooltip("toggle-jira") : "Jira: add your board in Settings"}
        aria-label="Jira"
        onClick={() => runAction("toggle-jira")}
      >
        <JiraIcon />
      </button>
      <button
        className={`tab ${activeTab === BOARD_TAB ? "active" : ""}`}
        title={`${tooltip("show-board")}`}
        onClick={() => runAction("show-board")}
      >
        Board
        {waiting > 0 && (
          <span className="tab-count accent" title="Worth your time now: Unblock someone, plus Likely ready">
            {waiting}
          </span>
        )}
      </button>
      {myPrsOn && (
        <button
          className={`tab ${activeTab === MINE_TAB ? "active" : ""}`}
          title={tooltip("show-my-prs")}
          onClick={() => runAction("show-my-prs")}
        >
          My PRs{needsMe > 0 && <span className="tab-count">{needsMe}</span>}
        </button>
      )}
      {shownTabs(tabs, plansOn).map((t, i, shown) => {
        const id = tabId(t);
        const { text, title, plan } = label(t) as { text: string; title: string; plan?: string };
        const dragging = drag?.id === id;
        const dropHere = drag && !dragging && drag.before === id;
        const dropAfter = drag && drag.before === null && i === shown.length - 1 && !dragging;
        return (
          <div
            key={id}
            data-tab={id}
            className={`tab closable ${activeTab === id ? "active" : ""} ${dragging ? "dragging" : ""} ${dropHere ? "drop-before" : ""} ${dropAfter ? "drop-after" : ""}`}
            style={dragging ? { transform: `translateX(${drag.dx}px)` } : undefined}
            title={title}
            onPointerDown={startDrag(id)}
            onClick={() => !justDragged.current && activateTab(id)}
            onAuxClick={(e) => e.button === 1 && closeTab(id)}
            onDoubleClick={plan ? () => setRenaming(plan) : undefined}
          >
            {plan && <PlanTabStatus id={plan} />}
            {plan && renaming === plan ? (
              <PlanTabTitleInput id={plan} title={stories[plan]?.title ?? ""} onDone={() => setRenaming(null)} />
            ) : (
              <span className="tab-text">{text}</span>
            )}
            <button
              className="icon"
              aria-label={`Close ${text}`}
              onClick={(e) => {
                e.stopPropagation();
                closeTab(id);
              }}
            >
              ×
            </button>
          </div>
        );
      })}
      <NewTabButton plansOn={plansOn} />
      <PlansWatch on={plansOn} ids={plansOn ? tabs.filter((t) => t.kind === "story").map((t) => t.id) : []} />
    </nav>
  );
}

/**
 * Dragging a tab along the bar puts it where it's dropped (moveTab). Board and My PRs aren't draggable, so they stay
 * first. Pointer events rather than HTML drag and drop, which the window's own drag handling can take over.
 */
function useTabDrag(nav: React.RefObject<HTMLElement | null>) {
  const [drag, setDrag] = useState<{ id: string; dx: number; before: string | null } | null>(null);
  // A drag just ended: the click that follows it doesn't switch tabs.
  const justDragged = useRef(false);
  const startDrag = (id: string) => (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button, input")) return;
    const x0 = e.clientX;
    let moving = false;
    let before: string | null = null;
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      if (!moving && Math.abs(dx) < 5) return;
      moving = true;
      const others = [...(nav.current?.querySelectorAll<HTMLElement>("[data-tab]") ?? [])].filter(
        (el) => el.dataset.tab !== id,
      );
      const next = others.find((el) => {
        const r = el.getBoundingClientRect();
        return ev.clientX < r.left + r.width / 2;
      });
      before = next?.dataset.tab ?? null;
      setDrag({ id, dx, before });
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setDrag(null);
      if (!moving) return;
      justDragged.current = true;
      setTimeout(() => (justDragged.current = false), 0);
      moveTab(id, before);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return { drag, startDrag, justDragged };
}

/**
 * A plan's full title, edited in its tab. Enter or clicking away saves;
 * Escape, an empty title or an unchanged one leaves it as it was.
 */
function PlanTabTitleInput({ id, title, onDone }: { id: string; title: string; onDone: () => void }) {
  const [text, setText] = useState(title);
  // Enter closes the input, and then it blurs: save once.
  const done = useRef(false);
  const finish = (save: boolean) => {
    if (done.current) return;
    done.current = true;
    onDone();
    if (save && text.trim() && text.trim() !== title) void renameStory(id, text);
  };
  return (
    <input
      className="tab-title-input"
      autoFocus
      onFocus={(e) => e.target.select()}
      value={text}
      size={Math.min(48, Math.max(16, text.length + 2))}
      placeholder="What is this plan?"
      aria-label="Plan title"
      onChange={(e) => setText(e.target.value)}
      onBlur={() => finish(true)}
      // Clicks in the input stay in it: they don't switch or close the tab.
      onClick={(e) => e.stopPropagation()}
      onAuxClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        // Keep the app's shortcuts (on window) from seeing the typing.
        e.stopPropagation();
        if (e.key === "Enter") finish(true);
        if (e.key === "Escape") finish(false);
      }}
    />
  );
}

/**
 * Keeps open plans' Claudes' statuses fresh while their tabs aren't shown,
 * and gives the plans' journals their PRs' states after each GitHub check.
 */
function PlansWatch({ ids, on }: { ids: string[]; on: boolean }) {
  useOpenPlansWatch(ids);
  usePlanPrJournal(on);
  return null;
}

/** What a plan's Claudes are doing, on its tab: what its graph's cards show, together. */
function PlanTabStatus({ id }: { id: string }) {
  const loaded = useStore((s) => s.r.storyFiles[id]);
  if (!loaded) return null;
  return <ClaudeStatus state={graphActivity(loaded).plan} error={graphErrors(loaded).plan} />;
}

/** + after the tabs: a new plan, a web page, or a plan whose tab was closed. Without Plans, just the web page. */
function NewTabButton({ plansOn }: { plansOn: boolean }) {
  const [menu, setMenu] = useState<MenuItem[] | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const click = async () => {
    if (menu) return setMenu(null);
    const closed = plansOn ? await closedStories() : [];
    setMenu([
      ...(plansOn ? [{ label: "New plan", detail: tooltip("new-plan"), run: () => void createStory() }] : []),
      {
        label: "New web page",
        detail: withShortcut("open-location", "Open an address, or search"),
        run: () => editAddress("field"),
      },
      ...closed.slice(0, 12).map((e, i) => ({
        label: e.ticket ? `${e.ticket} · ${e.title ?? "Untitled"}` : (e.title ?? "Untitled plan"),
        detail: e.openedAt > new Date(0).toISOString() ? `Opened ${timeAgo(e.openedAt)}` : undefined,
        divided: i === 0,
        run: () => void openStory(e.id),
      })),
    ]);
  };
  return (
    <>
      <button
        ref={button}
        className="tab new-story"
        title={plansOn ? "New plan or web page" : "New web page"}
        aria-label={plansOn ? "New plan or web page" : "New web page"}
        onClick={() => void click()}
      >
        <Icon name="plus" />
      </button>
      {menu && <Dropdown anchor={button} items={menu} align="left" onClose={() => setMenu(null)} />}
    </>
  );
}

/** Jira's mark, from Simple Icons (CC0). */
function JiraIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="currentColor">
      <path d="M11.571 11.513H0a5.218 5.218 0 0 0 5.232 5.215h2.13v2.057A5.215 5.215 0 0 0 12.575 24V12.518a1.005 1.005 0 0 0-1.005-1.005zm5.723-5.756H5.736a5.215 5.215 0 0 0 5.215 5.214h2.129v2.058a5.218 5.218 0 0 0 5.215 5.214V6.758a1.001 1.001 0 0 0-1.001-1.001zM23.013 0H11.455a5.215 5.215 0 0 0 5.215 5.215h2.129v2.057A5.215 5.215 0 0 0 24 12.483V1.005A1.001 1.001 0 0 0 23.013 0Z" />
    </svg>
  );
}

function AddPrsDialog({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState("");
  const close = useCallback(onClose, [onClose]);
  useEffect(() => {
    // Prefill from the clipboard when it holds PR links.
    clipboardText()
      .then((clip) => {
        if (extractPrRefs(clip).length) setText((t) => t || clip);
      })
      .catch(() => null);
  }, []);
  const refs = extractPrRefs(text);
  const settings = useStore((s) => s.p.settings);
  const submit = (mode: "quick" | "deep" | null) => {
    close();
    void addPrs(text, mode);
  };
  return (
    <Modal
      title="Add pull requests"
      onClose={close}
      actions={
        <>
          <button onClick={close}>Cancel</button>
          <span className="spacer" />
          <SplitButton
            primary
            disabled={!refs.length}
            label="Add and review"
            title={`Add them and review each (${settings.quick.model} · ${settings.quick.effort} effort)`}
            menuTitle="More ways to add"
            run={() => submit("quick")}
            items={[
              {
                label: "Add and deep review",
                detail: `${settings.deep.model} · ${settings.deep.effort} effort`,
                run: () => submit("deep"),
              },
              {
                label: "Add without reviewing",
                detail: "List them on the board; review when you're ready",
                run: () => submit(null),
              },
            ]}
          />
        </>
      }
    >
      <p className="dim small">
        Paste links, <code>owner/repo#123</code>, or a whole message. Every PR in it is added, and reviewed in order
        unless you choose not to, so a stack is reviewed bottom-up.
      </p>
      <textarea autoFocus rows={8} value={text} onChange={(e) => setText(e.target.value)} />
      <div className="dim small">{refs.length ? refs.join(", ") : "No pull requests found yet"}</div>
    </Modal>
  );
}

function Toasts() {
  const toasts = useStore((s) => s.r.toasts);
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast ${t.tone}`}>
          <span>{t.text}</span>
          {t.action && (
            <button
              className="link"
              onClick={() => {
                t.action!.run();
                dismissToast(t.id, "action");
              }}
            >
              {t.action.label}
            </button>
          )}
          <button className="icon" aria-label="Close" onClick={() => dismissToast(t.id)}>
            ×
          </button>
          {t.countdown && <span className="toast-countdown" style={{ animationDuration: `${t.durationMs}ms` }} />}
        </div>
      ))}
    </div>
  );
}
