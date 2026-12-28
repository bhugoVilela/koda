import { useEffect, useRef, useState } from "react";
import { jumped } from "../lib/app";
import { ptyRunning } from "../lib/native";
import { tooltip } from "../lib/runActions";
import {
  CONTEXT_FRESH,
  contextLevel,
  conversationDates,
  formatTokens,
  openPlanner,
  PLANNER,
  plannerSessions,
  sessionName,
  sessionStatus,
  wantsMe,
  type GraphNode,
  type LoadedStory,
  type Session,
} from "../lib/stories";
import { whenOf } from "../lib/text";
import { ClaudeStatus, ContextGauge, contextShare, Popover } from "./common";

/** How many of its conversations the name's menu lists before "older". */
const RECENT = 4;

/**
 * The drawer's head: whose conversation it is and since when, with a menu of
 * the others; how much context it uses, with why that matters and Fresh
 * Claude; and Hide.
 */
export function DrawerHead({
  id,
  loaded,
  current,
  empty,
  running,
  state,
  busy,
  onOpen,
  onFresh,
  onHide,
}: {
  id: string;
  loaded: LoadedStory;
  /** The conversation that shows. */
  current: Session | undefined;
  /** Without one: the subtask whose card I went to. */
  empty: GraphNode | undefined;
  running: boolean;
  /** What to say of the conversation that shows, in the menu. */
  state: "open now" | "exited" | "stopped" | null;
  busy: boolean;
  onOpen: (session: string) => void;
  onFresh: () => void;
  onHide: () => void;
}) {
  const [menu, setMenu] = useState<"who" | "context" | null>(null);
  const who = useRef<HTMLButtonElement>(null);
  const gauge = useRef<HTMLButtonElement>(null);
  const close = () => setMenu(null);

  const task = current?.kind === "task" ? current.node : empty?.id;
  const name = task ? (loaded.graph.nodes.find((n) => n.id === task)?.title ?? "A subtask") : "Planner";
  const status = current ? sessionStatus(loaded, current.id) : null;
  const tokens = current && loaded.contexts[current.id]?.tokens;
  const level = contextLevel(tokens ?? 0);
  return (
    <div className="story-drawer-head">
      <ClaudeStatus state={status?.state ?? null} error={status?.error} />
      <button
        ref={who}
        className={`drawer-who ${task ? "task" : ""}`}
        title={current ? `${name}\nStarted ${new Date(current.startedAt).toLocaleString()}` : name}
        aria-haspopup="menu"
        aria-expanded={menu === "who"}
        // Nothing to list in a new plan.
        disabled={!loaded.sessions.length}
        onClick={() => setMenu(menu === "who" ? null : "who")}
      >
        <strong>{name}</strong>
        {current && <span className="dim small drawer-since">since {whenOf(current.startedAt)}</span>}
        {loaded.sessions.length > 0 && (
          <svg width="9" height="9" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6">
            <path d="M1 3l4 4 4-4" />
          </svg>
        )}
      </button>
      <span className="spacer" />
      {current && state === "exited" && (
        <button className="primary" disabled={busy} onClick={() => onOpen(current.id)}>
          Resume
        </button>
      )}
      {current && (
        <button
          ref={gauge}
          className={`drawer-context ${level}`}
          title={tokens ? `${formatTokens(tokens)} tokens of context` : "Its context, and Fresh Claude"}
          aria-label={tokens ? `Context: ${formatTokens(tokens)} tokens` : "Context"}
          aria-haspopup="dialog"
          aria-expanded={menu === "context"}
          onClick={() => setMenu(menu === "context" ? null : "context")}
        >
          {tokens ? (
            <ContextGauge tokens={tokens} untitled />
          ) : (
            // Not known before its first reply: still the way to Fresh Claude.
            <span className="context-gauge">
              <span className="context-bar" />
            </span>
          )}
        </button>
      )}
      <button className="icon" title={tooltip("toggle-claude")} aria-label="Hide" onClick={onHide}>
        ‹
      </button>

      {menu === "who" && (
        <Popover anchor={who} className="drawer-pop" role="menu" align="left" onClose={close}>
          <Conversations
            id={id}
            loaded={loaded}
            task={task}
            current={current}
            state={state}
            onOpen={(session) => {
              close();
              if (session !== current?.id || !running) onOpen(session);
            }}
            onClose={close}
          />
        </Popover>
      )}
      {menu === "context" && (
        <Popover anchor={gauge} className="drawer-pop" label="Context" align="right" onClose={close}>
          <div className={`drawer-pop-context ${level}`}>
            <b>{tokens ? `${formatTokens(tokens)} tokens of context` : "Context not known yet"}</b>
            <div className="context-meter">
              <i style={{ width: `${contextShare(tokens ?? 0)}%` }} />
              <u style={{ left: `${contextShare(CONTEXT_FRESH)}%` }} />
              <span style={{ left: `${contextShare(CONTEXT_FRESH)}%` }}>{formatTokens(CONTEXT_FRESH)}</span>
            </div>
            <p className="dim small">
              Every message re-reads all of it. {level === "fresh" ? "Past" : "From"} {formatTokens(CONTEXT_FRESH)}, a
              fresh Claude is usually cheaper: it starts small and picks up from the memory
              {task ? " and the spec" : " and the graph"}.
            </p>
            <button
              className={level === "fresh" ? "primary" : ""}
              disabled={busy}
              title="A new conversation. This one stays in the list under the name."
              onClick={() => {
                close();
                onFresh();
              }}
            >
              Start a fresh Claude
            </button>
          </div>
        </Popover>
      )}
    </div>
  );
}

