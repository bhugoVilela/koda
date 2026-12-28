import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  cancel,
  closePanelShowing,
  openDiff,
  openInClaudeCode,
  openPanel,
  openSinceReview,
  post,
  setDraft,
  sinceReviewOf,
  startReview,
  stillCurrent,
  setSummary,
} from "../lib/app";
import { DEFAULT_FINDINGS_PROMPT, sendFindings, stackOf } from "../lib/address";
import { colleaguesWaiting, OUTCOME_LABEL } from "../lib/commentChecks";
import { rundown } from "../lib/reviewer";
import { isDismissed, restoreFinding, settleOffer } from "../lib/reviewEdits";
import { findingsOwner } from "../lib/stories";
import { getState, keepingPanel, setRuntime, toast, useStore } from "../lib/store";
import { shortSha } from "../lib/text";
import type { Finding, PrKey, PrSnapshot, Round } from "../lib/types";
import { CodeLink, Md, MenuButton, openFindings, Pills, SplitButton, StatusChip, Verdict } from "./common";
import { sinceReviewLabel } from "./Reapproval";
import { usePrOwners } from "./storyHooks";
import type { PrOwner } from "../lib/stories";

// Typing is saved on a short delay; posting flushes anything still pending.
const pendingDrafts = new Map<string, () => void>();
const flushDrafts = () => {
  for (const f of pendingDrafts.values()) f();
  pendingDrafts.clear();
};

export function ReviewPage({ prKey, placement }: { prKey: PrKey; placement: "tab" | "panel" }) {
  const pr = useStore((s) => s.p.prs[prKey]);
  const round = useStore((s) => s.r.latest[prKey]);
  const job = useStore((s) => s.r.jobs[prKey]);
  const viewer = useStore((s) => s.p.viewer);
  const settings = useStore((s) => s.p.settings);
  useEffect(() => () => flushDrafts(), []);

  if (!pr) {
    return (
      <div className="page">
        <p>This pull request is no longer on your lists.</p>
      </div>
    );
  }
  const busy = job?.kind === "queued" || job?.kind === "running";
  const isMine = !!viewer && viewer.toLowerCase() === pr.author.login.toLowerCase();

  return (
    <div className={`page review-page in-${placement}`}>
      <div className="page-head">
        <div className="page-kicker">
          {pr.owner}/{pr.repo}#{pr.number}
        </div>
        <h1>{pr.title}</h1>
        <div className="review-standing">
          {busy || job?.kind === "failed" || !round ? (
            <StatusChip job={job} round={round} />
          ) : (
            <>
              <Verdict round={round} />
              <Pills findings={openFindings(round)} />
              <span className={`risk risk-${round.result.risk}`}>{round.result.risk} risk</span>
            </>
          )}
        </div>
        <div className="head-row toolbar">
          <button onClick={() => openDiff(pr.key)}>Changes</button>
          {placement === "tab" && <button onClick={() => openPanel(pr.url)}>GitHub</button>}
          {busy ? (
            <button onClick={() => void cancel(pr.key)}>Cancel review</button>
          ) : (
            <SplitButton
              label={round ? "Review again" : "Review"}
              title={`Quick review (${settings.quick.model} · ${settings.quick.effort} effort)`}
              menuTitle="More review options"
              run={() => startReview(pr.key, "quick")}
              items={[
                {
                  label: "Deep review",
                  detail: `${settings.deep.model} · ${settings.deep.effort} effort`,
                  run: () => startReview(pr.key, "deep"),
                },
              ]}
            />
          )}
          {round && <RoundTools pr={pr} round={round} />}
          <span className="spacer" />
          {round && <RoundInfo round={round} />}
        </div>
        {round && round.meta.sha !== pr.headSha && <SinceReviewNotice pr={pr} round={round} busy={busy} />}
        {job?.kind === "running" && <div className="notice">{job.activity}</div>}
        {job?.kind === "failed" && <div className="notice error">{job.error}</div>}
      </div>

      {round ? <RoundBody pr={pr} round={round} /> : !busy && <p className="dim">No review yet.</p>}
      {round && <PostBar pr={pr} round={round} isMine={isMine} />}
    </div>
  );
}

