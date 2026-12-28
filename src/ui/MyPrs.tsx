import { useEffect, useMemo, useState } from "react";
import { addressComments, addressInPlan, goToHandoff, handoffHolds, loadHandoffs } from "../lib/address";
import { cancel, closePanel, openPanel, openReviewInPanel, reviewMine } from "../lib/app";
import { ciFailing, classifyMine, groupMine, myStatus, type MyClassified, type MyStatus } from "../lib/classify";
import { getState, MINE_TAB, useStore } from "../lib/store";
import { timeAgo } from "../lib/text";
import type { PrSnapshot, ReviewMode } from "../lib/types";
import { ColumnHeader, modelLabel } from "./Board";
import { stackOwner, type PrOwner } from "../lib/stories";
import {
  MoreMenu,
  openFindings,
  Pills,
  planMenuItems,
  Reviewers,
  SplitButton,
  StatusChip,
  useContextMenu,
} from "./common";
import { panelHasPage, useCardKeys, useScrollIntoView } from "./cardKeys";
import { panelShowsPr } from "./SidePanel";
import { usePrOwners } from "./storyHooks";

type Entry = { pr: PrSnapshot; c: MyClassified };

/** When the group's newest PR was opened. */
const newest = (group: Entry[]) => group.reduce((t, e) => (e.pr.createdAt > t ? e.pr.createdAt : t), "");

/** Something here is waiting on me: comments to answer, or changes requested. */
const needsMe = (e: Entry) => e.c.column === "needsYou" || e.c.changesRequestedBy.length > 0;

/**
 * My open PRs, one column per repository, stacks shown like their branches:
 * the top PR first, the one on the base branch last. Each PR
 * answers two questions at a glance: is it approved, and are there comments
 * to answer. Newest first, as GitHub lists them; ones that need me get an amber edge.
 */
