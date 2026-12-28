import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  copyWorktreePath,
  goToSubtask,
  openJiraPage,
  openLocalReview,
  openPanel,
  openPlanDetails,
  jumped,
  openTaskClaude,
  openWorktree,
} from "../lib/app";
import { classifyMine, myStatus } from "../lib/classify";
import { byDay, subtaskJournal, type JournalLine } from "../lib/journal";
import {
  DOT_LABEL,
  formatTokens,
  lanes,
  latestTask,
  memoryFile,
  memorySections,
  prDot,
  sessionStatus,
  specFile,
  STATUS_LABEL,
  stepLabel,
  stoppedText,
  ticketUrl,
  type GraphNode,
  type LoadedStory,
  type PlannedPr,
  type Step,
} from "../lib/stories";
import { usePlanFile, usePlanJournal } from "../lib/planFiles";
import { pathExists } from "../lib/native";
import type { LocalTarget } from "../lib/localReview";
import { expandHome } from "../lib/repos";
import { setRuntime, useStore } from "../lib/store";
import { dayOf, timeAgo, timeOf, whenOf } from "../lib/text";
import { CLAUDE_STATE, ClaudeStatus, Md, SplitButton, Ticketed } from "./common";
import { usePrSnapshots, usePrStates, useStoryPrs, useStoryWatch } from "./storyHooks";
import { PrDotIcon, StepIcon } from "./StoryGraph";

/** The panel's head: the plan, which opens its details, and a button that shows the subtask's card. */
export function NodeHead({ story, node }: { story: string; node: string }) {
  const plan = useStore((s) => s.r.storyFiles[story]?.story.title) ?? "Plan";
  const title = useStore((s) => s.r.storyFiles[story]?.graph.nodes.find((n) => n.id === node)?.title);
  return (
    <>
      <span className="panel-url node-crumb" title={title}>
        <button className="link" title="Open the plan's details" onClick={() => openPlanDetails(story)}>
          {plan}
        </button>
        <span>› Subtask</span>
      </span>
      <button
        className="icon"
        title="Show its card on the graph"
        aria-label="Show its card on the graph"
        onClick={() => goToSubtask(story, node)}
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4">
          <circle cx="7" cy="7" r="4" />
          <path d="M7 0v4M7 10v4M0 7h4M10 7h4" />
        </svg>
      </button>
    </>
  );
}

const TABS = [
  ["overview", "Overview"],
  ["spec", "Spec"],
  ["memory", "Memory"],
  ["journal", "Journal"],
] as const;
type Tab = (typeof TABS)[number][0];

/** The tab each subtask's page was left on, so coming Back from a commit or a PR finds it. */
const lastTab = new Map<string, Tab>();

/** How many of the journal's latest lines Overview shows. */
const LATELY = 3;

/**
 * A subtask's page. What it is, its status and its Claude stay at the top;
 * below, a tab each for where it is now, its spec, its memory and
 * its journal.
 */
export function NodePage({ story, nodeId }: { story: string; nodeId: string }) {
  // The story's tab may be closed or hidden; keep its files fresh while this shows.
  useStoryWatch(story, true);
  useStoryPrs(useStore((s) => s.r.storyFiles[story]?.graph));
  const loaded = useStore((s) => s.r.storyFiles[story]);
  const node = loaded?.graph.nodes.find((n) => n.id === nodeId);
  const spec = usePlanFile(story, specFile(nodeId));
  const memory = usePlanFile(story, memoryFile(nodeId));
  const log = usePlanJournal(story);
  const journal = useMemo(() => (log === null ? null : subtaskJournal(log, nodeId)), [log, nodeId]);
  const [tab, setTab] = useState<Tab>(() => lastTab.get(`${story}:${nodeId}`) ?? "overview");
  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    scroll.current?.scrollTo(0, 0);
  }, [tab]);
  if (!loaded) return <div className="page dim">Loading…</div>;
  if (!node) return <div className="page dim">This subtask isn't in the graph anymore.</div>;

  const show = (t: Tab) => {
    lastTab.set(`${story}:${nodeId}`, t);
    setTab(t);
  };
  const panel = { role: "tabpanel", "aria-labelledby": `node-tab-${tab}` };
  return (
    <>
      <NodeTop story={story} node={node} loaded={loaded}>
        <div
          className="node-tabs"
          role="tablist"
          onKeyDown={(e) => {
            const by = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
            if (!by) return;
            // The graph has arrow keys of its own.
            e.stopPropagation();
            e.preventDefault();
            const next = (TABS.findIndex(([t]) => t === tab) + by + TABS.length) % TABS.length;
            show(TABS[next][0]);
            (e.currentTarget.children[next] as HTMLElement).focus();
          }}
        >
          {TABS.map(([t, label]) => (
            <button
              key={t}
              id={`node-tab-${t}`}
              role="tab"
              aria-selected={t === tab}
              tabIndex={t === tab ? 0 : -1}
              onClick={() => show(t)}
            >
              {label}
            </button>
          ))}
        </div>
      </NodeTop>
      <div className="panel-scroll" ref={scroll}>
        <div className="page node-page" {...panel}>
          {tab === "overview" && (
            <Overview story={story} node={node} memory={memory} journal={journal} onJournal={() => show("journal")} />
          )}
          {tab === "spec" && <Spec text={spec} />}
          {tab === "memory" && <Memory text={memory} />}
          {tab === "journal" && <Journal node={node} lines={journal} />}
        </div>
      </div>
    </>
  );
}

