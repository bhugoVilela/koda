import { ReactFlowProvider } from "@xyflow/react";
import { useEffect, useState } from "react";
import { jumped, openJiraPage, openTaskClaude, reopenDrawer } from "../lib/app";
import { ptyRunning } from "../lib/native";
import {
  graphSummary,
  markSeen,
  drawerState,
  attachLaunch,
  startTask,
  openInDrawer,
  PLANNER,
  plannerSessions,
  setDrawer,
  showConversation,
  showFailed,
  takeNewStory,
  renameStory,
  sessionStatus,
  storyShown,
  ticketUrl,
  type LoadedStory,
} from "../lib/stories";
import type { Crosser } from "../lib/crosser";
import { getState, setPersisted, toast, useStore } from "../lib/store";
import { ClaudeTerminal } from "./ClaudeTerminal";
import { DrawerHead } from "./DrawerHead";
import { tooltip } from "../lib/runActions";
import { StartButtons } from "./PlanDetails";
import { usePrSnapshots, usePrStates, useStoryWatch } from "./storyHooks";
import { StoryGraph } from "./StoryGraph";
import { useCrosser } from "./useCrosser";

/**
 * A story's tab: the Claude drawer on the left, the subtask graph in the
 * middle. A node's detail opens in the side panel. One page for all plans: on a
 * jump to a card in another, the drawer is that plan's at once, and the
 * graph I leave stays up while the camera rises (useCrosser).
 */
export function StoryPage({ id }: { id: string }) {
  useStoryWatch(id);
  useEffect(() => storyShown(id), [id]);
  const loaded = useStore((s) => s.r.storyFiles[id]);
  const drawer = !useStore((s) => s.r.planDrawer[id]?.hidden);
  const { crosser, up } = useCrosser(id);
  const leaving = up !== null && up !== id ? up : null;

  if (!loaded && !leaving) return <div className="pad dim">Opening the plan…</div>;
  return (
    <div className="story">
      {drawer && !loaded ? (
        <EmptyDrawer />
      ) : drawer ? (
        <ClaudeDrawer key={id} id={id} loaded={loaded} onHide={() => setDrawer(id, { hidden: true })} />
      ) : (
        <button className="story-drawer-strip" title={tooltip("toggle-claude")} onClick={() => reopenDrawer(id)}>
          Claude
        </button>
      )}
      <section className="story-main">
        {leaving && <PlanPlane key={leaving} id={leaving} crosser={crosser} />}
        <PlanPlane key={id} id={id} crosser={crosser} under={up !== id} />
      </section>
    </div>
  );
}

/** A plan's header and graph. `under`: another's is still up, and this one is only being drawn. */
function PlanPlane({ id, crosser, under }: { id: string; crosser: Crosser; under?: boolean }) {
  const loaded = useStore((s) => s.r.storyFiles[id]);
  // The graph's selected cards, for the header's summary.
  const [selected, setSelected] = useState<string[]>([]);
  if (!loaded) return null;
  return (
    <div className={`story-plane ${under ? "under" : ""}`}>
      <StoryHead id={id} loaded={loaded} selected={selected} />
      <ReactFlowProvider>
        <StoryGraph id={id} loaded={loaded} crosser={crosser} onSelected={setSelected} />
      </ReactFlowProvider>
    </div>
  );
}

/** While its plan's files are read. */
function EmptyDrawer() {
  const width = useStore((s) => s.p.settings.planDrawerWidth);
  return (
    <aside className="story-drawer" style={{ width }}>
      <div className="pad dim">Opening the plan…</div>
    </aside>
  );
}

// --- the drawer -------------------------------------------------------------

/**
 * The plan's Claude: a conversation in a terminal in the app, which keeps
 * running while the tab is closed or another is shown. With none open, the
 * buttons to start one. The plan's conversations and memory are on
 * its Plan details page (the Planner card's Details).
 */
