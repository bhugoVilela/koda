import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isGenerated, LARGE_DIFF_LINES, type DiffLine } from "../lib/diff";
import {
  commentPlace,
  DEFAULT_LOCAL_PROMPT,
  loadLocalDiff,
  prBranches,
  readComments,
  sendLocalComments,
  writeComments,
  type LocalComment,
  type LocalDiff,
  type LocalFile,
  type LocalTarget,
} from "../lib/localReview";
import { closePanelShowing } from "../lib/app";
import { keepingPanel, toast, useStore } from "../lib/store";
import { shortSha } from "../lib/text";
import { Md } from "./common";
import { Hunks } from "./DiffView";
import { GrowingTextarea } from "./ReviewPage";
import { usePrSnapshots, usePrStates } from "./storyHooks";

const folderName = (path: string) => path.replace(/\/+$/, "").split("/").at(-1) ?? path;

export function LocalReviewHead({ target }: { target: LocalTarget }) {
  return (
    <span className="panel-url" title={target.worktree}>
      Local changes · {folderName(target.worktree)}
    </span>
  );
}

/** Where a line's comments go: its file, side and number on that side. */
const lineSide = (l: DiffLine) =>
  l.type === "del" ? { side: "old" as const, line: l.old! } : { side: "new" as const, line: l.new! };
const placeKey = (file: string, side: string, line: number) => `${file}|${side}|${line}`;

interface Comments {
  editing: string | null;
  setEditing: (id: string | null) => void;
  change: (id: string, text: string) => void;
  remove: (id: string) => void;
  /** Finish editing: an empty comment goes away. */
  done: (id: string) => void;
}
const CommentsContext = createContext<Comments | null>(null);

/**
 * A task Claude's worktree, before anything is pushed: its branch against its
 * base, with uncommitted and untracked files. Click a line to comment on it;
 * comments are saved as you type, and go to the subtask's Claude in one batch.
 */
