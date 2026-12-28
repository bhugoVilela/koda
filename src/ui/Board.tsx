import { useMemo } from "react";
import {
  approve,
  approveSuggested,
  backToUnblock,
  cancel,
  classifyAll,
  closePanel,
  currentReapproval,
  ignore,
  moveToNoRush,
  openPanel,
  openReapproval,
  openSinceReview,
  openReviewInPanel,
  reapprove,
  sinceReviewOf,
  standingOf,
  stillCurrent,
  removeManual,
  startReview,
  stopIgnoring,
} from "../lib/app";
import { byWaitingSince } from "../lib/classify";
import { toCheck } from "../lib/commentChecks";
import { BOARD_TAB, getState, setRuntime, useStore } from "../lib/store";
import { panelHasPage, useCardKeys, useScrollIntoView } from "./cardKeys";
import { shortSha, timeAgo } from "../lib/text";
import type { Classified, Column, ModelChoice, PrSnapshot } from "../lib/types";
import type { PrOwner } from "../lib/stories";
import {
  Avatar,
  DiffStat,
  type MenuItem,
  MoreMenu,
  openFindings,
  Pills,
  planMenuItems,
  Reviewers,
  SplitButton,
  StatusChip,
  useContextMenu,
} from "./common";
import { panelShowsPr } from "./SidePanel";
import { CI_BLOCKS, canReapprove, reapprovalLabel, sinceReviewLabel } from "./Reapproval";
import { usePrOwners } from "./storyHooks";

export interface ColumnInfo<C extends string = Column> {
  id: C;
  title: string;
  /** What puts a PR in this column, and what takes it out. */
  about: string[];
  sort: string;
}

const COLUMNS: ColumnInfo[] = [
  {
    id: "unblock",
    title: "Unblock someone",
    about: [
      "Reviewing these unblocks the author: they'll have something to work on.",
      "Your review is requested (personally, or you added the PR with Add PRs), and the author has nothing else to do: no open comments or change requests from anyone, and it isn't approved yet. Approved means GitHub's verdict, so a PR that still needs a second approval or a code owner stays here.",
      "A PR comes back here when the author answers a coworker's feedback, by replying or by pushing new commits.",
      "A coworker's comment without threads doesn't count as work for the author. If it might block, move the PR to No rush.",
    ],
    sort: "Longest waiting first: since your review was requested, or since the author answered earlier feedback.",
  },
  {
    id: "noRush",
    title: "No rush",
    about: [
      "Your review is requested, or the author answered you, but someone else has the next move: the author is working on open comments or requested changes, or the PR is approved already.",
      "Comments and change requests count as work until the author replies or pushes new commits after them. Each card says why it's here.",
      "PRs you moved here from Unblock someone go back when something changes: the author pushes or replies, a coworker reviews, or your review is requested again.",
    ],
    sort: "Longest waiting first.",
  },
  {
    id: "ready",
    title: "Likely ready",
    about: [
      "You've reviewed, and the author answered: they replied to your comments (in a thread, or in the conversation when yours was outside the diff), pushed new commits, or requested your review again. These are likely ready to approve.",
      "Only the author's own replies count, not a coworker's. If a coworker asks for changes after the author answered you, the PR moves to No rush: there's more work first.",
      "After a follow-up review, a card says what became of your comments, and suggests Approve when each one led to a code change.",
    ],
    sort: "Longest waiting first: since the author first answered you.",
  },
  {
    id: "waiting",
    title: "Waiting on author",
    about: [
      "You've reviewed and the author hasn't answered yet: no reply to your comments, no new commits, no new request.",
      "Nothing to do here. A PR leaves when the author answers you, or when it's merged or closed.",
    ],
    sort: "Longest waiting first: since your review.",
  },
];

export function ColumnHeader({ col, count, note }: { col: ColumnInfo<string>; count: number; note?: string }) {
  return (
    <header>
      <div className="col-title" tabIndex={0} aria-describedby={`tip-${col.id}`}>
        <h3>{col.title}</h3>
        <span className="count">{count}</span>
        <span className="info" aria-hidden>
          ⓘ
        </span>
        <div className="col-tip" role="tooltip" id={`tip-${col.id}`}>
          {col.about.map((p, i) => (
            <p key={i}>{p}</p>
          ))}
          <p>
            <strong>Order:</strong> {col.sort}
          </p>
          {note && <p className="dim">{note}</p>}
        </div>
      </div>
    </header>
  );
}