function ClaudeDrawer({ id, loaded, onHide }: { id: string; loaded: LoadedStory; onHide: () => void }) {
  const width = useStore((s) => s.p.settings.planDrawerWidth);
  // Kept in the store, so a subtask's page can show its conversation here, and it survives switching tabs.
  const { launch, ended, stopped, card, failed } = useStore((s) => s.r.planDrawer[id]) ?? drawerState(id);
  // A jump here from another tab, to a Claude still getting ready: the last one's terminal isn't made only to go again.
  const switching = useStore((s) => s.r.crossing?.to === id && !!s.r.crossing.drawer);
  const setEnded = (e: boolean) => setDrawer(id, { ended: e });
  const [busy, setBusy] = useState(false);
  const sessions = [...loaded.sessions].sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));
  const running = !!launch && !ended;

  const open = async (what: Parameters<typeof openInDrawer>[1]) => {
    setBusy(true);
    await openInDrawer(id, what);
    setBusy(false);
  };

  // Show the conversation that's running; a new plan starts its first.
  useEffect(() => {
    // On a conversation, or a card without one.
    const taken = () => !!drawerState(id).launch || !!drawerState(id).card;
    if (taken()) return;
    let live = true;
    void ptyRunning().then((ids) => {
      // Gone, or a conversation was opened here meanwhile (`koda open <subtask>`).
      if (!live || taken()) return;
      const shown = sessions.find((s) => ids.includes(s.id));
      if (shown) {
        showConversation(id, attachLaunch(shown, shown.cwd ?? null));
      } else if (!sessions.length && takeNewStory(id)) {
        void open({ start: "first" });
      }
    });
    return () => {
      live = false;
    };
    // Only when the drawer opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const current = launch ? sessions.find((s) => s.id === launch.session) : undefined;
  // I went to a subtask's card that has no conversation yet.
  const empty = !launch && card ? loaded.graph.nodes.find((n) => n.id === card) : undefined;
  const startEmpty = async (node: string) => {
    setBusy(true);
    await openTaskClaude(id, node);
    setBusy(false);
  };

  // A new reply, or an error that stopped it, is seen once its conversation shows here, with the app in front.
  const shownStatus = launch ? sessionStatus(loaded, launch.session) : null;
  useEffect(() => {
    if (!launch || (shownStatus?.state !== "done" && shownStatus?.state !== "error")) return;
    const at = shownStatus.at;
    const mark = () => document.hasFocus() && void markSeen(id, launch.session, at);
    mark();
    window.addEventListener("focus", mark);
    return () => window.removeEventListener("focus", mark);
  }, [launch, shownStatus?.state, shownStatus?.at, id]);
  // Fresh Claude for what's showing: a task's starts again for its subtask, in its own folder.
  const freshForCurrent = async () => {
    const node = current?.kind === "task" ? loaded.graph.nodes.find((n) => n.id === current.node) : undefined;
    if (!node) return open({ start: "fresh" });
    return startTask(id, node.id).catch((e) =>
      toast(`Couldn't start Claude Code: ${e instanceof Error ? e.message : String(e)}`, "error"),
    );
  };
  return (
    <aside className="story-drawer" style={{ width }}>
      <DrawerHead
        id={id}
        loaded={loaded}
        current={current}
        empty={empty}
        running={running}
        state={!launch ? null : stopped ? "stopped" : ended ? "exited" : "open now"}
        busy={busy}
        onOpen={(session) => {
          // Another card's is a jump to that card.
          const its = sessions.find((s) => s.id === session);
          jumped(id, (its?.kind === "task" && its.node) || PLANNER);
          void open({ resume: session });
        }}
        onFresh={() => void freshForCurrent()}
        onHide={onHide}
      />

      {switching ? (
        <div className="drawer-view" />
      ) : launch && stopped ? (
        <div className="story-drawer-body">
          <p>{stopped === "done" ? "Stopped: its subtask is done." : "Stopped after sitting idle, to free memory."}</p>
          <p className="dim small">The conversation is kept. Resuming it takes a few seconds.</p>
          <div className="story-drawer-actions">
            <button className="primary" disabled={busy} onClick={() => void open({ resume: launch.session })}>
              Resume
            </button>
          </div>
        </div>
      ) : launch ? (
        <div className="drawer-view">
          <ClaudeTerminal
            key={launch.session + String(launch.prompt)}
            story={id}
            launch={launch}
            onExit={() => setEnded(true)}
            onFailed={(e) => showFailed(id, e, () => showConversation(id, launch), current?.node)}
          />
        </div>
      ) : failed ? (
        <div className="story-drawer-body">
          <p>{failed.error}</p>
          <div className="story-drawer-actions">
            <button className="primary" disabled={busy} onClick={failed.again}>
              Try again
            </button>
          </div>
        </div>
      ) : empty ? (
        <div className="story-drawer-body">
          <p>This subtask has no conversation yet.</p>
          <div className="story-drawer-actions">
            <button className="primary" disabled={busy} onClick={() => void startEmpty(empty.id)}>
              Start Claude
            </button>
          </div>
        </div>
      ) : (
        <div className="story-drawer-body">
          <StartButtons story={id} latest={plannerSessions(loaded.sessions)[0]} onStart={() => jumped(id, PLANNER)} />
        </div>
      )}
      <DrawerSplitter />
    </aside>
  );
}

/** Drag the drawer's right edge to resize it. */
function DrawerSplitter() {
  const startDrag = (e: React.PointerEvent) => {
    const el = e.currentTarget as HTMLElement;
    const startX = e.clientX;
    const startW = getState().p.settings.planDrawerWidth;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const w = Math.min(Math.max(320, startW + ev.clientX - startX), window.innerWidth - 360);
      setPersisted((p) => ({ ...p, settings: { ...p.settings, planDrawerWidth: Math.round(w) } }));
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };
  return <div className="story-drawer-splitter" onPointerDown={startDrag} />;
}

// --- the header ----------------------------------------------------------------

function StoryHead({ id, loaded, selected }: { id: string; loaded: LoadedStory; selected: string[] }) {
  const snapshots = usePrSnapshots();
  const states = usePrStates();
  const { story, graph, graphError } = loaded;
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState("");
  const url = story.ticket ? ticketUrl(story.ticket) : null;
  const save = () => {
    setEditing(false);
    if (title.trim() !== (story.title ?? "")) void renameStory(id, title);
  };
  return (
    <header className="story-head">
      <div className="story-title-row">
        {editing ? (
          <input
            className="story-title-input"
            autoFocus
            value={title}
            placeholder="What is this plan?"
            onChange={(e) => setTitle(e.target.value)}
            onBlur={save}
            onKeyDown={(e) => {
              if (e.key === "Enter") save();
              if (e.key === "Escape") setEditing(false);
            }}
          />
        ) : (
          <h1
            className={`story-title ${story.title ? "" : "dim"}`}
            title="Click to rename"
            onClick={() => {
              setTitle(story.title ?? "");
              setEditing(true);
            }}
          >
            {story.title ?? "New plan"}
          </h1>
        )}
        {story.ticket &&
          (url ? (
            <button className="mark clickable story-ticket" title="Open the ticket" onClick={() => openJiraPage(url)}>
              {story.ticket}
            </button>
          ) : (
            <span className="mark story-ticket" title="Add your Jira board in Settings to open tickets">
              {story.ticket}
            </span>
          ))}
        <span className="spacer" />
        <span className="dim small">{graphSummary(graph, snapshots, states, selected)}</span>
      </div>
      {graphError && (
        <div className="notice error story-graph-error" title="The graph still shows the last version that read">
          {graphError}
        </div>
      )}
    </header>
  );
}