/** What stays in view: the title, the status, what it comes after, its Claude, and the tabs. */
function NodeTop({
  story,
  node,
  loaded,
  children,
}: {
  story: string;
  node: GraphNode;
  loaded: LoadedStory;
  children: ReactNode;
}) {
  const { graph } = loaded;
  const url = node.ticket ? ticketUrl(node.ticket) : null;
  const group = graph.groups?.find((g) => g.nodes.includes(node.id));
  const titles = (ids: string[]) => ids.map((id) => graph.nodes.find((n) => n.id === id)?.title ?? id).join(", ");
  const after = titles(graph.edges.filter((e) => e.to === node.id).map((e) => e.from));
  const before = titles(graph.edges.filter((e) => e.from === node.id).map((e) => e.to));
  const links = [
    group && `Step ${group.nodes.indexOf(node.id) + 1} of ${group.nodes.length} in ${group.title || "a group"}`,
    after && `After ${after}`,
    before && `Needed by ${before}`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="node-top">
      <h1>{node.title}</h1>
      <div className="node-top-row">
        <span className={`node-status ${node.status}`}>
          <span className={`status-dot ${node.status}`} />
          {STATUS_LABEL[node.status]}
        </span>
        {node.ticket &&
          (url ? (
            <button className="mark clickable" title="Open the ticket" onClick={() => openJiraPage(url)}>
              {node.ticket}
            </button>
          ) : (
            <span className="mark" title="Add your Jira board in Settings to open tickets">
              {node.ticket}
            </span>
          ))}
        <span className="dim small node-links" title={links}>
          {links}
        </span>
        <TaskClaude story={story} node={node.id} loaded={loaded} />
      </div>
      {children}
    </div>
  );
}

/** The subtask's Claude: how its latest conversation is doing, and the button that opens it, or starts a first one. */
function TaskClaude({ story, node, loaded }: { story: string; node: string; loaded: LoadedStory }) {
  const latest = latestTask(loaded.sessions, node);
  const open = () => {
    jumped(story, node);
    setRuntime((r) => ({ ...r, activeTab: `story:${story}` }));
    void openTaskClaude(story, node);
  };
  if (!latest)
    return (
      <button
        className="primary"
        title="A Claude for this subtask, briefed with the plan: it asks how you'd like to start"
        onClick={open}
      >
        Work on this
      </button>
    );
  const status = sessionStatus(loaded, latest.id);
  // Without news: "ended" is written when it stops, whoever stopped it.
  const raw = loaded.statuses[latest.id]?.state;
  const quiet = raw === "ready" || raw === "done" || raw === "error" ? "Idle" : "Not running";
  const state = status?.state;
  const tokens = loaded.contexts[latest.id]?.tokens;
  const others = loaded.sessions.filter((s) => s.kind === "task" && s.node === node).length - 1;
  const about = [
    state === "error" ? stoppedText(status?.error) : null,
    `Last opened ${timeAgo(latest.lastOpenedAt)}`,
    tokens ? `${formatTokens(tokens)} tokens of context` : null,
    others > 0 ? `${others} older ${others === 1 ? "conversation" : "conversations"}, in the drawer's menu` : null,
  ];
  return (
    <>
      <span className="dim small node-claude" title={about.filter(Boolean).join("\n")}>
        <ClaudeStatus state={state ?? null} error={status?.error} />
        {state && state !== "ready" ? CLAUDE_STATE[state] : quiet}
      </span>
      <button title="Show its latest conversation in the plan's drawer" onClick={open}>
        Open Claude
      </button>
    </>
  );
}

