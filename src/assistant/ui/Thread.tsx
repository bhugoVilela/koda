/**
 * The conversation's pieces: messages, replies, tool rows, permission prompts.
 * They render only the model (model.ts), through view.ts.
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Answer } from "../protocol";
import type {
  CommandItem,
  CompactedItem,
  ImageAttachment,
  ModelOption,
  PermissionItem,
  ToolItem,
  UserItem,
} from "../model";
import { modelName } from "./commands";
import { ChangeView, Counts, useEditPreview } from "./Change";
import { SentAttachments } from "./Attachments";
import { QuestionCard, type QuestionActions } from "./Question";
import type { QuestionDraft } from "./questions";
import { Reply } from "./Reply";
import {
  clipOutput,
  editTitle,
  inputLine,
  permissionOutcome,
  permissionTitle,
  rowChanges,
  rowDuration,
  rowLabel,
  rowState,
  seconds,
  shortPath,
  tokens,
  type Block,
  type Exchange,
  type Label,
} from "./view";

export function Mascot({ width = 18 }: { width?: number }) {
  return (
    <svg
      className="asst-mascot"
      viewBox="0 0 11 8"
      width={width}
      height={Math.round((width * 8) / 11)}
      shapeRendering="crispEdges"
      aria-hidden="true"
    >
      <g fill="#d97757">
        <rect x="1" y="0" width="9" height="5" />
        <rect x="0" y="2" width="1" height="2" />
        <rect x="10" y="2" width="1" height="2" />
        <rect x="2" y="5" width="1" height="2" />
        <rect x="4" y="5" width="1" height="2" />
        <rect x="6" y="5" width="1" height="2" />
        <rect x="8" y="5" width="1" height="2" />
      </g>
      <g fill="#1c1c1c">
        <rect x="3" y="1" width="1" height="2" />
        <rect x="7" y="1" width="1" height="2" />
      </g>
    </svg>
  );
}

function LabelText({ label }: { label: Label }) {
  return label.map((part, i) =>
    part.code !== undefined ? <code key={i}>{part.code}</code> : <span key={i}>{part.text}</span>,
  );
}

/** A clock that ticks while `on`, for running durations. */
function useNow(on: boolean, every = 500) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(t);
  }, [on, every]);
  return now;
}

/** One call in an expanded row: its input and output, unless it changed a file (then the diff says it all). */
function Call({ tool: t }: { tool: ToolItem }) {
  const line = inputLine(t.name, t.input);
  return (
    <div className="call">
      {line && <div className="cmd">{t.name === "Bash" ? `$ ${line}` : `${t.name} ${line}`}</div>}
      {/* A stopped or refused call's output is Claude Code's note to Claude, not the tool's. */}
      {t.state === "done" || t.state === "failed"
        ? clipOutput(t.output ?? "")
        : t.state === "running" || t.state === "preparing"
          ? "…"
          : t.state === "denied"
            ? "Not run: denied."
            : "Stopped."}
    </div>
  );
}