/** The name's menu: this Claude's conversations, then the plan's other Claudes that run or have something for me. */
function Conversations({
  id,
  loaded,
  task,
  current,
  state,
  onOpen,
  onClose,
}: {
  id: string;
  loaded: LoadedStory;
  task: string | undefined;
  current: Session | undefined;
  state: string | null;
  onOpen: (session: string) => void;
  onClose: () => void;
}) {
  const [all, setAll] = useState(false);
  const [running, setRunning] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    void ptyRunning()
      .then((ids) => live && setRunning(ids))
      .catch(() => null);
    return () => {
      live = false;
    };
  }, []);
  const latestFirst = [...loaded.sessions].sort((a, b) => b.lastOpenedAt.localeCompare(a.lastOpenedAt));
  const planners = plannerSessions(loaded.sessions);
  const mine = task ? latestFirst.filter((s) => s.kind === "task" && s.node === task) : planners;
  // The one that shows is listed however old it is.
  const listed = all ? mine : mine.filter((s, i) => i < RECENT || s.id === current?.id);
  const status = (s: Session) => sessionStatus(loaded, s.id);
  const others = latestFirst.filter(
    (s) =>
      s.kind === "task" &&
      s.node !== task &&
      loaded.graph.nodes.some((n) => n.id === s.node) &&
      (running.includes(s.id) || wantsMe(status(s)?.state)),
  );
  // The planner's mark: a conversation of its own that has something for me, else its latest.
  const planner = planners.find((s) => wantsMe(status(s)?.state)) ?? planners[0];
  const mark = (s: Session) => <ClaudeStatus state={status(s)?.state ?? null} error={status(s)?.error} />;
  const started = { first: "the first", fresh: "fresh start", task: "" };
  return (
    <>
      {mine.length > 0 && <h4>{task ? "This subtask's conversations" : "Planner's conversations"}</h4>}
      {listed.map((s) => {
        const on = s.id === current?.id;
        return (
          <button
            key={s.id}
            role="menuitem"
            className={`drawer-pop-item ${on ? "on" : ""}`}
            title={`Started ${new Date(s.startedAt).toLocaleString()}`}
            onClick={() => onOpen(s.id)}
          >
            {!on && mark(s)}
            <span className="drawer-pop-name">{on ? `Since ${whenOf(s.startedAt)}` : conversationDates(s)}</span>
            <span className="dim small">{on ? state : started[s.kind]}</span>
          </button>
        );
      })}
      {listed.length < mine.length && (
        <button className="drawer-pop-item dim" role="menuitem" onClick={() => setAll(true)}>
          {mine.length - listed.length} older
        </button>
      )}
      {(task ? planner || others.length > 0 : others.length > 0) && (
        <h4>{task ? "Also in this plan" : "Subtasks' Claudes"}</h4>
      )}
      {task && planner && (
        <button
          className="drawer-pop-item"
          role="menuitem"
          onClick={() => {
            onClose();
            jumped(id, PLANNER);
            void openPlanner(id);
          }}
        >
          {mark(planner)}
          <span className="drawer-pop-name">Planner</span>
        </button>
      )}
      {others.map((s) => (
        <button key={s.id} className="drawer-pop-item" role="menuitem" onClick={() => onOpen(s.id)}>
          {mark(s)}
          <span className="drawer-pop-name">{sessionName(s, loaded)}</span>
        </button>
      ))}
    </>
  );
}