/** Round, commit, model, time and cost: reference, so small and to the side. */
function RoundInfo({ round }: { round: Round }) {
  const m = round.meta;
  return (
    <span
      className="dim small round-info"
      title={`Round ${m.round} reviewed ${m.sha}\n${m.model} · ${m.effort} effort · ${m.turns} turns · ${Math.round(m.durationMs / 1000)}s · ≈$${m.costUsd.toFixed(2)}`}
    >
      Round {m.round} · {shortSha(m.sha)} · {m.model}
    </span>
  );
}

/** The reviewer's session and worktree, in one menu: rarely needed, so out of the way. */
function RoundTools({ pr, round }: { pr: PrSnapshot; round: Round }) {
  const copy = async (text: string, what: string) => {
    await navigator.clipboard.writeText(text);
    toast(`${what} copied`);
  };
  return (
    <MenuButton
      label="Claude Code"
      title="Continue the reviewer's conversation, or open its worktree"
      items={[
        {
          label: "Open in terminal",
          detail: "Continue the reviewer's conversation",
          run: () => void openInClaudeCode(pr.key),
        },
        {
          label: "Copy resume command",
          detail: "To continue it in another terminal",
          run: () =>
            void copy(
              `cd ${JSON.stringify(round.meta.worktree)} && claude --resume ${round.meta.sessionId} --setting-sources user,local`,
              "Resume command",
            ),
        },
        { label: "Show worktree in Finder", divided: true, run: () => void revealItemInDir(round.meta.worktree) },
        { label: "Copy worktree path", run: () => void copy(round.meta.worktree, "Worktree path") },
        {
          label: "Copy rundown",
          detail: "The review as Markdown, to paste anywhere",
          divided: true,
          run: () => void copy(rundown(pr, round), "Rundown"),
        },
      ]}
    />
  );
}

