import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { blobUrl, openPanel } from "../lib/app";
import {
  diffLines,
  isGenerated,
  LARGE_DIFF_LINES,
  loadDiff,
  loadFile,
  parseDiff,
  type DiffLine,
  type FileDiff,
} from "../lib/diff";
import { highlightLines } from "../lib/highlight";
import { useStore } from "../lib/store";
import { shortSha } from "../lib/text";
import type { Finding, PrKey, PrSnapshot } from "../lib/types";
import { openFindings } from "./common";
import { FindingCard, PostBar } from "./ReviewPage";

// Stable empty lists, so memoised files see the same props between renders.
const NO_FINDINGS: Finding[] = [];
const NONE_POSTED: string[] = [];

/** Rows per chunk. Off-screen chunks are skipped by the browser (content-visibility). */
const CHUNK = 80;
/** A code row's height, for the size an unrendered chunk reserves (12px × 1.55). */
const ROW_PX = 19;

const DARK = "(prefers-color-scheme: dark)";

/** "dark" or "light", following the system: highlighting is redone in the new theme when it changes. */
function useColorScheme() {
  const [dark, setDark] = useState(() => window.matchMedia(DARK).matches);
  useEffect(() => {
    const mq = window.matchMedia(DARK);
    const change = () => setDark(mq.matches);
    mq.addEventListener("change", change);
    return () => mq.removeEventListener("change", change);
  }, []);
  return dark ? "dark" : "light";
}

/** Split rows into chunks for content-visibility. */
function chunks<T>(rows: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += CHUNK) out.push(rows.slice(i, i + CHUNK));
  return out;
}

/**
 * A block of code rows the browser lays out and paints only near the
 * viewport. The chunk with the target line is always rendered, so scrolling
 * to it lands right.
 */
function Chunk({ rows, pinned, children }: { rows: number; pinned: boolean; children: React.ReactNode }) {
  return (
    <div className={pinned ? "chunk" : "chunk lazy"} style={{ containIntrinsicHeight: `auto ${rows * ROW_PX}px` }}>
      {children}
    </div>
  );
}

/**
 * The PR's changes, read from its worktree, with the latest review's open
 * findings and their comment drafts inline under their lines.
 */
