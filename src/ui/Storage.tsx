import { useCallback, useEffect, useRef, useState } from "react";
import {
  onStorageFreeing,
  onStorageProgress,
  storageCheck,
  storageMeasure,
  storageOverview,
  storageRemove,
} from "../lib/native";
import { reviewRoots, sweepWorktrees } from "../lib/repos";
import {
  checkText,
  claudeName,
  doneWorktrees,
  formatBytes,
  freeingText,
  isSafe,
  losses,
  lossesText,
  measuredAt,
  planPaths,
  prsText,
  sizeText,
  splitSubtasks,
  subtaskPaths,
  sumSizes,
  withProgress,
  type Removal,
  type StorageOverview,
  type StoragePlan,
  type StorageSubtask,
  type StorageWorktree,
  type WorktreeCheck,
} from "../lib/storage";
import { getState, toast, useStore } from "../lib/store";
import { STATUS_LABEL } from "../lib/stories";
import { timeAgo } from "../lib/text";
import { leaveSettingsFor } from "../lib/views";
import { Modal } from "./common";
import { Block, OnItsPage, Row } from "./SettingRow";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** What Koda keeps besides the task folders: what its size is under, and its name. */
const REST = [
  ["reviews", "Review worktrees"],
  ["conversations", "Claude’s conversations"],
  ["plans", "Plans"],
] as const;
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * What Koda keeps on disk: the task folders by plan, subtask and worktree,
 * which can be removed here, and the rest for scale. Shown at once from the
 * last measurements; new ones start when the section is scrolled to, run in
 * the background and fill in as they arrive.
 */