/** Where the subtask is: the now line (done: its Outcome), the work, what's next, and the latest news. */
function Overview({
  story,
  node,
  memory,
  journal,
  onJournal,
}: {
  story: string;
  node: GraphNode;
  memory: string | null;
  journal: JournalLine[] | null;
  onJournal: () => void;
}) {
  const done = node.status === "done";
  const section = (name: string) => memorySections(memory ?? "", [name])[0]?.body;
  const outcome = done ? section("Outcome") : undefined;
  const next = done ? undefined : section("Next");
  const nowAt = node.now && journal?.find((l) => l.now === node.now)?.at;
  const steps = node.steps ?? [];
  return (
    <>
      {outcome && (
        <div className="node-lead">
          <Md>{outcome}</Md>
        </div>
      )}
      {node.now && !outcome && (
        <div className="node-now">
          <span>
            <Ticketed text={node.now} />
          </span>
          {nowAt && (
            <span className="dim small" title={new Date(nowAt).toLocaleString()}>
              {whenOf(nowAt)}
            </span>
          )}
        </div>
      )}
      {node.summary && (
        <p className="dim">
          <Ticketed text={node.summary} />
        </p>
      )}
      {node.prs.length > 0 && <PullRequests story={story} node={node} />}
      {steps.length > 0 && <Steps steps={steps} />}
      {!node.prs.length && !steps.length && (
        <>
          <h2>Steps</h2>
          <p className="dim">No PRs or steps{done ? "." : " yet. Its Claude plans them with you."}</p>
        </>
      )}
      {next && (
        <>
          <h2>Next</h2>
          <Md>{next}</Md>
        </>
      )}
      {journal && journal.length > 0 && (
        <>
          <div className="node-h2-row">
            <h2>Lately</h2>
            <button className="link small" onClick={onJournal}>
              Whole journal
            </button>
          </div>
          <JournalLines node={node} lines={journal.slice(0, LATELY)} when={whenOf} />
        </>
      )}
    </>
  );
}