export function Board() {
  const prs = useStore((s) => s.p.prs);
  const ignored = useStore((s) => s.p.ignored);
  const manual = useStore((s) => s.p.manual);
  const viewer = useStore((s) => s.p.viewer);
  const noRush = useStore((s) => s.p.noRush);
  const pushChecks = useStore((s) => s.p.pushChecks);
  const showIgnored = useStore((s) => s.r.showIgnored);
  const reapprovals = useStore((s) => s.p.reapproval);
  const owners = usePrOwners();
  // For `quick` below, which reads the rounds and checks from the store.
  useStore((s) => s.r.latest);
  useStore((s) => s.p.sinceReview);

  const entries = useMemo(
    () => [...classifyAll(prs).values()].filter((e) => e.c.group !== "hidden"),
    // classifyAll reads these from the store: each one can move a card.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [prs, ignored, noRush, manual, viewer, pushChecks],
  );
  const ignoredEntries = entries.filter((e) => e.c.group === "ignored");
  const active = useStore((s) => s.r.activeTab === BOARD_TAB && !panelHasPage(s.r));

  // PRs I can approve in one click, again or as suggested, are the quickest unblocks: they go first.
  const quick = (e: { pr: PrSnapshot }) => {
    const check = currentReapproval(e.pr, reapprovals[e.pr.key]);
    if (check && canReapprove(e.pr, check)) return 0;
    const { p, r } = getState();
    return standingOf(p, e.pr, r.latest[e.pr.key])?.approve ? 0 : 1;
  };
  const columns = COLUMNS.map((col) =>
    entries
      .filter((e) => e.c.column === col.id && e.c.group !== "ignored")
      .sort((a, b) => quick(a) - quick(b) || byWaitingSince(a, b)),
  );
  const focus = useCardKeys(
    columns.map((items) => items.map((e) => e.pr.key)),
    active,
    (key) => {
      const { p, r } = getState();
      const pr = p.prs[key];
      if (!pr) return;
      if (panelShowsPr(r.panel, key, pr.url)) closePanel();
      else openPanel(pr.url);
    },
  );

  return (
    <div className="board-wrap">
      <div className="board">
        {COLUMNS.map((col, i) => {
          const items = columns[i];
          return (
            <section key={col.id} className="column">
              <ColumnHeader
                col={col}
                count={items.length}
                note="Ignored PRs are hidden from every column until your review is requested again."
              />
              <div className="cards">
                {items.map((e) => (
                  <Card
                    key={e.pr.key}
                    pr={e.pr}
                    c={e.c}
                    focused={focus === e.pr.key}
                    owners={owners[e.pr.key.toLowerCase()]}
                  />
                ))}
                {!items.length && <div className="empty">Nothing here</div>}
              </div>
            </section>
          );
        })}
      </div>
      {/* Toggled from the title bar. */}
      {showIgnored && ignoredEntries.length > 0 && (
        <div className="ignored-bar">
          <div className="ignored-head">
            <span className="dim small">Ignored until your review is requested again · {ignoredEntries.length}</span>
            <button className="link" onClick={() => setRuntime((r) => ({ ...r, showIgnored: false }))}>
              Hide
            </button>
          </div>
          <div className="ignored-list">
            {ignoredEntries.map((e) => (
              <Card key={e.pr.key} pr={e.pr} c={e.c} owners={owners[e.pr.key.toLowerCase()]} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

type Lead = "reapprove" | "approve" | "since" | "open" | "review" | null;

/** How urgent the wait looks: amber after a day, red after two, where it's my move. */
function ageTone(c: Classified) {
  if (c.column !== "unblock" && c.column !== "ready") return "";
  const hours = (Date.now() - Date.parse(c.waitingSince)) / 3_600_000;
  return hours >= 48 ? "bad" : hours >= 24 ? "warn" : "";
}

const AGE_TITLE: Record<Column, string> = {
  unblock: "Waiting on you",
  noRush: "In this column",
  ready: "The author answered you",
  waiting: "Waiting on the author",
};

const HELD_TITLE =
  "You moved it from Unblock someone. It goes back when the author pushes or replies, a coworker reviews, or your review is requested again.";

export const modelLabel = (m: ModelChoice) => `${m.model} · ${m.effort} effort`;

function Card({
  pr,
  c,
  focused = false,
  owners,
}: {
  pr: PrSnapshot;
  c: Classified;
  focused?: boolean;
  /** Plan subtasks that list this PR. */
  owners?: PrOwner[];
}) {
  const ref = useScrollIntoView<HTMLElement>(focused);
  const job = useStore((s) => s.r.jobs[pr.key]);
  const round = useStore((s) => s.r.latest[pr.key]);
  const drafts = useStore((s) => s.p.drafts[pr.key]);
  const selected = useStore((s) => panelShowsPr(s.r.panel, pr.key, pr.url));
  const findings = openFindings(round);
  const staleRound = round && round.meta.sha !== pr.headSha;
  const since = useStore((s) => sinceReviewOf(pr, s.r.latest[pr.key], s.p.sinceReview[pr.key]));
  const sinceLabel = staleRound ? sinceReviewLabel(since ?? undefined, pr.baseRef) : null;
  const needsFollowUp = staleRound && !stillCurrent(since);
  const draftCount = Object.values(drafts ?? {}).filter((d) => d.checked).length;
  const busy = job?.kind === "queued" || job?.kind === "running";
  const reapproval = useStore((s) => currentReapproval(pr, s.p.reapproval[pr.key]));
  const reLabel = reapproval && c.list === "toReview" ? reapprovalLabel(reapproval) : null;
  const oneClick = !!reLabel && !!reapproval && canReapprove(pr, reapproval);
  const posting = useStore((s) => !!s.r.posting[`review:${pr.key}`]);
  const p = useStore((s) => s.p);
  const standing = standingOf(p, pr, round);
  const suggested = !busy && !oneClick && !!standing?.approve;
  const settings = useStore((s) => s.p.settings);
  const menu = cardMenu(pr, c, owners);
  const context = useContextMenu(menu);

  // One primary button per card, for the next move, and none while someone else has it.
  const parked = c.column === "waiting";
  const lead: Lead =
    parked || c.column === "noRush"
      ? null
      : oneClick
        ? "reapprove"
        : suggested
          ? "approve"
          : reLabel
            ? "since"
            : round
              ? "open"
              : busy
                ? null
                : "review";
  const primary = (l: Lead) => (lead === l ? "primary" : "");

  const stop = (fn: () => void) => (e: React.MouseEvent) => {
    e.stopPropagation();
    fn();
  };

  return (
    <article
      ref={ref}
      className={`card ${selected ? "selected" : ""} ${parked ? "parked" : ""} ${focused ? "focused" : ""}`}
      title={selected ? "Click to close the side panel" : "Click to open on GitHub"}
      onClick={() => (selected ? closePanel() : openPanel(pr.url))}
      onContextMenu={context.onContextMenu}
    >
      <div className="card-top">
        <span className="card-ref">
          {pr.repo}#{pr.number}
        </span>
        <span className="spacer" />
        <span
          className={`age ${ageTone(c)}`}
          title={`${c.column ? AGE_TITLE[c.column] : "Waiting"} since ${new Date(c.waitingSince).toLocaleString()}`}
        >
          {timeAgo(c.waitingSince)}
        </span>
      </div>
      <div className="card-title">{pr.title}</div>
      <div className="card-meta">
        <Avatar login={pr.author.login} />
        <span>{pr.author.login}</span>
        <DiffStat additions={pr.additions} deletions={pr.deletions} />
        <span className="spacer" />
        <Reviewers people={c.coworkers} />
      </div>
      <div className="card-marks">
        <StatusChip job={job} round={round} quiet />
        {c.reason && (
          <span className={`reason ${c.column === "ready" ? "ok" : ""}`} title={c.held ? HELD_TITLE : undefined}>
            {c.reason}
          </span>
        )}
        <Pills findings={findings} />
        {pr.isDraft && <span className="mark">Draft</span>}
        {sinceLabel && (
          <span
            className={`mark ${sinceLabel.tone} clickable`}
            title={`Reviewed ${shortSha(round!.meta.sha)}, now at ${shortSha(pr.headSha)}. Click to see what changed.`}
            onClick={stop(() => openSinceReview(pr.key))}
          >
            {sinceLabel.text}
          </span>
        )}
        {draftCount > 0 && <span className="mark">{draftCount} drafted</span>}
        {c.manual && <span className="mark">Added by hand</span>}
        {reLabel && (
          <span
            className={`mark ${reLabel.tone}`}
            title={`You approved ${shortSha(reapproval!.approvedSha)}; now at ${shortSha(pr.headSha)}`}
          >
            {reLabel.text}
          </span>
        )}
        {standing && (
          <span
            className={`mark ${standing.tone} clickable`}
            title={[
              ...toCheck(round!),
              "Your comments on this PR, as the last review found them. Click to see each.",
            ].join("\n")}
            onClick={stop(() => openReviewInPanel(pr.key))}
          >
            {standing.text}
          </span>
        )}
        {reLabel && pr.ciState && pr.ciState !== "SUCCESS" && (
          <span className={`mark ${CI_BLOCKS.has(pr.ciState) ? "warn" : ""}`}>
            {CI_BLOCKS.has(pr.ciState) ? "CI failing" : "CI running"}
          </span>
        )}
      </div>
      {job?.kind === "running" && <div className="activity">{job.activity}</div>}
      {job?.kind === "failed" && <div className="activity error">{job.error}</div>}
      <div className="card-actions">
        {oneClick && (
          <button
            className={primary("reapprove")}
            disabled={posting}
            title="Approve again: nothing changed since your approval"
            onClick={stop(() => reapprove(pr.key))}
          >
            Re-approve
          </button>
        )}
        {suggested && (
          <button
            className={primary("approve")}
            disabled={posting}
            title={`${standing!.text}. Approves ${shortSha(standing!.approve!)} on GitHub; you get a few seconds to undo.`}
            onClick={stop(() => approveSuggested(pr.key))}
          >
            Approve
          </button>
        )}
        {reLabel && (
          <button className={primary("since")} onClick={stop(() => openReapproval(pr.key))}>
            Since approval
          </button>
        )}
        {round && (
          <button className={primary("open")} onClick={stop(() => openReviewInPanel(pr.key))}>
            Open review
          </button>
        )}
        {!busy && (!round || needsFollowUp) && (
          <SplitButton
            primary={lead === "review"}
            label={round ? "Follow-up review" : "Review"}
            title={`${round ? "Review the changes since the last review" : "Quick review"} (${modelLabel(settings.quick)})`}
            menuTitle="More review options"
            run={() => startReview(pr.key, "quick")}
            items={[
              {
                label: round ? "Deep follow-up review" : "Deep review",
                detail: modelLabel(settings.deep),
                run: () => startReview(pr.key, "deep"),
              },
              {
                label: "✓ Approve",
                detail: `${shortSha(pr.headSha)} as it is, no review`,
                title: "Approves on GitHub. You get a few seconds to undo.",
                tone: "ok",
                divided: true,
                run: () => approve(pr.key),
              },
            ]}
          />
        )}
        {busy && <button onClick={stop(() => void cancel(pr.key))}>Cancel</button>}
        <span className="spacer" />
        <MoreMenu items={menu} />
      </div>
      {context.menu}
    </article>
  );
}

/** A card's ⋯ menu, also on right-click. */
function cardMenu(pr: PrSnapshot, c: Classified, owners: PrOwner[] | undefined): MenuItem[] {
  return [
    c.group === "ignored"
      ? { label: "Stop ignoring", run: () => stopIgnoring(pr.key) }
      : {
          label: "Ignore",
          detail: "Hidden until your review is requested again",
          run: () => ignore(pr.key),
        },
    ...(c.column === "unblock"
      ? [{ label: "No rush", detail: "Until something changes on the PR", run: () => moveToNoRush(pr.key) }]
      : c.held
        ? [{ label: "Back to Unblock someone", run: () => backToUnblock(pr.key) }]
        : []),
    ...(c.manual ? [{ label: "Remove", detail: "You added this one by hand", run: () => removeManual(pr.key) }] : []),
    ...planMenuItems(owners, true),
  ];
}
