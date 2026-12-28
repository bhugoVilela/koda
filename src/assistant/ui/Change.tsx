/**
 * A file's change in the bar: Koda's diff rows (src/ui/DiffView.tsx), fitted to
 * the bar's width, in an expanded tool row and in an edit's permission prompt.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import type { FileDiff } from "../../lib/diff";
import { Hunks } from "../../ui/DiffView";
import { firstLines, previewEdit, type Preview } from "../changes";
import type { ProposedEdit } from "../model";
import { nativeFiles } from "../pipe";

const nothing = () => {};

/** Lines added and removed; a side with none is left out. */
export function Counts({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="asst-counts">
      {additions > 0 && <span className="add-text">+{additions}</span>}
      {deletions > 0 && <span className="del-text">−{deletions}</span>}
    </span>
  );
}

/** A path cut at its start when it's too long, so the file's name stays. */
function Path({ path }: { path: string }) {
  const at = path.lastIndexOf("/") + 1;
  return (
    <span className="path" title={path}>
      <span className="dir">
        {/* The dir is laid out right to left (bar.css), to lose its start: marks keep its slashes in place. */}
        {"\u200e" + path.slice(0, at) + "\u200e"}
      </span>
      <span className="name">{path.slice(at)}</span>
    </span>
  );
}

/** The change, its first `lines` lines until "Show all". */
export function ChangeView({ change, lines }: { change: FileDiff; lines: number }) {
  const [all, setAll] = useState(false);
  const target = useRef<HTMLDivElement | null>(null);
  const first = useMemo(() => firstLines(change, lines), [change, lines]);
  const long = first.total > lines;
  const numbered = change.hunks.some((h) => h.lines.some((l) => l.old !== null || l.new !== null));
  return (
    <div className={`asst-change${all ? " all" : ""}${numbered ? "" : " plain"}`}>
      <div className="asst-change-head">
        <Path path={change.path} />
        {change.status === "added" && <span className="new">new</span>}
        <Counts additions={change.additions} deletions={change.deletions} />
      </div>
      {first.total ? (
        <Hunks file={all ? change : first.change} target={null} targetRow={target} onReady={nothing} />
      ) : (
        <div className="asst-change-none">{change.status === "added" ? "Empty file." : "No changes."}</div>
      )}
      {long && (
        <button className="asst-ghost asst-change-more" onClick={() => setAll((v) => !v)}>
          {all ? "Show less" : `Show all ${first.total} lines`}
        </button>
      )}
    </div>
  );
}

/**
 * What an edit that asks would change, against the file as it is now; null
 * until the file is read (or when the prompt isn't an edit). Read once, while
 * the prompt shows as a card: once allowed, the file has the change already.
 */
export function useEditPreview(edit: ProposedEdit | undefined, on: boolean): Preview | null {
  const [preview, setPreview] = useState<Preview | null>(null);
  useEffect(() => {
    if (!edit || !on) return;
    let live = true;
    void nativeFiles.text(edit.path).then((current) => live && setPreview(previewEdit(edit, current)));
    return () => {
      live = false;
    };
  }, [edit, on]);
  return preview;
}