export function LocalReviewPage({ target }: { target: LocalTarget }) {
  const snapshots = usePrSnapshots();
  const states = usePrStates();
  const prs = useMemo(() => prBranches(target, [snapshots, states]), [target, snapshots, states]);
  const below = useMemo(() => {
    if (!target.below) return undefined;
    const { number, worktree } = target.below;
    const live = number ? prBranches({ repo: target.repo, prs: [number] }, [snapshots, states])[0] : undefined;
    return { headRef: live?.headRef, worktree };
  }, [target, snapshots, states]);
  const prsKey = JSON.stringify([prs, below]);
  const subtask = useStore(
    (s) => s.r.storyFiles[target.story]?.graph.nodes.find((n) => n.id === target.node)?.title ?? null,
  );
  const [diff, setDiff] = useState<LocalDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const [comments, setComments] = useState<LocalComment[] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [prompt, setPrompt] = useState(DEFAULT_LOCAL_PROMPT);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    loadLocalDiff(target.worktree, prs, below)
      .then((d) => live && setDiff(d))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- prs and below by value
  }, [target.worktree, prsKey, tick]);

  useEffect(() => {
    let live = true;
    void readComments(target.worktree).then((c) => live && setComments(c.filter((x) => x.text.trim())));
    return () => {
      live = false;
    };
  }, [target.worktree]);

  // Saved shortly after each change, and on leaving the page.
  const latest = useRef<LocalComment[] | null>(null);
  const timer = useRef<number | undefined>(undefined);
  const flush = () => {
    clearTimeout(timer.current);
    timer.current = undefined;
    if (latest.current)
      void writeComments(target.worktree, latest.current).catch((e) =>
        toast(`Couldn't save your comments: ${e instanceof Error ? e.message : String(e)}`, "error"),
      );
    latest.current = null;
  };
  const save = (next: LocalComment[]) => {
    setComments(next);
    latest.current = next;
    clearTimeout(timer.current);
    timer.current = window.setTimeout(flush, 300);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => flush, []);

  const list = useMemo(() => comments ?? [], [comments]);
  const ctx: Comments = {
    editing,
    setEditing,
    change: (id, text) => save(list.map((c) => (c.id === id ? { ...c, text } : c))),
    remove: (id) => {
      if (editing === id) setEditing(null);
      save(list.filter((c) => c.id !== id));
    },
    done: (id) => {
      setEditing(null);
      if (!list.find((c) => c.id === id)?.text.trim()) save(list.filter((c) => c.id !== id));
    },
  };
  const add = (file: string, l: DiffLine) => {
    if (!comments) return;
    // An empty draft being written elsewhere goes, like Cancel.
    const kept = list.filter((c) => c.id !== editing || c.text.trim());
    const c: LocalComment = { id: crypto.randomUUID(), file, ...lineSide(l), text: "", at: new Date().toISOString() };
    save([...kept, c]);
    setEditing(c.id);
  };

  const ready = list.filter((c) => c.text.trim());
  const send = async () => {
    if (!ready.length || sending) return;
    flush();
    setSending(true);
    const ok = await keepingPanel(() => sendLocalComments(target, prompt, ready));
    setSending(false);
    if (!ok) return;
    closePanelShowing({ kind: "local", target });
    // Sent comments leave; the diff is read again, as the Claude starts changing it.
    const ids = new Set(ready.map((c) => c.id));
    save(list.filter((c) => !ids.has(c.id)));
    setEditing(null);
    setTick((t) => t + 1);
  };

  const files = diff?.files ?? [];
  const byFile = useMemo(() => {
    const m = new Map<string, LocalComment[]>();
    for (const c of list) m.set(c.file, [...(m.get(c.file) ?? []), c]);
    return m;
  }, [list]);
  const unplaced = list.filter((c) => !files.some((f) => f.path === c.file));
  const additions = files.reduce((n, f) => n + f.additions, 0);
  const deletions = files.reduce((n, f) => n + f.deletions, 0);
  const base = diff?.base;

  return (
    <CommentsContext.Provider value={ctx}>
      <div className="diff-view local-review">
        <div className="diff-summary">
          <strong>
            {diff
              ? `${files.length} file${files.length === 1 ? "" : "s"}`
              : loading
                ? "Loading changes…"
                : "No changes"}
          </strong>
          {diff && (
            <span>
              <span className="add-text">+{additions}</span> <span className="del-text">−{deletions}</span>
            </span>
          )}
          {base && (
            <span
              className="dim small"
              title={`Forked from ${base.ref} at ${shortSha(base.sha)}. ${
                {
                  pr: "The base is the PR's.",
                  below: "Not opened yet: the base is the branch of the PR below it.",
                  default: "No live PR on this branch: origin's default branch.",
                }[base.from]
              }`}
            >
              <code>{base.branch ?? "detached HEAD"}</code> against <code>{base.ref}</code>, with uncommitted changes
            </span>
          )}
          <span className="spacer" />
          <button className="small" disabled={loading} onClick={() => setTick((t) => t + 1)}>
            {loading && diff ? "Refreshing…" : "↻ Refresh"}
          </button>
        </div>
        {error && <div className="notice error">{error}</div>}
        {diff && diff.untrackedLeftOut > 0 && (
          <div className="notice">
            {diff.untrackedLeftOut} more untracked file{diff.untrackedLeftOut === 1 ? " isn't" : "s aren't"} shown.
          </div>
        )}

        {unplaced.length > 0 && (
          <div className="file-block">
            <div className="file-head">
              <strong>Comments on files no longer changed</strong>
            </div>
            <div className="outside-findings">
              {unplaced.map((c) => (
                <CommentCard key={c.id} comment={c} location={commentPlace(c)} />
              ))}
            </div>
          </div>
        )}

        {files.map((f) => (
          <LocalFileBlock key={f.path} file={f} comments={byFile.get(f.path) ?? []} onLine={(l) => add(f.path, l)} />
        ))}
        {diff && !files.length && <p className="dim pad">No changes against {diff.base.ref}.</p>}

        <div className="post-bar-wrap">
          <div className="post-bar">
            <GrowingTextarea
              placeholder="What should Claude do with these comments?"
              value={prompt}
              onChange={setPrompt}
              onSubmit={() => void send()}
            />
            <span className={`small post-count ${ready.length ? "" : "dim"}`}>
              {sending
                ? "Sending…"
                : ready.length
                  ? `${ready.length} comment${ready.length === 1 ? "" : "s"}`
                  : "Click a line to comment"}
            </span>
            <button
              className="primary"
              disabled={sending || !ready.length}
              title={`Sends your prompt and ${ready.length === 1 ? "your comment" : `your ${ready.length} comments`} to the Claude for ${subtask ?? "this subtask"}`}
              onClick={() => void send()}
            >
              Send to Claude
            </button>
          </div>
        </div>
      </div>
    </CommentsContext.Provider>
  );
}