export function Storage() {
  const [data, setData] = useState<StorageOverview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [removing, setRemoving] = useState<{ title: string; items: Removal[] } | null>(null);
  const top = useRef<HTMLDivElement>(null);

  const refresh = useCallback(async () => {
    try {
      setData(await storageOverview());
      setError(null);
    } catch (e) {
      setError(message(e));
    }
  }, []);
  const measure = useCallback(
    async (all: boolean) => {
      await refresh();
      try {
        await storageMeasure(await reviewRoots(getState().p.settings), all);
        setData((d) => d && { ...d, measuring: true });
      } catch (e) {
        toast(`Couldn't measure: ${message(e)}`, "error");
      }
    },
    [refresh],
  );

  useEffect(() => {
    void refresh();
    const off = onStorageProgress((p) => {
      setProgress(p.finished ? null : { done: p.done, total: p.total });
      setData((d) => d && withProgress(d, p));
      // What appeared or went while it ran.
      if (p.finished) void refresh();
    });
    const offFreeing = onStorageFreeing((freeing) => {
      setData((d) => d && { ...d, freeing });
      if (freeing === null) void refresh();
    });
    return () => {
      void off.then((f) => f());
      void offFreeing.then((f) => f());
    };
  }, [refresh]);

  // Every page of Settings is mounted at once: measure only once this is looked at.
  const start = useRef(measure);
  start.current = measure;
  useEffect(() => {
    if (!top.current) return;
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((e) => e.isIntersecting)) return;
      seen.disconnect();
      void start.current(false);
    });
    seen.observe(top.current);
    return () => seen.disconnect();
  }, []);

  const plans = data?.plans ?? [];
  const sizes = data?.sizes ?? {};
  const paths = plans.flatMap(planPaths);
  const trees = plans.reduce((n, p) => n + p.subtasks.reduce((m, s) => m + s.worktrees.length, 0), 0);
  const done = doneWorktrees(plans);
  const oldest = measuredAt(paths, sizes);
  const bySize = [...plans].sort(
    (a, b) => (sumSizes(planPaths(b), sizes)?.bytes ?? 0) - (sumSizes(planPaths(a), sizes)?.bytes ?? 0),
  );
  const claudes = data?.claudes ?? [];
  const freeing = data && freeingText(data.freeing);
  const total = sizeText([...paths, ...REST.map(([key]) => key)], sizes);
  const doneSize = sumSizes(
    done.map((i) => i.worktree.path),
    sizes,
  );
  const words = plans.flatMap((p) => [p.title, ...p.subtasks.map((s) => s.title)]);

  return (
    <>
      <Block title="On disk" place="storage">
        <OnItsPage
          title="Remove done subtasks’ worktrees"
          help="With what each plan takes on disk, in Folders & storage"
          words={`Task folders on disk, disk space, measure, clean up ${words.join(" ")}`}
          place="storage"
        >
          <div className="storage" ref={top}>
            <div className="storage-head">
              <div>
                <div className="setting-title">{data ? `${total} on disk` : "On disk"}</div>
                <div className="setting-help">
                  {data ? `${count(trees, "worktree")}. ` : !error && "Reading… "}
                  {data?.measuring
                    ? `Measuring${progress ? ` ${progress.done} of ${progress.total}` : ""}…`
                    : oldest && `Measured ${timeAgo(new Date(oldest * 1000).toISOString())}.`}{" "}
                  {freeing}
                </div>
              </div>
              <span className="spacer" />
              <button disabled={!data || data.measuring} onClick={() => void measure(true)}>
                Measure again
              </button>
              <button
                disabled={!done.length}
                title={done.length ? undefined : "No done subtask has a worktree"}
                onClick={() => setRemoving({ title: "Remove worktrees of done subtasks", items: done })}
              >
                Remove done subtasks&rsquo; worktrees…{doneSize && ` ${formatBytes(doneSize.bytes)}`}
              </button>
            </div>
            {error && <div className="error small">Couldn&rsquo;t read what&rsquo;s on disk: {error}</div>}
            {data && (
              <SizeBar
                parts={[["Task folders", paths], ...REST.map(([key, name]) => [name, [key]] as Part)]}
                sizes={sizes}
              />
            )}
            {data && (
              <table className="storage-table">
                {bySize.map((p) => (
                  <Plan
                    key={p.id}
                    plan={p}
                    data={data}
                    onRemove={(items, title) => setRemoving({ items, title: title ?? "Remove this worktree?" })}
                  />
                ))}
              </table>
            )}
          </div>
        </OnItsPage>
      </Block>
      <Block title="Also">
        <ReviewWorktrees size={sizeText(["reviews"], sizes)} onDone={() => void measure(true)} />
        <Row title="Plans" help="Specs, memories and journals.">
          <span className="storage-size">{sizeText(["plans"], sizes)}</span>
        </Row>
        <Row
          title="Claude’s conversations"
          help="Claude Code’s own files for these plans’ conversations, in its projects folder."
        >
          <span className="storage-size">{sizeText(["conversations"], sizes)}</span>
        </Row>
        <Row
          title="Running Claudes"
          help={
            claudes.length ? (
              <details>
                <summary>{count(claudes.length, "Claude")}, with the memory of what they started</summary>
                <ul className="storage-claudes">
                  {claudes.map((c, i) => (
                    <li key={i}>
                      <span>{claudeName(c)}</span>
                      <span className="storage-size">{formatBytes(c.bytes)}</span>
                    </li>
                  ))}
                </ul>
              </details>
            ) : (
              data && "None"
            )
          }
        >
          <span className="storage-size">
            {claudes.length > 0 && `${formatBytes(claudes.reduce((n, c) => n + c.bytes, 0))} of memory`}
          </span>
        </Row>
      </Block>
      {removing && data && (
        <RemoveDialog
          {...removing}
          sizes={sizes}
          onClose={() => {
            setRemoving(null);
            void refresh();
          }}
        />
      )}
    </>
  );
}

type Part = [name: string, keys: string[]];

/** What takes the space, as one bar with each part's size under it. */
function SizeBar({ parts, sizes }: { parts: Part[]; sizes: StorageOverview["sizes"] }) {
  return (
    <>
      <div className="storage-bar" aria-hidden>
        {parts.map(([name, keys], i) => {
          const bytes = sumSizes(keys, sizes)?.bytes ?? 0;
          return bytes > 0 && <i key={name} className={`part-${i}`} style={{ flexGrow: bytes }} />;
        })}
      </div>
      <div className="storage-legend">
        {parts.map(([name, keys], i) => (
          <span key={name}>
            <i className={`part-${i}`} />
            {name} <b>{sizeText(keys, sizes)}</b>
          </span>
        ))}
      </div>
    </>
  );
}