export function MyPrs() {
  const prs = useStore((s) => s.p.myPrs);
  const me = useStore((s) => s.p.viewer) ?? "";
  const repos = useMemo(
    () =>
      groupMine(Object.values(prs)).map((r) => ({
        repo: r.repo,
        groups: r.groups
          .map((g) => g.map((pr) => ({ pr, c: classifyMine(pr, me) })))
          // Newest first, as GitHub lists PRs; a stack goes by its newest PR.
          .sort((a, b) => newest(b).localeCompare(newest(a))),
      })),
    [prs, me],
  );
  const active = useStore((s) => s.r.activeTab === MINE_TAB && !panelHasPage(s.r));
  const owners = usePrOwners();

  const bottoms = repos.flatMap((r) => r.groups.map((g) => g[0].pr.key)).join(" ");
  // Which stacks are with a Claude (Address comments).
  useEffect(() => {
    if (bottoms) void loadHandoffs(bottoms.split(" ")).catch(() => null);
  }, [bottoms]);
  const focus = useCardKeys(
    // Keys move in the order the rows are shown: each stack top first.
    repos.map((r) => r.groups.flatMap((g) => [...g].reverse()).map((e) => e.pr.key)),
    active,
    (key) => {
      const entry = repos.flatMap((r) => r.groups.flat()).find((e) => e.pr.key === key);
      if (entry) toggle(entry.pr, entry.c);
    },
  );

  return (
    <div className="board-wrap">
      {repos.length === 0 && <div className="pad dim">You have no open pull requests.</div>}
      <div
        className="board mine"
        style={{ gridTemplateColumns: `repeat(${Math.max(1, repos.length)}, minmax(300px, 1fr))` }}
      >
        {repos.map((r) => {
          const count = r.groups.reduce((n, g) => n + g.length, 0);
          return (
            <section key={r.repo} className="column">
              <ColumnHeader
                col={{
                  id: r.repo,
                  title: r.repo.split("/")[1],
                  about: [
                    `Your open pull requests in ${r.repo}, drafts included.`,
                    "A stack is a PR whose base branch is another of your PRs' branch. Each stack is shown like its branches: the top PR first, the PR on the base branch at the bottom, numbered from 1 there.",
                  ],
                  sort: "Newest first, as GitHub lists them. A stack goes by its newest PR.",
                }}
                count={count}
              />
              <div className="cards">
                {r.groups.map((g) => (
                  <Group key={g[0].pr.key} entries={g} focus={focus} owners={owners} />
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

/**
 * A stack or a single PR, as one card. A stack reads like its branches: the
 * top PR first, the one on the base branch at the bottom (numbered 1), joined
 * by a line. `entries` comes bottom-up.
 */
function Group({
  entries,
  focus,
  owners,
}: {
  entries: Entry[];
  focus: string | null;
  owners: Record<string, PrOwner[]>;
}) {
  const stack = entries.length > 1;
  const waiting = entries.filter(needsMe).length;
  return (
    <article className={`card pr-group ${stack ? "stack" : ""} ${waiting ? "attention" : ""}`}>
      {stack && (
        <div className="stack-head">
          Stack · {entries.length} PRs
          {waiting > 0 && (
            <span className="stack-need">
              {" "}
              · {waiting} need{waiting === 1 ? "s" : ""} you
            </span>
          )}
        </div>
      )}
      {[...entries].reverse().map((e, i) => (
        <PrRow
          key={e.pr.key}
          entry={e}
          position={stack ? entries.length - i : null}
          linked={stack && i < entries.length - 1}
          focused={focus === e.pr.key}
          owners={owners[e.pr.key.toLowerCase()]}
        />
      ))}
      <GroupActions
        stack={entries.map((e) => e.pr)}
        waiting={waiting}
        owner={stackOwner(
          entries.map((e) => e.pr.key),
          owners,
        )}
      />
    </article>
  );
}

/**
 * Address comments (Claude Code in the stack's worktree, with every comment
 * waiting on me), and the replies it drafted, once there are some.
 */
function GroupActions({
  stack,
  waiting,
  owner,
}: {
  stack: PrSnapshot[];
  waiting: number;
  /** The plan subtask the stack belongs to: its Claude addresses the comments. */
  owner: PrOwner | null;
}) {
  const [busy, setBusy] = useState(false);
  const busyWith = (fn: () => Promise<void>) => async () => {
    setBusy(true);
    await fn();
    setBusy(false);
  };
  const inTerminal = busyWith(() => addressComments(stack));
  const inPlan = (o: PrOwner) => busyWith(() => addressInPlan(stack, o))();
  const handoff = useStore((s) => s.r.handoffs[stack[0].key]);
  const me = useStore((s) => s.p.viewer) ?? "";
  if (!waiting) return null;
  const withClaude = handoffHolds(handoff, stack, me) ? handoff! : null;
  const terminalItem = {
    label: "In a new Claude in a terminal tab",
    detail: "In a worktree for this stack, outside the plan",
    run: () => void inTerminal(),
  };
  const planItem = (o: PrOwner) => ({
    label: `Ask the Claude for ${o.title}`,
    detail: `In ${o.plan}`,
    run: () => void inPlan(o),
  });
  return (
    <div className="group-actions">
      {withClaude ? (
        <SplitButton
          label={busy ? "Getting ready…" : "With Claude"}
          title={
            withClaude.to.kind === "task"
              ? `The Claude for ${owner?.title ?? "its subtask"} has these comments: go to it. It shows you what it would push and reply before anything goes out.`
              : "Claude Code in this stack's worktree has these comments: go to it. It shows you what it would push and reply before anything goes out."
          }
          menuTitle="Other ways to address them"
          disabled={busy}
          run={() => void goToHandoff(withClaude)}
          items={[
            {
              label: "Address again",
              detail: "Hand over the comments as they are now",
              run: () => void (withClaude.to.kind === "task" && owner ? inPlan(owner) : inTerminal()),
            },
            ...(!owner ? [] : withClaude.to.kind === "task" ? [terminalItem] : [planItem(owner)]),
          ]}
        />
      ) : owner ? (
        <SplitButton
          label={busy ? "Getting ready…" : "Address comments"}
          title={`Asks the Claude for ${owner.title}, in ${owner.plan}, to address every comment waiting on you. You plan the fixes together; it shows you what it would push and reply, and sends them when you say go.`}
          menuTitle="Other ways to address them"
          disabled={busy}
          run={() => void inPlan(owner)}
          items={[terminalItem]}
        />
      ) : (
        <button
          disabled={busy}
          title="Opens Claude Code in a worktree for this stack, with every comment waiting on you. You plan the fixes together; it shows you what it would push and reply, and sends them when you say go."
          onClick={() => void inTerminal()}
        >
          {busy ? "Getting ready…" : "Address comments"}
        </button>
      )}
    </div>
  );
}

const STATUS_TEXT: Record<MyStatus["kind"], string> = {
  toAnswer: "",
  changesRequested: "Changes requested",
  draft: "Draft",
  readyToMerge: "✓ Ready to merge",
  approved: "✓ Approved",
  reviewRequired: "Review required",
};

const STATUS_TITLE: Record<MyStatus["kind"], string> = {
  toAnswer: "Unresolved threads where someone else spoke last",
  changesRequested: "A reviewer asked for changes",
  draft: "Not ready for review yet",
  readyToMerge: "Approved, CI isn't failing or running, and there are no conflicts",
  approved: "Approved, but CI is failing or still running, or there are conflicts",
  reviewRequired: "Waiting for an approval",
};

/** The PR's one state, always shown, in GitHub's words. */
function StatusLabel({ status }: { status: MyStatus }) {
  return (
    <span className={`pr-status ${status.kind}`} title={STATUS_TITLE[status.kind]}>
      {status.kind === "toAnswer" ? `💬 ${status.count} to answer` : STATUS_TEXT[status.kind]}
    </span>
  );
}

/**
 * Review my own PR: puts it on the board (as Add PRs would) and starts the
 * review in place; the row shows its progress as a Board card does. Cancel
 * while it runs, then Open review.
 */
function ReviewButton({ pr, busy }: { pr: PrSnapshot; busy: boolean }) {
  const onBoard = useStore((s) => !!s.p.prs[pr.key]);
  const settings = useStore((s) => s.p.settings);
  const review = (mode: ReviewMode) => void reviewMine(pr.key, mode);
  return (
    <>
      {busy ? (
        <button
          onClick={(e) => {
            e.stopPropagation();
            void cancel(pr.key);
          }}
        >
          Cancel
        </button>
      ) : onBoard ? (
        <button
          title="Show this PR's review"
          onClick={(e) => {
            e.stopPropagation();
            openReviewInPanel(pr.key);
          }}
        >
          Open review
        </button>
      ) : (
        <SplitButton
          label="Review"
          title={`Quick review (${modelLabel(settings.quick)}). Adds the PR to the board.`}
          menuTitle="More review options"
          run={() => review("quick")}
          items={[{ label: "Deep review", detail: modelLabel(settings.deep), run: () => review("deep") }]}
        />
      )}
    </>
  );
}

/** Open the PR in the side panel (its files when comments need me), or close it when it's showing. */
function toggle(pr: PrSnapshot, c: MyClassified) {
  if (panelShowsPr(getState().r.panel, pr.key, pr.url)) closePanel();
  else openPanel(c.column === "needsYou" ? `${pr.url}/files` : pr.url);
}

/** One PR: number and title, then whether it's approved and whether there are comments to answer. */
function PrRow({
  entry: { pr, c },
  position,
  linked,
  focused,
  owners,
}: {
  entry: Entry;
  position: number | null;
  /** Joined by a line to the row below (the PR it's stacked on). */
  linked: boolean;
  focused: boolean;
  /** Plan subtasks that list this PR. */
  owners: PrOwner[] | undefined;
}) {
  const items = planMenuItems(owners);
  const context = useContextMenu(items);
  const selected = useStore((s) => panelShowsPr(s.r.panel, pr.key, pr.url));
  const ref = useScrollIntoView<HTMLDivElement>(focused);
  const status = myStatus(pr, c);
  // The review's state, as the Board's card shows it.
  const job = useStore((s) => s.r.jobs[pr.key]);
  const round = useStore((s) => s.r.latest[pr.key]);
  const busy = job?.kind === "queued" || job?.kind === "running";
  const conflicts = pr.mergeable === "CONFLICTING";
  // Draft sits by the number, so a draft's status line can have nothing to
  // say: the review goes there, beside its button, not on a line below it.
  const statusEmpty = status.kind === "draft" && !conflicts && !ciFailing(pr);
  const marks = (
    <div className="card-marks">
      <StatusChip job={job} round={round} quiet />
      <Pills findings={openFindings(round)} />
    </div>
  );
  const people = [
    ...c.changesRequestedBy.map((login) => ({ login, state: "changes_requested" as const })),
    ...c.approvedBy.map((login) => ({ login, state: "approved" as const })),
    ...c.pending.map((login) => ({ login, state: "pending" as const })),
  ];
  const age =
    c.column === "needsYou" ? "Oldest unanswered comment" : c.column === "approved" ? "Approved" : "Open since";
  return (
    <div
      ref={ref}
      className={`pr-row ${selected ? "selected" : ""} ${focused ? "focused" : ""} ${linked ? "linked" : ""}`}
      title={selected ? "Click to close the side panel" : "Click to open on GitHub"}
      onClick={() => toggle(pr, c)}
      onContextMenu={context.onContextMenu}
    >
      {position !== null && <span className="stack-pos">{position}</span>}
      <div className="pr-row-body">
        <div className="pr-row-top">
          <span className="card-ref">#{pr.number}</span>
          {pr.isDraft && <span className="mark">Draft</span>}
          <span className="age" title={`${age}: ${new Date(c.since).toLocaleString()}`}>
            {timeAgo(c.since)}
          </span>
          <MoreMenu items={items} />
        </div>
        <div className="pr-row-title">{pr.title}</div>
        <div className="pr-row-status">
          {status.kind !== "draft" && <StatusLabel status={status} />}
          {conflicts && <span className="mark bad">Conflicts</span>}
          {ciFailing(pr) && <span className="mark bad">CI failing</span>}
          {statusEmpty && marks}
          <span className="spacer" />
          <Reviewers people={people} />
          <ReviewButton pr={pr} busy={busy} />
        </div>
        {!statusEmpty && marks}
        {job?.kind === "running" && <div className="activity">{job.activity}</div>}
        {job?.kind === "failed" && <div className="activity error">{job.error}</div>}
      </div>
      {context.menu}
    </div>
  );
}