function LocalFileBlock({
  file,
  comments,
  onLine,
}: {
  file: LocalFile;
  comments: LocalComment[];
  onLine: (l: DiffLine) => void;
}) {
  const big = file.additions + file.deletions > LARGE_DIFF_LINES;
  const [open, setOpen] = useState(!isGenerated(file.path) && !big);
  const targetRow = useRef<HTMLDivElement | null>(null);
  const atLine = useMemo(() => {
    const m = new Map<string, LocalComment[]>();
    for (const c of comments) {
      const k = placeKey(c.file, c.side, c.line);
      m.set(k, [...(m.get(k) ?? []), c]);
    }
    return m;
  }, [comments]);
  const shown = useMemo(() => {
    const s = new Set<string>();
    for (const h of file.hunks) for (const l of h.lines) s.add(placeKey(file.path, lineSide(l).side, lineSide(l).line));
    return s;
  }, [file]);
  const outside = comments.filter((c) => !shown.has(placeKey(c.file, c.side, c.line)));
  // A file with comments opens, so they show.
  const isOpen = open || comments.length > 0;
  const label = file.status === "renamed" && file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;

  return (
    <div className="file-block">
      <div className="file-head">
        <button className="icon" aria-label={isOpen ? "Collapse" : "Expand"} onClick={() => setOpen(!isOpen)}>
          {isOpen ? "▾" : "▸"}
        </button>
        <span className="file-path" title={label}>
          {label}
        </span>
        {file.untracked ? (
          <span className="mark">untracked</span>
        ) : (
          <>
            {file.status !== "modified" && file.status !== "renamed" && <span className="mark">{file.status}</span>}
            {file.uncommitted && <span className="mark warn">uncommitted</span>}
          </>
        )}
        <span className="add-text small">+{file.additions}</span>
        <span className="del-text small">−{file.deletions}</span>
        {comments.length > 0 && <span className="mark">{comments.length} comments</span>}
      </div>
      {isOpen ? (
        <>
          {outside.length > 0 && (
            <div className="outside-findings">
              {outside.map((c) => (
                <CommentCard key={c.id} comment={c} location={`line ${c.line}, no longer in the diff`} />
              ))}
            </div>
          )}
          {file.binary ? (
            <div className="dim small pad-s">Binary file</div>
          ) : (
            <Hunks
              file={file}
              target={null}
              targetRow={targetRow}
              onReady={() => {}}
              onLine={onLine}
              below={(l) => {
                const { side, line } = lineSide(l);
                return atLine.get(placeKey(file.path, side, line))?.map((c) => <CommentCard key={c.id} comment={c} />);
              }}
            />
          )}
        </>
      ) : (
        <button className="link small pad-s" onClick={() => setOpen(true)}>
          {isGenerated(file.path) ? "Generated file. " : "Large diff. "}Show changes
        </button>
      )}
    </div>
  );
}

/** One of my comments: written in place, saved as I type, deleted with its button. */
function CommentCard({ comment: c, location }: { comment: LocalComment; location?: string }) {
  const ctx = useContext(CommentsContext)!;
  const editing = ctx.editing === c.id;
  const box = useRef<HTMLTextAreaElement>(null);
  const focused = useRef(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!editing || !el) {
      focused.current = false;
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.max(56, el.scrollHeight + 2)}px`;
    if (!focused.current) {
      focused.current = true;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [editing, c.text]);

  return (
    <div className="inline-finding">
      <div className="local-comment">
        <div className="comment-head">
          <span className="dim small">{location ?? "Your comment"}</span>
          <span className="spacer" />
          {!editing && (
            <button className="link small" onClick={() => ctx.setEditing(c.id)}>
              Edit
            </button>
          )}
          <button className="link small" onClick={() => ctx.remove(c.id)}>
            Delete
          </button>
        </div>
        {editing ? (
          <div className="comment-editing">
            <textarea
              ref={box}
              className="comment-input"
              rows={2}
              placeholder="Your comment for Claude"
              value={c.text}
              onChange={(e) => ctx.change(c.id, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape" || (e.key === "Enter" && e.metaKey)) {
                  e.preventDefault();
                  e.stopPropagation();
                  ctx.done(c.id);
                }
              }}
            />
            <div className="comment-editing-actions">
              <span className="dim small">Markdown · ⌘↵ or Esc to finish</span>
              <span className="spacer" />
              <button onClick={() => ctx.done(c.id)}>Done</button>
            </div>
          </div>
        ) : (
          <blockquote
            className="comment-preview"
            title="Click to edit"
            onClick={(e) => {
              if (!(e.target as HTMLElement).closest("a")) ctx.setEditing(c.id);
            }}
          >
            <Md>{c.text}</Md>
          </blockquote>
        )}
      </div>
    </div>
  );
}