/** A plan's or subtask's title: a link to it, or plain text when there's nothing to go to. */
function Title({ text, there, plan, node }: { text: string; there: boolean; plan: string; node: string | null }) {
  const plansOn = useStore((s) => s.p.settings.plansTab);
  if (!there || !plansOn) return <span className="storage-title">{text}</span>;
  return (
    <button
      className="storage-link"
      title={node === null ? "Open the plan" : "Show it in its plan"}
      onClick={(e) => {
        // In a plan's row, a click also folds it.
        e.stopPropagation();
        void leaveSettingsFor(plan, node);
      }}
    >
      {text}
    </button>
  );
}

type OnRemove = (items: Removal[], title?: string) => void;

/** A plan's rows in the table: a line for itself, which opens and closes its subtasks'. */
function Plan({ plan, data, onRemove }: { plan: StoragePlan; data: StorageOverview; onRemove: OnRemove }) {
  const [open, setOpen] = useState(false);
  const { shown, small } = splitSubtasks(plan, data.sizes);
  const done = doneWorktrees([plan]);
  const trees = plan.subtasks.reduce((n, s) => n + s.worktrees.length, 0);
  const title = plan.title ?? `Removed plan ${plan.id}`;
  return (
    <tbody>
      <tr className="storage-plan" onClick={() => setOpen(!open)}>
        <td>
          <div className="storage-name">
            <button className="storage-fold" aria-expanded={open} aria-label={`What’s in ${title}`}>
              ›
            </button>
            <Title text={title} there={plan.title !== null} plan={plan.id} node={null} />
          </div>
        </td>
        <td className="dim" colSpan={3}>
          {count(plan.subtasks.length, "folder")}
          {trees > 0 && `, ${count(trees, "worktree")}`}
        </td>
        <td className="storage-size">{sizeText(planPaths(plan), data.sizes)}</td>
      </tr>
      {open && done.length > 0 && (
        <tr>
          <td className="storage-in" colSpan={5}>
            <button
              className="link small"
              onClick={() => onRemove(done, `Remove worktrees of done subtasks in ${title}`)}
            >
              Remove done subtasks&rsquo; worktrees…
            </button>
          </td>
        </tr>
      )}
      {open && shown.map((s) => <Subtask key={s.id} plan={plan.id} subtask={s} data={data} onRemove={onRemove} />)}
      {open && small.length > 0 && (
        <tr className="dim small">
          <td className="storage-in" colSpan={4}>
            {count(small.length, shown.length ? "other folder" : "folder")} with little or nothing in{" "}
            {small.length === 1 ? "it" : "them"}
          </td>
          <td className="storage-size">{sizeText(small.flatMap(subtaskPaths), data.sizes)}</td>
        </tr>
      )}
    </tbody>
  );
}