function ToolRow({ tools, live }: { tools: ToolItem[]; live: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const state = rowState(tools);
  const running = state === "running";
  const now = useNow(running);
  const started = tools.map((t) => t.startedAt).find((t) => t !== undefined);
  const ms = rowDuration(tools);
  const changes = rowChanges(tools);
  // Diffs are drawn once the row is first expanded: a long conversation may hold many.
  const [opened, setOpened] = useState(false);
  return (
    <div className={`asst-tool${expanded ? " expanded" : ""}${live ? " enter" : ""}`}>
      <button
        className="asst-tool-row"
        onClick={() => {
          setOpened(true);
          setExpanded((e) => !e);
        }}
        aria-expanded={expanded}
      >
        <svg className="chev" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true">
          <path
            d="M4.5 2.5 8 6l-3.5 3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span className="label">
          <LabelText label={rowLabel(tools)} />
        </span>
        {changes && <Counts {...changes} />}
        <span className="state">
          {running ? (
            <>
              {started !== undefined && now - started > 1500 && <span>{seconds(now - started)}</span>}
              <span className="spin" />
            </>
          ) : (
            <>
              {ms !== null && <span>{seconds(ms)}</span>}
              {state === "done" && <span className="ok">✓</span>}
              {state === "failed" && <span className="bad">✕</span>}
              {state === "denied" && <span>denied</span>}
              {state === "interrupted" && <span>stopped</span>}
            </>
          )}
        </span>
      </button>
      <div className="asst-tool-body">
        <div>
          {changes ? (
            <div className="asst-changes">
              {opened &&
                tools.map((t) =>
                  t.change ? (
                    <ChangeView key={t.id} change={t.change} lines={ROW_LINES} />
                  ) : (
                    <div key={t.id} className="asst-tool-out">
                      <Call tool={t} />
                    </div>
                  ),
                )}
            </div>
          ) : (
            <div className="asst-tool-out">
              {tools.map((t) => (
                <Call key={t.id} tool={t} />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** What an answered prompt names: the command's first line, or the tool and its target. */
function promptSubject(p: PermissionItem): string {
  if (p.approval) return `your approval to ${p.approval.planTitle}'s planner`;
  if (p.toolName === "Bash") return String(p.input.command ?? "").split("\n")[0];
  if (p.edit) return `${p.toolName} ${shortPath(p.edit.path)}`;
  return `${p.toolName} ${inputLine(p.toolName, p.input)}`.trim();
}

/** How long the answered card takes to fold before its one line replaces it (bar.css, .asst-perm.answered). */
const FOLD_MS = 240;

/** How many lines of its diff a prompt shows before "Show all": the buttons stay in view. */
const PROMPT_LINES = 16;
/** And an expanded tool row. */
const ROW_LINES = 40;

function Permission({ prompt, onAnswer }: { prompt: PermissionItem; onAnswer: (id: string, answer: Answer) => void }) {
  const asking = prompt.state === "asking";
  // A prompt answered while shown folds away first; one answered before it was shown is a line.
  const [card, setCard] = useState(asking);
  const preview = useEditPreview(prompt.edit, card);
  useEffect(() => {
    if (asking || !card) return;
    const t = setTimeout(() => setCard(false), FOLD_MS);
    return () => clearTimeout(t);
  }, [asking, card]);

  if (!card) {
    const outcome = permissionOutcome(prompt);
    return (
      <div className={`asst-perm-done${asking ? "" : " enter"}`}>
        <span className={outcome.yes ? "yes" : "no"}>{outcome.yes ? "✓" : "✕"}</span> {outcome.text} ·{" "}
        <code>{promptSubject(prompt)}</code>
      </div>
    );
  }
  const approval = prompt.approval;
  const line = preview || approval ? "" : inputLine(prompt.toolName, prompt.input);
  const path = prompt.edit?.path;
  return (
    <div className={`asst-perm enter${asking ? "" : " answered"}`}>
      <div className="asst-perm-inner">
        <div className="asst-perm-title">
          <span className="dot" />
          {prompt.edit && preview
            ? editTitle(prompt.edit, preview.complete ? preview.change.status === "added" : undefined)
            : permissionTitle(prompt)}
        </div>
        {preview && <ChangeView change={preview.change} lines={PROMPT_LINES} />}
        {preview && !preview.complete && (
          <div className="asst-perm-why">Koda couldn't read what's there now, so what this removes isn't shown.</div>
        )}
        {approval && (
          <>
            <blockquote className="asst-perm-words">{approval.words}</blockquote>
            <div className="asst-perm-why">
              Your whole message, as you typed it. The planner may act on it without asking you again.
              {approval.attachments > 0 && " Its attachments aren't sent."}
            </div>
          </>
        )}
        {line && <div className="asst-perm-cmds">{line}</div>}
        {prompt.blockedPath && prompt.blockedPath !== path && (
          <div className="asst-perm-why">It touches {prompt.blockedPath}.</div>
        )}
        <div className="asst-perm-actions">
          <button className="primary" disabled={!asking} onClick={() => onAnswer(prompt.id, "allow")}>
            Allow <kbd>⏎</kbd>
          </button>
          {prompt.always && (
            <button
              disabled={!asking}
              onClick={() => onAnswer(prompt.id, "always")}
              title={
                prompt.sessionEdits
                  ? `${prompt.always}, until Claude restarts`
                  : "Remembered in the assistant's own settings"
              }
            >
              {prompt.sessionEdits ? (
                <>
                  <span>Allow edits in</span> <code>{shortPath(prompt.always)}</code> <span>for this session</span>
                </>
              ) : (
                <>
                  Always allow <code>{prompt.always}</code>
                </>
              )}
            </button>
          )}
          <span className="grow" />
          <button disabled={!asking} onClick={() => onAnswer(prompt.id, "deny")}>
            Deny
          </button>
        </div>
      </div>
    </div>
  );
}

/** How many lines of a plan's message show before "Show all". */
const FROM_LINES = 8;

/** A message from one of Koda's plans (`koda send assistant`): labelled, on the left, not the user's bubble. */
function FromPlan({ item }: { item: UserItem }) {
  const body = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  useLayoutEffect(() => {
    const el = body.current;
    if (el && !all) setLong(el.scrollHeight > el.clientHeight + 1);
  }, [item.text, all]);
  return (
    <div className="asst-from">
      <div className="asst-from-head">
        From {item.from?.who} <span className="asst-from-plan">· {item.from?.planTitle}</span>
      </div>
      <div
        ref={body}
        className={`asst-from-body${all ? "" : " clamped"}`}
        style={{ "--asst-from-lines": FROM_LINES } as React.CSSProperties}
      >
        {item.text}
      </div>
      {long && (
        <button className="asst-ghost asst-from-more" onClick={() => setAll((v) => !v)}>
          {all ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

/** How tall a command's output shows before "Show all" (px). */
const COMMAND_CLAMP = 240;

/**
 * A command the user ran (`/context`, `/usage`, `/compact`): its name on the
 * right, as the user's, and what it printed below, as Claude Code's (not
 * Claude's words). A model switch is one quiet line.
 */
function Command({ item, models }: { item: CommandItem; models: readonly ModelOption[] }) {
  const body = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [all, setAll] = useState(false);
  useLayoutEffect(() => {
    const el = body.current;
    if (el && !all) setLong(el.scrollHeight > COMMAND_CLAMP + 1);
  }, [item.output, all]);
  if (item.name === "model") {
    const to =
      item.args === "default" ? "Claude Code's default" : item.args ? modelName(item.args, models) : "switched";
    return <div className="asst-note asst-model-switch">Model: {to}</div>;
  }
  const running = item.state === "running";
  return (
    <>
      <div className="asst-cmd-run">
        <code>
          /{item.name}
          {item.args && <span className="args"> {item.args}</span>}
        </code>
      </div>
      {(running || item.output) && (
        <div className={`asst-cmd${item.state === "failed" ? " failed" : ""}`}>
          {running ? (
            <div className="asst-cmd-wait">
              <span className="spin" />
              {item.name === "compact" ? "Compacting the conversation…" : "Running…"}
            </div>
          ) : (
            <>
              <div
                ref={body}
                className={`asst-cmd-out${all ? "" : " clamped"}`}
                style={{ "--asst-cmd-clamp": `${COMMAND_CLAMP}px` } as React.CSSProperties}
              >
                <Reply text={item.output ?? ""} streaming={false} />
              </div>
              {long && (
                <button className="asst-ghost asst-cmd-more" onClick={() => setAll((v) => !v)}>
                  {all ? "Show less" : "Show all"}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}

/** Where the conversation was summarised: Claude has a summary of what's above, not the messages. */
function Compacted({ item }: { item: CompactedItem }) {
  const sizes =
    item.tokensBefore !== undefined && item.tokensAfter !== undefined
      ? ` · ${tokens(item.tokensBefore)} → ${tokens(item.tokensAfter)} tokens`
      : "";
  return (
    <div className="asst-compacted" title="Claude now has a summary of what's above, not the messages themselves">
      <span>
        {item.auto ? "Context full: conversation compacted" : "Conversation compacted"}
        {sizes}
      </span>
    </div>
  );
}

/** The user's message: what they attached, then their words. */
function UserMessage({ item, onView }: { item: UserItem; onView: (image: ImageAttachment) => void }) {
  if (!item.attachments?.length) return <div className="asst-user">{item.text}</div>;
  return (
    <div className="asst-user-msg">
      <SentAttachments attachments={item.attachments} onView={onView} />
      {item.text.trim() && <div className="asst-user">{item.text}</div>}
    </div>
  );
}

/** The answer being made to the question that waits first, if any, and what its card does. */
export interface Asking {
  draft: QuestionDraft | null;
  actions: QuestionActions;
}

function BlockView({
  block,
  live,
  models,
  onAnswer,
  question,
  onView,
}: {
  block: Block;
  live: boolean;
  models: readonly ModelOption[];
  onAnswer: (id: string, answer: Answer) => void;
  question: Asking;
  onView: (image: ImageAttachment) => void;
}) {
  switch (block.kind) {
    case "user":
      return block.from ? <FromPlan item={block} /> : <UserMessage item={block} onView={onView} />;
    case "text":
      return <Reply text={block.text} streaming={block.streaming} />;
    case "tools":
      return <ToolRow tools={block.tools} live={live} />;
    case "permission":
      return <Permission prompt={block} onAnswer={onAnswer} />;
    case "question":
      return (
        <QuestionCard
          item={block}
          draft={question.draft?.id === block.id ? question.draft : null}
          actions={question.actions}
        />
      );
    case "interrupted":
      return <div className="asst-note">Stopped.</div>;
    case "error":
      return <div className="asst-error">{block.message}</div>;
    case "command":
      return <Command item={block} models={models} />;
    case "compacted":
      return <Compacted item={block} />;
  }
}

export function ExchangeView({
  exchange,
  live,
  models,
  onAnswer,
  question,
  onView,
}: {
  exchange: Exchange;
  /** Arrived while the bar was open: it animates in. */
  live: boolean;
  /** Claude Code's models, to name a model switch. */
  models: readonly ModelOption[];
  onAnswer: (id: string, answer: Answer) => void;
  question: Asking;
  /** Look at an attached image full size. */
  onView: (image: ImageAttachment) => void;
}) {
  return (
    <div className={`asst-turn${live ? " enter" : ""}`}>
      {exchange.blocks.map((b) => (
        <BlockView
          key={b.id}
          block={b}
          live={live}
          models={models}
          onAnswer={onAnswer}
          question={question}
          onView={onView}
        />
      ))}
    </div>
  );
}