function RoundBody({ pr, round }: { pr: PrSnapshot; round: Round }) {
  const posted = useStore((s) => s.p.posted[pr.key]);
  const r = round.result;
  const open = openFindings(round);
  const fixed = r.findings.filter((f) => f.status === "fixed" && !isDismissed(f));
  const dismissed = r.findings.filter(isDismissed);
  const fileLink = (file: string, line: number | null) => <CodeLink pr={pr} file={file} line={line} />;

  return (
    <div className="review-body">
      <section>
        <h2>What it does</h2>
        <Summary text={r.summary} />
      </section>
      {r.whereToLook.length > 0 && (
        // Folded by default: handy now and then, not on every read.
        <details className="where-to-look">
          <summary>
            <h2>Where to look</h2>
            <span className="dim small">
              {r.whereToLook.length} place{r.whereToLook.length === 1 ? "" : "s"}
            </span>
          </summary>
          <ul className="where">
            {r.whereToLook.map((w, i) => (
              <li key={i}>
                {fileLink(w.file, w.line)} <span className="dim">{w.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
      <section>
        <h2>Findings {open.length === 0 && <span className="dim small">none open</span>}</h2>
        {open
          .filter((f) => f.severity !== "nit")
          .map((f) => (
            <FindingCard
              key={f.id}
              prKey={pr.key}
              finding={f}
              posted={posted?.includes(f.id) ?? false}
              location={f.file ? fileLink(f.file, f.line) : null}
            />
          ))}
        <Nits pr={pr} nits={open.filter((f) => f.severity === "nit")} posted={posted ?? []} fileLink={fileLink} />
        {fixed.map((f) => (
          <div key={f.id} className="finding fixed">
            <span className={`pill sev-${f.severity}`}>{f.severity}</span> <s>{f.title}</s>{" "}
            <span className="dim small">fixed</span>
          </div>
        ))}
        <Dismissed prKey={pr.key} findings={dismissed} />
      </section>
      {!!r.comments?.length && (
        <section>
          <h2>Your comments</h2>
          <ul className="where">
            {r.comments.map((c) => (
              <li key={c.id}>
                <span
                  className={`mark ${c.outcome === "changed" ? "ok" : c.outcome === "nothing_asked" ? "" : "warn"}`}
                >
                  {OUTCOME_LABEL[c.outcome]}
                </span>{" "}
                <span title={c.text}>{c.where ? <code>{c.where}</code> : c.text.split("\n")[0].slice(0, 80)}</span>{" "}
                <span className="dim">{c.note}</span>
              </li>
            ))}
            {colleaguesWaiting(round).map((c) => (
              <li key={c.id}>
                <span className="mark warn">{OUTCOME_LABEL[c.outcome]}</span>{" "}
                <span title={c.text}>
                  From @{c.author}: {c.where ? <code>{c.where}</code> : c.text.split("\n")[0].slice(0, 80)}
                </span>{" "}
                <span className="dim">{c.note}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      {r.questions.length > 0 && (
        <section>
          <h2>Questions for the author</h2>
          <ul className="questions">
            {r.questions.map((q, i) => (
              <li key={i}>
                <Md>{q}</Md>
                <QuestionToggle prKey={pr.key} question={q} />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

/** The summary's first paragraph, which usually says it all; the rest behind Read more. */
function Summary({ text }: { text: string }) {
  const [more, setMore] = useState(false);
  const [first, ...rest] = text.trim().split(/\n\s*\n/);
  return (
    <div className="summary">
      <Md>{more ? text : first}</Md>
      {rest.length > 0 && (
        <button className="link small" onClick={() => setMore(!more)}>
          {more ? "Show less" : "Read more"}
        </button>
      )}
    </div>
  );
}

/** Nits, folded into one row so the real findings lead. Opens by itself when one is in the review. */
function Nits({
  pr,
  nits,
  posted,
  fileLink,
}: {
  pr: PrSnapshot;
  nits: Finding[];
  posted: string[];
  fileLink: (file: string, line: number | null) => React.ReactNode;
}) {
  const drafts = useStore((s) => s.p.drafts[pr.key]);
  const sent = useStore((s) => s.p.sentToClaude[pr.key]);
  const inReview = nits.filter(
    (f) => drafts?.[f.id]?.checked && !posted.includes(f.id) && !sent?.includes(f.id),
  ).length;
  const [open, setOpen] = useState(false);
  // Start open when one of them is already in the review.
  const startOpen = useRef(inReview > 0);
  useEffect(() => {
    if (startOpen.current) setOpen(true);
  }, []);
  if (!nits.length) return null;
  return (
    <div className={`nits ${open ? "open" : ""}`}>
      <button className="nits-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="chevron-icon" aria-hidden>
          ▸
        </span>
        <span className="pill sev-nit">nit</span>
        <span>
          {nits.length} nit{nits.length === 1 ? "" : "s"}
        </span>
        {inReview > 0 && <span className="dim small">· {inReview} in your review</span>}
        {!open && <span className="nits-titles dim small">{nits.map((f) => f.title).join(" · ")}</span>}
      </button>
      {open &&
        nits.map((f) => (
          <FindingCard
            key={f.id}
            prKey={pr.key}
            finding={f}
            posted={posted.includes(f.id)}
            location={f.file ? fileLink(f.file, f.line) : null}
          />
        ))}
    </div>
  );
}

/**
 * One finding: what Claude found (for me), then the comment it drafted (for
 * the author), shown formatted. "Add to review" puts the comment in my
 * review; Edit opens it for changes, and editing adds it.
 */
export function FindingCard({
  prKey,
  finding: f,
  posted,
  location,
}: {
  prKey: PrKey;
  finding: Finding;
  posted: boolean;
  location: React.ReactNode;
}) {
  // Sent to Claude (my own PR) counts like posted: it's out of the review.
  const sent = useStore((s) => !!s.p.sentToClaude[prKey]?.includes(f.id));
  const done = posted || sent;
  const saved = useStore((s) => s.p.drafts[prKey]?.[f.id]);
  const inReview = !!saved?.checked;
  // Local text so re-renders from polling never disturb typing.
  const [text, setText] = useState(saved?.text ?? f.comment);
  const [editing, setEditing] = useState(false);
  // The review's conversation changed the comment (and my draft, if it had none of
  // my words), or I took the comment it offered: show it, unless I'm typing.
  const shown = saved?.text ?? f.comment;
  useEffect(() => {
    if (!editing) setText(shown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown]);
  // The box opens at the formatted comment's height, then grows with the text.
  const preview = useRef<HTMLQuoteElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const [minHeight, setMinHeight] = useState(0);
  const startEditing = () => {
    setMinHeight(preview.current?.offsetHeight ?? 0);
    setEditing(true);
  };
  const placedCaret = useRef(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!editing || !el) {
      placedCaret.current = false;
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.max(minHeight, el.scrollHeight + 2)}px`;
    if (!placedCaret.current) {
      placedCaret.current = true;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [editing, text, minHeight]);
  const timer = useRef<number | undefined>(undefined);
  const id = `${prKey}:${f.id}`;

  const save = (next: string) => {
    setText(next);
    clearTimeout(timer.current);
    const commit = () => {
      // Editing a comment means you want it: it joins the review.
      setDraft(prKey, f.id, { checked: true, text: next });
      pendingDrafts.delete(id);
    };
    pendingDrafts.set(id, commit);
    timer.current = window.setTimeout(commit, 400);
  };
  const finishEditing = () => {
    pendingDrafts.get(id)?.();
    setEditing(false);
  };
  const toggle = () => {
    pendingDrafts.get(id)?.();
    setDraft(prKey, f.id, { checked: !inReview, text });
  };

  return (
    <div className={`finding sev-${f.severity} ${done ? "posted" : ""} ${inReview && !done ? "in-review" : ""}`}>
      <div className="finding-head">
        <span className={`pill sev-${f.severity}`}>{f.severity}</span>
        <strong>{f.title}</strong>
        {f.status === "still_open" && <span className="mark warn">still open</span>}
        <ConversationTag finding={f} />
      </div>
      {location && <div className="finding-loc small">{location}</div>}
      <div className="finding-why">
        <Md>{f.explanation}</Md>
      </div>
      {f.suggestion && (
        <details>
          <summary>Suggestion</summary>
          <Md>{f.suggestion}</Md>
        </details>
      )}
      {done ? (
        <div className="finding-comment">
          <div className="comment-head">
            <span className="dim small">{posted ? "Posted on GitHub" : "Sent to Claude"}</span>
          </div>
          <blockquote className="comment-preview">
            <Md>{text}</Md>
          </blockquote>
        </div>
      ) : (
        <div className="finding-comment">
          <div className="comment-head">
            <span className="dim small">Comment for the author</span>
            <span className="spacer" />
            {!editing && (
              <button className="link small" onClick={startEditing}>
                Edit
              </button>
            )}
            <button
              className={`review-toggle ${inReview ? "on" : ""}`}
              aria-pressed={inReview}
              title={inReview ? "Take this comment out of your review" : "Post this comment with your review"}
              onClick={toggle}
            >
              {inReview ? "✓ In review" : "＋ Add to review"}
            </button>
          </div>
          {editing ? (
            <div className="comment-editing">
              <textarea
                ref={box}
                className="comment-input"
                rows={1}
                value={text}
                onChange={(e) => save(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape" || (e.key === "Enter" && e.metaKey)) {
                    e.preventDefault();
                    e.stopPropagation();
                    finishEditing();
                  }
                }}
              />
              <div className="comment-editing-actions">
                <span className="dim small">Markdown · ⌘↵ or Esc to finish</span>
                <span className="spacer" />
                {text !== f.comment && (
                  <button className="link small" onClick={() => save(f.comment)}>
                    Reset to Claude's draft
                  </button>
                )}
                <button onClick={finishEditing}>Done</button>
              </div>
            </div>
          ) : (
            <blockquote
              ref={preview}
              className="comment-preview"
              title="Click to edit"
              onClick={(e) => {
                // Links in the comment still work.
                if (!(e.target as HTMLElement).closest("a")) startEditing();
              }}
            >
              <Md>{text}</Md>
            </blockquote>
          )}
          {f.conversation?.offered && (
            <div className="comment-offer">
              <div className="comment-head">
                <span className="dim small">The review's conversation suggests a new comment</span>
                <span className="spacer" />
                <button className="link small" onClick={() => void settleOffer(prKey, f.id, false)}>
                  Keep mine
                </button>
                <button
                  onClick={() => {
                    pendingDrafts.get(id)?.();
                    setEditing(false);
                    void settleOffer(prKey, f.id, true);
                  }}
                >
                  Use it
                </button>
              </div>
              <blockquote className="comment-preview">
                <Md>{f.comment}</Md>
              </blockquote>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Added or changed by the review's conversation (`koda review`), and what it changed. */
function ConversationTag({ finding: f }: { finding: Finding }) {
  const c = f.conversation;
  const changed = Object.keys(c?.was ?? {});
  if (!c || (!c.added && !changed.length)) return null;
  return (
    <span
      className="mark conversation"
      title={
        c.added ? "Added in the review's conversation" : `Changed in the review's conversation: ${changed.join(", ")}`
      }
    >
      from the conversation
    </span>
  );
}

/** Findings dismissed in the review's conversation: folded away, each with why, and Restore. */
function Dismissed({ prKey, findings }: { prKey: PrKey; findings: Finding[] }) {
  if (!findings.length) return null;
  const restore = async (id: string) => {
    const done = await restoreFinding(prKey, id);
    if (!done.ok) toast(done.error, "error");
  };
  return (
    <details className="dismissed">
      <summary className="dim small">{findings.length} dismissed in the review's conversation</summary>
      {findings.map((f) => (
        <div key={f.id} className="finding dismissed-finding">
          <span className={`pill sev-${f.severity}`}>{f.severity}</span> <s>{f.title}</s>
          <span className="spacer" />
          <button className="link small" onClick={() => void restore(f.id)}>
            Restore
          </button>
          <div className="dim small dismissed-reason">{f.conversation?.dismissed?.reason}</div>
        </div>
      ))}
    </details>
  );
}

/** How the review stands after new commits, with what to do about it. */
function SinceReviewNotice({ pr, round, busy }: { pr: PrSnapshot; round: Round; busy: boolean }) {
  const since = useStore((s) => sinceReviewOf(pr, round, s.p.sinceReview[pr.key]));
  const label = sinceReviewLabel(since ?? undefined, pr.baseRef);
  const current = stillCurrent(since);
  return (
    <div className={`notice ${label.tone === "warn" ? "" : "ok"}`}>
      <strong>{label.text}</strong> ({shortSha(round.meta.sha)} → {shortSha(pr.headSha)}).{" "}
      {current
        ? "The findings still apply; comments post on the latest commit."
        : since
          ? "A follow-up reviews only the author's changes."
          : "Checking what changed…"}{" "}
      <button className="link" onClick={() => openSinceReview(pr.key)}>
        What changed
      </button>
      {!current && !busy && (
        <>
          {" · "}
          <button className="link" onClick={() => startReview(pr.key, "quick")}>
            Follow-up review
          </button>
        </>
      )}
    </div>
  );
}

/** Put a question into the review summary, or take it back out. */
function QuestionToggle({ prKey, question }: { prKey: PrKey; question: string }) {
  const summary = useStore((s) => s.r.summaries[prKey] ?? "");
  const added = summary.includes(question.trim());
  return (
    <button
      className={`review-toggle ${added ? "on" : ""}`}
      aria-pressed={added}
      title={added ? "Take this question out of the summary" : "Ask this in your review's summary"}
      onClick={() =>
        setSummary(
          prKey,
          added
            ? summary
                .replace(question.trim(), "")
                .replace(/\n{3,}/g, "\n\n")
                .trim()
            : [summary.trim(), question.trim()].filter(Boolean).join("\n\n"),
        )
      }
    >
      {added ? "✓ In summary" : "＋ Add to summary"}
    </button>
  );
}

/** A textarea that grows with its text, up to a limit, then scrolls. */
export function GrowingTextarea({
  value,
  onChange,
  placeholder,
  onSubmit,
  max = 180,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  onSubmit?: () => void;
  max?: number;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(max, el.scrollHeight + 2)}px`;
  }, [value, max]);
  return (
    <textarea
      ref={ref}
      rows={1}
      className="growing"
      placeholder={placeholder}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter" && e.metaKey && onSubmit) {
          e.preventDefault();
          onSubmit();
        }
      }}
    />
  );
}

export function PostBar({ pr, round, isMine }: { pr: PrSnapshot; round: Round; isMine: boolean }) {
  return isMine ? <ClaudeBar pr={pr} round={round} /> : <ReviewBar pr={pr} round={round} />;
}

/** The ticked findings still in the review: not fixed, posted or sent to Claude. */
function tickedFindings(round: Round, key: PrKey) {
  const { drafts, posted, sentToClaude } = getState().p;
  const d = drafts[key] ?? {};
  return round.result.findings
    .filter(
      (f) =>
        f.status !== "fixed" && d[f.id]?.checked && !posted[key]?.includes(f.id) && !sentToClaude[key]?.includes(f.id),
    )
    .map((f) => ({ finding: f, text: d[f.id]?.text ?? f.comment }));
}

/**
 * On my own PR: a prompt to Claude (prefilled, editable) and Send to Claude,
 * which sends it with the ticked findings to the Claude of the subtask that
 * lists this PR, else the one that owns its stack, else to a new Claude in a
 * worktree.
 * Posting them as comments stays in the menu.
 */
function ClaudeBar({ pr, round }: { pr: PrSnapshot; round: Round }) {
  const since = useStore((s) => sinceReviewOf(pr, round, s.p.sinceReview[pr.key]));
  const job = useStore((s) => s.r.jobs[pr.key]);
  // Re-render as findings are ticked, edited, posted or sent.
  useStore((s) => s.p.drafts[pr.key]);
  useStore((s) => s.p.posted[pr.key]);
  useStore((s) => s.p.sentToClaude[pr.key]);
  const posting = useStore((s) => !!s.r.posting[`review:${pr.key}`]);
  const prompt = useStore((s) => s.r.findingPrompts[pr.key] ?? DEFAULT_FINDINGS_PROMPT);
  const mine = useStore((s) => s.p.myPrs);
  const owners = usePrOwners();
  const owner = findingsOwner(
    pr.key,
    stackOf(pr, mine).map((x) => x.key),
    owners,
  );
  const [sending, setSending] = useState(false);
  const ticked = tickedFindings(round, pr.key).length;
  const setPrompt = (text: string) =>
    setRuntime((r) => ({ ...r, findingPrompts: { ...r.findingPrompts, [pr.key]: text } }));

  const send = async (to: PrOwner | null) => {
    flushDrafts();
    const findings = tickedFindings(round, pr.key);
    if (!findings.length || sending) return;
    setSending(true);
    const sent = await keepingPanel(() => sendFindings({ pr, sha: round.meta.sha, prompt, findings, owner: to }));
    setSending(false);
    if (sent) closePanelShowing({ kind: "review", key: pr.key });
  };
  const postAsComments = () => {
    flushDrafts();
    post(pr.key, "COMMENT", "");
  };
  const busy = sending || posting;
  const terminalItem = {
    label: "In a new Claude in a terminal tab",
    detail: "In a worktree for this PR, outside the plan",
    run: () => void send(null),
  };

  return (
    <div className="post-bar-wrap">
      {since !== null && !stillCurrent(since) && (
        <div className="post-warning">
          The PR has new commits since this review: the findings are about {shortSha(round.meta.sha)}.{" "}
          {!(job?.kind === "queued" || job?.kind === "running") && (
            <button className="link" onClick={() => startReview(pr.key, "quick")}>
              Follow-up first
            </button>
          )}
        </div>
      )}
      <div className="post-bar">
        <GrowingTextarea
          placeholder="What should Claude do with these findings?"
          value={prompt}
          onChange={setPrompt}
          onSubmit={() => ticked && !busy && void send(owner)}
        />
        <span className={`small post-count ${ticked ? "" : "dim"}`}>
          {posting
            ? "Posting…"
            : sending
              ? "Sending…"
              : ticked
                ? `${ticked} finding${ticked === 1 ? "" : "s"} selected`
                : "No findings selected"}
        </span>
        <SplitButton
          primary
          label="Send to Claude"
          title={
            owner
              ? `Sends your prompt and the ${ticked} selected finding${ticked === 1 ? "" : "s"} to the Claude for ${owner.title}, in ${owner.plan}`
              : `Opens Claude Code in a worktree for this PR with your prompt and the ${ticked} selected finding${ticked === 1 ? "" : "s"}`
          }
          menuTitle="Other ways to send them"
          disabled={busy || !ticked}
          run={() => void send(owner)}
          items={[
            ...(owner ? [terminalItem] : []),
            {
              label: "Post as comments on GitHub",
              detail: "As a review on the PR",
              divided: !!owner,
              run: postAsComments,
            },
          ]}
        />
      </div>
    </div>
  );
}

/** Someone else's PR: a summary, Comment and Approve. */
function ReviewBar({ pr, round }: { pr: PrSnapshot; round: Round }) {
  const since = useStore((s) => sinceReviewOf(pr, round, s.p.sinceReview[pr.key]));
  const job = useStore((s) => s.r.jobs[pr.key]);
  const drafts = useStore((s) => s.p.drafts[pr.key]);
  const posted = useStore((s) => s.p.posted[pr.key]);
  const posting = useStore((s) => !!s.r.posting[`review:${pr.key}`]);
  const summary = useStore((s) => s.r.summaries[pr.key] ?? "");
  const ticked = round.result.findings.filter(
    (f) => f.status !== "fixed" && drafts?.[f.id]?.checked && !posted?.includes(f.id),
  ).length;

  // No confirmation: the click is the decision, with a few seconds to undo.
  const submit = (event: "COMMENT" | "APPROVE") => {
    flushDrafts();
    if (post(pr.key, event, summary)) setSummary(pr.key, "");
  };

  return (
    <div className="post-bar-wrap">
      {since !== null && !stillCurrent(since) && (
        <div className="post-warning">
          {since?.result.kind === "changed"
            ? `The PR changed since this review (${since.result.added + since.result.removed} lines). `
            : "The PR has new commits since this review. "}
          Comments post on {shortSha(round.meta.sha)}, the reviewed commit, and may show as outdated; Approve applies to
          that commit, not the latest one.{" "}
          {!(job?.kind === "queued" || job?.kind === "running") && (
            <button className="link" onClick={() => startReview(pr.key, "quick")}>
              Follow-up first
            </button>
          )}
        </div>
      )}
      <div className="post-bar">
        <GrowingTextarea
          placeholder="Review summary (optional)"
          value={summary}
          onChange={(v) => setSummary(pr.key, v)}
          onSubmit={() => (ticked || summary.trim()) && !posting && submit("COMMENT")}
        />
        <span className={`small post-count ${ticked ? "" : "dim"}`}>
          {posting
            ? "Posting…"
            : ticked
              ? `${ticked} comment${ticked === 1 ? "" : "s"} in your review`
              : "No comments added"}
        </span>
        {/* The blue button follows your choices: Comment once comments are added, otherwise Approve. */}
        <button
          className={ticked ? "primary" : ""}
          disabled={posting || (!ticked && !summary.trim())}
          title={`Post ${ticked} comment${ticked === 1 ? "" : "s"} as a review on GitHub`}
          onClick={() => submit("COMMENT")}
        >
          Comment
        </button>
        <button
          className={ticked ? "" : "primary"}
          disabled={posting}
          title={ticked ? `Approve with ${ticked} comment${ticked === 1 ? "" : "s"}` : "Approve on GitHub"}
          onClick={() => submit("APPROVE")}
        >
          Approve
        </button>
      </div>
    </div>
  );
}