/** A subtask's row, with its worktree in it, or a row under it for each when it has several. */
function Subtask({
  plan,
  subtask: s,
  data,
  onRemove,
}: {
  plan: string;
  subtask: StorageSubtask;
  data: StorageOverview;
  onRemove: OnRemove;
}) {
  const facts = [s.status ? STATUS_LABEL[s.status] : "No longer in the plan", prsText(s.prs)].filter(Boolean);
  const other = data.sizes[s.folder];
  const only = s.worktrees.length === 1 ? s.worktrees[0] : null;
  const removal = (w: StorageWorktree) => ({
    worktree: w,
    check: data.checks[w.path],
    onRemove: () => onRemove([{ worktree: w, subtask: s.title }]),
  });
  return (
    <>
      <tr>
        <td className="storage-in">
          <div className="storage-name" title={only?.path ?? s.folder}>
            <span className={`status-dot ${s.status ?? ""}`} />
            <Title text={s.title} there={s.status !== null} plan={plan} node={s.id} />
            {only && <span className="storage-where">{where(only)}</span>}
          </div>
        </td>
        <td className="dim">{facts.join(" · ")}</td>
        {only ? <WorktreeCells {...removal(only)} /> : <td colSpan={2} />}
        <td className="storage-size">{sizeText(subtaskPaths(s), data.sizes)}</td>
      </tr>
      {!only &&
        s.worktrees.map((w) => (
          <tr key={w.path}>
            <td className="storage-in storage-tree" colSpan={2}>
              <div className="storage-name small" title={w.path}>
                {where(w)}
              </div>
            </td>
            <WorktreeCells {...removal(w)} />
            <td className="storage-size">{sizeText([w.path], data.sizes)}</td>
          </tr>
        ))}
      {s.worktrees.length > 0 && other && other.bytes >= 1e6 && (
        <tr className="dim small">
          <td className="storage-in storage-tree" colSpan={4}>
            Other files: they stay
          </td>
          <td className="storage-size">{formatBytes(other.bytes)}</td>
        </tr>
      )}
    </>
  );
}

const where = (w: StorageWorktree) => `${w.repo} · ${w.branch ?? "no branch"}`;

/** What a worktree would lose, and the button that removes it. */
function WorktreeCells({
  worktree: w,
  check,
  onRemove,
}: {
  worktree: StorageWorktree;
  check: WorktreeCheck | undefined;
  onRemove: () => void;
}) {
  return (
    <>
      <td className={check && !isSafe(check) ? "storage-risk" : "dim"} title={check?.error ?? undefined}>
        {checkText(check)}
      </td>
      <td>
        {w.blocked ? (
          <span className="dim">{w.blocked}</span>
        ) : (
          <button className="link" disabled={!!check?.error} title={check?.error ?? undefined} onClick={onRemove}>
            Remove…
          </button>
        )}
      </td>
    </>
  );
}

/**
 * Confirms and removes worktrees: one, or those of done subtasks. It checks
 * each again as it opens. Done means ready to go, so all are ticked, and what
 * would be lost for good is a warning. The native side refuses any that
 * changed since.
 */