export function DiffView({
  prKey,
  file: targetFile,
  line: targetLine,
}: {
  prKey: PrKey;
  file?: string;
  line?: number | null;
}) {
  const pr = useStore((s) => s.p.prs[prKey]);
  const round = useStore((s) => s.r.latest[prKey]);
  const posted = useStore((s) => s.p.posted[prKey]);
  const settings = useStore((s) => s.p.settings);
  const viewer = useStore((s) => s.p.viewer);
  const [atHead, setAtHead] = useState(false);
  const [files, setFiles] = useState<FileDiff[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Show the commit that was reviewed, so findings line up with their lines.
  const sha = round && !atHead ? round.meta.sha : pr?.headSha;
  const findings = useMemo(() => (round && sha === round.meta.sha ? openFindings(round) : []), [round, sha]);

  useEffect(() => {
    if (!pr || !sha) return;
    let live = true;
    setFiles(null);
    setError(null);
    loadDiff(pr, sha, settings)
      .then((f) => live && setFiles(f))
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
    // Reload only when the PR or commit changes, not on unrelated settings edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pr?.key, sha]);

  const byFile = useMemo(() => {
    const m = new Map<string, Finding[]>();
    for (const f of findings) if (f.file) m.set(f.file, [...(m.get(f.file) ?? []), f]);
    return m;
  }, [findings]);

  if (!pr) return <p className="pad">This pull request is no longer on your lists.</p>;

  const additions = files?.reduce((n, f) => n + f.additions, 0) ?? 0;
  const deletions = files?.reduce((n, f) => n + f.deletions, 0) ?? 0;
  const unplaced = findings.filter((f) => !f.file || (files && !files.some((d) => d.path === f.file)));
  const isMine = !!viewer && viewer.toLowerCase() === pr.author.login.toLowerCase();

  return (
    <div className="diff-view">
      <div className="diff-summary">
        <strong>{files ? `${files.length} file${files.length === 1 ? "" : "s"}` : "Loading changes…"}</strong>
        {files && (
          <span>
            <span className="add-text">+{additions}</span> <span className="del-text">−{deletions}</span>
          </span>
        )}
        <span className="dim small">at {sha ? shortSha(sha) : ""}</span>
        {round && round.meta.sha !== pr.headSha && (
          <button className="link small" onClick={() => setAtHead(!atHead)}>
            {atHead
              ? `Show the reviewed commit (${shortSha(round.meta.sha)})`
              : `Show the latest commit (${shortSha(pr.headSha)})`}
          </button>
        )}
      </div>
      {atHead && round && <div className="notice">Findings are hidden: they refer to the reviewed commit.</div>}
      {error && <div className="notice error">{error}</div>}

      {files && files.length > 1 && (
        <details className="file-list">
          <summary>Files</summary>
          <ul>
            {files.map((f) => (
              <li key={f.path}>
                <a
                  href="#"
                  onClick={(e) => {
                    e.preventDefault();
                    document.getElementById(fileAnchor(prKey, f.path))?.scrollIntoView({ block: "start" });
                  }}
                >
                  {f.path}
                </a>{" "}
                <span className="add-text small">+{f.additions}</span>{" "}
                <span className="del-text small">−{f.deletions}</span>
                {byFile.get(f.path)?.length ? (
                  <span className="mark">{byFile.get(f.path)!.length} findings</span>
                ) : null}
              </li>
            ))}
          </ul>
        </details>
      )}

      {unplaced.length > 0 && (
        <div className="file-block">
          <div className="file-head">
            <strong>Findings not tied to a changed file</strong>
          </div>
          {unplaced.map((f) => (
            <div key={f.id} className="inline-finding">
              <FindingCard prKey={prKey} finding={f} posted={posted?.includes(f.id) ?? false} location={f.file} />
            </div>
          ))}
        </div>
      )}

      {files?.map((f) => (
        <FileBlock
          key={`${sha}:${f.path}`}
          pr={pr}
          sha={sha!}
          file={f}
          findings={byFile.get(f.path) ?? NO_FINDINGS}
          posted={posted ?? NONE_POSTED}
          target={f.path === targetFile ? (targetLine ?? null) : undefined}
        />
      ))}
      {files && !files.length && <p className="dim pad">No changes between the base branch and this commit.</p>}
      {round && files && <PostBar pr={pr} round={round} isMine={isMine} />}
    </div>
  );
}

const fileAnchor = (prKey: string, path: string) => `file-${prKey}-${path}`.replace(/[^\w-]/g, "_");

/** Redraw a file only when something it shows changed, not when a poll replaces the PR object. */
const FileBlock = memo(
  FileBlockInner,
  (a, b) =>
    a.pr.key === b.pr.key &&
    a.sha === b.sha &&
    a.file === b.file &&
    a.findings === b.findings &&
    a.posted === b.posted &&
    a.target === b.target,
);

function FileBlockInner({
  pr,
  sha,
  file,
  findings,
  posted,
  target,
}: {
  pr: PrSnapshot;
  sha: string;
  file: FileDiff;
  findings: Finding[];
  posted: string[];
  /** Scroll here on open: a line number, or null for the file's top. */
  target?: number | null;
}) {
  const inDiff = useMemo(() => diffLines(file), [file]);
  const targeted = target !== undefined;
  const big = file.additions + file.deletions > LARGE_DIFF_LINES;
  const [open, setOpen] = useState(targeted || (!isGenerated(file.path) && !big));
  // A target line outside the diff shows the whole file.
  const [whole, setWhole] = useState(targeted && target !== null && !inDiff.has(target));
  const head = useRef<HTMLDivElement>(null);
  const targetRow = useRef<HTMLDivElement | null>(null);
  const scrolled = useRef(false);

  const atLine = useMemo(() => {
    const m = new Map<number, Finding[]>();
    for (const f of findings) if (f.line) m.set(f.line, [...(m.get(f.line) ?? []), f]);
    return m;
  }, [findings]);
  const shownLines = whole ? null : inDiff;
  const outside = findings.filter((f) => !f.line || (shownLines && !shownLines.has(f.line)));

  const scrollToTarget = () => {
    if (scrolled.current || !targeted) return;
    const el = targetRow.current ?? head.current;
    if (!el) return;
    scrolled.current = true;
    el.scrollIntoView({ block: targetRow.current ? "center" : "start" });
  };
  useLayoutEffect(scrollToTarget);

  const label = file.status === "renamed" && file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;

  return (
    <div className={`file-block ${targeted ? "pinned" : ""}`} id={fileAnchor(pr.key, file.path)}>
      <div className="file-head" ref={head}>
        <button className="icon" aria-label={open ? "Collapse" : "Expand"} onClick={() => setOpen(!open)}>
          {open ? "▾" : "▸"}
        </button>
        <span className="file-path" title={label}>
          {label}
        </span>
        {file.status !== "modified" && file.status !== "renamed" && <span className="mark">{file.status}</span>}
        <span className="add-text small">+{file.additions}</span>
        <span className="del-text small">−{file.deletions}</span>
        {findings.length > 0 && <span className="mark warn">{findings.length} findings</span>}
        <span className="spacer" />
        {file.status !== "deleted" && !file.binary && (
          <button className="link small" onClick={() => setWhole(!whole)}>
            {whole ? "Diff" : "Whole file"}
          </button>
        )}
        <button className="link small" onClick={() => openPanel(blobUrl(pr, sha, file.path, target ?? null))}>
          GitHub
        </button>
      </div>
      {open && (
        <>
          {!targeted && (isGenerated(file.path) || big) && (
            <div className="dim small pad-s">{isGenerated(file.path) ? "Generated file" : "Large diff"}</div>
          )}
          {outside.length > 0 && (
            <div className="outside-findings">
              {outside.map((f) => (
                <div key={f.id} className="inline-finding">
                  <FindingCard
                    prKey={pr.key}
                    finding={f}
                    posted={posted.includes(f.id)}
                    location={f.line ? `line ${f.line}, outside the diff` : null}
                  />
                </div>
              ))}
            </div>
          )}
          {file.binary ? (
            <div className="dim small pad-s">Binary file</div>
          ) : whole ? (
            <WholeFile
              pr={pr}
              sha={sha}
              file={file}
              atLine={atLine}
              posted={posted}
              target={target ?? null}
              targetRow={targetRow}
              onReady={scrollToTarget}
            />
          ) : (
            <Hunks
              file={file}
              target={target ?? null}
              targetRow={targetRow}
              onReady={scrollToTarget}
              below={(l) =>
                l.type !== "del" && l.new !== null ? (
                  <Findings pr={pr} list={atLine.get(l.new)} posted={posted} />
                ) : null
              }
            />
          )}
        </>
      )}
      {!open && (
        <button className="link small pad-s" onClick={() => setOpen(true)}>
          {isGenerated(file.path) ? "Generated file. " : big ? "Large diff. " : ""}Show changes
        </button>
      )}
    </div>
  );
}

interface RowsProps {
  pr: PrSnapshot;
  atLine: Map<number, Finding[]>;
  posted: string[];
  target: number | null;
  targetRow: React.MutableRefObject<HTMLDivElement | null>;
  onReady: () => void;
}

/** A line of code: highlighted HTML once it's ready (escaped by the highlighter), plain text until then. */
function Code({ html, text }: { html?: string; text: string }) {
  if (html === undefined) return <code>{text || " "}</code>;
  return <code dangerouslySetInnerHTML={{ __html: html || " " }} />;
}

function Findings({ pr, list, posted }: { pr: PrSnapshot; list: Finding[] | undefined; posted: string[] }) {
  if (!list?.length) return null;
  return (
    <>
      {list.map((f) => (
        <div key={f.id} className="inline-finding">
          <FindingCard prKey={pr.key} finding={f} posted={posted.includes(f.id)} location={null} />
        </div>
      ))}
    </>
  );
}

/** Highlights each hunk's old and new side as a block, so multi-line syntax mostly holds. */
function useHunkHtml(file: FileDiff) {
  const [html, setHtml] = useState<Map<DiffLine, string> | null>(null);
  const scheme = useColorScheme();
  useEffect(() => {
    let live = true;
    (async () => {
      const out = new Map<DiffLine, string>();
      for (const h of file.hunks) {
        const newSide = h.lines.filter((l) => l.type !== "del");
        const oldSide = h.lines.filter((l) => l.type === "del");
        const [n, o] = await Promise.all([
          highlightLines(newSide.map((l) => l.text).join("\n"), file.path),
          oldSide.length ? highlightLines(oldSide.map((l) => l.text).join("\n"), file.path) : Promise.resolve([]),
        ]);
        if (!n) return; // language not supported: plain text
        newSide.forEach((l, i) => out.set(l, n[i] ?? ""));
        oldSide.forEach((l, i) => out.set(l, o?.[i] ?? ""));
      }
      if (live) setHtml(out);
    })();
    return () => {
      live = false;
    };
  }, [file, scheme]);
  return html;
}

/**
 * A file's hunks, highlighted. `below` puts something under a line (findings,
 * comments); `onLine` makes lines clickable, unless the click selected text.
 */
export function Hunks({
  file,
  target,
  targetRow,
  onReady,
  below,
  onLine,
}: {
  file: FileDiff;
  target: number | null;
  targetRow: React.MutableRefObject<HTMLDivElement | null>;
  onReady: () => void;
  below?: (l: DiffLine) => React.ReactNode;
  onLine?: (l: DiffLine) => void;
}) {
  const html = useHunkHtml(file);
  useEffect(onReady);
  const isTarget = (l: DiffLine) => l.new !== null && l.new === target && l.type !== "del";
  const click = (l: DiffLine) => () => {
    if (onLine && !window.getSelection()?.toString()) onLine(l);
  };
  return (
    <div className="code-rows">
      {file.hunks.map((h, hi) => (
        <div key={hi}>
          <div className="hunk-head">{h.header}</div>
          {chunks(h.lines).map((part, ci) => (
            <Chunk key={ci} rows={part.length} pinned={part.some(isTarget)}>
              {part.map((l, li) => (
                <div key={li}>
                  <div
                    className={`row ${l.type} ${isTarget(l) ? "target" : ""} ${onLine ? "commentable" : ""}`}
                    ref={isTarget(l) ? targetRow : undefined}
                    title={onLine ? "Click to comment on this line" : undefined}
                    onClick={onLine && click(l)}
                  >
                    <span className="ln">{l.old ?? ""}</span>
                    <span className="ln">{l.new ?? ""}</span>
                    <span className="sign">{l.type === "add" ? "+" : l.type === "del" ? "−" : ""}</span>
                    <Code html={html?.get(l)} text={l.text} />
                  </div>
                  {below?.(l)}
                </div>
              ))}
            </Chunk>
          ))}
        </div>
      ))}
    </div>
  );
}

function WholeFile({
  pr,
  sha,
  file,
  atLine,
  posted,
  target,
  targetRow,
  onReady,
}: RowsProps & { sha: string; file: FileDiff }) {
  const settings = useStore((s) => s.p.settings);
  const [text, setText] = useState<string | null>(null);
  const [html, setHtml] = useState<string[] | null>(null);
  const scheme = useColorScheme();
  const [error, setError] = useState<string | null>(null);
  const added = useMemo(
    () => new Set(file.hunks.flatMap((h) => h.lines.filter((l) => l.type === "add").map((l) => l.new as number))),
    [file],
  );

  useEffect(() => {
    let live = true;
    loadFile(pr, sha, file.path, settings)
      .then(async (t) => {
        if (!live) return;
        setText(t);
        const lines = await highlightLines(t, file.path);
        if (live) setHtml(lines);
      })
      .catch((e) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pr.key, sha, file.path, scheme]);
  useEffect(onReady);

  if (error) return <div className="notice error">{error}</div>;
  if (text === null) return <div className="dim small pad-s">Loading file…</div>;
  const lines = text
    .replace(/\n$/, "")
    .split("\n")
    .map((t, i) => ({ t, n: i + 1 }));
  return (
    <div className="code-rows">
      {chunks(lines).map((part, ci) => (
        <Chunk key={ci} rows={part.length} pinned={part.some((l) => l.n === target)}>
          {part.map(({ t, n }) => {
            const isTarget = n === target;
            return (
              <div key={n}>
                <div
                  className={`row ${added.has(n) ? "add" : "ctx"} ${isTarget ? "target" : ""}`}
                  ref={isTarget ? targetRow : undefined}
                >
                  <span className="ln">{n}</span>
                  <span className="sign">{added.has(n) ? "+" : ""}</span>
                  <Code html={html?.[n - 1]} text={t} />
                </div>
                <Findings pr={pr} list={atLine.get(n)} posted={posted} />
              </div>
            );
          })}
        </Chunk>
      ))}
    </div>
  );
}

/** A plain diff (e.g. what changed since an approval), highlighted, without findings. */
export function PatchView({ diff }: { diff: string }) {
  const files = useMemo(() => parseDiff(diff), [diff]);
  const targetRow = useRef<HTMLDivElement | null>(null);
  if (!files.length) return <p className="dim small">No differences.</p>;
  return (
    <>
      {files.map((f) => (
        <div key={f.path} className="file-block">
          <div className="file-head">
            <span className="file-path" title={f.path}>
              {f.path}
            </span>
            <span className="add-text small">+{f.additions}</span>
            <span className="del-text small">−{f.deletions}</span>
          </div>
          {f.binary ? (
            <div className="dim small pad-s">Binary file</div>
          ) : (
            <Hunks file={f} target={null} targetRow={targetRow} onReady={() => {}} />
          )}
        </div>
      ))}
    </>
  );
}