/** The spec, without its own title: the page has one. */
function Spec({ text }: { text: string | null }) {
  if (text === null) return null;
  const body = text.replace(/^\s*# .*(\n|$)/, "").trim();
  return body ? <Md>{body}</Md> : <p className="dim">No spec yet. The planner writes it.</p>;
}

/** Its memory.md, section by section. */
function Memory({ text }: { text: string | null }) {
  if (text === null) return null;
  const sections = memorySections(text);
  if (!sections.length)
    return <p className="dim">Nothing yet. Its Claude writes down what it built, decided and learned.</p>;
  return sections.map((s, i) => (
    <Fragment key={i}>
      <h2>{s.heading}</h2>
      <Md>{s.body}</Md>
    </Fragment>
  ));
}

function Journal({ node, lines }: { node: GraphNode; lines: JournalLine[] | null }) {
  if (!lines) return null;
  if (!lines.length) return <p className="dim">Nothing yet. Koda records what happens to it here.</p>;
  return byDay(lines, dayOf).map((d) => (
    <Fragment key={d.day}>
      <h2>{d.day}</h2>
      <JournalLines node={node} lines={d.lines} when={timeOf} />
    </Fragment>
  ));
}

function JournalLines({ node, lines, when }: { node: GraphNode; lines: JournalLine[]; when: (iso: string) => string }) {
  /** The repo a commit is in, from the step that lists it. */
  const repoOf = (sha: string) => node.steps?.find((s) => s.commits?.some((c) => c.startsWith(sha)))?.repo;
  return (
    <ul className="node-journal">
      {lines.map((l) => (
        <li key={l.id}>
          <time dateTime={l.at} title={new Date(l.at).toLocaleString()}>
            {when(l.at)}
          </time>
          <span>
            <Ticketed text={l.text} />
            {l.commits.map((c) => (
              <Commit key={c} sha={c} repo={repoOf(c)} />
            ))}
          </span>
        </li>
      ))}
    </ul>
  );
}

function Commit({ sha, repo }: { sha: string; repo: string | undefined }) {
  const code = <code>{sha.slice(0, 7)}</code>;
  return (
    <>
      {" · "}
      {repo ? (
        <button className="link" onClick={() => openPanel(`https://github.com/${repo}/commit/${sha}`)}>
          {code}
        </button>
      ) : (
        code
      )}
    </>
  );
}

function PullRequests({ story, node }: { story: string; node: GraphNode }) {
  return (
    <>
      <h2>Pull requests</h2>
      {lanes(node).map((lane) => {
        // A stack usually shares one worktree: its button goes on the repo's line, else on each PR.
        const worktrees = [...new Set(lane.prs.flatMap((p) => (p.worktree ? [p.worktree] : [])))];
        const shared = worktrees.length === 1 ? worktrees[0] : null;
        return (
          <div key={lane.repo} className="node-stack">
            <div className="node-stack-repo dim small">
              <span>{lane.repo}</span>
              {shared && (
                <WorktreeButtons
                  path={shared}
                  review={{
                    story,
                    node: node.id,
                    worktree: shared,
                    repo: lane.repo,
                    prs: lane.prs.flatMap((p) => (p.number ? [p.number] : [])),
                  }}
                />
              )}
            </div>
            {/* Like My PRs: the top of the stack first, the bottom last. */}
            {[...lane.prs].reverse().map((pr, i) => (
              <PlannedPrRow
                key={`${pr.number ?? pr.title}-${i}`}
                story={story}
                node={node.id}
                pr={pr}
                position={lane.prs.length - i}
                worktree={shared ? undefined : pr.worktree}
                below={lane.prs[lane.prs.length - i - 2]}
              />
            ))}
          </div>
        );
      })}
    </>
  );
}

function Steps({ steps }: { steps: Step[] }) {
  return (
    <>
      <h2>Steps</h2>
      <ol className="node-steps">
        {steps.map((st, i) => {
          const label = stepLabel(st);
          return (
            <li key={i} className={`node-step ${st.status}`}>
              <StepIcon status={st.status} />
              <div>
                <div className="node-step-title">
                  <Ticketed text={st.title} />
                </div>
                <div className="dim small">
                  <span className="node-step-status">{label[0].toUpperCase() + label.slice(1)}</span>
                  {st.commits?.map((c) => (
                    <Commit key={c} sha={c} repo={st.repo} />
                  ))}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </>
  );
}

/**
 * For the worktree Claude recorded for a PR or a stack: Review changes, its
 * diff before it's pushed (Local review), and Show in Finder, with Copy path
 * in its menu.
 */
function WorktreeButtons({ path, review }: { path: string; review: LocalTarget }) {
  const [found, setFound] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    void expandHome(path)
      .then(pathExists)
      .then((ok) => live && setFound(ok))
      .catch(() => live && setFound(null));
    return () => {
      live = false;
    };
  }, [path]);
  const missing = found === false ? `Worktree not found: ${path}` : null;
  return (
    <span className="worktree-buttons">
      <button
        className="worktree-open"
        disabled={found === false}
        title={missing ?? "Its branch against its base, with uncommitted changes: comment on lines for its Claude"}
        onClick={(e) => {
          e.stopPropagation();
          openLocalReview(review);
        }}
      >
        Review changes
      </button>
      <SplitButton
        label="Show in Finder"
        title={missing ?? path}
        disabled={found === false}
        run={() => void openWorktree(path)}
        items={[{ label: "Copy path", run: () => void copyWorktreePath(path) }]}
      />
    </span>
  );
}

function PlannedPrRow({
  story,
  node,
  pr,
  position,
  worktree,
  below,
}: {
  story: string;
  node: string;
  pr: PlannedPr;
  position: number;
  worktree?: string;
  /** The PR under this one in its stack: its branch is the base while this one isn't opened. */
  below?: PlannedPr;
}) {
  const snapshots = usePrSnapshots();
  const states = usePrStates();
  const me = useStore((s) => s.p.viewer) ?? "";
  const dot = prDot(pr, snapshots, states);
  const snap = "pr" in dot ? (dot.pr ?? null) : null;
  const url = "url" in dot ? dot.url : pr.number ? `https://github.com/${pr.repo}/pull/${pr.number}` : null;
  // A PR the app follows says what it needs (comments, changes); others say their state.
  const status = snap ? myStatus(snap, classifyMine(snap, me)) : null;
  const label = status
    ? status.kind === "toAnswer"
      ? `💬 ${status.count} to answer`
      : {
          changesRequested: "Changes requested",
          draft: "Draft",
          readyToMerge: "✓ Ready to merge",
          approved: "✓ Approved",
          reviewRequired: "Review required",
        }[status.kind]
    : DOT_LABEL[dot.kind][0].toUpperCase() + DOT_LABEL[dot.kind].slice(1);
  return (
    <div
      className={`pr-row node-pr ${url ? "" : "planned"} ${dot.kind}`}
      title={url ? "Open on GitHub" : "Not opened yet"}
      onClick={() => url && openPanel(url)}
    >
      <span className="stack-pos">{position}</span>
      <div className="pr-row-body">
        <div className="pr-row-top">
          <span className="card-ref">{pr.number ? `#${pr.number}` : "—"}</span>
          <PrDotIcon kind={dot.kind} />
          <span className={`pr-status ${status?.kind ?? dot.kind}`}>{label}</span>
          {"ciFailing" in dot && dot.ciFailing && <span className="mark bad">CI failing</span>}
          {worktree && (
            <WorktreeButtons
              path={worktree}
              review={{
                story,
                node,
                worktree,
                repo: pr.repo,
                prs: pr.number ? [pr.number] : [],
                below: below && { number: below.number, worktree: below.worktree },
              }}
            />
          )}
        </div>
        <div className="pr-row-title">{"title" in dot ? dot.title : pr.title}</div>
      </div>
    </div>
  );
}