function RemoveDialog({
  title,
  items,
  sizes,
  onClose,
}: {
  title: string;
  items: Removal[];
  sizes: StorageOverview["sizes"];
  onClose: () => void;
}) {
  // What was asked for, whatever the list behind the dialog does meanwhile.
  const [asked] = useState(items);
  const [checks, setChecks] = useState<Record<string, WorktreeCheck> | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [gone, setGone] = useState<Set<string>>(new Set());
  const [failed, setFailed] = useState<Record<string, string>>({});
  const single = asked.length === 1;
  const usable = ({ worktree: w }: Removal) => !w.blocked && !!checks?.[w.path] && !checks[w.path].error;

  useEffect(() => {
    let live = true;
    const paths = asked.filter((i) => !i.worktree.blocked).map((i) => i.worktree.path);
    storageCheck(paths)
      .then((found) => {
        if (!live) return;
        setChecks(found);
        setTicked(new Set(paths));
      })
      .catch((e: unknown) => {
        if (live) toast(`Couldn't check the worktrees: ${message(e)}`, "error");
      });
    return () => {
      live = false;
    };
  }, [asked]);

  const chosen = asked.filter((i) => usable(i) && ticked.has(i.worktree.path) && !gone.has(i.worktree.path));
  const chosenPaths = chosen.map((i) => i.worktree.path);
  const warning = single ? null : lossesText(chosen.flatMap((i) => checks?.[i.worktree.path] ?? []));
  const risky = chosen.filter((i) => !isSafe(checks?.[i.worktree.path])).length;

  const remove = async () => {
    setBusy(true);
    let errors: Record<string, string>;
    try {
      errors = await storageRemove(chosenPaths.map((path) => ({ path, seen: checks![path] })));
    } catch (e) {
      toast(`Couldn't remove: ${message(e)}`, "error");
      setBusy(false);
      return;
    }
    const removed = chosenPaths.filter((p) => !(p in errors));
    setGone((g) => new Set([...g, ...removed]));
    const left = Object.keys(errors);
    if (left.length) {
      // What was confirmed may no longer be so: show how they are now, to be ticked again.
      const fresh = await storageCheck(left).catch(() => ({}));
      setChecks((c) => ({ ...c, ...fresh }));
      if (!single) setTicked((t) => new Set([...t].filter((p) => !left.includes(p))));
    }
    setBusy(false);
    setFailed(errors);
    if (removed.length) toast(`Removed ${count(removed.length, "worktree")}`);
    if (!left.length) onClose();
  };
  const close = () => {
    if (!busy) onClose();
  };
  const tick = (path: string) =>
    setTicked((t) => {
      const next = new Set(t);
      if (!next.delete(path)) next.add(path);
      return next;
    });

  return (
    <Modal
      title={title}
      onClose={close}
      actions={
        <>
          <button disabled={busy} onClick={close}>
            Cancel
          </button>
          <button className="primary" disabled={busy || !chosen.length} onClick={() => void remove()}>
            {busy
              ? "Removing…"
              : !checks
                ? "Checking…"
                : single
                  ? risky
                    ? "Remove anyway"
                    : "Remove"
                  : `Remove ${count(chosen.length, "worktree")}${chosen.length ? ` · ${sizeText(chosenPaths, sizes)}` : ""}`}
          </button>
        </>
      }
    >
      <p className="small">
        Branches stay in your clones, with their unpushed commits. The folders go, with their git-ignored files
        (dependencies, builds, <code>.env</code>).
      </p>
      {warning && <p className="storage-risk small">{warning}</p>}
      <ul className="storage-removals">
        {asked.map((item) => {
          const { worktree: w, subtask } = item;
          const check = checks?.[w.path];
          const lines = check && !check.error ? losses(w, check) : null;
          return (
            <li key={w.path}>
              <label>
                {!single && (
                  <input
                    type="checkbox"
                    checked={usable(item) && ticked.has(w.path)}
                    disabled={!usable(item) || busy || gone.has(w.path)}
                    onChange={() => tick(w.path)}
                  />
                )}
                <span className="storage-name" title={w.path}>
                  {subtask}
                  <span className="dim small">{where(w)}</span>
                </span>
                <span className="storage-size">
                  {gone.has(w.path) ? "Removed" : busy && ticked.has(w.path) ? "Removing…" : sizeText([w.path], sizes)}
                </span>
              </label>
              {w.blocked && <div className="dim small">{w.blocked}: close it first.</div>}
              {check?.error && <div className="storage-risk small">Can’t tell what’s in it: {check.error}</div>}
              {lines?.lost.map((l) => (
                <div key={l} className="storage-risk small">
                  {l}
                </div>
              ))}
              {lines?.kept && <div className="dim small">{lines.kept}</div>}
              {failed[w.path] && <div className="error small">Not removed. {failed[w.path]}</div>}
            </li>
          );
        })}
      </ul>
    </Modal>
  );
}

/** The review worktrees' size, and a way to remove leftovers. */
function ReviewWorktrees({ size, onDone }: { size: string; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const former = useStore((s) => s.p.settings.formerWorktreeRoot);
  const clean = async () => {
    setBusy(true);
    try {
      const { p } = getState();
      const removed = await sweepWorktrees([...Object.values(p.prs), ...Object.values(p.myPrs)], p.settings);
      toast(
        removed
          ? `Removed ${count(removed, "leftover worktree")}`
          : "Nothing to clean up: every worktree belongs to a PR on your lists",
      );
      if (removed) onDone();
    } catch (e) {
      toast(`Couldn't clean up: ${message(e)}`, "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Row
      title="Review worktrees"
      help={`Each is removed when its PR leaves your lists; leftovers are swept when the app starts.${former ? ` Includes older ones in ${former}.` : ""}`}
    >
      <span className="storage-size">{size}</span>
      <button disabled={busy} onClick={() => void clean()}>
        {busy ? "Cleaning up…" : "Clean up now"}
      </button>
    </Row>
  );
}
