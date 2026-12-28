import { useState } from "react";
import { jumped, openFile } from "../lib/app";
import { storeDir } from "../lib/native";
import {
  drawerState,
  memorySections,
  openInDrawer,
  PLANNER,
  plannerSessions,
  runningPlanner,
  sessionName,
  sessionState,
  sessionStatus,
  setDrawer,
  type Session,
  type SessionStatus,
} from "../lib/stories";
import { setRuntime, useStore } from "../lib/store";
import { timeAgo } from "../lib/text";
import { ClaudeStatus, ContextGauge, Md } from "./common";
import { useStoryWatch } from "./storyHooks";

export function PlanHead({ story }: { story: string }) {
  const title = useStore((s) => s.r.storyFiles[story]?.story.title);
  return <span className="panel-url">Plan · {title ?? "New plan"}</span>;
}

/** Go to the plan's own Claude: its tab to the front, with its drawer showing. */
function showDrawer(story: string) {
  jumped(story, PLANNER);
  setDrawer(story, { hidden: false });
  setRuntime((r) => ({ ...r, activeTab: `story:${story}` }));
}

/**
 * A plan as a whole, in the side panel: its Claude's conversations, and where
 * things stand from the memory.
 */
export function PlanPage({ story }: { story: string }) {
  // The plan's tab may be closed or hidden; keep its files fresh while this shows.
  useStoryWatch(story);
  const loaded = useStore((s) => s.r.storyFiles[story]);
  const drawer = useStore((s) => s.r.planDrawer[story]) ?? drawerState(story);
  const [busy, setBusy] = useState(false);
  if (!loaded) return <div className="page dim">Loading…</div>;
  const sessions = plannerSessions(loaded.sessions);
  const running = runningPlanner(loaded.sessions, drawer);

  const resume = async (session: string) => {
    setBusy(true);
    showDrawer(story);
    await openInDrawer(story, { resume: session });
    setBusy(false);
  };

  return (
    <div className="page plan-page">
      <div className="page-kicker">Plan</div>
      <h1>{loaded.story.title ?? "New plan"}</h1>

      <h2>Conversations</h2>
      {running ? (
        <div className="drawer-running">
          <span className="story-session-name">
            {sessionName(running, loaded)}
            <ClaudeStatus state={sessionState(loaded, running.id)} error={sessionStatus(loaded, running.id)?.error} />
            <span className="mark ok">Open</span>
          </span>
          <span className="spacer" />
          <button className="primary" onClick={() => showDrawer(story)}>
            Show
          </button>
        </div>
      ) : (
        <StartButtons story={story} latest={sessions[0]} onStart={() => showDrawer(story)} />
      )}
      {sessions.length > 0 && (
        <ul className="story-sessions">
          {sessions.map((s, i) => (
            <SessionRow
              key={s.id}
              session={s}
              name={sessionName(s, loaded)}
              latest={i === 0}
              current={running?.id === s.id}
              status={sessionStatus(loaded, s.id)}
              tokens={loaded.contexts[s.id]?.tokens}
              disabled={busy}
              onOpen={() => (running?.id === s.id ? showDrawer(story) : void resume(s.id))}
            />
          ))}
        </ul>
      )}

      <MemorySection story={story} memory={loaded.memory} />
    </div>
  );
}

/**
 * Start the plan's Claude in its drawer: resume the latest conversation, or a
 * fresh one; a plan without one starts its first.
 */
export function StartButtons({
  story,
  latest,
  onStart,
}: {
  story: string;
  latest: Session | undefined;
  onStart?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const open = async (what: Parameters<typeof openInDrawer>[1]) => {
    setBusy(true);
    onStart?.();
    await openInDrawer(story, what);
    setBusy(false);
  };
  return (
    <div className="story-drawer-actions">
      {latest ? (
        <button className="primary" disabled={busy} onClick={() => void open({ resume: latest.id })}>
          Resume the latest
        </button>
      ) : (
        <button className="primary" disabled={busy} onClick={() => void open({ start: "first" })}>
          Start Claude
        </button>
      )}
      {latest && (
        <button
          disabled={busy}
          title="A new conversation that picks up from memory.md, the plan and the graph. Cheaper than a long one."
          onClick={() => void open({ start: "fresh" })}
        >
          Fresh Claude
        </button>
      )}
    </div>
  );
}

/** Where things stand, from the memory Claude keeps. */
function MemorySection({ story, memory }: { story: string; memory: string }) {
  const sections = memorySections(memory, ["Where we are", "Next", "Open questions"]);
  const openMemory = () => void storeDir().then((dir) => openFile(`${dir}/stories/${story}/memory.md`));
  return (
    <>
      <div className="plan-page-head">
        <h2>Memory</h2>
        <span className="spacer" />
        <button className="link small" onClick={openMemory}>
          Open memory.md
        </button>
      </div>
      {sections.length ? (
        sections.map((s) => (
          <div key={s.heading} className="memory-part">
            <h4>{s.heading}</h4>
            <Md>{s.body}</Md>
          </div>
        ))
      ) : (
        <p className="dim small">Claude hasn't written down where things stand yet.</p>
      )}
    </>
  );
}

function SessionRow({
  session,
  name,
  latest,
  current,
  status,
  tokens,
  disabled,
  onOpen,
}: {
  session: Session;
  name: string;
  latest: boolean;
  current: boolean;
  status: SessionStatus | null;
  tokens: number | undefined;
  disabled: boolean;
  onOpen: () => void;
}) {
  return (
    <li className="story-session">
      <div>
        <div className="story-session-name">
          {name}
          <ClaudeStatus state={status?.state ?? null} error={status?.error} />
          {current ? <span className="mark ok">Open</span> : latest && <span className="mark">Latest</span>}
        </div>
        <div className="dim small" title={`Started ${new Date(session.startedAt).toLocaleString()}`}>
          Last opened {timeAgo(session.lastOpenedAt)}
          {tokens ? (
            <>
              {" · "}
              <ContextGauge tokens={tokens} compact />
            </>
          ) : null}
        </div>
      </div>
      <span className="spacer" />
      <button disabled={disabled} onClick={onOpen}>
        {current ? "Show" : "Resume"}
      </button>
    </li>
  );
}
